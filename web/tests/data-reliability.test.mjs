import assert from "node:assert/strict";
import test from "node:test";
import { marketNumber } from "../app/lib/cnMarketValidation.ts";
import { parseQuoteResponse, parseMinuteKlineResponse, parseEastmoneyMinuteResponse } from "../app/lib/realtimeMarket.ts";
import { parseUSQuoteResponse } from "../app/lib/usStockRealtime.ts";
import { sharedQuote } from "../app/lib/marketSnapshotCache.ts";
import { parseCNListResponse, parseUSListResponse } from "../app/lib/screenerData.ts";
import { createRealtimeFeed } from "../app/lib/realtimeFeed.ts";
import { createPortfolioRealtimePoller } from "../app/lib/portfolioRealtimePoller.ts";
import { parseGlobalIndexResponse, GLOBAL_INDEXES } from "../app/lib/globalIndexes.ts";
import { GET as globalFeed } from "../app/api/global-indexes/route.ts";
import { createAccountStorageClient } from "../app/lib/accountStorage.ts";
import { formatPublication, parseSinaNewsList } from "../app/lib/stockNewsFallback.ts";

const day = "2026-12-28";
const now = Date.parse(day + "T06:20:10Z");
const tick = () => new Promise(resolve => setImmediate(resolve));
const stock = { market: "CN", code: "600000" };
const quote = {
  ...stock, date: day, time: "14:20:10", price: 15, previousClose: 14, change: 1, changePct: 7.14,
  open: 14, low: 14, high: 16, volume: 100, amount: 1500, bids: [], asks: [],
  fetchedAt: new Date(now).toISOString(), minuteCandles: [], minuteStatus: "empty",
};

test("a later fetch cannot put an older trade into the shared quote cache", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const request = new Request("https://local.test", { headers: { "X-TrendSight-Snapshot": "shared" } });
  let calls = 0;
  const read = (time, price) => sharedQuote("CN", stock.code, request, async () => {
    calls++;
    return { ...quote, time, price, fetchedAt: new Date().toISOString() };
  });
  await read("14:20:10", 15);
  t.mock.timers.tick(11_000);
  await read("14:19:05", 14);
  t.mock.timers.tick(1_000);
  assert.equal((await read("14:20:21", 16)).price, 16);
  assert.equal((await read("14:20:22", 15)).price, 16);
  assert.equal(calls, 3);
});

test("an earlier matched tick cannot clear a later disputed price, except a rechecked CN close", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const request = new Request("https://local.test", { headers: { "X-TrendSight-Snapshot": "shared" } });
  const read = (code, time, status, price) => {
    t.mock.timers.tick(100);
    return sharedQuote("CN", code, request, async () => ({
      ...quote, code, time, crossCheck: { status }, price, fetchedAt: new Date().toISOString(),
    }));
  };
  await read("600011", "14:20:00", "conflict", 15);
  await read("600011", "14:19:00", "matched", 14);
  assert.equal((await read("600011", "14:20:00", "matched", 16)).price, 16);
  assert.equal((await read("600011", "14:20:01", "matched", 15)).price, 16);
  await read("600013", "14:20:00", "conflict", 15);
  await read("600013", "14:18:00", "conflict", 15);
  await read("600013", "14:19:00", "matched", 14);
  assert.equal((await read("600013", "14:20:01", "matched", 16)).price, 16);
  t.mock.timers.tick(2 * 3600_000);
  await read("600012", "15:31:00", "conflict", 15);
  await read("600012", "15:00:00", "matched", 14);
  assert.equal((await read("600012", "15:00:00", "unavailable", 15)).price, 14);
});

test("yearless US clocks cannot turn future ticks into last year's prices", () => {
  const read = (stamp, instant) => {
    const fields = Array(31).fill("");
    Object.assign(fields, { 1: "12", 10: "120", 25: stamp, 26: "11" });
    return parseUSQuoteResponse('var hq_str_gb_aapl="' + fields.join(",") + '";', "AAPL", new Date(instant));
  };
  for (const stamp of ["Dec 28 10:01AM EST", "Dec 29 10:00AM EST", "Dec 28 10:00AM EDT"]) {
    assert.equal(read(stamp, "2026-12-28T15:00:00Z").date, "");
  }
  assert.equal(read("Dec 31 04:00PM EST", "2027-01-04T12:00:00Z").date, "2026-12-31");
  assert.equal(read("Jul 14 10:00AM EDT", "2026-07-14T14:00:00Z").time, "10:00:00");
});

test("market values use decimal scalars, including signed and exponential notation", () => {
  for (const value of ["0xf", "0b10", "0o11", true, [1], "", "Infinity", "1e999", "1e-999"]) assert.equal(marketNumber(value), null);
  assert.deepEqual(["0", " 0.25 ", "-.01", "+1.2e+3", 1e-6].map(marketNumber), [0, .25, -.01, 1200, 1e-6]);
});

