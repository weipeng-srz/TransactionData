import assert from "node:assert/strict";
import test from "node:test";
import { alpacaSessionSettings, fetchAlpacaSessions, parseAlpacaSessions } from "../app/lib/usSessionAlpaca.ts";
import { fetchRobinhoodWithRecovery } from "../app/lib/usSessionRobinhood.ts";
import { createUSSessionLoader } from "../app/lib/usSessionService.ts";
import { fetchSinaSessions, parseSinaSessions } from "../app/lib/usSessionSina.ts";

const now = new Date("2026-12-31T06:40:22Z");
const signal = new AbortController().signal;
const settings = { mode: "delayed", key: "test-key", secret: "test-secret" };
const candle = (t, v = 123) => ({ t, v, o: 10, h: 12, l: 9, c: 11.1234, n: 2 });
const night = candle("2026-12-31T01:00:00Z"), early = candle("2026-12-30T09:00:00Z");
const day = candle("2026-12-30T14:30:00Z"), late = candle("2026-12-30T21:00:00Z");
const envelope = (...rows) => ({ bars: { TSLA: rows }, next_page_token: null });
const sina = (d, v = "100") => ({ d, v, o: "10", h: "12.12", l: "9.90", c: "11.0001" });
const jsonp = (...rows) => "/* notice */\nvar _ts5_TSLA=(" + JSON.stringify(rows) + ");";

test("Sina converts ET ends on both offsets, respects early closes, and only keeps the latest regular session", () => {
  const read = (when, ...rows) => parseSinaSessions(jsonp(...rows), "TSLA", new Date(when));
  const winter = [sina("2026-12-30 09:30:00"), sina("2026-12-30 09:35:00"), sina("2026-12-30 16:00:00"),
    sina("2026-12-30 16:05:00"), sina("2026-12-29 16:00:00")];
  assert.deepEqual(read(now, ...winter).map(b => [b.at, b.time, b.close, b.volume]), [
    ["2026-12-30T14:30:00.000Z", "09:30", 11.0001, 100],
    ["2026-12-30T20:55:00.000Z", "15:55", 11.0001, 100],
  ]);
  assert.deepEqual(read("2026-12-30T14:34:59Z", ...winter), []);
  assert.deepEqual(read("2026-12-31T14:30:00Z", ...winter), []);
  assert.deepEqual(read("2026-12-25T02:00:00Z", sina("2026-12-24 13:00:00"), sina("2026-12-24 13:05:00"))
    .map(b => b.at), ["2026-12-24T17:55:00.000Z"]);
  assert.equal(read("2026-06-01T13:35:00Z", sina("2026-06-01 09:35:00"))[0].at, "2026-06-01T13:30:00.000Z");
});

test("Sina binds the symbol and 5 minute request, rejects bad rows, redirects and oversized streams", async t => {
  const row = sina("2026-12-30 09:35:00");
  for (const patch of [{ v: "0" }, { v: "1e3" }, { v: true }, { v: 0.5 }, { c: "13" }, { l: -1 },
    { d: "2026-12-30 09:32:00" }, { interpolated: true }]) {
    assert.deepEqual(parseSinaSessions(jsonp({ ...row, ...patch }), "TSLA", now), []);
  }
  for (const body of [jsonp(row).replace("TSLA", "AAPL"), jsonp({ ...row, symbol: "MSFT" }),
    jsonp({ ...row, currency: "EUR" }), jsonp(row) + "[]", "[]"]) {
    assert.throws(() => parseSinaSessions(body, "TSLA", now));
  }
  const responses = [new Response(jsonp(row).replace("TSLA", "BRK_dot_B")), new Response(null, { status: 302 }),
    new Response(" ".repeat(256 * 1024 + 1))];
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.origin, "https://stock.finance.sina.com.cn");
    assert.equal(url.searchParams.get("type"), "5");
    assert.equal(url.searchParams.get("symbol"), "BRK.B");
    assert.equal(init.redirect, "manual");
    assert.equal(init.cache, "no-store");
    return responses.shift();
  });
  await assert.rejects(fetchSinaSessions("TSLA&AAPL", signal, now));
  await assert.rejects(fetchSinaSessions("BRK.B", AbortSignal.abort(), now));
  assert.equal(calls.mock.callCount(), 0);
  const run = () => fetchSinaSessions("BRK.B", signal, now);
  assert.equal((await run())[0].source, "新浪美股");
  await assert.rejects(run());
  await assert.rejects(run(), /过大/);
});

