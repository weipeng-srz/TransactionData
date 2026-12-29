import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { POST } from "../app/api/realtime-market/route.ts";
import { compareCNQuotes } from "../app/lib/cnQuoteCrossCheck.ts";
import { sharedQuote } from "../app/lib/marketSnapshotCache.ts";

const day = "2026-12-29";
const now = new Date(day + "T10:09:42+08:00");
const a = { provider: "新浪", code: "000001", date: day, time: "10:09:39", fetchedAt: now.toISOString(),
  open: 12.07, high: 12.13, low: 12.05, price: 12.12, previousClose: 12.08, volume: 23_423_777, amount: 283_161_149.15 };
const b = { ...a, provider: "腾讯", volumeStep: 100, volume: 23_423_800, amountStep: 1, amount: 283_161_149 };

test("matching amounts and volumes must also imply a possible trading price after native rounding", () => {
  const prices = { open: 10, high: 10.1, low: 9.99, price: 10 };
  for (const amount of [1_000, 10_000_000]) {
    const common = { ...prices, volume: 10_000, amount };
    const check = compareCNQuotes({ ...a, ...common }, { ...b, ...common }, now);
    assert.equal(check.status, "incomparable");
    assert.match(check.detail, /成交均价/);
  }
  const one = { ...a, ...prices, volume: 1_049, amount: 10_490 };
  const two = { ...b, ...prices, volume: 1_000, amount: 10_490 };
  assert.equal(compareCNQuotes(one, two, now).status, "matched", "a rounded lot count can overstate the mean");
  assert.equal(compareCNQuotes({ ...two, amountStep: 10_000, amount: 10_000 }, one, now).status, "matched");
  const etf = { code: "510300", price: 3.977, open: 3.977, low: 3.977, high: 3.977, volume: 100 };
  assert.equal(compareCNQuotes({ ...a, ...etf, amount: 397.70 }, { ...b, ...etf, amount: 398 }, now).status, "matched");
});

test("a pre-open clock and a pair straddling the start of the closing auction are not comparable", () => {
  const check = (time, other = time) => {
    const clock = new Date(day + "T" + other + "+08:00");
    const fetchedAt = clock.toISOString();
    return compareCNQuotes({ ...a, time, fetchedAt }, { ...b, time: other, fetchedAt }, clock).status;
  };
  assert.equal(check("09:25:00"), "matched");
  assert.equal(check("09:28:00"), "incomparable");
  assert.equal(check("09:30:00"), "matched");
  assert.equal(check("14:56:59", "14:57:01"), "incomparable");
  assert.equal(check("14:57:00", "14:57:01"), "matched");
});

test("same instant, unadjusted CN OHLC, previous close and counters are checked independently with native rounding", () => {
  const read = changes => compareCNQuotes(a, { ...b, ...changes }, now);
  assert.equal(read({}).status, "matched");
  assert.equal(read({ volume: a.volume + 50 }).status, "matched");
  assert.equal(read({ amountStep: 10_000, amount: 283_160_000 }).status, "matched");
  for (const [field, changes] of [
    ["现价", { price: 12.121 }], ["开盘", { open: 12.06 }], ["最高", { high: 12.14 }], ["最低", { low: 12.04 }],
    ["前收", { previousClose: 12.081 }], ["成交量", { volume: a.volume + 51 }], ["成交量", { volumeStep: 1 }],
    ["成交额", { amount: a.amount - 1.01 }], ["成交额", { amountStep: 10_000, amount: 283_170_000 }],
  ]) {
    const check = read(changes);
    assert.equal(check.status, "conflict", field);
    assert.ok(check.detail.includes(field));
  }
  assert.equal(read({ price: 12.11, amount: null }).status, "conflict");
  assert.equal(read({ amount: null }).status, "incomparable");
});

