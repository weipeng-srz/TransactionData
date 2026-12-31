import test from "node:test";
import assert from "node:assert/strict";
import { GET } from "../app/api/screener/route.ts";
import { readScanStream } from "../app/lib/screenerScan.ts";
import { closeCandidate, mainBoard, mergeRound, scoreQueue } from "../app/lib/scanRanking.ts";
import { publicSnapshot } from "../app/features/screener/scanRecovery.ts";
import { checkCandidate } from "../app/lib/candidateQuote.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { recordTrade, attributeDay } from "../app/lib/holdingTrades.ts";
import { parseHoldings, normalizeHolding } from "../app/lib/holdings.ts";
import { sessionHoldingProfit, buildSessionProfits } from "../app/lib/quoteEvidence.ts";
import { calculatePortfolioTotals } from "../app/lib/watchlist.ts";
import { recordPortfolioEarnings, parseEarningsHistory } from "../app/lib/portfolioEarnings.ts";
import { nextMonitor, monitorState, readMonitors, monitorKey } from "../app/lib/priceMonitor.ts";
import { isAccountDataKey } from "../app/lib/accountData.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";

const date = "2026-12-24";
const now = new Date(date + "T06:56:05Z");
const quote = { code: "600895", price: 29.44, previousClose: 29.17, change: .27, status: "ready", date,
  time: "14:56:00", fetchedAt: now.toISOString(), source: "fixture", volume: 10000, amount: 300000, marketStatus: "交易中" };
const buy = { code: quote.code, ...recordTrade(null, { mode: "open", date }, 100, 29.58, "CN", now), updatedAt: now.toISOString() };

test("100 @ 29.58 at 29.44 is -14 across stock, totals and calendar, independent of prior close", () => {
  const holdings = parseHoldings(JSON.parse(JSON.stringify([buy])));
  assert.deepEqual(holdings[quote.code], buy);
  const quotes = { [quote.code]: quote };
  assert.equal(sessionHoldingProfit(buy, quote), -14);
  assert.equal(buildSessionProfits(holdings, quotes, { CN: date, US: "" }).CN.profit, -14);
  assert.equal(calculatePortfolioTotals([], holdings, quotes).dayProfit, -14);
  const empty = { version: 1, days: [] };
  const old = { ...buy, trades: undefined };
  assert.equal(sessionHoldingProfit(old, quote), null, "same-day balance cannot prove an overnight position");
  assert.ok(Math.abs(sessionHoldingProfit({ ...old, updatedAt: "2026-12-23T06:00:00Z" }, quote) - 27) < 1e-8);
  const original = recordPortfolioEarnings(empty, { [quote.code]: old }, quotes, now);
  assert.equal(original.days[0].status, "holdings_changed");
  const history = recordPortfolioEarnings(original, holdings, quotes, now);
  assert.equal(history.days[0].profit, -14);
  assert.equal(history.days[0].openingValue, 2958);
  assert.deepEqual(parseEarningsHistory(history), history);
  assert.equal(sessionHoldingProfit(buy, { ...quote, date: "2026-12-23" }), null);
  assert.equal(sessionHoldingProfit(buy, { ...quote, priceReview: { issue: "冲突" } }), null);
  assert.equal(sessionHoldingProfit(buy, { ...quote, date: "2026-12-25", price: 30, previousClose: 29 }), 100);
  assert.equal(normalizeHolding({ ...buy, shares: 200 }), null);
  assert.throws(() => recordTrade(buy, { mode: "open", date }, 100, 10, "CN", now));
  assert.throws(() => recordTrade(buy, { mode: "sell", date }, 101, 10, "CN", now));
  assert.throws(() => recordTrade(null, { mode: "open", date: "2026-12-26" }, 100, 10, "CN", now));
});

