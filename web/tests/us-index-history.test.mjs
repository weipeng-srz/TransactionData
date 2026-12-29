import assert from "node:assert/strict";
import test from "node:test";
import { GET } from "../app/api/global-indexes/route.ts";
import { equitySessionClose, previousEquitySessions } from "../app/lib/equitySessions.ts";

const route = "https://example.test/api/global-indexes";
const request = (id, signal) => GET(new Request(route + "?history=" + id, { signal }));
const symbols = { sp500: "us.INX", nasdaq: "us.IXIC", dow: "us.DJI" };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(symbol, last, count = 64) {
  const dates = [...previousEquitySessions("US", last, count - 1).reverse(), last];
  const day = dates.map(date => [date, "101.000", "102.500", "103.000", "100.000", "123456.000"]);
  const quote = Object.assign(Array(36).fill(""), {
    2: symbol.slice(2), 3: "102.50", 4: "102.50", 5: "101.00", 30: last + " " + equitySessionClose("US", last),
    33: "103.00", 34: "100.00", 35: "USD",
  });
  return { code: 0, data: { [symbol]: { qt: { [symbol]: quote }, day } } };
}

async function result(response, status = 200, message = "") {
  assert.equal(response.status, status, message);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const data = await response.json();
  if (status !== 200) {
    assert.deepEqual(Object.keys(data), ["error"]);
    assert.ok(data.error && !data.error.includes("upstream-secret"));
  }
  return data;
}

test("only explicit, unique cash-index history IDs are accepted, never ETFs, futures or arbitrary symbols", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected"); });
  for (const invalid of ["", "SPY", "QQQ", "DIA", "ES", "nasdaq100", "us.INX", "constructor", "__proto__", "sp500&history=sp500", "dow&history=nasdaq"]) {
    await result(await request(invalid), 400, invalid);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("Tencent cash ID mapping, OHLC order and short per-index cache retain the original collection time", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T11:00:00Z") });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const uri = new URL(input);
    const [symbol] = uri.searchParams.get("param").split(",");
    calls.push({ url: uri.href, cache: init.cache, redirect: init.redirect });
    return Response.json(fixture(symbol, "2026-12-28", 260));
  });
  for (const [id, symbol] of Object.entries(symbols)) {
    const response = await request(id);
    assert.equal(response.headers.get("X-TickLens-Source"), "tencent-us-index-history");
    const data = await result(response);
    assert.deepEqual(calls.at(-1), {
      url: "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=" + symbol + ",day,,,260",
      cache: "no-store", redirect: "manual",
    });
    assert.equal(data.id, id);
    assert.equal(data.source, "腾讯财经 · 美股指数日线（美东，点）");
    assert.equal(data.candles.length, 260);
    assert.deepEqual(data.candles.at(-1), { date: "2026-12-28", open: 101, close: 102.5, high: 103, low: 100 });
    assert.equal(data.fetchedAt, new Date().toISOString());
    t.mock.timers.tick(60_000);
    assert.deepEqual(await result(await request(id)), data);
  }
  assert.equal(calls.length, 3);
  t.mock.timers.tick(120_000);
  t.mock.method(globalThis, "fetch", async () => new Response("upstream-secret", { status: 503 }));
  await result(await request("sp500"), 502);
});

test("US early-close rollover invalidates the minute-old cache and Christmas keeps the completed session", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T12:59:58-05:00") });
  const payload = fixture("us.DJI", "2026-12-24");
  const ticker = payload.data["us.DJI"].qt["us.DJI"];
  ticker[30] = "2026-12-24 12:59:55";
  ticker[3] = "102.40";
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  const before = await result(await request("dow"));
  assert.equal(before.candles.at(-1).date, "2026-12-23");
  assert.equal(before.candles.length, 63);
  t.mock.timers.tick(4_000);
  await result(await request("dow"), 502);
  ticker[30] = "2026-12-24 13:00:01";
  ticker[3] = "102.50";
  assert.equal((await result(await request("dow"))).candles.at(-1).date, "2026-12-24");
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(86_400_000);
    assert.equal((await result(await request("dow"))).candles.at(-1).date, "2026-12-24");
  }
  assert.equal(fetch.mock.callCount(), 6);
});