test("different vendors must identify the same security, session, capture and trading cut", () => {
  for (const changes of [
    { provider: "新浪" }, { provider: "新浪镜像" }, { date: "2026-12-28" }, { code: "000002" }, { time: "10:09:43" },
    { time: "10:05:00" }, { time: "10:09:35", volume: 1_000 }, { time: "10:09:36", amount: 283_161_001 },
    { time: "10:09:36", amountStep: 10_000, amount: 283_160_000 }, { time: "10:09:30" },
    { volume: 0 }, { high: 9 }, { previousClose: null }, { fetchedAt: day + "T02:09:37Z" },
    { fetchedAt: day + "T02:09:43Z" }, { fetchedAt: day + "T02:09:40" },
  ]) {
    assert.equal(compareCNQuotes(a, { ...b, price: 12.11, ...changes }, now).status, "incomparable", JSON.stringify(changes));
  }
  assert.equal(compareCNQuotes(a, { ...b, time: "10:09:36" }, now).status, "matched");
  assert.equal(compareCNQuotes(a, { ...b, price: 12.11, time: "10:09:36" }, now).status, "conflict");
  assert.equal(compareCNQuotes(a, b, new Date(day + "T10:13:00+08:00")).status, "incomparable");
});

test("lunch and post-close clocks never convert stale or prior intraday quotes into new evidence", () => {
  const pair = (observed, one, two) => {
    const clock = new Date(observed + "+08:00");
    const fetchedAt = clock.toISOString();
    return compareCNQuotes({ ...a, time: one, fetchedAt }, { ...b, time: two, fetchedAt }, clock).status;
  };
  assert.equal(pair(day + "T12:00:00", "11:30:00", "11:30:00"), "matched");
  assert.equal(pair(day + "T12:00:00", "11:25:00", "11:25:00"), "incomparable");
  assert.equal(pair(day + "T12:00:00", "11:50:00", "11:50:00"), "incomparable");
  assert.equal(pair(day + "T15:05:00", "14:59:59", "15:00:01"), "incomparable");
  assert.equal(pair(day + "T15:35:00", "15:00:00", "15:31:02"), "matched");
  assert.equal(pair("2026-12-30T09:01:00", "15:00:00", "15:00:01"), "matched");
  assert.equal(pair("2026-12-30T09:31:00", "15:00:00", "15:00:01"), "incomparable");
});

const code = "000001";
const response = (provider, changes) => {
  const fields = Array(80).fill("");
  if (provider === "新浪") {
    Object.assign(fields, { 0: "Bank", 1: a.open, 2: a.previousClose, 3: a.price, 4: a.high, 5: a.low,
      8: a.volume, 9: a.amount, 30: day, 31: a.time }, changes);
    return new Response('var hq_str_sz000001="' + fields.join(",") + '";');
  }
  Object.assign(fields, { 1: "Bank", 2: code, 3: b.price, 4: b.previousClose, 5: b.open, 6: 234238,
    30: "20261229100939", 33: b.high, 34: b.low, 35: "12.12/234238/283161149" }, changes);
  return new Response('v_sz000001="' + fields.join("~") + '";');
};
const failed = () => new Response("", { status: 503 });
const call = async signal => {
  const r = await POST(new Request("https://example.com/api/realtime-market", {
    method: "POST", body: JSON.stringify({ code }), signal,
  }));
  return r.json();
};

test("CN route compares provider quotes even without minute history and reuses fallback from the same poll", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  let primary = {}, secondary = {}, reads = 0;
  let bars = [];
  t.mock.method(globalThis, "fetch", async input => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") return primary ? response("新浪", primary) : failed();
    if (host === "qt.gtimg.cn") {
      reads++;
      return secondary ? response("腾讯", secondary) : failed();
    }
    if (host === "quotes.sina.cn") return Response.json(bars);
    return failed();
  });
  const ok = await call();
  assert.equal(ok.crossCheck.status, "matched");
  assert.equal(ok.crossCheck.primary.volume, 23_423_777);
  assert.equal(ok.crossCheck.secondary.volume, 23_423_800);
  assert.equal(ok.crossCheck.secondary.volumeStep, 100);
  assert.equal(ok.minuteCandles.length, 0);
  assert.equal(Object.hasOwn(ok.crossCheck.primary, "minuteCandles"), false);
  secondary = { 3: 12.11 };
  const conflict = await call();
  assert.equal(conflict.crossCheck.status, "conflict");
  assert.equal(conflict.price, a.price);
  assert.equal(conflict.crossCheck.secondary.price, 12.11);
  secondary = { 35: "", 37: "28316" };
  const rounded = await call();
  assert.equal(rounded.crossCheck.secondary.amountStep, 10_000);
  assert.equal(rounded.crossCheck.status, "matched");
  secondary = { 30: "20261228150000" };
  assert.equal((await call()).crossCheck.status, "incomparable");
  for (secondary of [{ 2: "600519" }, { 30: "20261229101000" }, null]) {
    const s = await call();
    assert.equal(s.crossCheck.status, "unavailable");
    assert.equal(s.crossCheck.secondary, undefined);
    assert.equal(s.price, a.price);
  }
  secondary = {};
  primary = null;
  const fallback = await call();
  assert.equal(fallback.crossCheck.primary.provider, "腾讯");
  assert.equal(fallback.crossCheck.status, "unavailable");
  primary = { 31: "09:32:00" };
  bars = [{ day: day + " 10:09:00", open: 12.08, high: 12.13, low: 12.07, close: 12.11, volume: 5000 }];
  const old = await call();
  assert.equal(old.crossCheck.primary.provider, "腾讯");
  assert.equal(old.crossCheck.secondary.time, "09:32:00");
  assert.equal(old.crossCheck.status, "incomparable");
  assert.equal(reads, 9, "one Tencent request per poll, including stale-primary recovery");
});