test("a new fill cannot hide another position's unknown exit across refresh and account reload", () => {
  const prior = { code: "600001", shares: 200, cost: 8, updatedAt: "2026-12-22T05:00:00Z" };
  const quotes = { [prior.code]: { ...quote, code: prior.code }, [buy.code]: quote };
  const initial = recordPortfolioEarnings({ version: 1, days: [] }, { [prior.code]: prior }, quotes, now);
  assert.equal(initial.days[0].status, "estimated");
  const both = { [prior.code]: prior, [buy.code]: buy };
  const partial = recordPortfolioEarnings(initial, both, { [prior.code]: quotes[prior.code] }, now);
  assert.equal(partial.days[0].status, "incomplete_quotes");
  const observed = recordPortfolioEarnings(partial, both, quotes, now);
  assert.equal(observed.days[0].status, "estimated");
  const remaining = { [buy.code]: buy };
  const cleared = recordPortfolioEarnings(observed, remaining, quotes, now);
  const reload = parseEarningsHistory(JSON.parse(JSON.stringify(cleared)));
  const refreshed = recordPortfolioEarnings(reload, remaining, quotes, now);
  assert.equal(refreshed.days[0].status, "holdings_changed");
  assert.equal(refreshed.days[0].profit, null);
});

test("opening shares alone receive distribution, reductions use sale proceeds, realized cost profit stays separate", () => {
  const prior = { code: "600001", shares: 200, cost: 8, updatedAt: "2026-12-22T05:00:00Z" };
  const add = { ...prior, ...recordTrade(prior, { mode: "buy", date }, 100, 11, "CN", now) };
  assert.equal(add.cost, 9);
  const reduce = { ...add, ...recordTrade(add, { mode: "sell", date }, 100, 12, "CN", now), updatedAt: now.toISOString() };
  assert.deepEqual(normalizeHolding(reduce), reduce);
  const attr = attributeDay(reduce, date, 11, 10, 1.5);
  assert.equal(attr.overnight, 200);
  assert.equal(attr.profit, 400);
  assert.equal(attr.realized, 300);
  assert.equal(attr.basis, 3100);
  assert.equal(sessionHoldingProfit(reduce, { ...quote, price: 11, previousClose: 10, priceReview: { result: { change: 1.5 } } }), 400);
  assert.equal(recordTrade(null, { mode: "open", date: "2026-12-23" }, 5, 12, "US", new Date("2026-12-24T00:00:00Z")).trades[0].date, "2026-12-23");
});