test("summer time and observed holiday respect the prior session, even if the response crosses the close", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-07-06T19:59:59Z") });
  const payload = fixture("us.IXIC", "2026-07-06");
  const ticker = payload.data["us.IXIC"].qt["us.IXIC"];
  ticker[30] = "2026-07-06 15:59:55";
  ticker[4] = "99";
  let rollover = false;
  t.mock.method(globalThis, "fetch", async () => {
    if (rollover) t.mock.timers.tick(2_000);
    return Response.json(payload);
  });
  await result(await request("nasdaq"), 502);
  ticker[4] = "102.50";
  rollover = true;
  await result(await request("nasdaq"), 502);
  ticker[30] = "2026-07-06 16:00:00";
  const data = await result(await request("nasdaq"));
  assert.deepEqual(data.candles.slice(-2).map(row => row.date), ["2026-07-02", "2026-07-06"]);
});

test("rejects crossed symbols, missing close evidence, gaps and malformed OHLC without caching partial output", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-20T17:00:00-04:00") });
  let payload;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  const mutations = {
    upstream: () => { payload.code = 1; },
    absent: () => { payload.data = null; },
    ticker: (_, q) => { q[2] = "DX.N"; },
    currency: (_, q) => { q[35] = "CNY"; },
    stamp: (_, q) => { q[30] = "2026-10-20 16:70:00"; },
    future: (_, q) => { q[30] = "2026-10-20 17:01:00"; },
    unconfirmed: (_, q) => { q[30] = "2026-10-20 15:59:59"; },
    mismatch: (_, q) => { q[33] = "105"; },
    yesterday: rows => { rows.pop(); },
    short: rows => { rows.splice(0, 50); },
    gap: rows => { rows.splice(22, 1); },
    duplicate: rows => { rows[2] = rows[1]; },
    inverted: rows => { rows.reverse(); },
    invalid: rows => { rows[0][0] = "2026-02-30"; },
    holiday: rows => { rows[0][0] = "2026-07-03"; },
    malformed: rows => { rows[1] = null; },
    empty: rows => { rows[0][2] = null; },
    exponent: rows => { rows[0][1] = "1e2"; },
    zero: rows => { rows[0][4] = "0"; },
    low: rows => { rows[1][4] = "102"; },
    high: rows => { rows[3][3] = "102"; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    payload = fixture("us.INX", "2026-10-20");
    const series = payload.data["us.INX"];
    mutate(series.day, series.qt["us.INX"]);
    await result(await request("sp500"), 502, name);
  }
  payload = fixture("us.INX", "2026-10-20");
  await result(await request("sp500"));
});

test("bounded body, deadline, parent cancellation and unknown calendar never publish stale data", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-11-20T22:00:00Z") });
  let provider;
  const fetch = t.mock.method(globalThis, "fetch", (url, init) => provider(init.signal));
  const controlled = new AbortController();
  controlled.abort();
  await result(await request("dow", controlled.signal), 502);
  assert.equal(fetch.mock.callCount(), 0);
  provider = async () => new Response(" ".repeat(65536) + JSON.stringify(fixture("us.DJI", "2026-11-20")));
  await result(await request("dow"), 502);
  provider = async () => new Response("upstream-secret");
  await result(await request("dow"), 502);
  let upstream;
  for (const stalled of [() => new Promise(() => {}), () => new Response(new ReadableStream())]) {
    provider = async signal => { upstream = signal; return stalled(); };
    const pending = request("dow");
    await flush();
    t.mock.timers.tick(4_001);
    await result(await pending, 504);
    assert.equal(upstream.aborted, true);
  }
  const calls = fetch.mock.callCount();
  t.mock.timers.setTime(Date.parse("2035-12-28T22:00:00Z"));
  await result(await request("dow"), 502);
  assert.equal(fetch.mock.callCount(), calls);
});