test("CN prices need a real share count, and minute OHLC cannot use JS coercion", t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const read = (volume, amount) => {
    const fields = Array(32).fill("");
    Object.assign(fields, { 1: 10, 2: 9, 3: 11, 4: 12, 5: 9, 8: volume, 9: amount, 30: day, 31: "10:00:00" });
    return parseQuoteResponse('var hq_str_sh600000="' + fields.join(",") + '";');
  };
  for (const v of ["", "n/a", "-1", "1.2", "9007199254740992", "0"]) assert.throws(() => read(v, 100));
  assert.equal(read("0", "0").volume, 0);
  assert.equal(read("10", "101").amount, 101);
  const bar = { day: day + " 10:01:00", open: 1, low: 1, close: 2, high: 2, volume: 1, amount: 2 };
  for (const bad of [{ open: true }, { low: [1] }, { close: "0x02" }, { day: [bar.day] }, { day: "2026-02-30 10:01:00" }]) {
    assert.equal(parseMinuteKlineResponse(JSON.stringify([bar, { ...bar, ...bad }])).length, 1);
  }
  assert.deepEqual(parseEastmoneyMinuteResponse(JSON.stringify({ data: { klines: [day + " 10:00,1,1,1,1,900719925474099,1"] } })), []);
});

test("screening excludes inconsistent ranges, fractional shares and nondecimal price inputs", () => {
  const us = { symbol: "ABC", price: 15, volume: 100, chg: 2 };
  const bad = [{ high: 10 }, { low: 18 }, { open: 16, high: 15 }, { price: "0x0f" }, { volume: 1.2 }];
  const rows = [us, ...bad.map(fields => ({ ...us, ...fields }))];
  const result = parseUSListResponse("x(" + JSON.stringify({ count: rows.length, data: rows }) + ")");
  assert.equal(result.invalidCount, bad.length);
  assert.equal(result.quotes.length, 1);
  assert.equal(result.quotes[0].high, null);
  const cn = { code: "600000", symbol: "sh600000", trade: 15, settlement: 14, high: 15, low: 13, open: 14,
    changepercent: 7.14, amount: 1500, volume: 100, turnoverratio: 2 };
  assert.equal(parseCNListResponse(JSON.stringify([cn, { ...cn, volume: 1.2 }, { ...cn, trade: "0x0f" }])).length, 1);
});

test("quote throttling stops automatic retries without suppressing another stock", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const status of [429, 503]) {
    let calls = 0;
    const feed = createRealtimeFeed(async (_, init) => {
      calls++;
      const { code } = JSON.parse(init.body);
      return code === stock.code && calls === 1
        ? new Response("", { status, headers: { "Retry-After": "30" } }) : Response.json({ ...quote, code });
    });
    const read = (s = stock) => feed.request(s, new AbortController().signal);
    await assert.rejects(read(), new RegExp(String(status)));
    await assert.rejects(read(), new RegExp(String(status)));
    assert.equal(calls, 1);
    assert.equal((await read({ ...stock, code: "600001" })).code, "600001");
    t.mock.timers.tick(30_000);
    assert.equal((await read()).price, 15);
    assert.equal(calls, 3);
  }
});

test("leaving during a cached 429 cannot accidentally lift the server's cooldown", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  let calls = 0;
  const until = new Date(now + 30_000).toUTCString();
  const feed = createRealtimeFeed(async () => ++calls === 1
    ? new Response("", { status: 429, headers: { "Retry-After": until } }) : Response.json(quote));
  const read = (c = new AbortController()) => feed.request(stock, c.signal);
  await assert.rejects(read(), /429/);
  const leaving = new AbortController();
  const pending = read(leaving);
  leaving.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(read(), /429/);
  assert.equal(calls, 1);
  t.mock.timers.tick(30_000);
  assert.equal((await read()).price, 15);
});

test("portfolio refresh caps all overlapping ticks together, refills slots, and drains on abort", async () => {
  const queue = [];
  const seen = [];
  const poller = createPortfolioRealtimePoller({ fetchImpl: async (_, init) => {
    const promise = Promise.withResolvers();
    queue.push({ ...promise, signal: init.signal, code: JSON.parse(init.body).code });
    return promise.promise;
  } });
  const stocks = Array.from({ length: 250 }, (_, i) => ({ code: String(600000 + i) }));
  const handlers = { onQuote: s => seen.push(s.code), onError: s => seen.push("error:" + s.code) };
  const first = poller.refresh(stocks.slice(0, 200), handlers);
  const second = poller.refresh(stocks, handlers);
  try {
    assert.equal(queue.length, 8);
    queue[1].resolve(Response.json({ ...quote, code: queue[1].code }));
    await tick();
    assert.equal(queue.length, 9);
    assert.equal(queue[8].code, stocks[8].code);
    assert.deepEqual(seen, [stocks[1].code]);
  } finally {
    poller.abort();
    await Promise.all([first, second]);
  }
  assert.ok(queue.every((item, i) => i === 1 || item.signal.aborted));
  assert.equal(queue.length, 9);
  const next = poller.refresh(stocks.slice(0, 1), handlers);
  queue.at(-1).resolve(Response.json(quote));
  await next;
  assert.deepEqual(seen, [stocks[1].code, stock.code]);
});

