import assert from "node:assert/strict";
import test from "node:test";
import { fetchYahooSessions, parseYahooSessions } from "../app/lib/usSessionYahoo.ts";

const now = new Date("2026-12-31T06:01:00Z");
function chart(times = ["09:00", "14:30", "21:00"]) {
  const meta = { symbol: "AAPL", currency: "USD", instrumentType: "EQUITY",
    exchangeTimezoneName: "America/New_York", dataGranularity: "5m", hasPrePostMarketData: true };
  const quote = { open: times.map(() => 4), high: times.map(() => 5),
    low: times.map(() => 3), close: times.map(() => 4.1234), volume: times.map(() => 100) };
  return { chart: { error: null, result: [{ meta, indicators: { quote: [quote] },
    timestamp: times.map(time => Date.parse("2026-12-30T" + time + ":00Z") / 1000) }] } };
}

test("Yahoo chart retains exact 5m start stamps and only completed, positive-volume candles", () => {
  const data = chart(["08:55", "09:00", "09:05", "14:30", "14:35", "14:40", "14:45", "21:00", "21:05"]);
  const { timestamp, indicators } = data.chart.result[0];
  const [q] = indicators.quote;
  q.volume[2] = 0;
  q.low[4] = null;
  q.high[5] = 3;
  q.open[6] = "4";
  timestamp[8]++;
  const bars = parseYahooSessions(data, "AAPL", now);
  assert.deepEqual(bars.map(b => [b.date, b.time, b.session, b.close, b.volume, b.minutes]), [
    ["2026-12-30", "04:00", "pre", 4.1234, 100, 5],
    ["2026-12-30", "09:30", "regular", 4.1234, 100, 5],
    ["2026-12-30", "16:00", "post", 4.1234, 100, 5],
  ]);
  assert.equal(bars[2].at, "2026-12-30T21:00:00.000Z");
  assert.equal(parseYahooSessions(data, "AAPL", new Date("2026-12-30T14:34:59Z")).length, 1);
  assert.equal(parseYahooSessions(data, "AAPL", new Date("2026-12-30T14:35:00Z")).length, 2);
  data.chart.result[0].meta.hasPrePostMarketData = false;
  assert.deepEqual(parseYahooSessions(data, "AAPL", now).map(b => b.session), ["regular"]);
});

test("Yahoo rejects wrong identity, malformed arrays and duplicate or stale observations", () => {
  for (const change of [
    row => { row.meta.symbol = "AXTC"; }, row => { row.meta.currency = "CNY"; },
    row => { row.meta.exchangeTimezoneName = "UTC"; }, row => { row.meta.instrumentType = "INDEX"; },
    row => { row.meta.dataGranularity = "1m"; }, row => { row.indicators.quote[0].volume.pop(); },
    row => { row.timestamp[1] = row.timestamp[0]; }, row => { row.timestamp[2] = null; },
    row => { row.indicators.quote.push(row.indicators.quote[0]); },
  ]) {
    const data = chart();
    change(data.chart.result[0]);
    assert.throws(() => parseYahooSessions(data, "AAPL", now));
  }
  assert.deepEqual(parseYahooSessions(chart(), "AAPL", new Date("2027-01-05T14:30:00Z")), []);
  const share = chart();
  share.chart.result[0].meta.symbol = "BRK-B";
  assert.equal(parseYahooSessions(share, "BRK.B", now).length, 3);
  assert.throws(() => parseYahooSessions(share, "BRK.A", now));
});

test("Yahoo fetch makes one bounded request, refuses invalid input, HTTP failures and oversized payloads", async t => {
  const signal = new AbortController().signal;
  const responses = [Response.json(chart()), new Response("unavailable", { status: 503 }),
    new Response(" ".repeat(128 * 1024 + 1))];
  const fetcher = t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://query1.finance.yahoo.com");
    assert.equal(url.pathname, "/v8/finance/chart/AAPL");
    assert.equal(url.searchParams.get("includePrePost"), "true");
    assert.equal(url.searchParams.get("interval"), "5m");
    assert.equal(init.redirect, "manual");
    return responses.shift();
  });
  await assert.rejects(fetchYahooSessions("AAPL&", signal, now));
  await assert.rejects(fetchYahooSessions(["AAPL"], signal, now));
  await assert.rejects(fetchYahooSessions("AAPL", AbortSignal.abort(), now));
  assert.equal(fetcher.mock.callCount(), 0);
  assert.equal((await fetchYahooSessions("AAPL", signal, now)).length, 3);
  await assert.rejects(fetchYahooSessions("AAPL", signal, now), /暂不可用/);
  await assert.rejects(fetchYahooSessions("AAPL", signal, now), /响应过大/);
  assert.equal(fetcher.mock.callCount(), 3);
});

test("Yahoo deadline covers a stalled response body", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  const hangingBody = new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  t.mock.method(globalThis, "fetch", async () => hangingBody);
  const pending = fetchYahooSessions("AAPL", new AbortController().signal, now);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1901);
  await assert.rejects(pending, { name: "TimeoutError" });
  assert.equal(cancelled, true);
});

test("Yahoo pauses after regional denial or throttling without retrying every symbol", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const signal = new AbortController().signal;
  const responses = [new Response("", { status: 403 }),
    new Response("", { status: 429, headers: { "Retry-After": "20" } }), Response.json(chart())];
  const fetcher = t.mock.method(globalThis, "fetch", async () => responses.shift());
  for (const pause of [60_000, 20_000]) {
    await assert.rejects(fetchYahooSessions("AAPL", signal, now), /暂不可用/);
    t.mock.timers.tick(pause - 1);
    await assert.rejects(fetchYahooSessions("MSFT", signal, now), /暂停重试/);
    t.mock.timers.tick(1);
  }
  assert.equal((await fetchYahooSessions("AAPL", signal, now)).length, 3);
  assert.equal(fetcher.mock.callCount(), 3);
});