test("54/56 quote pages survive two supplements; retries fetch only missing pages and reject cross-account reuse", async t => {
  const pages = [];
  let histories = 0;
  let missing = true;
  let countRequests = 0;
  const history = previousEquitySessions("CN", "2026-12-25", 35).reverse().map(day => ({
    day, open: 12, high: 12.5, low: 11, close: 12, volume: 1e7,
  }));
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("getHQNodeStockCount")) { countRequests++; return new Response("5600"); }
    if (url.pathname.endsWith("getHQNodeData")) {
      const page = +url.searchParams.get("page");
      pages.push(page);
      if (missing && page > 54) return new Response("failed", { status: 404 });
      return Response.json(Array.from({ length: page === 54 ? 97 : 100 }, (_, i) => {
        const code = String(600000 + (page - 1) * 100 + i);
        return { symbol: "sh" + code, code, name: "测试", trade: 12, settlement: 11.9, changepercent: 1,
          open: 11.9, high: 12.2, low: 11.7, amount: 1.2e8, volume: 1e7, turnoverratio: 1 };
      }));
    }
    if (url.pathname.endsWith("getKLineData")) { histories++; return Response.json(history); }
    return new Response("optional", { status: 404 });
  });
  const read = async (round, batch, cookie = "A", resume) => {
    const request = new Request("https://quotes.test/api/screener?market=CN&refresh=1", { headers: {
      Accept: "application/x-ndjson", Cookie: "ts_session=" + cookie, "X-TrendSight-Round": round,
      ...(batch ? { "X-TrendSight-Sample": batch.join(",") } : {}), ...(resume ? { "X-TrendSight-Resume": resume } : {}),
    } });
    return readScanStream(await GET(request), request.signal, () => {});
  };
  const first = await read("new");
  const point = first.diagnostics.round;
  assert.equal(point.completedPages, 54);
  assert.equal(first.diagnostics.scannedCount, 5397);
  assert.equal(publicSnapshot(first).diagnostics.round, undefined);
  assert.equal(publicSnapshot(first).diagnostics.checkpoint, undefined);
  pages.length = 0;
  const queue = scoreQueue(first, true);
  const second = await read(point.token, queue.slice(0, 34));
  const afterSecond = histories;
  const cached = await read(point.token, queue.slice(0, 34));
  assert.equal(histories, afterSecond);
  assert.deepEqual(cached.opportunities, second.opportunities);
  assert.ok(second.opportunities[0].quoteEvidence.capturedAt);
  const third = await read(point.token, queue.slice(34, 65));
  const combined = mergeRound(mergeRound(first, second), third);
  assert.equal(combined.opportunities.length, 101);
  assert.equal(combined.diagnostics.scannedCount, 5397);
  assert.equal(combined.diagnostics.analyzedCount, 101);
  assert.equal(combined.opportunities.filter(item => item.strategies.includes("今日精选")).length, 12);
  assert.equal(scoreQueue(combined, false).length, 5397 - 101);
  assert.equal(mergeRound(combined, second).opportunities.length, 101);
  assert.equal(first.opportunities.length, 36);
  const failedBatch = structuredClone(second);
  const failed = failedBatch.opportunities.pop();
  failedBatch.diagnostics.sampling.failedHistory.push(failed.symbol);
  const partial = mergeRound(first, failedBatch);
  assert.equal(partial.diagnostics.failedHistoryCount, 1);
  assert.ok(partial.diagnostics.warnings.some(w => w.includes("1 只候选")));
  const retry = await read(point.token, [failed.symbol]);
  const retried = mergeRound(partial, retry);
  assert.equal(retried.diagnostics.failedHistoryCount, 0);
  assert.equal(retried.diagnostics.analyzedCount, 70);
  assert.deepEqual(retried.diagnostics.warnings, first.diagnostics.warnings);
  assert.ok(retried.diagnostics.incomplete, "missing pages must still be visible");
  assert.throws(() => mergeRound(combined, first));
  await assert.rejects(read(point.token, queue.slice(0, 2), "B"), /过期/);
  assert.equal(countRequests, 1);
  assert.deepEqual(pages, []);
  missing = false;
  const recovered = await read("new", null, "A", point.token);
  assert.deepEqual(pages, [55, 56]);
  assert.equal(recovered.diagnostics.scannedCount, 5597);
  assert.equal(recovered.diagnostics.resumedFrom, point.startedAt);
  assert.throws(() => mergeRound(recovered, third));
});

