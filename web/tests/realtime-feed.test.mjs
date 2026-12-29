import test from "node:test";
import assert from "node:assert/strict";
import { createRealtimeFeed } from "../app/lib/realtimeFeed.ts";
import { fetchRealtimeSnapshot, fetchPortfolioMinuteFallback } from "../app/lib/realtimeMarket.ts";
import { applyPortfolioSnapshot, currentMinuteSignals } from "../app/features/portfolio/quoteSnapshot.ts";
import { buildSignalObservation } from "../app/lib/holdingSignalTimeline.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";
import { describePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";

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
  Object.assign(primary, { 1: "12", 2: "13", 3: "12", 4: 12, 5: 12, 8: 100, 9: 1200, 30: "2026-12-17", 31: "14:31:59" });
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
  Object.assign(primary, { 1: "12", 2: "13", 3: "12", 4: 12, 5: 12, 8: 100, 9: 1200, 30: "2026-12-17", 31: "15:00:00" });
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

test("failed, empty, regressed and incomplete minutes keep one same-session chart without new B/S observations", async () => {
  for (const [market, code, hour] of [["CN", "002156", "02"], ["CN", "002192", "02"], ["US", "MSOX", "15"]]) {
    const bars = Array.from({ length: 45 }, (_, i) => {
      const close = 10 + i / 100;
      const time = i < 29 ? "09:" + (31 + i) : "10:" + String(i - 29).padStart(2, "0");
      return { time, open: close - .01, close, high: close + .02, low: close - .02, volume: 1000, amount: close * 1000 };
    });
    const quote = (minute, overrides = {}) => ({
      ...first, code, market, time: "10:" + minute + ":00", fetchedAt: first.date + "T" + hour + ":" + minute + ":05.000Z",
      minuteSource: market === "US" ? usMinuteSources.sina : "新浪分钟 K", minuteCandles: bars.slice(0, 29 + minute),
      ...overrides,
    });
    const original = quote(10);
    let response = original;
    const feed = createRealtimeFeed(async () => ok(response));
    let view;
    feed.subscribe({ market, code }, (value) => { view = value; });
    let holding = {};
    const receive = async () => {
      const input = await feed.request({ market, code }, new AbortController().signal);
      holding = applyPortfolioSnapshot(holding, input, market);
    };
    const observation = () => buildSignalObservation(code, "1m", currentMinuteSignals(holding));
    await receive();
    const prior = holding.minuteSignals;
    assert.ok(prior.analysis.signalCount > 0);
    assert.ok(observation());
    for (const [issue, snapshot] of [
      ["error", quote(11, { minuteCandles: [], minuteStatus: "error" })],
      ["empty", quote(12, { minuteCandles: [], minuteStatus: "empty" })],
      ["regressed", quote(13, { minuteCandles: bars.slice(0, 38) })],
      ["regressed", quote(14, { minuteFetchedAt: first.date + "T" + hour + ":09:05.000Z" })],
      ["gap", quote(15, { minuteCandles: bars.filter(row => row.time !== "10:11") })],
      ["delayed", quote(16, { minuteCandles: bars.slice(0, 40) })],
    ]) {
      response = snapshot;
      await receive();
      assert.equal(view.minutesStale, true);
      assert.equal(view.minuteIssue, issue);
      assert.equal(view.minutes, original);
      assert.equal(view.quote.fetchedAt, snapshot.fetchedAt);
      assert.equal(view.quoteStale, false);
      assert.equal(holding.minuteSignals, prior);
      assert.equal(holding.minuteFetch.status, issue);
      assert.equal(observation(), undefined);
      const status = describePortfolioFeeds(holding, market, new Date(snapshot.fetchedAt));
      assert.match(status.minute.finality, /过期.*暂停分钟 B\/S/);
      assert.equal(status.minute.updatedAt, original.fetchedAt);
      assert.equal(holding.fetchedAt, snapshot.fetchedAt);
    }
    const cached = feed.read({ market, code });
    const paused = inspectMinuteSignals(cached.minutes, market, undefined, cached.minutesStale);
    assert.equal(paused.analysis.signalCount, 0);
    assert.equal(paused.candles.length, prior.count);
    response = quote(17);
    await receive();
    assert.equal(view.minutesStale, false);
    assert.equal(view.minutes, response);
    assert.equal(holding.minuteSignals.lastTime, "10:15");
    assert.equal(observation().observedAt, response.fetchedAt);
    response = quote(18, { date: "2026-12-18", fetchedAt: "2026-12-18T" + hour + ":18:05.000Z", minuteCandles: [], minuteStatus: "error" });
    await receive();
    assert.equal(view.minutes, null);
    assert.equal(holding.minuteSignals, undefined);
    assert.equal(observation(), undefined);
  }
});

test("empty or gapped CN primary can use a complete Eastmoney series independently of Tencent", async (t) => {
  const fields = Array(33).fill("");
  Object.assign(fields, { 1: "12", 2: "13", 3: "12", 4: 12, 5: 12, 8: 30000, 9: 360000, 30: first.date, 31: "14:32:01" });
  let primary = [];
  const hosts = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const host = new URL(input).hostname;
    hosts.push(host);
    if (host === "hq.sinajs.cn") return new Response('var hq_str_sz002192="' + fields.join(",") + '";');
    if (host === "quotes.sina.cn") return Response.json(primary);
    if (host.includes("eastmoney")) return Response.json({ data: { klines: ["14:30", "14:31", "14:32"].map(time =>
      first.date + " " + time + ",12,12,12,12,100,120000") } });
    return new Response("", { status: 503 });
  });
  for (const times of [[], ["14:30", "14:32"]]) {
    primary = times.map(time => ({ day: first.date + " " + time + ":00", open: 12, close: 12, high: 12, low: 12, volume: 200, amount: 2400 }));
    const response = await fetchRealtimeSnapshot("002192");
    assert.match(response.source, /新浪/);
    assert.equal(response.minuteSource, "东方财富分钟 K");
    assert.deepEqual(response.minuteCandles.map(row => row.volume), [10000, 10000, 10000]);
  }
  assert.equal(hosts.includes("qt.gtimg.cn"), false);
});

