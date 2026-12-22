import test from "node:test";
import assert from "node:assert/strict";
import { createRealtimeFeed } from "../app/lib/realtimeFeed.ts";
import { fetchRealtimeSnapshot, fetchPortfolioMinuteFallback } from "../app/lib/realtimeMarket.ts";
import { applyPortfolioSnapshot } from "../app/features/portfolio/quoteSnapshot.ts";

const stock = { market: "CN", code: "600410" };
const first = {
  code: stock.code, date: "2026-12-17", time: "14:32:05", fetchedAt: "2026-12-17T06:32:06.000Z",
  price: 12, previousClose: 13, open: 13, high: 13, low: 11, change: -1, changePct: -7.6923,
  volume: 9000, amount: 108000, bids: [], asks: [], source: "报价",
  minuteCandles: [{ time: "14:32", open: 12, high: 12, low: 12, close: 12, volume: 80, amount: 960 }],
  minuteStatus: "ready", minuteSource: "分钟 K",
};
const ok = (value) => ({ ok: true, json: async () => value });
const request = (feed) => feed.request(stock, new AbortController().signal);

test("portfolio and detail share CN fallback requests and leaving one reader does not cancel another", async () => {
  let release;
  let network;
  let starts = 0;
  const feed = createRealtimeFeed((url, options) => {
    starts++;
    network = options.signal;
    assert.equal(url, "/api/realtime-market");
    assert.deepEqual(JSON.parse(options.body), { code: stock.code, includeMinuteFallback: true });
    return new Promise((resolve) => { release = resolve; });
  });
  const views = [];
  const stop = feed.subscribe(stock, (view) => views.push(view));
  const detail = new AbortController();
  const leaving = feed.request(stock, detail.signal);
  const holding = request(feed);
  assert.equal(starts, 1);
  detail.abort();
  await assert.rejects(leaving, { name: "AbortError" });
  assert.equal(network.aborted, false);
  release(ok(first));
  assert.equal(await holding, first);
  assert.equal(views.length, 1);
  assert.equal(views[0].quoteStale, false);
  assert.equal(feed.read(stock).quoteStale, true, "reading the cache must not synthesize a new observation");
  assert.equal(feed.read({ ...stock, market: "US" }), undefined);
  stop();
});

test("independent quote and minute degradation retains original timestamps and recovers; stale times cannot roll back", async () => {
  const quoteOnly = { ...first, time: "14:34:00", price: 11.75, minuteStatus: "error",
    minuteCandles: [], fetchedAt: "2026-12-17T06:34:01.000Z" };
  const minuteOnly = { code: stock.code, date: first.date, fetchedAt: "2026-12-17T06:35:01.000Z",
    minuteCandles: [{ ...first.minuteCandles[0], time: "14:35" }], minuteSource: "分钟 K", minuteStatus: "ready", quoteUnavailable: true };
  const recovered = { ...first, time: "14:35:20", fetchedAt: "2026-12-17T06:35:21.000Z", minuteCandles: minuteOnly.minuteCandles };
  const queue = [first, quoteOnly, minuteOnly, null, first, recovered, { ...quoteOnly, date: "2026-12-18", fetchedAt: "2026-12-18T06:34:01.000Z" }];
  const feed = createRealtimeFeed(async () => {
    const value = queue.shift();
    if (!value) throw new Error("断线");
    return ok(value);
  });
  let latest;
  feed.subscribe(stock, (view) => { latest = view; });
  await request(feed);
  await request(feed);
  assert.equal(latest.quote.price, quoteOnly.price);
  assert.equal(latest.minutes.fetchedAt, first.fetchedAt);
  assert.equal(latest.minutesStale, true);
  await request(feed);
  assert.equal(latest.quoteStale, true);
  assert.equal(latest.quote.fetchedAt, quoteOnly.fetchedAt);
  assert.equal(latest.minutesStale, false);
  assert.equal(latest.minutes, minuteOnly);
  await assert.rejects(request(feed), /断线/);
  assert.equal(latest.quoteStale, true);
  assert.equal(latest.minutesStale, true);
  assert.equal(latest.minutes.fetchedAt, minuteOnly.fetchedAt);
  await assert.rejects(request(feed), /时点倒退/);
  assert.equal(latest.quote, quoteOnly);
  await request(feed);
  assert.equal(latest.quote, recovered);
  assert.equal(latest.quoteStale, false);
  assert.equal(latest.minutesStale, false);
  await request(feed);
  assert.equal(latest.minutes, null, "never mix prior-day minute bars with today's quote");
});

test("timeout covers a hung response body; ignored cancellations and malformed responses cannot pollute the cache", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let finishBody;
  let count = 0;
  const feed = createRealtimeFeed(async () => {
    count++;
    if (count === 1) return { ok: true, json: () => new Promise((resolve) => { finishBody = resolve; }) };
    return ok(count === 2 ? first : { ...first, price: null });
  }, 100);
  const hung = request(feed);
  await new Promise((resolve) => setImmediate(resolve));
  context.mock.timers.tick(100);
  await assert.rejects(hung, { name: "TimeoutError" });
  assert.equal(feed.read(stock).quote, null);
  await request(feed);
  finishBody({ ...first, price: 100 });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(request(feed), /字段缺失/);
  assert.equal(feed.read(stock).quote, first);
});

