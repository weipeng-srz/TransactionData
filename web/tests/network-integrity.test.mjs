import assert from "node:assert/strict";
import test from "node:test";
import { applyPortfolioSnapshot, currentMinuteSignals } from "../app/features/portfolio/quoteSnapshot.ts";
import { readCachedText, writeCachedText } from "../app/lib/browserCache.ts";
import { buildSignalObservation } from "../app/lib/holdingSignalTimeline.ts";
import { createRealtimeFeed } from "../app/lib/realtimeFeed.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";

const endpoint = "/api/local-stock-data";
const payload = { code: "600000", days: 180, kind: "stock" };

function installCache(t, cache) {
  const caches = { open: async (name) => {
    assert.equal(name, "ticklens-research-v2");
    return cache;
  } };
  for (const [key, value] of Object.entries({ caches, window: { caches }, location: { origin: "https://workbench.test" } })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
}

test("public cache reads require a successful entry inside the original time window", async t => {
  const now = Date.parse("2026-12-22T04:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  let cachedAt, status = 200;
  installCache(t, { match: () => new Response("sample", { status, headers: { "X-TickLens-Cached-At": cachedAt } }) });
  const read = () => readCachedText(endpoint, payload, 1000);
  cachedAt = new Date(now - 1000).toISOString();
  assert.deepEqual(await read(), { text: "sample", cachedAt });
  for (cachedAt of ["invalid", new Date(now + 1).toISOString(), new Date(now - 1001).toISOString()]) {
    assert.equal(await read(), null, cachedAt);
  }
  cachedAt = new Date(now).toISOString();
  status = 502;
  assert.equal(await read(), null);
});

test("a late cache write cannot replace a newer snapshot or reset its age, and unrelated symbols stay independent", async t => {
  const now = Date.parse("2026-12-22T04:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const entries = new Map();
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let first = true;
  installCache(t, {
    match: key => entries.get(key.url)?.clone(),
    async put(key, value) {
      if (first) { first = false; started.resolve(); await gate.promise; }
      entries.set(key.url, value);
    },
  });
  const older = writeCachedText(endpoint, payload, "older");
  await started.promise;
  t.mock.timers.tick(100);
  const latest = writeCachedText(endpoint, { days: 180, kind: "stock", code: payload.code }, "latest");
  const other = { ...payload, code: "600001" };
  await writeCachedText(endpoint, other, "other");
  assert.equal((await readCachedText(endpoint, other)).text, "other");
  t.mock.timers.tick(700);
  gate.resolve();
  await Promise.all([older, latest]);
  assert.deepEqual(await readCachedText(endpoint, payload), { text: "latest", cachedAt: new Date(now + 100).toISOString() });
});

test("public cache is optional when no browser or storage is available", async () => {
  await writeCachedText(endpoint, payload, "sample");
  assert.equal(await readCachedText(endpoint, payload), null);
});

test("a failed cache write does not discard the following write for that key", async t => {
  let saved;
  let attempts = 0;
  installCache(t, {
    match: () => saved,
    async put(_key, value) {
      if (++attempts === 1) throw new Error("quota");
      saved = value;
    },
  });
  await Promise.all([writeCachedText(endpoint, payload, "first"), writeCachedText(endpoint, payload, "retry")]);
  assert.equal((await readCachedText(endpoint, payload)).text, "retry");
});

const bar = { time: "09:31", open: 10, close: 11, high: 11, low: 10, volume: 20, amount: 210 };
const snapshot = {
  code: payload.code, date: "2026-12-22", time: "09:31:10", fetchedAt: "2026-12-22T01:31:11.000Z",
  price: 11, open: 10, high: 11, low: 10, previousClose: 10, change: 1, changePct: 10,
  volume: 20, amount: 210, bids: [], asks: [], source: "报价",
  minuteStatus: "ready", minuteSource: "分钟 K", minuteCandles: [bar],
};

function controlledFeed(stock) {
  let body, view;
  const feed = createRealtimeFeed(async () => Response.json(body));
  feed.subscribe(stock, value => { view = value; });
  return {
    read(next) {
      body = next;
      return feed.request(stock, new AbortController().signal);
    },
    get view() { return view; },
  };
}

test("bad market, date and time cannot poison the next live quote or replace a good snapshot", async () => {
  const feed = controlledFeed({ code: snapshot.code, market: "CN" });
  await feed.read(snapshot);
  for (const bad of [
    { market: "US" }, { date: "2026-12-23" }, { date: "2026-02-30" }, { time: "26:00:00" }, { date: "" },
    { volume: -1 }, { quoteUnavailable: false },
  ]) {
    await assert.rejects(feed.read({ ...snapshot, ...bad, price: 99 }));
    assert.equal(feed.view.quote.price, 11);
    assert.equal(feed.view.quoteStale, true);
  }
  await feed.read({ ...snapshot, time: "09:31:15", fetchedAt: "2026-12-22T01:31:16Z" });
  assert.equal(feed.view.quote.time, "09:31:15");
  assert.equal(feed.view.quoteStale, false);
});

test("US dates follow New York at the UTC rollover and untimed US fallback prices stay untimed", async () => {
  const stock = { market: "US", code: "AAPL" };
  const feed = controlledFeed(stock);
  const us = { ...snapshot, ...stock, time: "16:00:00", fetchedAt: "2026-12-23T01:00:00Z", minuteCandles: [], minuteStatus: "empty" };
  await assert.rejects(feed.read({ ...us, date: "2026-12-23" }));
  await feed.read({ ...us, date: "", time: "", quoteKind: "delayed" });
  assert.equal(feed.view.quote.date, "");
  await feed.read({ ...us, time: "", quoteKind: "daily-close" });
  assert.equal(feed.view.quote.time, "");
  await feed.read(us);
  assert.equal(feed.view.quote.time, "16:00:00");
});

test("a future intraday quote cannot block the next observation in Shanghai or New York", async () => {
  for (const [market, code, date, hour] of [
    ["CN", snapshot.code, "2026-12-24", "02"],
    ["US", "AAPL", "2026-12-22", "15"],
    ["US", "AAPL", "2026-07-14", "14"],
  ]) {
    const feed = controlledFeed({ market, code });
    const read = (time, second) => feed.read({
      ...snapshot, code, date, time, fetchedAt: date + "T" + hour + ":00:0" + second + "Z",
      minuteCandles: [], minuteStatus: "empty",
    });
    await read("10:00:01", 3);
    for (const time of ["15:00:00", "10:00:05"]) {
      await assert.rejects(read(time, 4), /报价时间/);
      assert.equal(feed.view.quote.time, "10:00:01");
      assert.equal(feed.view.quoteStale, true);
    }
    await read("10:00:05", 5);
    assert.equal(feed.view.quote.time, "10:00:05");
    assert.equal(feed.view.quoteStale, false);
  }
});

test("a quote stamped on a known holiday cannot displace the last trading day", async () => {
  for (const [market, code, date, holiday, time, at] of [
    ["CN", snapshot.code, "2026-12-25", "2026-12-26", "15:00:00", "07:05:00"],
    ["US", "AAPL", "2026-12-24", "2026-12-25", "13:00:00", "18:05:00"],
  ]) {
    const feed = controlledFeed({ market, code });
    const last = { ...snapshot, code, date, time, fetchedAt: date + "T" + at + "Z", minuteCandles: [], minuteStatus: "empty" };
    await feed.read(last);
    const weekendRead = { ...last, fetchedAt: holiday + "T" + at + "Z" };
    await assert.rejects(feed.read({ ...weekendRead, date: holiday }), /日期|休市/);
    assert.equal(feed.view.quote.date, date);
    await feed.read(weekendRead);
    assert.equal(feed.view.quoteStale, false);
    assert.equal(feed.view.quote.fetchedAt, weekendRead.fetchedAt);
  }
});

test("malformed minutes cannot enter signals or suppress a sound quote and a later full recovery", async () => {
  for (const stock of [{ market: "CN", code: snapshot.code }, { market: "US", code: "AAPL" }]) {
    const feed = controlledFeed(stock);
    const source = stock.market === "US" ? usMinuteSources.sina : snapshot.minuteSource;
    const stamp = m => "2026-12-22T" + (stock.market === "US" ? "14" : "01") + ":" + m + ":11.000Z";
    const data = { ...snapshot, ...stock, minuteSource: source, fetchedAt: stamp(31) };
    await feed.read(data);
    const next = { ...data, fetchedAt: stamp(32), time: "09:32:10", price: 10.5 };
    const last = { ...bar, time: "09:32" };
    for (const invalid of [{ ...last, high: 9 }, { ...last, volume: -1 }, null]) {
      const result = await feed.read({ ...next, minuteCandles: [bar, invalid] });
      assert.equal(result.minuteStatus, "error");
      assert.equal(feed.view.quote.price, 10.5);
      assert.equal(feed.view.quoteStale, false);
      assert.equal(feed.view.minutesStale, true);
      assert.equal(feed.view.minutes.fetchedAt, data.fetchedAt);
    }
    await feed.read({ ...next, fetchedAt: stamp(33), minuteCandles: [bar, last] });
    assert.equal(feed.view.minutesStale, false);
    assert.equal(feed.view.minutes.minuteCandles.length, 2);
  }
});

test("duplicate or reversed minutes cannot become confirmed portfolio observations after sorting", async () => {
  const feed = controlledFeed({ code: snapshot.code, market: "CN" });
  const last = { ...bar, time: "09:32" };
  for (const minuteCandles of [[bar, { ...bar, close: 10.5 }, last], [last, bar]]) {
    const incoming = await feed.read({
      ...snapshot, minuteCandles, time: "09:32:10", fetchedAt: "2026-12-22T01:32:10.000Z",
    });
    const holding = applyPortfolioSnapshot({}, incoming, "CN");
    assert.equal(feed.view.quoteStale, false);
    assert.equal(feed.view.minutesStale, true);
    assert.equal(currentMinuteSignals(holding), undefined);
    assert.equal(holding.minuteFetch.status, "error");
  }
});

test("a future US bar cannot block the following real regular-session minute", async () => {
  const stock = { market: "US", code: "AAPL" };
  const feed = controlledFeed(stock);
  const us = { ...snapshot, ...stock, minuteSource: usMinuteSources.sina };
  await feed.read({ ...us, fetchedAt: "2026-12-22T14:31:11Z", minuteCandles: [bar, { ...bar, time: "09:32" }, { ...bar, time: "09:33" }] });
  assert.deepEqual(feed.view.minutes.minuteCandles, [bar]);
  const next = { ...bar, time: "09:32" };
  await feed.read({ ...us, time: "09:32:01", fetchedAt: "2026-12-22T14:32:11Z", minuteCandles: [bar, next] });
  assert.equal(feed.view.minutesStale, false);
  assert.deepEqual(feed.view.minutes.minuteCandles, [bar, next]);
});

test("a newly opened portfolio inherits shared gaps and regressions before it has any own minute history", async () => {
  const stock = { market: "CN", code: snapshot.code };
  const bars = Array.from({ length: 45 }, (_, index) => {
    const end = 571 + index;
    const time = String(Math.floor(end / 60)).padStart(2, "0") + ":" + String(end % 60).padStart(2, "0");
    const close = 10 + index / 100;
    return { ...bar, time, open: close - 0.01, high: close + 0.02, low: close - 0.02, close, amount: close * bar.volume };
  });
  let body, view, broadcast;
  const feed = createRealtimeFeed(async () => Response.json(body));
  feed.subscribe(stock, (state, incoming) => { view = state; broadcast = incoming; });
  const read = (seconds, minuteCandles) => {
    body = { ...snapshot, minuteCandles, time: "10:15:" + seconds, fetchedAt: snapshot.date + "T02:15:" + seconds + "Z" };
    return feed.request(stock, new AbortController().signal);
  };
  const observe = holding => buildSignalObservation(stock.code, "1m", currentMinuteSignals(holding));
  await read("01", bars);
  let holding;
  for (const [issue, seconds, rows] of [["gap", "11", bars.slice(4)], ["regressed", "21", bars.slice(0, -1)]]) {
    const response = await read(seconds, rows);
    assert.equal(view.minuteIssue, issue);
    assert.equal(view.minutes.minuteCandles.length, bars.length);
    assert.equal(broadcast, response);
    holding = applyPortfolioSnapshot({}, response, "CN");
    assert.equal(holding.realtimeFetch, "ready");
    assert.equal(holding.minuteFetch.status, issue);
    assert.equal(holding.minuteSignals.count, rows.length);
    assert.deepEqual(holding.minuteSignals.evaluatedBars, []);
    assert.equal(observe(holding), undefined);
  }
  holding = applyPortfolioSnapshot(holding, await read("31", bars), "CN");
  assert.equal(holding.minuteFetch.status, "ready");
  assert.equal(observe(holding).bars.length, bars.length);
});

test("a browser cache hit must match the complete nested query and remain fresh when its body finishes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-22T04:00:00Z") });
  let stored, slow = false;
  installCache(t, {
    put: (_, response) => { stored = response; },
    match: () => {
      const item = stored.clone();
      if (slow) item.text = async () => { t.mock.timers.tick(1001); return "late"; };
      return item; // simulate an index collision
    },
  });
  const query = { ...payload, filters: { scope: "spot", sources: ["A", "B"] } };
  await writeCachedText(endpoint, query, "first");
  assert.equal(await readCachedText(endpoint, { ...payload, filters: { scope: "history" } }), null);
  assert.equal((await readCachedText(endpoint, { ...payload, filters: { sources: ["A", "B"], scope: "spot" } })).text, "first");
  slow = true;
  assert.equal(await readCachedText(endpoint, query, 1000), null);
});
