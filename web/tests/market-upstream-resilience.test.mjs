import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { sharedQuote } from "../app/lib/marketSnapshotCache.ts";
import { fetchRealtimeSnapshot } from "../app/lib/realtimeMarket.ts";
import { fetchRemoteMarketCsv } from "../app/lib/remoteMarket.ts";
import { tryArchiveUSMinutes } from "../app/lib/usMinuteArchive.ts";
import { fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";
import { fetchUSRealtimeSnapshot } from "../app/lib/usStockRealtime.ts";

const day = "2026-12-24";
const cnInput = { code: "000001", kind: "stock", days: 20 };
const usInput = { code: "AAPL", days: 20 };
const cnOpen = Date.parse(day + "T06:59:59Z");
const usClosed = Date.parse(day + "T18:05:00Z");
const usRow = d => ({ d, o: 100, h: 110, l: 95, c: 101, v: 101, a: 10240.25 });
const pair = [usRow("2026-12-22"), usRow("2026-12-23")];
const failed = () => new Response("", { status: 503 });

test("CN optional lookup and float timeouts do not cancel required factors or advance daily capture", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: cnOpen });
  const factors = Promise.withResolvers();
  const details = [];
  let factorSignal;
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = String(input);
    if (url.includes("getKLineData")) return Response.json([
      { day, open: 10, high: 11, low: 9, close: 10, volume: 100 },
    ]);
    if (url.includes("qfq.js")) {
      factorSignal = signal;
      return factors.promise;
    }
    details.push(signal);
    return new Response(new ReadableStream());
  });
  const pending = fetchRemoteMarketCsv(cnInput);
  await setImmediate();
  t.mock.timers.tick(2500);
  await setImmediate();
  assert.equal(details.length, 2);
  assert.ok(details.every(signal => signal.aborted));
  assert.equal(factorSignal.aborted, false);
  factors.resolve(new Response('var factor={"data":[{"d":"2026-12-23","f":2}]}'));
  const csv = await pending;
  assert.match(csv, /股票名称=000001/);
  assert.doesNotMatch(csv, /流通A股本/);
  assert.match(csv, /前复权因子=2\.0000000000/);
  assert.ok(csv.includes("采集时间=" + new Date(cnOpen).toISOString()));
});

test("CN valid quote reaches the monitor even if both minute providers hang", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: cnOpen });
  const fields = Array(33).fill("");
  Object.assign(fields, { 0: "Bank", 1: "10", 2: "9", 3: "11", 4: "12", 5: "9", 8: "100", 9: "1050",
    30: day, 31: "14:59:59" });
  const minuteSignals = [];
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    if (String(input).includes("hq.sinajs.cn")) return new Response('var hq_str_sz000001="' + fields.join(",") + '";');
    minuteSignals.push(signal);
    return new Promise(() => {});
  });
  const pending = fetchRealtimeSnapshot(cnInput.code);
  await setImmediate();
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(minuteSignals.length, 2);
  t.mock.timers.tick(5000);
  const quote = await pending;
  assert.ok(minuteSignals.every(signal => signal.aborted));
  assert.equal(quote.price, 11);
  assert.equal(quote.fetchedAt, new Date(cnOpen).toISOString());
  assert.equal(quote.minuteStatus, "error");
  assert.deepEqual(quote.minuteCandles, []);
});

test("US fallback shares the primary quote budget and cancels a stuck daily response body", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: usClosed });
  let quote, daily;
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = String(input);
    if (url.includes("hq.sinajs.cn")) quote = signal;
    else if (url.includes("getDailyK")) daily = signal;
    else return failed();
    return new Response(new ReadableStream());
  });
  const pending = fetchUSRealtimeSnapshot(usInput.code);
  await setImmediate();
  t.mock.timers.tick(6000);
  await setImmediate();
  assert.equal(quote.aborted, true);
  assert.equal(daily.aborted, false);
  t.mock.timers.tick(4000);
  await assert.rejects(pending, /日线备用源.*超时/);
  assert.equal(daily.aborted, true);
});

test("US history and fallback reject a damaged latest day in either provider order", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: usClosed });
  const earlier = { ...usRow("2026-12-21"), v: null };
  const latest = { ...usRow(day), c: 130 };
  let rows = [earlier, ...pair, latest];
  t.mock.method(globalThis, "fetch", async input => String(input).includes("getDailyK") ? Response.json(rows) : failed());
  for (let order = 0; order < 2; order++) {
    await assert.rejects(fetchUSMarketCsv(usInput), /价量异常：2026-12-24/);
    await assert.rejects(fetchUSRealtimeSnapshot(usInput.code), /价量异常：2026-12-24/);
    rows.reverse();
  }
  rows = [earlier, ...pair];
  await assert.rejects(fetchUSMarketCsv(usInput), /价量异常：2026-12-21/);
  assert.equal((await fetchUSRealtimeSnapshot(usInput.code)).date, pair.at(-1).d, "older damage does not affect the pair");
  const sessions = previousEquitySessions("US", day, 21);
  rows = [...sessions.slice(0, 20).map(usRow), { ...usRow(sessions[20]), v: null }];
  assert.match(await fetchUSMarketCsv(usInput), /数据截止=2026-12-23/, "damage outside the requested window is isolated");
});

test("US fallback and unverified times do not mask recovery in the shared quote cache", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: usClosed });
  const request = new Request("https://example.test", { headers: { "X-TrendSight-Snapshot": "shared" } });
  const quote = { price: 100, fetchedAt: new Date().toISOString(), minuteStatus: "ready", time: "", date: day };
  for (const quoteKind of ["daily-bar", "daily-close", "delayed"]) {
    const read = load => sharedQuote("US", quoteKind, request, load);
    const partial = { ...quote, quoteKind };
    if (quoteKind === "delayed") partial.date = "";
    assert.equal(await read(async () => partial), partial);
    const recovered = { ...quote, price: 101, time: "13:00:00", quoteKind: "delayed" };
    assert.equal(await read(async () => recovered), recovered);
    assert.equal(await read(async () => partial), recovered);
  }
});

test("an overdue archive read returns US provider minutes intact and cannot start a late write", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: usClosed });
  const rows = Promise.withResolvers();
  const queries = [];
  const db = {
    prepare(sql) { queries.push(sql); return this; },
    bind() { return this; },
    all() { return rows.promise; },
  };
  const quote = { code: "AAPL", date: day, fetchedAt: new Date().toISOString() };
  const minutes = { ...quote, source: "fixture", noTradeMinutes: [], candles: [{ time: "09:31", close: 101 }] };
  const caller = new AbortController();
  const pending = tryArchiveUSMinutes(async () => db, quote, minutes, caller.signal);
  await setImmediate();
  assert.match(queries[0], /^SELECT/);
  t.mock.timers.tick(1200);
  assert.equal(await pending, minutes);
  rows.resolve({ results: [] });
  await setImmediate();
  assert.equal(queries.length, 1);
  const next = tryArchiveUSMinutes(() => new Promise(() => {}), quote, minutes, caller.signal);
  caller.abort();
  await assert.rejects(next, { name: "AbortError" });
});