test("BOATS and SIP retain their own trading hours, including the one-hour difference and cancellation rules", () => {
  const overnight = candle("2026-12-31T02:00:00Z");
  const body = envelope(early, day, late, night, overnight, candle("2026-12-31T06:40:00Z"));
  const parse = (payload, feed = "sip") => parseAlpacaSessions(payload, "TSLA", feed, now, false);
  assert.deepEqual(parse(body).map(b => b.session), ["pre", "regular", "post", "overnight"]);
  assert.deepEqual(parse(body, "boats").map(b => b.time), ["20:00", "21:00"]);
  assert.deepEqual(parseAlpacaSessions({ bars: { LNOK: [candle("2026-12-21T02:00:00Z")] } }, "LNOK", "boats", now, false), []);
  for (const patch of [{ v: -1 }, { v: "30" }, { v: 0 }, { v: 1.1 }, { n: 0 }, { h: 9 }, { interpolated: true },
    { t: "2026-12-31T02:01:00Z" }, { t: "2026-12-31T02:00:00.001Z" }]) {
    assert.deepEqual(parse(envelope({ ...overnight, ...patch })), []);
  }
  for (const bad of [{ bars: [] }, { bars: { MSFT: [] } }, { bars: { TSLA: null } }, { ...body, feed: "iex" },
    { ...body, currency: "CNY" }, { ...body, adjustment: "split" }, { ...body, timeframe: "1Min" }, envelope({ ...day, S: "AAPL" })]) {
    assert.throws(() => parse(bad));
  }
  assert.deepEqual(parse({ bars: {} }), []);
});

test("Alpaca is opt-in and uses only the raw, requested tape with a delayed, inclusive cutoff and complete pages", async t => {
  const keys = { APCA_API_KEY_ID: settings.key, APCA_API_SECRET_KEY: settings.secret };
  assert.equal(alpacaSessionSettings(keys), undefined);
  assert.equal(alpacaSessionSettings({ US_SESSIONS_ALPACA: "realtime" }), undefined);
  assert.equal(alpacaSessionSettings({ ...keys, US_SESSIONS_ALPACA: "iex" }), undefined);
  assert.deepEqual(alpacaSessionSettings({ ...keys, US_SESSIONS_ALPACA: "delayed" }), settings);
  const calls = [];
  const fetcher = t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([new URL(url), init]);
    return Response.json(calls.length === 1 ? { ...envelope(night), next_page_token: "p+2" }
      : envelope(candle("2026-12-31T06:20:00Z"), candle("2026-12-31T06:25:00Z")));
  });
  const run = () => fetchAlpacaSessions("TSLA", signal, now, "boats", settings, "2026-12-30");
  const bars = await run();
  assert.equal(calls.length, 2);
  assert.deepEqual(bars.map(b => b.time), ["20:00", "01:20"]);
  assert.match(bars[0].source, /BOATS.*延迟/);
  const [[first, init], [second]] = calls;
  assert.equal(first.origin + first.pathname, "https://data.alpaca.markets/v2/stocks/bars");
  assert.deepEqual(Object.fromEntries(first.searchParams), { symbols: "TSLA", feed: "boats", timeframe: "5Min", adjustment: "raw",
    asof: "-", currency: "USD", sort: "asc", limit: "2500", start: "2026-12-30", end: "2026-12-31T06:24:59.999Z" });
  assert.equal(second.searchParams.get("page_token"), "p+2");
  assert.equal(init.headers["APCA-API-SECRET-KEY"], settings.secret);
  assert.equal(init.redirect, "manual");
  assert.equal(init.cache, "no-store");
  assert.doesNotMatch(first.href + JSON.stringify(bars), /test-(secret|key)/);
  fetcher.mock.mockImplementation(async () => Response.json({ ...envelope(night), next_page_token: "stuck" }));
  await assert.rejects(run(), /分页/);
  fetcher.mock.mockImplementation(async () => new Response(null, { status: 302 }));
  await assert.rejects(run());
});

test("a failed SIP feed leaves BOATS and regular sources independent, with no secrets echoed on errors", async t => {
  const read = createUSSessionLoader(async () => [], async () => [], 1000, {
    sina: async () => parseSinaSessions(jsonp(sina("2026-12-30 09:35:00")), "TSLA", now),
    alpaca: () => settings,
  });
  t.mock.method(globalThis, "fetch", async url => {
    if (url.searchParams.get("feed") === "sip") throw Error(settings.secret);
    return Response.json(envelope(night));
  });
  const data = await read("TSLA", signal, now);
  assert.deepEqual(data.bars.map(b => b.source), ["新浪美股", "Alpaca BOATS（延迟 15 分钟）"]);
  assert.match(data.issues.join(), /SIP.*不可用/);
  assert.doesNotMatch(JSON.stringify(data), /test-secret/);
});

test("Robinhood retries a transient day failure once with a separate verified 24_5 window, never on wrong identity", async t => {
  const response = (symbol, span) => Response.json({ symbol, span, interval: "5minute", bounds: "24_5",
    historicals: [{ begins_at: night.t, open_price: "10", high_price: "10", low_price: "10", close_price: "10",
      volume: 15, session: "overnight", interpolated: false }] });
  const queue = [new Response(null, { status: 503 }), response("TSLA", "week"), response("MSFT", "day"),
    new Response(null, { status: 403 }), new Response(null, { status: 429 })];
  const windows = [];
  t.mock.method(globalThis, "fetch", async url => {
    windows.push(new URL(url).searchParams.get("span"));
    return queue.shift();
  });
  const read = () => fetchRobinhoodWithRecovery("TSLA", signal, now);
  assert.match((await read())[0].source, /周窗口/);
  for (let i = 0; i < 3; i++) await assert.rejects(read());
  assert.deepEqual(windows, ["day", "week", "day", "day", "day"]);
});