test("main board and late filters, date, gaps and quote freshness gate promotion", () => {
  assert.deepEqual(["600018","600895","002747","688001","300001","920001","830001"].map(mainBoard),
    [true,true,true,false,false,false,false]);
  const stock = { symbol: quote.code, name: "样本", market: "CN", price: 29.44, change: 2, amountValue: 1e8,
    quoteEvidence: { capturedAt: now.toISOString() },
    plan: { breakoutPrice: 30, rewardRisk: 2 }, limitStatus: { state: "not-listed", date }, audit: { lastBarDate: date }, volumeRatio: 1.3 };
  assert.equal(closeCandidate(stock), true);
  assert.equal(closeCandidate({ ...stock, limitStatus: { state: "sealed", date } }), false);
  const minutes = Array.from({ length: 236 }, (_, index) => {
    const m = 571 + index + (index >= 120 ? 90 : 0);
    return { time: String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"), close: 29.44 };
  });
  const feed = { ...quote, minuteCandles: minutes, minuteStatus: "ready", asks: [{ price: 29.45, volume: 100 }] };
  assert.equal(checkCandidate(stock, feed, now).ready, true);
  assert.equal(checkCandidate({ ...stock, quoteEvidence: undefined }, feed, now).ready, false);
  for (const change of [{ asks: undefined }, { asks: [] }, { date: "2026-12-23" }, { code: "600018" }, { minuteCandles: [] }, { time: "14:48:00" },
    { minuteCandles: minutes.filter((_, i) => i !== 110) }, { minuteCandles: minutes.slice(100) }])
    assert.equal(checkCandidate(stock, { ...feed, ...change }, now).ready, false);
});

test("independent monitor roles, deduplication and stale data pause", () => {
  assert.ok(isAccountDataKey(monitorKey));
  assert.equal(readMonitors("invalid"), null);
  const q = { ...quote, realtimeFetch: "ready", dailyFetch: "ready", dailyHistory: { dataAt: date },
    minuteSignals: { date, count: 236, lastTime: "14:56" }, minuteFetch: { status: "ready" } };
  const rule = { role: "watch", above: 29.4, history: [] };
  assert.match(monitorState(rule, true, "CN", q, now), /暂停/);
  const first = nextMonitor(rule, false, "CN", q, now);
  assert.match(first.history[0].state, /首次建仓/);
  assert.equal(nextMonitor(first, false, "CN", q, now), first);
  assert.equal(nextMonitor(first, false, "CN", { ...q, quoteRefreshFailed: true }, now), first);
  const held = { role: "position", above: 31, below: 29.5, history: [] };
  assert.match(monitorState(held, true, "CN", q, now), /减仓/);
  assert.match(monitorState(held, true, "CN", { ...q, price: 31 }, now), /加仓/);
});

test("first confirmation is immutable across later snapshots, distinct from the trigger", () => {
  const bars = Array.from({ length: 45 }, (_, index) => {
    const time = index < 29 ? "09:" + (31 + index) : "10:" + String(index - 29).padStart(2, "0");
    const close = 10 + index / 100;
    return { time, open: close - .01, close, high: close + .02, low: close - .02, volume: 1000, amount: close * 1000 };
  });
  const snap = { code: "600001", date, time: "10:15:00", fetchedAt: date + "T02:15:10.000Z", minuteCandles: bars.slice(0, 44), source: "测试" };
  const first = inspectMinuteSignals(snap, "CN");
  const again = inspectMinuteSignals({ ...snap, fetchedAt: date + "T02:16:01.000Z", minuteCandles: bars }, "CN", first);
  const initial = first.records.find(r => r.state === "confirmed");
  assert.ok(initial);
  const same = again.records.find(r => r.key === initial.key);
  assert.equal(same.firstConfirmedAt, snap.fetchedAt);
  assert.equal(same.lastReviewedAt, date + "T02:16:01.000Z");
  assert.equal(same.firstReceivedAt, undefined);
  const paused = inspectMinuteSignals(snap, "CN", first, true);
  assert.equal(paused.records.length, 0);
  const resumed = inspectMinuteSignals({ ...snap, fetchedAt: date + "T02:15:40.000Z" }, "CN", paused);
  const previous = resumed.records.find(row => row.key === initial.key);
  assert.equal(previous.eventId, [date, 0, initial.time, "1m", snap.code].join("|"));
  assert.equal(previous.eventId, initial.eventId);
  assert.equal(previous.firstConfirmedAt, initial.firstConfirmedAt);
  assert.equal(previous.firstSeenAt, initial.firstSeenAt);
  assert.equal(previous.quality, "recovered");
  assert.equal(previous.ruleVersion, "minute-bs/2026-12-25.1");
});

test("name-only CSV updates preserve the original dated position", async () => {
  const { reconcileHoldings } = await import("../app/lib/holdingReconciliation.ts");
  const stock = { code: quote.code, name: "更名" };
  const balance = { ...stock, shares: 100, cost: 29.58, updatedAt: date + "T07:20:00Z" };
  const plan = reconcileHoldings({ stocks: [stock], holdings: { [stock.code]: balance } }, { [stock.code]: buy }, []);
  assert.deepEqual(plan.changes.updates[stock.code], { ...buy, name: stock.name });
});

test("slow stock does not block the next five-second tick of a healthy sibling", async t => {
  const { createPortfolioRealtimePoller } = await import("../app/lib/portfolioRealtimePoller.ts");
  const stocks = [{ code: "600001" }, { code: "600002" }];
  const requested = [];
  let tick = now.valueOf();
  t.mock.method(Date, "now", () => tick);
  const poller = createPortfolioRealtimePoller({ fetchImpl: async (_, opts) => {
    const { code } = JSON.parse(opts.body);
    requested.push(code);
    if (code === "600002") return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(opts.signal.reason)));
    return Response.json({ ...quote, code, changePct: 1, open: 29, high: 30, low: 29, minuteCandles: [], bids: [], asks: [] });
  } });
  const received = [];
  const handlers = { onQuote: stock => received.push(stock.code), onError: () => assert.fail("unexpected failure") };
  const first = poller.refresh(stocks, handlers);
  try {
    await new Promise(resolve => setImmediate(resolve));
    tick += 5000;
    await poller.refresh(stocks, handlers);
    assert.deepEqual(requested, ["600001", "600002", "600001"]);
    assert.deepEqual(received, ["600001", "600001"]);
  } finally { poller.abort(); await first; }
});