test("portfolio global pulse skips optional histories and still carries current VIX", async t => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async input => {
    seen.push(new URL(input).hostname);
    if (seen.at(-1) !== "hq.sinajs.cn") return new Response("", { status: 502 });
    return new Response(GLOBAL_INDEXES.map(({ symbol }) => 'var hq_str_' + symbol + '="index,101,1,1";').join("\n")
      + '\nvar hq_str_b_VIX="VIX,19.25,0,0";');
  });
  const response = await globalFeed(new Request("https://example.test/api/global-indexes", {
    headers: { "X-TrendSight-Snapshot": "quotes" },
  }));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.fearGauges.find(g => g.id === "us-vix").value, 19.25);
  assert.deepEqual(seen, ["hq.sinajs.cn"]);
  assert.deepEqual(data.shanghaiHistory, []);
  assert.equal(data.historyIssues, undefined);
});

test("inconsistent change and percentage cannot enter index breadth", () => {
  const parse = (move, pct) => parseGlobalIndexResponse('var hq_str_s_sh000001="index,4000,' + move + ',' + pct + '";');
  assert.equal(parse(0, 75).length, 0);
  assert.equal(parse(100, 0).length, 0);
  assert.equal(parse(-.01, 0).length, 1);
  assert.equal(parse(0, 0).length, 1);
});

test("failed account hydration cannot turn unknown data into writes at revision zero", async () => {
  let writes = 0;
  const client = createAccountStorageClient(async (_, init) => {
    if (init.method === "PUT") writes++;
    return Response.json({ error: "unavailable" }, { status: 503 });
  });
  await assert.rejects(client.hydrate("demo"));
  assert.throws(() => client.storage.setItem("ticklens.holdings.v1", "[]"), /加载|同步/);
  assert.equal(client.getStatus().pending, 0);
  assert.equal(writes, 0);
});

test("news time parsing does not coerce hexadecimal seconds, and preserves local milliseconds", () => {
  const news = parseSinaNewsList({ data: { list: [{ title: "sample", url: "https://example.test", ctime: "0x10000000" }] } });
  assert.equal(news[0].publishedAt, null);
  assert.equal(formatPublication(now + 7, "Asia/Shanghai"), day + " 14:20:10.007");
  assert.equal(formatPublication(now + 7, "America/New_York"), day + " 01:20:10.007");
});

test("a pool of eight eventually publishes every unique symbol in a 250-stock round", async () => {
  let active = 0, peak = 0;
  const stocks = Array.from({ length: 250 }, (_, i) => ({ code: String(600000 + i) }));
  const received = [];
  const poller = createPortfolioRealtimePoller({ fetchImpl: async (_, init) => {
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    return Response.json({ ...quote, code: JSON.parse(init.body).code });
  } });
  await poller.refresh([...stocks, ...stocks], { onQuote: s => received.push(s.code), onError: () => received.push(null) });
  assert.equal(peak, 8);
  assert.deepEqual(received.sort(), stocks.map(s => s.code));
});

test("an explicit zero-trade minute cannot also become a traded signal bar", async () => {
  const bar = { time: "14:19", open: 15, low: 15, high: 15, close: 15, volume: 100, amount: 1500 };
  const feed = createRealtimeFeed(async () => Response.json({
    ...quote, minuteStatus: "ready", minuteCandles: [bar], noTradeMinutes: [bar.time],
  }));
  const snapshot = await feed.request(stock, new AbortController().signal);
  assert.equal(snapshot.price, quote.price);
  assert.equal(snapshot.minuteStatus, "error");
  assert.deepEqual(snapshot.minuteCandles, []);
});

test("switching accounts aborts an unresponsive read without waiting for its deadline", async () => {
  let stale;
  const client = createAccountStorageClient(async (url, init) => {
    if (url.includes("alice")) {
      stale = init.signal;
      return new Promise(() => {});
    }
    return Response.json({ userId: "bob", entries: [] });
  });
  const old = client.hydrate("alice");
  await client.hydrate("bob");
  assert.equal(stale.aborted, true);
  await old;
  assert.equal(client.getStatus().userId, "bob");
  assert.equal(client.getStatus().phase, "ready");
});

test("unusable index coverage stops slow optional histories immediately", async t => {
  const signals = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (new URL(input).hostname === "hq.sinajs.cn") return new Response("");
    signals.push(init.signal);
    return new Promise(() => {});
  });
  const response = await globalFeed(new Request("https://example.test/api/global-indexes"));
  assert.equal(response.status, 502);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
});