test("optional verification respects the deadline, leaves original captures untouched, and propagates abort", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") return response("新浪");
    if (host === "qt.gtimg.cn") {
      requests.push(signal);
      return new Promise(() => {});
    }
    return failed();
  });
  const pending = call();
  await setImmediate();
  t.mock.timers.tick(1500);
  const first = await pending;
  assert.equal(first.crossCheck.status, "unavailable");
  assert.equal(first.fetchedAt, now.toISOString());
  assert.equal(requests[0].aborted, true);
  const cancel = new AbortController();
  const abort = call(cancel.signal);
  await setImmediate();
  cancel.abort();
  assert.ok((await abort).error);
  assert.equal(requests[1].aborted, true);
});

test("shared public quote cache does not replay a conflicting, unavailable or superseded observation", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const request = new Request("https://example.com", { headers: { "X-TrendSight-Snapshot": "shared" } });
  // Keep this cache independent from the route test's disputed 000001.
  const symbol = "000002";
  const read = (load, req = request) => sharedQuote("CN", symbol, req, load);
  const snapshot = status => ({ code: symbol, date: day, time: a.time, price: 12.12,
    minuteStatus: "ready", fetchedAt: new Date().toISOString(), crossCheck: { status } });
  const earlier = snapshot("matched");
  const gate = Promise.withResolvers();
  const lateRead = read(() => gate.promise);
  assert.equal(await read(async () => earlier), earlier);
  t.mock.timers.tick(20);
  const conflict = snapshot("conflict");
  assert.equal(await read(async () => conflict, new Request("https://example.com")), conflict);
  gate.resolve(earlier);
  await lateRead;
  t.mock.timers.tick(20);
  const lost = snapshot("unavailable");
  assert.equal(await read(async () => lost), lost);
  t.mock.timers.tick(20);
  const recovered = snapshot("matched");
  assert.equal(await read(async () => recovered), recovered);
  assert.equal(await read(async () => lost), recovered);
});

test("an inconclusive weekend retry cannot hide a corrected closing print for five minutes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-26T12:00:00+08:00") });
  const request = new Request("https://example.com", { headers: { "X-TrendSight-Snapshot": "shared" } });
  let reads = 0;
  const read = (symbol, status, time) => sharedQuote("CN", symbol, request, async () => {
    reads++;
    return { code: symbol, date: "2026-12-25", time, price: 12.12, minuteStatus: "ready",
      fetchedAt: new Date().toISOString(), crossCheck: { status } };
  });
  const clean = await read("600085", "incomparable", "15:00:00");
  await read("600088", "conflict", "15:00:00");
  t.mock.timers.tick(1_000);
  await read("600088", "incomparable", "15:31:02");
  t.mock.timers.tick(60_000);
  const resolved = await read("600088", "matched", "15:00:00");
  assert.equal(resolved.crossCheck.status, "matched");
  assert.equal(await read("600088", "unavailable", "15:00:00"), resolved);
  assert.equal(await read("600085", "unavailable", "15:00:00"), clean);
  assert.equal(reads, 4, "ordinary closed-session quotes retain the normal TTL");
});