test("a new day's minute-only response never inherits yesterday's quote or order book", async () => {
  const today = { code: stock.code, date: "2026-12-18", fetchedAt: "2026-12-18T01:31:05.000Z",
    minuteCandles: [{ ...first.minuteCandles[0], time: "09:31" }], minuteSource: "分钟 K", minuteStatus: "ready", quoteUnavailable: true };
  const queue = [first, today, first];
  const feed = createRealtimeFeed(async () => ok(queue.shift()));
  let latest;
  feed.subscribe(stock, (view) => { latest = view; });
  await request(feed);
  await request(feed);
  assert.equal(latest.quote, null);
  assert.equal(latest.quoteStale, true);
  assert.equal(latest.minutes, today);
  assert.equal(latest.minutesStale, false);
  await assert.rejects(request(feed), /时点倒退/);
  assert.equal(latest.quote, null);
  assert.equal(latest.minutes, today);
});

test("a fallback minute cannot retroactively confirm at the earlier primary quote time", async (context) => {
  const then = new Date("2026-12-17T06:31:59.000Z");
  context.mock.timers.enable({ apis: ["Date"], now: then });
  const primary = Array(33).fill("");
  Object.assign(primary, { 1: "12", 2: "13", 3: "12", 30: "2026-12-17", 31: "14:31:59" });
  const secondary = Array(40).fill("");
  Object.assign(secondary, { 3: "12", 4: "13", 30: "20261217143200" });
  context.mock.method(globalThis, "fetch", async (input) => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") return new Response(`var hq_str_sh600410="${primary.join(",")}";`);
    if (host === "qt.gtimg.cn") return new Response(`v_sh600410="${secondary.join("~")}";`);
    if (host.includes("eastmoney")) {
      context.mock.timers.tick(4000);
      return Response.json({ data: { klines: ["14:31", "14:32", "14:33"].map((time) =>
        `2026-12-17 ${time},12,12,12,12,100,120000`) } });
    }
    return new Response("", { status: 502 });
  });
  const snapshot = await fetchRealtimeSnapshot(stock.code);
  assert.equal(snapshot.fetchedAt, then.toISOString());
  assert.equal(snapshot.minuteFetchedAt, "2026-12-17T06:32:03.000Z");
  const portfolio = applyPortfolioSnapshot({ minuteFetch: { updatedAt: "2026-12-17T06:32:01.000Z" } }, snapshot, "CN");
  assert.equal(portfolio.fetchedAt, then.toISOString());
  assert.equal(portfolio.minuteFetch.updatedAt, snapshot.minuteFetchedAt);
  assert.equal(portfolio.minuteSignals.observedAt, snapshot.minuteFetchedAt);
  assert.equal(portfolio.minuteSignals.evaluatedBars.at(-1).provisional, true);
  const minutes = await fetchPortfolioMinuteFallback(stock.code);
  assert.equal(minutes.fetchedAt, "2026-12-17T06:32:07.000Z", "minute-only fallback is stamped after reading the response");
});

test("a quote arriving after close must not also shift the earlier 15:00 minute sample past the close", async (context) => {
  const then = new Date("2026-12-17T06:59:59.000Z");
  context.mock.timers.enable({ apis: ["Date"], now: then });
  const primary = Array(33).fill("");
  Object.assign(primary, { 1: "12", 2: "13", 3: "12", 30: "2026-12-17", 31: "15:00:00" });
  context.mock.method(globalThis, "fetch", async (input) => {
    if (new URL(input).hostname === "hq.sinajs.cn") {
      await new Promise((resolve) => setImmediate(resolve));
      context.mock.timers.tick(4000);
      return new Response(`var hq_str_sh600410="${primary.join(",")}";`);
    }
    return Response.json([{ day: "2026-12-17 15:00:00", open: 12, high: 12, low: 12, close: 12, volume: 50, amount: 600 }]);
  });
  const snapshot = await fetchRealtimeSnapshot(stock.code);
  assert.equal(snapshot.minuteFetchedAt, then.toISOString());
  assert.equal(snapshot.fetchedAt, "2026-12-17T07:00:03.000Z");
  const portfolio = applyPortfolioSnapshot({}, snapshot, "CN");
  assert.equal(portfolio.minuteSignals.observedAt, snapshot.fetchedAt);
  assert.equal(portfolio.minuteSignals.closed, false);
});

test("an impossible future bar cannot prevent the shared cache accepting the next real minute", async () => {
  const future = { ...first.minuteCandles[0], time: "14:51" };
  const next = { ...first.minuteCandles[0], time: "14:33" };
  const queue = [
    { ...first, minuteCandles: [...first.minuteCandles, future] },
    { ...first, fetchedAt: "2026-12-17T06:33:01.000Z", minuteCandles: [...first.minuteCandles, next] },
  ];
  const feed = createRealtimeFeed(async () => ok(queue.shift()));
  let latest;
  feed.subscribe(stock, (view) => { latest = view; });
  assert.deepEqual((await request(feed)).minuteCandles, first.minuteCandles);
  await request(feed);
  assert.equal(latest.minutesStale, false);
  assert.equal(latest.minutes.minuteCandles.at(-1).time, "14:33");
});
