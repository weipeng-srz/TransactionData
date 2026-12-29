import assert from "node:assert/strict";
import test from "node:test";
import { currentObservationQuote, loadReviewQuotes, reviewQuoteFromResponse, uniqueReviewQuoteEntries } from "../app/features/review/useReviewQuotes.ts";

const flush = () => new Promise((resolve) => setImmediate(resolve));
const cn = { market: "CN", code: "600000" };
const us = { market: "US", code: "AAPL" };
const snapshot = (code, price = 10) => ({ code, price, date: "2026-10-12", time: "15:00:00" });

function controlledFetch() {
  const requests = [];
  const fetchImpl = (url, options) => new Promise((resolve, reject) => {
    requests.push({ url, options, reject, resolve: (body = snapshot(JSON.parse(options.body).code)) => resolve({ ok: true, json: async () => body }) });
  });
  return { requests, fetchImpl };
}

test("quote entries deduplicate by market and normalize symbols without losing CN leading zeroes", () => {
  assert.deepEqual(uniqueReviewQuoteEntries([cn, cn, { market: "CN", code: "sz000001" }, us, { market: "US", code: "us:aapl" }, { market: "US", code: "" }]), [
    { market: "CN", code: "000001" }, cn, us,
  ]);
});

test("quote timestamps preserve provider semantics and never replace a missing quote time with now", () => {
  assert.equal(reviewQuoteFromResponse(cn, snapshot(cn.code)).updatedAt, "2026-10-12 15:00:00 北京时间");
  assert.equal(reviewQuoteFromResponse(cn, snapshot(cn.code)).asOfDate, "2026-10-12");
  assert.equal(reviewQuoteFromResponse(cn, { code: cn.code, price: 10 }).updatedAt, "行情时间未提供");
  assert.equal(reviewQuoteFromResponse(cn, { code: cn.code, price: 10 }).asOfDate, "");
  const delayed = reviewQuoteFromResponse(us, { ...snapshot(us.code), fetchedAt: "2026-10-13T04:00:00Z", source: "新浪美股延时报价" });
  assert.match(delayed.updatedAt, /延时报价 · 获取于/);
  assert.doesNotMatch(delayed.updatedAt, /2026-10-12/);
  assert.equal(delayed.asOfDate, "2026-10-12", "use only the provider date; do not generate an as-of date from the client clock");
  assert.equal(reviewQuoteFromResponse(us, { ...snapshot(us.code), source: "新浪美股日K备用收盘价" }).updatedAt, "2026-10-12 15:00:00 美东收盘");
  assert.equal(reviewQuoteFromResponse(us, { ...snapshot(us.code), source: "新浪美股日K备用收盘价" }).asOfDate, "2026-10-12");
  assert.throws(() => reviewQuoteFromResponse(cn, snapshot("600519")), /代码不匹配/);
  for (const price of [0, -1, Infinity, NaN, "10"]) assert.throws(() => reviewQuoteFromResponse(cn, { code: cn.code, price }), /有效价格/);
});

test("quote loading limits concurrency to four, requests every unique code, and updates fast results independently", async () => {
  const fetcher = controlledFetch();
  const controller = new AbortController();
  const updates = [];
  const entries = [...Array.from({ length: 5 }, (_, index) => ({ market: "CN", code: String(600000 + index) })), us, cn];
  const pending = loadReviewQuotes(entries, { signal: controller.signal, fetchImpl: fetcher.fetchImpl, onQuote: (key, quote) => updates.push({ key, quote }) });
  assert.equal(fetcher.requests.length, 4);
  assert.equal(fetcher.requests[0].url, "/api/realtime-market");
  fetcher.requests[0].resolve();
  await flush();
  assert.equal(updates.length, 1);
  assert.equal(fetcher.requests.length, 5);
  fetcher.requests[1].resolve();
  await flush();
  assert.equal(fetcher.requests.length, 6);
  assert.equal(fetcher.requests[5].url, "/api/us-stock-realtime");
  for (const request of fetcher.requests.slice(2)) request.resolve();
  assert.deepEqual(await pending, []);
  assert.equal(updates.length, 6);
});

test("aborted batches stop the queue and suppress late results even when a fetch ignores cancellation", async () => {
  const fetcher = controlledFetch();
  const controller = new AbortController();
  const updates = [];
  const entries = Array.from({ length: 5 }, (_, index) => ({ market: "CN", code: String(600000 + index) }));
  const pending = loadReviewQuotes(entries, { signal: controller.signal, fetchImpl: fetcher.fetchImpl, onQuote: (...values) => updates.push(values) });
  controller.abort();
  assert.deepEqual(await pending, []);
  for (const request of fetcher.requests) {
    assert.equal(request.options.signal.aborted, true);
    request.resolve();
  }
  await flush();
  assert.equal(fetcher.requests.length, 4);
  assert.deepEqual(updates, []);
});

