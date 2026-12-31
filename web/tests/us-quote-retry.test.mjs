import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { sharedQuote } from "../app/lib/marketSnapshotCache.ts";
import { fetchUSRealtimeSnapshot } from "../app/lib/usStockRealtime.ts";

const closed = Date.parse("2026-12-24T18:20:00Z"); // 13:20 after a 13:00 ET close
const close = "Dec 24 01:00PM EST", stale = "Dec 23 04:00PM EST";
const fail = () => new Response("", { status: 503 });
const stuck = () => new Promise(() => {});
const read = signal => fetchUSRealtimeSnapshot("TEST", signal);
const bar = d => ({ d, o: 100, h: 110, l: 95, c: 101, v: 1000 });

function quote(clock = close, fields = {}, symbol = "test") {
  const row = Array(31).fill("");
  Object.assign(row, { 0: "Test", 1: 101, 5: 100, 6: 110, 7: 95, 10: 1000,
    21: 108, 24: "Dec 24 01:17PM EST", 25: clock, 26: 100, 27: 12, ...fields });
  return new Response('var hq_str_gb_' + symbol + '="' + row.join(",") + '";');
}

function sources(t, now = closed) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const source = { primary: [], daily: [], checks: 0, signals: [] };
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = new URL(input);
    if (url.hostname === "hq.sinajs.cn") {
      source.signals.push(signal);
      return (source.primary.shift() ?? fail)();
    }
    if (url.href.includes("getDailyK")) return (source.daily.shift() ?? fail)();
    if (url.hostname === "qt.gtimg.cn") source.checks++;
    return fail();
  });
  return source;
}

test("missing headers retry once within 6s and the daily fallback still ends at 10s", async t => {
  const src = sources(t);
  src.primary.push(stuck, stuck);
  src.daily.push(stuck);
  const pending = read();
  await setImmediate();
  for (const count of [1, 2]) {
    assert.equal(src.signals.length, count);
    assert.equal(src.signals.at(-1).aborted, false);
    t.mock.timers.tick(3000);
    await setImmediate();
    assert.equal(src.signals[count - 1].aborted, true);
  }
  assert.equal(src.daily.length, 0);
  t.mock.timers.tick(4000);
  await assert.rejects(pending, /日线备用源.*超时/);
  assert.equal(src.signals.length, 2);
});

test("a network failure consumes the only retry slot, even if the next result is stale", async t => {
  const src = sources(t);
  const drop = () => { throw new TypeError("network error"); };
  src.primary.push(drop, () => quote(stale), drop, () => quote());
  assert.equal((await read()).date, "2026-12-23");
  assert.equal((await read()).time, "13:00:00");
  assert.equal(src.signals.length, 4);
});

test("a corrected close after 20 minutes still needs an independent check", async t => {
  const src = sources(t, closed - 1);
  src.primary.push(() => quote(stale));
  assert.equal((await read()).date, "2026-12-23");
  assert.equal(src.signals.length, 1);
  t.mock.timers.tick(1);
  for (const clock of [stale, "", "Dec 24 01:00PM EDT"]) {
    src.primary.push(() => quote(clock, { 1: 98 }), () => quote());
    const result = await read();
    assert.deepEqual([result.date, result.time, result.price], ["2026-12-24", "13:00:00", 101]);
    assert.equal(result.crossCheck.status, "unavailable");
    assert.equal(result.usExtended.price, 108);
  }
  assert.equal(src.checks, 3);
});

test("a failed, partial, wrong-session or wrong-symbol correction preserves the initial observation", async t => {
  const src = sources(t);
  for (const replacement of [fail, () => quote(close, {}, "other"), () => quote(close, { 10: 0 }),
    () => quote(close, { 5: "" }), () => quote("Dec 24 12:59PM EST"), () => quote("Dec 24 01:02PM EST")]) {
    src.primary.push(() => quote("", { 1: 98 }), replacement);
    const result = await read();
    assert.deepEqual([result.date, result.time, result.price, result.quoteKind], ["", "", 98, "delayed"]);
    assert.equal(result.crossCheck.status, "incomparable");
  }
  src.primary.push(() => quote(stale), stuck);
  const pending = read();
  await setImmediate();
  t.mock.timers.tick(6000);
  const retained = await pending;
  assert.equal(retained.fetchedAt, new Date(closed).toISOString());
  assert.equal(retained.date, "2026-12-23");
  assert.equal(src.signals.at(-1).aborted, true);
  assert.equal(src.checks, 0);
});

test("caller cancellation propagates even during the optional correction", async t => {
  const src = sources(t);
  src.primary.push(() => quote(stale), stuck);
  const caller = new AbortController();
  const pending = read(caller.signal);
  await setImmediate();
  assert.equal(src.signals.length, 2);
  caller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(src.signals[1].aborted, true);
});

test("a retry crossing the next open cannot install the preceding close", async t => {
  const src = sources(t, Date.parse("2026-12-28T14:29:59Z"));
  const next = Promise.withResolvers();
  src.primary.push(() => quote(stale), () => next.promise);
  const pending = read();
  await setImmediate();
  t.mock.timers.tick(1000);
  next.resolve(quote());
  assert.equal((await pending).date, "2026-12-23");
  assert.equal(src.checks, 0);
});

test("an older pair of daily bars is labelled as stale and never acquires a regular clock", async t => {
  const src = sources(t, Date.parse("2026-12-28T14:29:59Z"));
  src.daily.push(() => Response.json([bar("2026-12-23"), bar("2026-12-24")]),
    () => Response.json([bar("2026-12-23"), bar("2026-12-24")]));
  const before = await read();
  assert.equal(before.marketStatus, "最近收盘");
  assert.equal(before.quoteKind, "daily-close");
  t.mock.timers.tick(1000);
  const after = await read();
  assert.match(after.marketStatus, /交易日待更新/);
  assert.equal(after.quoteKind, "daily-bar");
  assert.equal(after.time, "");
  assert.equal(src.signals.length, 2, "HTTP failures are not retried");
});

test("shared US quotes use the review session across early close, holiday, weekend and premarket", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed });
  const shared = new Request("https://example.test", { headers: { "X-TrendSight-Snapshot": "shared" } });
  for (const [at, date] of [["2026-12-24T18:20:00Z", "2026-12-24"], ["2026-12-25T17:00:00Z", "2026-12-24"],
    ["2026-12-26T21:00:00Z", "2026-12-24"], ["2026-12-28T14:29:59Z", "2026-12-24"],
    ["2026-12-28T14:30:00Z", "2026-12-28"]]) {
    t.mock.timers.setTime(Date.parse(at));
    const load = (day, price) => async () => ({ price, date: day, time: date === "2026-12-28" ? "09:30:00" : "13:00:00",
      quoteKind: "delayed", fetchedAt: new Date().toISOString() });
    const cached = loader => sharedQuote("US", at, shared, loader);
    assert.equal((await cached(load("2026-12-23", 90))).price, 90);
    assert.equal((await cached(load(date, 100))).price, 100);
    assert.equal((await cached(load(date, 101))).price, 100);
    assert.equal((await sharedQuote("US", at, new Request(shared.url), load(date, 102))).price, 102);
  }
  t.mock.timers.setTime(Date.parse("2099-12-28T15:00:00Z"));
  const unknown = price => sharedQuote("US", "UNKNOWN", shared, async () => ({
    quoteKind: "delayed", date: "2099-12-28", time: "09:55:00", price, fetchedAt: new Date().toISOString(),
  }));
  await unknown(90);
  assert.equal((await unknown(100)).price, 100, "unknown calendar years have no confirmed review session");
});