test("intraday partial responses remain visible until complete, then never displace a healthy opening history", async () => {
  const bars = (times) => times.map(time => ({ ...first.minuteCandles[0], time }));
  const queue = [
    ["09:31", "09:33"], ["09:31", "09:33", "09:34"], ["09:31", "09:32", "09:33", "09:34"],
    ["09:33", "09:34", "09:35"], ["14:00", "14:01"],
  ].map((times, index) => ({
    ...first, time: times.at(-1) + ":0" + index, minuteCandles: bars(times),
    fetchedAt: first.date + ["T01:34:00Z", "T01:34:01Z", "T01:34:02Z", "T01:35:03Z", "T06:01:04Z"][index],
  }));
  const feed = createRealtimeFeed(async () => ok(queue.shift()));
  let view;
  feed.subscribe(stock, (value) => { view = value; });
  let prior = {};
  for (const [lastTime, status] of [["09:33", "gap"], ["09:34", "gap"], ["09:34", "ready"], ["09:34", "gap"], ["09:34", "gap"]]) {
    prior = applyPortfolioSnapshot(prior, await request(feed), "CN");
    assert.equal(view.minutes.minuteCandles.at(-1).time, lastTime);
    assert.equal(prior.minuteSignals.lastTime, lastTime);
    assert.equal(prior.minuteFetch.status, status);
    assert.equal(view.minutesStale, status !== "ready");
    assert.equal(Boolean(currentMinuteSignals(prior)), status === "ready");
    assert.equal(prior.minuteSignals.candles[0].time, "09:31");
  }
});

test("US minute source errors and empty sessions are distinct from a clean quote or planned non-coverage", async () => {
  const us = { market: "US", code: "MSOX" };
  for (const [minuteStatus, state] of [["error", "failed"], ["empty", "unavailable"]]) {
    const data = { ...first, ...us, time: "10:00:00", fetchedAt: first.date + "T15:00:15Z",
      minuteCandles: [], minuteStatus, minuteSource: usMinuteSources.unavailable };
    const feed = createRealtimeFeed(async () => ok(data));
    let view;
    feed.subscribe(us, (value) => { view = value; });
    const incoming = await feed.request(us, new AbortController().signal);
    const holding = applyPortfolioSnapshot({}, incoming, "US");
    assert.equal(view.minutesStale, true);
    assert.equal(view.minutes, null);
    assert.equal(view.minuteIssue, minuteStatus);
    assert.equal(view.quoteStale, false);
    assert.equal(currentMinuteSignals(holding), undefined);
    const status = describePortfolioFeeds(holding, "US", new Date(data.fetchedAt));
    assert.equal(status.minute.state, state);
    assert.match(status.minute.finality, /暂停分钟 B\/S/);
  }
});

test("单只股票连续两次 502 仅重试该代码，第三次返回有效行情", async () => {
  let calls = 0;
  const feed = createRealtimeFeed(async (_, options) => {
    assert.equal(JSON.parse(options.body).code, stock.code);
    return ++calls < 3 ? new Response("网关故障", { status: 502 }) : ok(first);
  });
  assert.equal(await request(feed), first);
  assert.equal(calls, 3);
});