test("main board and US auto-scoring require complete pages, limit concurrency and drop late batches", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const ts = (await import("typescript")).default;
  const code = ts.transpileModule(readFileSync(new URL("../app/features/screener/RoundScan.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const clock = Date.now();
  const symbols = ["600001", "600002", "600003", "600004", "600005", "300001"];
  const complete = { token: "test", totalPages: 56, completedPages: 56, expiresAt: new Date(clock + 60000).toISOString() };
  const base = {
    market: "CN", fetchedAt: new Date(clock).toISOString(), opportunities: [],
    tradeDate: date, source: "测试行情", snapshot: { moodScore: 50 }, brief: {}, themes: [],
    structure: { rows: [], stats: [] }, sourceLinks: [], strategyEvidence: [],
    diagnostics: { round: complete, modelVersion: "same", scannedCount: symbols.length, warnings: [], incomplete: false,
      universeCount: symbols.length, qualityCount: symbols.length, expandedQualityCount: symbols.length,
      analyzedCount: 0, prefilterCount: 0, failedHistoryCount: 0, failedPageCount: 0, requestedPageCount: 56,
      sampling: { cap: 2, groups: [], excluded: [{ eligible: true, symbols, count: symbols.length }], shortHistory: [], basisExcluded: [], failedHistory: [] } },
  };
  const network = [], results = [], cleanup = [];
  let start;
  const modules = {
    react: {
      useEffect: callback => cleanup.push(callback()), useRef: current => ({ current }),
      useEffectEvent: callback => callback, useState: value => [value, () => {}],
    },
    "react/jsx-runtime": await import("react/jsx-runtime"),
    "../../lib/requestDeadline": await import("../app/lib/requestDeadline.ts"),
    "../../lib/scanRanking": await import("../app/lib/scanRanking.ts"),
    "../../lib/screenerScan": { readScanStream: async response => response.value },
    "./scanRecovery": await import("../app/features/screener/scanRecovery.ts"),
    "../../screener/screener.module.css": { default: {} },
  };
  const exports = {};
  runInNewContext(code, {
    exports, require: name => modules[name], AbortController, performance,
    window: { setTimeout: callback => { start = callback; }, clearTimeout() {}, setInterval() {}, clearInterval() {} },
    fetch: async (_, { headers, signal }) => new Promise(resolve => {
      const requested = headers["X-TrendSight-Sample"].split(",");
      network.push({ requested, signal, complete: () => resolve({ ok: true, value: {
        ...base, diagnostics: { ...base.diagnostics, analyzedCount: requested.length, prefilterCount: requested.length,
          sampling: { ...base.diagnostics.sampling, requested, excluded: base.diagnostics.sampling.excluded.map(group => {
            const symbols = group.symbols.filter(symbol => !requested.includes(symbol));
            return { ...group, symbols, count: symbols.length };
          }) } },
        opportunities: requested.map(symbol => ({ symbol, name: symbol, market: base.market, currency: base.market === "US" ? "USD" : "CNY",
          strategies: [], themes: [], reasons: [], risks: [], score: 5, risk: 25, price: 10, change: 1, volumeRatio: 1, turnover: 2,
          plan: { stopPrice: 9, watchLow: 9.8, watchHigh: 10.2, rewardRisk: 2 }, audit: { lastBarDate: date },
          chart: { dates: [date], prices: [10], volumes: [100] }, phaseAnalysis: { mainUptrend: { score: 5 }, accumulation: { score: 5 } } })),
      } }) });
    }),
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  async function mount(round, mainOnly = true, autoMain = mainOnly) {
    const feed = { ...base, diagnostics: { ...base.diagnostics, round } };
    start = undefined;
    exports.default({ first: feed, current: feed, mainOnly, autoMain, page: 0, onResult: value => results.push(value) });
    if (autoMain || base.market === "US") start();
    else assert.equal(start, undefined, "ordinary board filters must leave the snapshot unchanged");
    await tick();
  }
  await mount({ ...complete, completedPages: 54 });
  await mount({ ...complete, expiresAt: new Date(clock - 1).toISOString() });
  await mount(complete, false);
  await mount(complete, true, false);
  assert.equal(network.length, 0);
  await mount(complete);
  assert.equal(network.length, 2);
  network[1].complete();
  await tick();
  assert.deepEqual(network.flatMap(item => item.requested), symbols.slice(0, 5));
  network[0].complete();
  await tick();
  assert.equal(results.at(-1).opportunities.length, 4);
  for (const release of cleanup) release?.();
  assert.equal(network[2].signal.aborted, true);
  network[2].complete();
  await tick();
  assert.equal(results.length, 2);

  // The US eligible pool is smaller than the full set of quotes.
  const eligible = ["AAA", "BBB", "CCC", "DDD", "EEE"];
  base.market = "US";
  base.diagnostics.expandedQualityCount = eligible.length;
  base.diagnostics.sampling.excluded = [{ eligible: true, symbols: eligible, count: eligible.length }, { eligible: false, symbols: ["ZZZ"], count: 1 }];
  await mount({ ...complete, completedPages: 12 }, false);
  assert.equal(network.length, 3);
  await mount(complete, false);
  assert.equal(network.length, 5);
  network[4].complete();
  await tick();
  network[3].complete();
  network[5].complete();
  await tick();
  assert.deepEqual(network.slice(3).flatMap(item => item.requested), eligible);
  assert.deepEqual(results.at(-1).opportunities.map(item => item.symbol), eligible);
  assert.equal(modules["../../lib/scanRanking"].scoringCoverage(results.at(-1), false).coverage, "100.0%");
});

test("Friday acquisition resets daily P&L to prior close on Monday and preserves cost and snapshot provenance", () => {
  const friday = "2026-12-25", monday = "2026-12-28";
  const clock = new Date(friday + "T07:05:00Z");
  const code = "600018";
  const position = { code, ...recordTrade(null, { mode: "open", date: friday }, 500, 6.19, "CN", clock), updatedAt: clock.toISOString() };
  const holdings = { [code]: position };
  const quotes = { [code]: { ...quote, code, date: monday, previousClose: 6.23, price: 6.30, change: 0.07,
    fetchedAt: monday + "T06:56:05Z", source: "模拟源" } };
  assert.equal(attributeDay(position, friday, 6.23, 6.20, .03).profit, 20);
  assert.equal(Math.round(sessionHoldingProfit(position, quotes[code])), 35);
  const total = calculatePortfolioTotals([], holdings, quotes).byCurrency.CNY;
  assert.equal(Math.round(total.profit), 55);
  const saved = recordPortfolioEarnings({ version: 1, days: [] }, holdings, quotes, new Date(quotes[code].fetchedAt), 7);
  const day = parseEarningsHistory(saved).days[0];
  assert.equal(day.holdingsRevision, 7);
  assert.equal(day.openingValue, 3115);
  assert.deepEqual(day.quoteSources, [{ name: "模拟源", count: 1 }]);
  const invalid = { ...day, quoteSources: [{ name: "错误", count: 2 }] };
  assert.equal(parseEarningsHistory({ version: 1, days: [invalid] }).days[0].quoteSources, undefined);
});
