import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { requestPortfolioText, runPortfolioLoads } from "../app/features/portfolio/portfolioLoads.ts";
import { summarizePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { applyPortfolioSnapshot } from "../app/features/portfolio/quoteSnapshot.ts";
import { marketOf, stockStorageKey } from "../app/lib/security.ts";
import { reviewDailyClose, reviewedDailyBars } from "../app/lib/dailyCloseReview.ts";
import { inspectDailySignals, confirmedSignals } from "../app/lib/signalEvidence.ts";
import { exchangeClock, preferIncomingQuote } from "../app/lib/quoteEvidence.ts";
import { verifyHoldingDailyClose, buildHoldingDailyLevels } from "../app/lib/holdingDailyLevels.ts";

const date = "2026-12-07";
const now = new Date(date + "T07:05:00Z");
const bar = { date, open: 90, high: 100, low: 90, close: 98, volume: 2000 };
const history = { dataAt: date, covered: true, bars: new Map([[date, bar]]), source: "fixture",
  priceBasis: "不复权", observedAt: date + " 15:02:00", updatedAt: date + "T07:02:00Z" };
const stocks = Array.from({ length: 20 }, (_, index) => ({ code: String(600000 + index), name: "样本" + index, market: "CN" }));

function installQuoteLoader(sandbox) {
  const source = readFileSync(new URL("../app/components/PortfolioHome.tsx", import.meta.url), "utf8");
  const handlers = source.slice(source.indexOf("const pausedModels"), source.indexOf("export default function PortfolioHome"))
    + source.slice(source.indexOf("  const loadQuote ="), source.indexOf("  const refreshRealtimeQuotes ="))
    + "\nglobalThis.load = loadQuote;";
  const { outputText } = ts.transpileModule(handlers, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  vm.runInNewContext(outputText, sandbox);
}

test("20 independent prices, five daily failures, minute gaps and targeted recovery stay separate", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const calls = [];
  const failed = new Set(stocks.slice(-5).map(s => s.code));
  const gaps = new Set(stocks.slice(0, 3).map(s => s.code));
  let quotes = {};
  const sandbox = {
    Date, stockStorageKey, marketOf, emptyQuote: { candles: [] }, useCallback: fn => fn,
    setQuotes: update => { quotes = update(quotes); },
    requestPortfolioText: (url, data, signal, options) => requestPortfolioText(url, data, signal, {
      ...options, retryDelayMs: 0, request: async (endpoint, options) => {
        const { code } = JSON.parse(options.body);
        calls.push([endpoint, code]);
        return failed.has(code) ? new Response("not public", { status: 502 }) : new Response(code);
      },
    }),
    parseMarketCsv: code => ({ codes: [code] }), aggregateCandles: () => [bar],
    calculateIndicators: () => ({ guidePoints: [null] }), analyzeMarketIntent: () => null,
    readHoldingDailyHistory: () => history, writeCachedText() {}, rawDailyQuote: () => ({ price: bar.close, date }),
    realtimeFeed: { request: async ({ code }) => {
      calls.push(["realtime", code]);
      return { ...bar, code, price: 98, previousClose: 96, time: "15:00:00", source: "realtime",
        fetchedAt: new Date().toISOString(), minuteStatus: gaps.has(code) ? "error" : "ready",
        minuteCandles: gaps.has(code) ? [] : ["14:59", "15:00"].map(time => ({ ...bar, time, amount: 196000 })) };
    } },
    loadNews: async ({ code }) => { calls.push(["news", code]); return []; }, loadPortfolioBenchmark: async () => null,
    applyPortfolioSnapshot, reviewDailyClose, reviewedDailyBars, verifyHoldingDailyClose, buildHoldingDailyLevels,
    confirmedSignals, inspectDailySignals, exchangeClock, preferIncomingQuote,
    emptyFinancialDataset: () => ({}), calculateRiskMetrics: () => ({}), backtestGuideSignals: () => ({}),
    buildStockScore: () => ({}), buildNextDayPrediction: () => null,
  };
  installQuoteLoader(sandbox);
  const signal = new AbortController().signal;
  await runPortfolioLoads(stocks, signal, stock => sandbox.load(stock, signal));
  const coverage = () => summarizePortfolioFeeds(stocks, quotes, new Date());
  const before = coverage();
  assert.deepEqual([before.direct, before.daily, before.minute, before.dailyFailed, before.verified], [20, 15, 17, 5, 15]);
  assert.equal(calls.filter(([type]) => type === "/api/local-stock-data").length, 25);
  assert.equal(quotes["600019"].dailyError, "HTTP 502");
  assert.equal(before.items.at(-1).retryDaily, true);
  assert.equal(before.items[0].retryRealtime, true);
  calls.length = 0;
  failed.delete("600019");
  const oldMinute = quotes["600019"].minuteSignals;
  await sandbox.load(stocks.at(-1), signal, "daily");
  assert.deepEqual(calls, [["/api/local-stock-data", "600019"]]);
  assert.equal(quotes["600019"].minuteSignals, oldMinute);
  assert.equal(quotes["600019"].dailyError, "");
  assert.deepEqual([coverage().direct, coverage().daily, coverage().minute], [20, 16, 17]);
  calls.length = 0;
  t.mock.timers.tick(1000);
  gaps.delete("600000");
  await sandbox.load(stocks[0], signal, "realtime");
  assert.deepEqual(calls, [["realtime", "600000"]]);
  assert.equal(coverage().minute, 18);
});

test("a retry with an older trade retains the 15:58 price and unlocks another retry without erasing new minutes", async () => {
  const stock = { market: "US", code: "AXTC", name: "AXTC" };
  const key = stockStorageKey(stock);
  const retained = {
    ...bar, code: stock.code, price: 2.335, time: "15:58:00", fetchedAt: date + "T20:58:05Z",
    status: "ready", realtimeFetch: "error", quoteRefreshFailed: true, candles: [],
    error: "实时行情暂不可用", source: "fixture", minuteStatus: "error",
  };
  let quotes = { [key]: retained };
  let response = { ...retained, time: "15:57:00", price: 2.31, fetchedAt: date + "T20:59:00Z", minuteStatus: "empty" };
  const sandbox = {
    Date, stockStorageKey, marketOf, useCallback: fn => fn, setQuotes: update => { quotes = update(quotes); },
    realtimeFeed: { request: async () => response }, applyPortfolioSnapshot, loadNews() {},
  };
  installQuoteLoader(sandbox);
  const retry = () => sandbox.load(stock, new AbortController().signal, "realtime");
  const first = retry();
  assert.equal(quotes[key].realtimeFetch, "loading");
  await first;
  const row = quotes[key];
  assert.equal(row.price, 2.335);
  assert.equal(row.time, "15:58:00");
  assert.equal(row.fetchedAt, retained.fetchedAt);
  assert.equal(row.minuteFetch.updatedAt, response.fetchedAt);
  assert.equal(row.minuteFetch.status, "empty");
  assert.equal(row.realtimeFetch, "error");
  assert.equal(row.quoteRefreshFailed, true);
  assert.equal(summarizePortfolioFeeds([stock], quotes, new Date(response.fetchedAt)).items[0].retryRealtime, true);
  response = { ...response, time: "15:59:00", price: 2.34, fetchedAt: date + "T20:59:05Z" };
  await retry();
  assert.equal(quotes[key].price, 2.34);
  assert.equal(quotes[key].realtimeFetch, "ready");
  assert.equal(quotes[key].quoteRefreshFailed, false);
  assert.equal(quotes[key].error, "");
});

test("a retained cache, fallback quote and incomplete minutes cannot inflate separate coverage", () => {
  const row = {
    status: "ready", dailyFetch: "error", dailyHistory: history, dailyHistoryRetained: true,
    price: 98, date, source: "daily", time: "", quoteKind: "daily-close", realtimeFetch: "error",
    minuteFetch: { status: "gap" }, minuteSignals: { date, count: 29, lastTime: "15:00", closed: false },
  };
  const result = summarizePortfolioFeeds([stocks[0]], { "600000": row }, now);
  assert.deepEqual([result.direct, result.daily, result.verified, result.minute], [0, 0, 0, 0]);
  assert.equal(result.items[0].retryDaily, true);
  assert.equal(result.items[0].retryRealtime, true);
});

test("daily requests retry transient errors once, respect throttling, bound a stuck body and stop on abort", async () => {
  let tries = 0;
  const daily = request => requestPortfolioText("/daily", {}, undefined, { daily: true, retryDelayMs: 0, request });
  const csv = await daily(async () => {
    if (!tries++) throw new TypeError("Failed to fetch");
    return new Response("ok");
  });
  assert.equal(csv, "ok");
  assert.equal(tries, 2);
  for (const status of [400, 429, 503]) {
    tries = 0;
    await assert.rejects(daily(async () => {
      tries++;
      return new Response("", { status, headers: status === 503 ? { "Retry-After": "60" } : {} });
    }), new RegExp("HTTP " + status));
    assert.equal(tries, 1);
  }
  const hung = { request: async () => ({ ok: true, text: () => new Promise(() => {}) }) };
  await assert.rejects(requestPortfolioText("/daily", {}, undefined, { ...hung, daily: true, timeoutMs: 10 }), { name: "TimeoutError" });
  const abort = new AbortController();
  const pending = requestPortfolioText("/news", {}, abort.signal, hung);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("one slow or failed symbol cannot hold up every subsequent portfolio batch", async () => {
  const { promise, resolve } = Promise.withResolvers();
  const { promise: next, resolve: advance } = Promise.withResolvers();
  const abort = new AbortController();
  const started = [];
  const pending = runPortfolioLoads(stocks, abort.signal, async stock => {
    started.push(stock.code);
    if (stock === stocks[0]) await promise;
    if (stock === stocks[1]) throw new Error("failed");
    if (stock === stocks[4]) { advance(); abort.abort(); }
  });
  assert.equal(started.length, 4);
  await next;
  resolve();
  await pending;
  assert.equal(started.length, 5);
});

test("during an active session a successful prior daily history waits for the close without an erroneous retry", () => {
  const previous = "2026-12-04";
  const quote = {
    status: "ready", dailyFetch: "ready", dailyHistory: { ...history, dataAt: previous, observedAt: date + " 10:00:00",
      bars: new Map([[previous, { ...bar, date: previous }]]) },
    price: 98, date, source: "test", time: "10:00:00", realtimeFetch: "ready", fetchedAt: date + "T02:00:01Z",
    minuteFetch: { status: "ready" }, minuteSignals: { date, count: 30, lastTime: "10:00", closed: false },
  };
  const item = (at, input = quote) => summarizePortfolioFeeds([stocks[0]], { "600000": input }, new Date(at)).items[0];
  for (const time of ["02:00", "04:15", "06:59"]) {
    const current = item(date + "T" + time + ":00Z");
    assert.equal(current.daily, true);
    assert.equal(current.retryDaily, false);
    assert.equal(current.feeds.waitingForClose, true);
    assert.equal(current.feeds.daily.state, "pending");
  }
  assert.equal(item(date + "T07:01:00Z").retryDaily, true);
  assert.equal(item(date + "T02:00:01Z", { ...quote, dailyFetch: "error" }).retryDaily, true);
  assert.equal(item(date + "T02:00:01Z", { ...quote, dailyHistoryRetained: true }).retryDaily, true);
});
