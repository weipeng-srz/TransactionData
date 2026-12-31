import test from "node:test";
import assert from "node:assert/strict";
import { fetchRobinhoodSessions, parseRobinhoodSessions } from "../app/lib/usSessionRobinhood.ts";

const now = new Date("2026-12-31T06:40:00Z");
const row = (begins_at = "2026-12-31T06:35:00Z", session = "overnight") => ({
  begins_at, session, open_price: "12.340000", high_price: "12.360000", low_price: "12.330000",
  close_price: "12.351200", volume: 37, interpolated: false,
});
const fixture = (historicals = [row()]) => ({
  symbol: "TSLA", interval: "5minute", span: "day", bounds: "24_5", historicals,
});
const read = payload => parseRobinhoodSessions(payload, "TSLA", now);

test("24_5 reports actual start dates and sorts the intraday bars without crossing sessions", () => {
  const bars = read(fixture([row(), row("2026-12-30T09:00:00Z", "pre"), row("2026-12-30T14:30:00Z", "reg"),
    row("2026-12-30T21:00:00Z", "post"), row("2026-12-31T01:00:00Z"), row()]));
  assert.deepEqual(bars.map(b => [b.date, b.time, b.session]), [
    ["2026-12-30", "04:00", "pre"], ["2026-12-30", "09:30", "regular"],
    ["2026-12-30", "16:00", "post"], ["2026-12-30", "20:00", "overnight"],
    ["2026-12-31", "01:35", "overnight"],
  ]);
  assert.deepEqual(bars.at(-1), {
    at: "2026-12-31T06:35:00.000Z", date: "2026-12-31", time: "01:35", session: "overnight", minutes: 5,
    open: 12.34, high: 12.36, low: 12.33, close: 12.3512, volume: 37, source: "Robinhood",
  });
  assert.deepEqual(parseRobinhoodSessions(fixture(), "TSLA", new Date(now.getTime() - 1)), []);
});

test("wrong source identity, interval or conflicting duplicate rows cannot certify a series", () => {
  for (const patch of [{ symbol: "NVDA" }, { interval: "minute" }, { span: "week" }, { bounds: "24_7" },
    { currency: "EUR" }, { historicals: {} }, { historicals: Array(400).fill(row()) },
    { InstrumentID: "00000000-0000-0000-0000-000000000000", instrument: "mismatched" }]) {
    assert.throws(() => read({ ...fixture(), ...patch }), /Robinhood/);
  }
  for (const patch of [{ close_price: "12.340000" }, { volume: 38 }, { high_price: "12.380000" }]) {
    assert.throws(() => read(fixture([row(), { ...row(), ...patch }, row()])), /同刻量价冲突/);
  }
});

test("exclude synthetic, untradeable and malformed rows without compressing or inventing time", () => {
  for (const patch of [
    { symbol: "AAPL" }, { currency: "EUR" }, { volume: 0 }, { volume: 1.2 }, { volume: "47" }, { volume: true },
    { interpolated: true }, { interpolated: undefined }, { interpolated: "false" }, { session: "pre" },
    { begins_at: "2026-12-31T06:40:00Z" }, { begins_at: "2026-12-31T06:31:00Z" },
    { begins_at: "2026-12-31T06:35:01Z" }, { begins_at: "2026-12-31 06:35:00" },
    { begins_at: "2026-11-31T06:35:00Z" }, { begins_at: "2026-12-26T06:35:00Z" },
    { high_price: "12.35" }, { low_price: "12.35" }, { open_price: ["12.34"] }, { close_price: null },
    { low_price: "-1" }, { low_price: "0" }, { close_price: "12.35e0" }, { high_price: "Infinity" },
  ]) assert.deepEqual(read(fixture([{ ...row(), ...patch }])), [], JSON.stringify(patch));
  const cancelled = { ...fixture([row("2026-12-21T02:00:00Z")]), symbol: "LNOK" };
  assert.deepEqual(parseRobinhoodSessions(cancelled, "LNOK", now), []);
});

test("request is public and bounded, including cancellation while reading the response body", async t => {
  const signal = new AbortController().signal;
  const run = () => fetchRobinhoodSessions("TSLA", signal, now);
  const network = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.robinhood.com/marketdata/historicals/TSLA/?interval=5minute&span=day&bounds=24_5");
    assert.equal(options.redirect, "manual");
    assert.equal(options.cache, "no-store");
    assert.deepEqual(options.headers, { Accept: "application/json" });
    return Response.json(fixture());
  });
  for (const code of ["us:TSLA", " TSLA", "TSLA/AAPL", ["TSLA"]]) {
    await assert.rejects(fetchRobinhoodSessions(code, signal, now), /代码无效/);
  }
  await assert.rejects(fetchRobinhoodSessions("TSLA", AbortSignal.abort(), now), { name: "AbortError" });
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await run(), read(fixture()));
  network.mock.mockImplementation(async () => new Response("x".repeat(128 * 1024 + 1)));
  await assert.rejects(run(), /过大/);
  const controller = new AbortController();
  let cancelled = false;
  network.mock.mockImplementation(async () => new Response(new ReadableStream({
    pull() { controller.abort(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 })));
  await assert.rejects(fetchRobinhoodSessions("TSLA", controller.signal, now), { name: "AbortError" });
  assert.equal(cancelled, true);
});

test("upstream timeout applies to a stalled stream and 429 cooldown elapses without immediate retries", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now.valueOf() });
  let reading;
  const started = new Promise(resolve => { reading = resolve; });
  const network = t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull() { reading(); },
  }, { highWaterMark: 0 })));
  const run = () => fetchRobinhoodSessions("TSLA", new AbortController().signal, now);
  const slow = run();
  await started;
  t.mock.timers.tick(5_000);
  await assert.rejects(slow, { name: "TimeoutError" });
  network.mock.mockImplementation(async () => new Response("", { status: 429, headers: { "Retry-After": "10" } }));
  await assert.rejects(run(), /暂无可用/);
  await assert.rejects(run(), /限流/);
  assert.equal(network.mock.callCount(), 2);
  network.mock.mockImplementation(async () => Response.json(fixture()));
  t.mock.timers.tick(10_000);
  assert.deepEqual(await run(), read(fixture()));
});