test("timeouts and invalid responses do not prevent other symbols from updating", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fetcher = controlledFetch();
  const controller = new AbortController();
  const updates = [];
  const pending = loadReviewQuotes([cn, us, { market: "CN", code: "600001" }], {
    signal: controller.signal, fetchImpl: fetcher.fetchImpl, timeoutMs: 25_000,
    onQuote: (key) => updates.push(key),
  });
  fetcher.requests[0].resolve(snapshot("600519"));
  fetcher.requests[2].resolve(snapshot("AAPL", 200));
  await flush();
  context.mock.timers.tick(25_000);
  assert.deepEqual((await pending).sort(), ["CN:600000", "CN:600001"]);
  assert.deepEqual(updates, ["US:AAPL"]);
  assert.equal(fetcher.requests[1].options.signal.aborted, true);
});

test("invalid market dates and future quote timestamps cannot enter post-operation comparisons", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-12T19:30:00Z") });
  const valid = { ...snapshot(cn.code), fetchedAt: "2026-10-12T07:00:00Z" };
  for (const patch of [{ date: "2026-02-30" }, { date: "invalid" }, { time: "25:30" }, { time: "15:00:61" },
    { date: "2026-10-13" }, { time: "15:00:01" }, { fetchedAt: "unknown" },
    { date: "2026-10-14", fetchedAt: "2026-10-14T07:00:00Z" }]) {
    assert.throws(() => reviewQuoteFromResponse(cn, { ...valid, ...patch }), /行情.*时|日期/);
  }
  assert.equal(reviewQuoteFromResponse(cn, valid).asOfDate, "2026-10-12");
  assert.equal(reviewQuoteFromResponse(cn, { ...valid, date: "", time: "" }).asOfDate, "");
  const delayed = { ...snapshot(us.code), quoteKind: "delayed", fetchedAt: "2026-10-12T19:00:00Z" };
  assert.throws(() => reviewQuoteFromResponse(us, { ...delayed, time: "15:01" }), /行情.*时/);
});

test("quick observation can only adopt a timed quote from the current exchange date", () => {
  const now = new Date("2026-10-12T19:30:00Z"); // Shanghai 10/13, New York 10/12.
  const stock = { ...snapshot(us.code), quoteKind: "delayed", time: "15:29:59", fetchedAt: now.toISOString() };
  const delayed = reviewQuoteFromResponse(us, { ...stock, time: "15:00:00" });
  assert.equal(currentObservationQuote(delayed, "US", now), undefined);
  const live = reviewQuoteFromResponse(us, stock);
  assert.equal(currentObservationQuote(live, "US", now), live);
  assert.equal(currentObservationQuote(live, "US", new Date("2026-10-12T18:00:00Z")), undefined);
  assert.equal(currentObservationQuote(reviewQuoteFromResponse(cn, snapshot(cn.code)), "CN", now), undefined);
  for (const quote of [
    undefined,
    { ...live, stale: true },
    reviewQuoteFromResponse(us, { ...stock, time: "" }),
    reviewQuoteFromResponse(us, { ...stock, date: "" }),
    reviewQuoteFromResponse(us, { ...stock, quoteKind: "daily-close" }),
    reviewQuoteFromResponse(us, { ...stock, quoteKind: "daily-bar" }),
    reviewQuoteFromResponse(us, { ...stock, quoteKind: undefined, source: "新浪美股日 K 备用价" }),
  ]) assert.equal(currentObservationQuote(quote, "US", now), undefined);
});

test("observations require a source print within 120 seconds of adoption in the same cash session", () => {
  const quote = (time, date = "2026-10-13") => ({ price: 10, asOfDate: date, asOfTime: time });
  const ten = new Date("2026-10-13T02:00:00Z");
  assert.ok(currentObservationQuote(quote("09:58:00"), "CN", ten));
  for (const time of ["09:57:59", "09:40:00", "10:00:01"]) assert.equal(currentObservationQuote(quote(time), "CN", ten), undefined);
  assert.equal(currentObservationQuote(quote("11:30:00"), "CN", new Date("2026-10-13T03:31:00Z")), undefined);
  assert.equal(currentObservationQuote(quote("12:59:59"), "CN", new Date("2026-10-13T05:00:00Z")), undefined);
  assert.equal(currentObservationQuote(quote("10:00:00", "2026-10-01"), "CN", new Date("2026-10-01T02:00:10Z")), undefined);
  assert.equal(currentObservationQuote(quote("13:00:00","2026-12-24"), "US", new Date("2026-12-24T18:01:00Z")), undefined);
  const q = quote("12:59:00", "2026-12-24");
  const halfDay = new Date("2026-12-24T17:59:05Z");
  assert.equal(currentObservationQuote(q, "US", halfDay, "2026-12-25"), q);
  assert.equal(currentObservationQuote(q, "US", halfDay, "2026-12-24"), undefined);
});

test("a failed symbol is reported immediately without marking healthy quotes or a cancelled batch stale", async () => {
  const transport = controlledFetch();
  const controller = new AbortController();
  const failures = [];
  const pending = loadReviewQuotes([cn, us, { market: "CN", code: "600001" }], {
    signal: controller.signal, fetchImpl: transport.fetchImpl, onQuote: () => {},
    onFailure: (key) => failures.push(key),
  });
  transport.requests[0].resolve(snapshot(cn.code));
  transport.requests[1].resolve({ ...snapshot("600001"), date: "2026-02-30" });
  await flush();
  controller.abort();
  assert.deepEqual(failures, ["CN:600001"]);
  assert.deepEqual(await pending, failures);
});

test("refresh rejects older dates and regressed source times but accepts later quotes per symbol", async () => {
  const old = reviewQuoteFromResponse(cn, { ...snapshot(cn.code, 20), time: "14:55" });
  const key = "CN:600000";
  for (const patch of [{ date: "2026-10-09" }, { time: "11:20:00" }, { date: "", time: "" }, { time: "" }]) {
    const failures = [];
    const updates = [];
    const failed = await loadReviewQuotes([cn], {
      signal: new AbortController().signal, previous: { [key]: old },
      fetchImpl: async () => Response.json({ ...snapshot(cn.code, 18), ...patch }),
      onQuote: (symbol, quote) => updates.push([symbol, quote]),
      onFailure: (symbol) => failures.push(symbol),
    });
    assert.deepEqual(updates, [], "a regressed price must not replace a newer quote");
    assert.deepEqual(failed, [key]);
    assert.deepEqual(failures, [key]);
  }
  const results = [];
  assert.deepEqual(await loadReviewQuotes([cn, us], {
    signal: new AbortController().signal, previous: { [key]: old },
    fetchImpl: async (_url, init) => Response.json(snapshot(JSON.parse(init.body).code, 21)),
    onQuote: (symbol, quote) => results.push([symbol, quote.price]),
  }), []);
  assert.deepEqual(results.sort(), [[key, 21], ["US:AAPL", 21]]);
});

test("a same-day US closing fallback can replace a stale intraday quote but cannot populate a quick observation", async () => {
  const key = "US:AAPL";
  const last = { ...reviewQuoteFromResponse(us, { ...snapshot(us.code), quoteKind: "delayed" }), stale: true };
  const received = [];
  const failed = await loadReviewQuotes([us], {
    signal: new AbortController().signal,
    previous: { [key]: last },
    fetchImpl: async () => Response.json({ ...snapshot(us.code, 120), time: "", quoteKind: "daily-close", fetchedAt: "2026-10-13T08:00:00Z" }),
    onQuote: (symbol, quote) => received.push({ symbol, quote }),
  });
  assert.deepEqual(failed, []);
  assert.equal(received[0].symbol, key);
  assert.equal(received[0].quote.price, 120);
  assert.equal(received[0].quote.stale, undefined);
  assert.equal(currentObservationQuote(received[0].quote, "US", new Date("2026-10-12T20:00:00Z")), undefined);
});

test("an untimed US closing fallback resists older intraday prices while admitting the actual closing quote", async () => {
  for (const [date, close] of [["2026-10-13", "16:00:00"], ["2026-11-27", "13:00:00"]]) {
    const final = reviewQuoteFromResponse(us, { code: us.code, date, price: 150, time: "", quoteKind: "daily-close" });
    assert.equal(final.asOfTime, undefined, "no source time is invented for a daily bar");
    const previous = { "US:AAPL": final };
    const updates = [];
    const load = (time) => loadReviewQuotes([us], {
      previous, signal: new AbortController().signal,
      fetchImpl: async () => Response.json({ code: us.code, date, time, quoteKind: "delayed", price: 120 }),
      onQuote: (_key, quote) => updates.push(quote),
    });
    assert.deepEqual(await load("12:15:00"), ["US:AAPL"]);
    assert.deepEqual(updates, []);
    assert.deepEqual(await load(close), []);
    assert.equal(updates[0].asOfTime, close);
  }
});

test("review comparisons and quick entries reject conflicting prices until the disputed print is rechecked", async () => {
  for (const entry of [cn, us]) {
    const key = entry.market + ":" + entry.code;
    const close = { ...snapshot(entry.code), fetchedAt: "2026-10-12T20:35:00Z",
      ...(entry === us ? { time: "16:00:00", quoteKind: "delayed" } : {}) };
    const disputed = { ...close, crossCheck: { status: "conflict" } };
    assert.throws(() => reviewQuoteFromResponse(entry, disputed), /多源报价冲突/);
    const conflicts = new Map();
    const updates = [];
    const load = payload => loadReviewQuotes([entry], {
      signal: new AbortController().signal, conflicts,
      fetchImpl: async () => Response.json(payload), onQuote: (_, quote) => updates.push(quote),
    });
    assert.deepEqual(await load(disputed), [key]);
    assert.deepEqual(await load(close), [key]);
    assert.deepEqual(await load({ ...close, crossCheck: { status: "unavailable" } }), [key]);
    assert.deepEqual(await load({ ...close, fetchedAt: "2026-10-12T20:34:00Z", crossCheck: { status: "matched" } }), [key]);
    if (entry === cn) assert.deepEqual(await load({ ...close, time: "15:32:00" }), [key]);
    assert.equal(conflicts.has(key), true);
    assert.deepEqual(updates, []);
    assert.deepEqual(await load({ ...close, crossCheck: { status: "matched" } }), []);
    assert.equal(conflicts.size, 0);
    assert.equal(updates.length, 1);
  }
});
