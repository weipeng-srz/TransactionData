import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as formatting from "../app/features/portfolio/formatting.ts";
import { summarizePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import * as security from "../app/lib/security.ts";
import * as workbench from "../app/lib/portfolioWorkbench.ts";
import { buildPortfolioInsights } from "../app/lib/portfolioPresentation.ts";
import { parseFearGaugeQuotes, parseGlobalIndexResponse, summarizeIndexBreadth, validSnapshot } from "../app/lib/globalIndexes.ts";
import { parseNewsCsv } from "../app/lib/news.ts";
import { buildSessionProfits } from "../app/lib/quoteEvidence.ts";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { parseUSMarketResponse } from "../app/lib/usMarketIndexes.ts";
import { convertPortfolioTotalsToCny } from "../app/lib/watchlist.ts";

const require = createRequire(import.meta.url);
const styles = new Proxy({}, { get: (_, key) => key });
const read = name => readFileSync(new URL(`../app/components/${name}.tsx`, import.meta.url), "utf8");
const home = ts.createSourceFile("PortfolioHome.tsx", read("PortfolioHome"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const body = home.statements.find(node => node.name?.text === "PortfolioHome").body;
const options = { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, module: ts.ModuleKind.CommonJS };

// Execute the real closures with controlled state. No account or external provider is used.
function homeScope(names, state) {
  const statements = [...home.statements, ...body.statements].filter(node =>
    (ts.isFunctionDeclaration(node) && names.includes(node.name?.text))
    || (ts.isVariableStatement(node) && names.includes(node.declarationList.declarations[0].name.getText(home))));
  assert.equal(statements.length, names.length);
  const source = statements.map(node => node.getText(home)).join("\n") + `\nglobalThis.result = { ${names.join(", ")} };`;
  const sandbox = { require, exports: {}, styles, useCallback: fn => fn, useState: React.useState, ...formatting, ...security, ...state };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: options }).outputText, sandbox);
  return sandbox.result;
}

const bank = { code: "000001", name: "平安银行" };
const apple = { code: "AAPL", name: "Apple", market: "US", currency: "USD" };
const stocks = [bank, apple];
const holdings = { "000001": { ...bank, shares: 100, cost: 10 }, "US:AAPL": { ...apple, shares: 10, cost: 100 } };
const asOf = "2026-12-24";
const appleQuote = { status: "ready", date: asOf, price: 110.23, previousClose: 112, changePct: -1.6, newsStatus: "ready" };
const quotes = { "US:AAPL": { ...appleQuote, dailyFetch: "error" } };
const digest = workbench.buildPortfolioWorkbenchDigest(stocks, holdings, quotes);
const sessionProfits = buildSessionProfits(holdings, quotes, { CN: "", US: asOf });

test("quote coverage keeps every security and its retries in a keyboard-accessible disclosure", () => {
  const { QuoteCoverageSummary } = homeScope(["QuoteCoverageSummary"], { summarizePortfolioFeeds });
  const sample = Array.from({ length: 49 }, (_, i) => ({ code: String(600000 + i), name: `测试股票 ${i}` }));
  const failed = Object.fromEntries(sample.map(({ code }) => [code, {
    status: "error", date: "", time: "", dailyFetch: "error", realtimeFetch: "error", minuteFetch: "error", candles: [],
  }]));
  const retried = [];
  const tree = QuoteCoverageSummary({ stocks: sample, quotes: failed, onRetry: (stock, kind) => retried.push([stock.code, kind]) });
  const markup = renderToStaticMarkup(tree);
  assert.match(markup, /<details class="quoteCoverage"><summary>.*核对 49 只.*<\/summary>/);
  assert.match(markup, /role="region" aria-label="逐只行情核对" tabindex="0"/i);
  assert.equal((markup.match(/class="feedIssue"/g) ?? []).length, 49);
  const find = node => Array.isArray(node) ? node.flatMap(find) : node?.props ? [node, ...find(node.props.children)] : [];
  for (const button of find(tree).filter(node => node.props["aria-label"]?.startsWith("重试 600048 "))) button.props.onClick();
  assert.deepEqual(retried, [["600048", "daily"], ["600048", "realtime"]]);
});

test("holding search narrows the chosen coverage group without changing the full-list counts", () => {
  function visible(holdingFilter, listQuery, listView = "holdings") {
    const result = homeScope(["filteredStocks", "query", "visibleStocks"], {
      digest, sessionProfits, listView, holdingFilter, listQuery, sortedWatchlist: stocks, levelResults: null,
    });
    return [result.filteredStocks.length, result.visibleStocks.map(security.stockStorageKey)];
  }
  assert.deepEqual(visible("unpriced", "平安"), [1, ["000001"]]);
  assert.deepEqual(visible("provisional", " us:aa "), [1, ["US:AAPL"]]);
  assert.deepEqual(visible("provisional", "银行"), [1, []]);
  assert.deepEqual(visible("provisional", "000", "watchlist"), [2, ["000001"]]);
  assert.deepEqual(visible("provisional", "s", "watchlist"), [2, []]);
  assert.deepEqual(visible("provisional", "Aapl", "watchlist"), [2, ["US:AAPL"]]);
  assert.equal(digest.totals.positioned, 2);
  assert.equal(sessionProfits.US.priced, 0);
});

test("valuation exposes separate unpriced and provisional lists and keeps each denominator visible", () => {
  const { FxConversionPanel } = homeScope(["FxConversionPanel", "toneClass", "fxClock", "fxTime"], { convertPortfolioTotalsToCny });
  const markup = renderToStaticMarkup(React.createElement(FxConversionPanel, {
    totals: digest.totals, sessionProfits, automatic: true, fx: { quote: null, loading: true, error: "" },
  }));
  assert.match(markup, /价格估值 1\/2/);
  assert.match(markup, /交易日盈亏已计入 0\/2/);
  assert.match(markup, /只看未估值持仓[\s\S]*000001/);
  assert.match(markup, /只看暂估持仓[\s\S]*AAPL[\s\S]*日 K 拉取失败/);
  assert.match(markup, /已估值成本 —/);
  assert.match(markup, /\$1,102\.30/);
});

test("live conversion and whole-portfolio weights share a rate and never fall back to a manual rate", () => {
  const quote = { pair: "USD/CNY", rate: 7.05, source: "腾讯财经", freshness: "live",
    quotedAt: "2026-12-24T15:59:00.000Z", fetchedAt: "2026-12-24T16:00:05.000Z" };
  const ready = { "000001": { status: "ready", date: asOf, price: 11 }, "US:AAPL": appleQuote };
  const fxPreference = { usdCny: "6.85", updatedAt: quote.quotedAt };
  function preview(fx, automaticFx = true) {
    const { usdCny, FxConversionPanel } = homeScope(["validUsdCny", "usdCny", "FxConversionPanel", "toneClass", "fxClock", "fxTime"], {
      automaticFx, fx, fxPreference, convertPortfolioTotalsToCny, useState: () => ["TOTAL", () => {}],
    });
    const current = workbench.buildPortfolioWorkbenchDigest(stocks, holdings, ready, usdCny);
    const markup = renderToStaticMarkup(React.createElement(FxConversionPanel, {
      totals: current.totals, sessionProfits, preference: fxPreference, automatic: automaticFx, fx, rate: usdCny,
    }));
    const weight = current.holdings.find(position => position.key === "US:AAPL").portfolioWeightPct;
    return { markup, usdCny, weight };
  }
  const live = preview({ quote });
  assert.equal(live.usdCny, 7.05);
  assert.match(live.markup, /<details><summary><span>实时报价 2026\/12\/24 23:59:00 北京时间/);
  assert.match(live.markup, /来源<\/span><\/summary><span>腾讯财经 · 采集 2026\/12\/25 00:00:05 北京时间/);
  assert.match(live.markup, /人民币总计[\s\S]*8,871\.22/);
  assert.ok(Math.abs(live.weight - 1102.3 * 7.05 / (1100 + 1102.3 * 7.05) * 100) < 1e-8);
  assert.equal(preview({ quote, loading: true }).usdCny, 7.05);
  const delayed = preview({ quote: { ...quote, freshness: "delayed" }, error: "更新失败" });
  assert.match(delayed.markup, /延迟报价 · 参考折算/);
  assert.equal(delayed.usdCny, 7.05);
  for (const fx of [{ quote: null, error: "汇率暂不可用" }, { quote, stale: true }, { quote: { ...quote, freshness: "stale" } },
    { quote: { ...quote, pair: "USD/CNH" } }, { quote: { ...quote, rate: 0 } }]) {
    const result = preview(fx);
    assert.equal(result.usdCny, undefined);
    assert.equal(result.weight, null);
    assert.match(result.markup, /disabled=""[^>]*>人民币折算/);
    assert.match(result.markup, /人民币资产[\s\S]*美元资产/);
    assert.doesNotMatch(result.markup, /人民币总计|6\.85/);
  }
  assert.match(preview({ quote, stale: true }).markup, /旧报价 7\.05 仅供参考，未折算/);
  const manual = preview({ quote }, false);
  assert.equal(manual.usdCny, 6.85);
  assert.match(manual.markup, /手动参考汇率/);
  assert.doesNotMatch(manual.markup, /腾讯财经/);
  assert.equal(holdings["US:AAPL"].cost, 100);
});

test("only a valid, changed manual rate writes the legacy preference key", () => {
  const written = [];
  const savedManualRate = { current: "7.04" };
  const save = (automaticFx, usdCny) => {
    const { changeFxPreference } = homeScope(["validUsdCny", "changeFxPreference"], {
      automaticFx, savedManualRate, fxPreference: { enabled: true, usdCny }, fxPreferenceStorageKey: "ticklens.fx-preference.v1",
      accountStorage: { setItem: (key, value) => written.push([key, JSON.parse(value).usdCny]) },
    });
    changeFxPreference();
  };
  save(true, "7.03");
  for (const value of ["7.04", "", "0", "-1", "20", "0x7", "7.", "7e0", true, ["7"]]) save(false, value);
  assert.deepEqual(written, []);
  save(false, "7.08");
  save(false, "7.08");
  assert.deepEqual(written, [["ticklens.fx-preference.v1", "7.08"]]);
});

test("a partially readable position book cannot be submitted to the earnings recorder as complete", () => {
  const closed = [{ code: "000001" }];
  for (const [hydrated, invalidBook] of [[true, true], [false, false], [true, false]]) {
    const result = homeScope(["earningsRecorder"], {
      holdings, earningsQuotes: quotes, hydrated, holdingsSync: { invalidBook, closed },
      usePortfolioEarningsRecorder: (_positions, _quotes, record, archived) => {
        assert.equal(_quotes, quotes);
        assert.equal(archived, closed);
        return record;
      },
    });
    assert.equal(result.earningsRecorder, hydrated && !invalidBook);
  }
  assert.match(read("PortfolioHome"), /<PriceMonitors[^>]*paused=\{holdingsSync.invalidBook \|\| holdingsSync.pending \|\| holdingsSync.undoPending\}/);
});

test("review KPIs lead to distinct panels and holding return has its own sign, separate from daily change", () => {
  const modules = {
    "./AppSelect": { AppSelect: "app-select", SelectOption: "select-option" },
    "next/link": "a", "../lib/portfolioWorkbench": workbench, "../lib/security": security,
    "../features/portfolio/formatting": formatting, "../lib/requestDeadline": { createRequestDeadline },
    "../features/screener/useCandidateQuotes": { useCandidateQuotes: () => null },
    "../lib/screenerAssessment": {}, "./PortfolioWorkbenchSummary.module.css": { __esModule: true, default: styles },
  };
  const sandbox = { exports: {}, require: id => modules[id] ?? require(id) };
  vm.runInNewContext(ts.transpileModule(read("PortfolioWorkbenchSummary"), { compilerOptions: options }).outputText, sandbox);
  const ready = workbench.buildPortfolioWorkbenchDigest(stocks, holdings, { "US:AAPL": appleQuote });
  ready.bsSignals = [{ key: "US:AAPL", kind: "technical", market: "US", side: "B", price: .4778 }];
  ready.attentionNews = ["US", "CN"].map(market => ({ key: market, market, publishedAt: "2026-12-24 12:00:00" }));
  const markup = renderToStaticMarkup(React.createElement(sandbox.exports.default, { digest: ready, watchlist: stocks, active: false }));
  const targets = [...markup.matchAll(/aria-controls="([^"]+-panel-[^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(targets).size, 4);
  for (const id of targets) assert.ok(markup.includes(`id="${id}" tabindex="-1"`));
  assert.match(markup, /持仓收益 <b class="positive">\+10\.2%/);
  assert.match(markup, /当日涨跌 <b class="negative">-1\.6%/);
  assert.match(markup, /\$0\.4778/);
  assert.match(markup, /美东 12-24 12:00/);
  assert.match(markup, /北京 12-24 12:00/);
});

test("only the exact requested benchmark may populate the shared market cache", async () => {
  for (const [market, requested] of [["CN", "000300"], ["US", "SPY"]]) {
    const cache = new Map();
    let codes;
    const { loadPortfolioBenchmark } = homeScope(["loadPortfolioBenchmark"], {
      portfolioBenchmarkRequests: cache, requestPortfolioText: async (_url, payload) => {
        assert.equal(payload.code, requested);
        return "fixture";
      },
      parseMarketCsv: () => ({ codes }),
      aggregateCandles: (_rows, code) => [{ code }],
      benchmarkSignalBars: bars => bars,
    });
    for (codes of [[], ["000001"], [requested, "AAPL"]]) {
      await assert.rejects(loadPortfolioBenchmark(market), /证券与请求不匹配/);
      assert.equal(cache.size, 0);
    }
    codes = [requested];
    const accepted = await loadPortfolioBenchmark(market);
    assert.equal(accepted.candles[0].code, requested);
    assert.equal(await loadPortfolioBenchmark(market), accepted);
  }
});

test("an older or incomplete daily refresh cannot replace the accepted cache or publish its models", async () => {
  let state = {}, day = "2026-12-21", complete = true;
  const writes = [];
  const { loadQuote, pendingDailyWrites } = homeScope(["loadQuote", "emptyQuote", "pausedModels", "pendingDailyWrites"], {
    setQuotes: update => { state = update(state); },
    requestPortfolioText: async () => day, loadNews: async () => [], loadPortfolioBenchmark: async () => null,
    parseMarketCsv: () => ({ codes: [bank.code] }), aggregateCandles: () => [{ date: day, close: 10 }],
    readHoldingDailyHistory: () => ({ bars: new Map(complete ? [[day, {}]] : []), dataAt: day, priceBasis: "不复权", observedAt: day }),
    writeCachedText: (_endpoint, _payload, text) => writes.push(text),
    rawDailyQuote: () => ({ date: day, price: 20 }), preferIncomingQuote: () => true,
    realtimeFeed: { request: async () => ({ price: 20 }) }, receiveRealtime: row => row,
    exchangeClock: () => ({ date: asOf }), dailySignalState: () => ({}), reviewDailyClose: () => ({}),
    reviewedDailyBars: bars => bars, calculateIndicators: () => ({}), analyzeMarketIntent: () => null,
    calculateRiskMetrics: () => ({}), backtestGuideSignals: () => ({}), emptyFinancialDataset: () => ({}),
    buildStockScore: input => ({ price: input.currentPrice }), buildNextDayPrediction: () => ({}),
  });
  const effect = body.statements.find(node => node.getText(home).includes("latestQuotes.current = feedQuotes;"));
  async function refresh() {
    await loadQuote(bank, new AbortController().signal);
    vm.runInNewContext(effect.getText(home), { feedQuotes: state, latestQuotes: {}, pendingDailyWrites, useEffect: callback => callback() });
    return state[bank.code];
  }
  assert.equal((await refresh()).score.price, 10);
  day = "2026-12-18";
  const delayed = await refresh();
  assert.equal(delayed.dailyHistory.dataAt, "2026-12-21");
  assert.equal(delayed.predictionStatus, "error");
  assert.equal(delayed.score, null);
  complete = false;
  day = "2026-12-22";
  assert.equal((await refresh()).dailyFetch, "error");
  assert.deepEqual(writes, ["2026-12-21"]);
});

test("the pulse keeps IXIC cash separate from a current proxy and suppresses stale or anomalous proxy values", () => {
  const { GlobalMarketPulse } = homeScope(["GlobalMarketPulse", "formatClock", "formatMarketValue", "toneClass", "fearToneClass"], {
    Link: "a", useMemo: React.useMemo, useEffect: React.useEffect, summarizeIndexBreadth,
  });
  function pulse(fetchedAt, time, change) {
    const proxy = Object.assign(Array(25).fill(""), { 21: "401", 22: String(change), 24: time });
    const wire = 'var hq_str_gb_ixic="IXIC,12000,2,Dec 11 04:01PM EST";var hq_str_gb_oneq="' + proxy.join(",") + '";';
    const usQuotes = parseUSMarketResponse(wire, new Date(fetchedAt));
    const feed = { status: "ready", error: "", data: { fetchedAt, usQuotes, quotes: [] } };
    return renderToStaticMarkup(React.createElement(GlobalMarketPulse, { feed }));
  }
  const staleCash = pulse("2026-12-14T18:00:00Z", "", 0);
  assert.match(staleCash, /IXIC 最近现货[\s\S]*Dec 11 04:01PM EST[\s\S]*报价超时/);
  assert.doesNotMatch(staleCash, /现货盘中/);
  assert.match(staleCash, /未取得/);
  const when = "2026-12-14T12:00:00Z";
  for (const [time, change, issue] of [["07:00AM", 9.5, /代理波动异常/], ["04:00AM", -1.25, /报价超时/]]) {
    const invalid = pulse(when, `Dec 14 ${time} EST`, change);
    assert.match(invalid, issue);
    assert.ok(invalid.includes(time));
    assert.doesNotMatch(invalid, /401\.00|9\.50%|-1\.25%/);
  }
  assert.match(pulse(when, "Dec 14 07:00AM EST", -1.25), /12,000\.00[\s\S]*ONEQ[\s\S]*401\.00[\s\S]*-1\.25%[\s\S]*非 IXIC 指数点位/);
});

test("the pulse rechecks the A-share pressure deadline without a fresh network response", () => {
  const fetchedAt = "2026-12-29T03:00:00Z";
  const wire = 'var hq_str_s_sh000001="上证指数,980,-20,-2,,,2026-12-29,10:40:01";';
  const quotes = parseGlobalIndexResponse(wire, new Date(fetchedAt));
  const fearGauges = parseFearGaugeQuotes(wire, quotes, new Date(fetchedAt));
  const feed = { status: "ready", data: { fetchedAt, quotes, usQuotes: [], fearGauges } };
  let clock = Date.parse(fetchedAt), checked, timer;
  const { GlobalMarketPulse } = homeScope(["GlobalMarketPulse", "formatClock", "formatMarketValue", "toneClass", "fearToneClass"], {
    Link: "a", useMemo: React.useMemo, summarizeIndexBreadth,
    Date: class extends Date { static now() { return clock; } },
    window: { setTimeout(callback, delay) { timer = { callback, delay }; } },
    document: { hidden: false, addEventListener() {} },
    useState: start => [checked ?? start(), at => { checked = at; }],
    useEffect: effect => { effect(); },
  });
  const render = () => renderToStaticMarkup(React.createElement(GlobalMarketPulse, { feed }));
  assert.match(render(), /90\.0.*压力极高.*当前有效 1\/9/);
  assert.equal(timer.delay, 1000);
  clock += timer.delay;
  timer.callback();
  const expired = render();
  assert.match(expired, /无有效样本.*当前有效 0\/9.*源时间 2026-12-29 10:40:01.*采集 2026-12-29 11:00:00/);
  assert.doesNotMatch(expired, /压力极高/);
});

test("the portfolio rejects news about a different security and retains its previous reports", async () => {
  const header = "股票代码,新闻标题,情绪倾向,原文链接";
  let rows = { "US:AAPL": { newsItems: [{ title: "prior" }] } };
  const { loadNews } = homeScope(["loadNews"], {
    setQuotes: update => { rows = update(rows); }, parseNewsCsv,
    requestPortfolioText: async () => header + "\n000001,财报,中性,https://example.test/cn",
  });
  await assert.rejects(loadNews(apple, new AbortController().signal), /证券代码/);
  assert.equal(rows["US:AAPL"].newsStatus, "error");
  assert.equal(rows["US:AAPL"].newsItems[0].title, "prior");
});

test("a slow global response survives the poll tick and an invalid or stalled refresh retains the valid snapshot", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let state, finish;
  const snapshot = { quotes: [], usQuotes: [{ id: "nasdaq", cashPrice: 101, cashChangePct: 1, cashUpdatedAt: "Dec 24 10:00AM EST" }],
    fetchedAt: asOf + "T15:00:00Z" };
  const bodies = [new Promise(resolve => { finish = resolve; }), { ...snapshot, usQuotes: [{ id: "nasdaq" }] }, new Promise(() => {})];
  const ref = { current: null };
  const { loadGlobalFeed } = homeScope(["loadGlobalFeed"], {
    document: { hidden: false }, globalRequestRef: ref, AbortController, createRequestDeadline, validSnapshot, Error,
    setGlobalFeed: update => { state = typeof update === "function" ? update(state) : update; },
    fetch: async () => ({ ok: true, json: () => bodies.shift() }),
  });
  const first = loadGlobalFeed();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  await loadGlobalFeed(true);
  assert.equal(ref.current.signal.aborted, false);
  assert.equal(bodies.length, 2);
  finish(snapshot);
  await first;
  assert.equal(state.data, snapshot);
  await loadGlobalFeed(true);
  assert.equal(state.data, snapshot);
  assert.match(state.error, /快照/);
  const stalled = loadGlobalFeed(true);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(18_001);
  await stalled;
  assert.equal(ref.current, null);
  assert.equal(state.data, snapshot);
  assert.match(state.error, /超时/);
});

test("refresh preserves a reviewed quote when the same snapshot returns before a slow daily failure", async () => {
  const { valuationPrice } = await import("../app/lib/portfolioPresentation.ts");
  let state = { [bank.code]: { ...appleQuote, code: bank.code, realtimeFetch: "ready", fetchedAt: asOf + "T07:01:00Z" } };
  let rejectDaily;
  const { loadQuote } = homeScope(["loadQuote", "emptyQuote"], {
    setQuotes: update => { state = update(state); },
    requestPortfolioText: () => new Promise((_, reject) => { rejectDaily = reject; }),
    loadNews: async () => [], loadPortfolioBenchmark: async () => null,
    realtimeFeed: { request: async () => state[bank.code] }, receiveRealtime: row => row,
  });
  const task = loadQuote(bank, new AbortController().signal);
  assert.equal(state[bank.code].dailyFetch, "loading");
  assert.equal(valuationPrice(state[bank.code]), appleQuote.price);
  rejectDaily(new Error("HTTP 503"));
  await task;
  assert.equal(state[bank.code].dailyFetch, "error");
  assert.equal(valuationPrice(state[bank.code]), appleQuote.price);
  assert.equal(valuationPrice({ ...state[bank.code], priceReview: { valuationBlocked: true } }), null);
});

test("a retained close cannot unlock the refresh button until the current batch settles", async () => {
  const { runPortfolioLoads } = await import("../app/features/portfolio/portfolioLoads.ts");
  const effect = body.statements.find(node => ts.isExpressionStatement(node) && node.getText(home).includes("const loadInBatches"));
  const refreshing = body.statements.find(node => ts.isVariableStatement(node)
    && node.declarationList.declarations[0].name.getText(home) === "refreshing");
  let button;
  function find(node) {
    if (ts.isJsxElement(node) && node.openingElement.getText(home).includes("data-portfolio-refresh")) button = node;
    ts.forEachChild(node, find);
  }
  find(body);
  const source = `${effect.getText(home)}
    globalThis.button = () => { ${refreshing.getText(home)} return (${button.getText(home)}); };`;
  const code = ts.transpileModule(source, { compilerOptions: options }).outputText;
  let completedBatch, cleanup, refreshVersion = 0;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const calls = [];
  const start = portfolioStocks => {
    const state = {
      require, exports: {}, styles, ...security, AbortController, runPortfolioLoads, RefreshIcon: () => null,
      hydrated: true, refreshVersion, portfolioStocks, loadSession: { current: null }, loadingCount: 0,
      readCachedPortfolioDailyHistory: async () => null, useEffect: fn => { cleanup = fn(); },
      get completedBatch() { return completedBatch; }, setCompletedBatch: batch => { completedBatch = batch; },
      setRefreshVersion: version => { refreshVersion = version; },
      loadQuote: () => new Promise((resolve, reject) => calls.push({ resolve, reject })),
    };
    vm.runInNewContext(code, state);
    return () => state.button().props;
  };
  const first = start(stocks);
  assert.equal(first().disabled, true);
  calls[1].resolve();
  await flush();
  assert.equal(first().disabled, true);
  calls[0].reject(new Error("HTTP 503"));
  await flush();
  assert.equal(first().disabled, false);
  first().onClick();
  first().onClick();
  assert.equal(refreshVersion, 1);
  cleanup();
  const pending = start(stocks);
  assert.equal(pending().disabled, true);
  assert.equal(calls.length, 4);
  cleanup();
  const next = start([bank]);
  calls[2].resolve();
  calls[3].resolve();
  await flush();
  assert.equal(completedBatch.version, 0);
  assert.equal(next().disabled, true);
  calls[4].resolve();
  await flush();
  assert.equal(next().disabled, false);
  cleanup();
});

test("研究复核区分估值与本次校验，空仓波动保留完整报价时钟", () => {
  const { PortfolioDecisionBrief } = homeScope(["PortfolioDecisionBrief"]);
  const latest = { status: "ready", date: asOf, time: "15:34:58", price: 8, previousClose: 8,
    high: 9, low: 7, change: 0, changePct: 0, source: "样本", realtimeFetch: "ready" };
  const render = raw => {
    const summary = buildPortfolioInsights([bank], {}, { "000001": latest }, { "000001": raw });
    assert.equal(summary.priced, 1);
    return renderToStaticMarkup(PortfolioDecisionBrief({ summary }));
  };
  const old = render({ ...latest, realtimeFetch: "error", quoteRefreshFailed: true });
  assert.match(old, /本次核验 0\/1 · 沿用 1 只/);
  assert.match(old, /旧报价波动.*15:34:58/);
  assert.doesNotMatch(old, /尚无可计算|尚未记录持仓|当日波动/);
  const current = render(latest);
  assert.match(current, /本次核验 1\/1.*当日波动.*15:34:58/);
  assert.doesNotMatch(current, /沿用|旧报价|先记录持股/);
});

test("离线旧报道只进上次扫描，独立重试成功替换，迟到错误不覆盖", async () => {
  const rows = title => "股票代码,新闻标题,发布时间,情绪倾向,原文链接,采集时间\n"
    + `000001,${title},${asOf} 11:00:00,负面,https://example.test/report,${asOf} 11:12:13`;
  let quotes = { "000001": { status: "ready", date: asOf, price: 9 } };
  const late = Promise.withResolvers();
  const replies = [rows("旧新闻"), null, late.promise, rows("新新闻")];
  const { loadNews } = homeScope(["loadNews"], {
    setQuotes: update => { quotes = update(quotes); }, parseNewsCsv,
    requestPortfolioText: async () => replies.shift() ?? Promise.reject(new Error("offline")),
  });
  const run = () => loadNews(bank, new AbortController().signal);
  const digest = () => workbench.buildPortfolioWorkbenchDigest([bank], {}, quotes);
  await run();
  assert.equal(digest().negativeNewsCount, 1);
  await assert.rejects(run(), /offline/);
  const failed = digest();
  assert.equal(failed.newsCoverage.totalItems, 0);
  assert.equal(failed.attentionNews.length, 0);
  assert.equal(failed.negativeNewsCount, 0);
  assert.equal(failed.previousScans[0].fetchedAt, asOf + " 11:12:13");
  assert.equal(failed.previousNews[0].url, "https://example.test/report");
  const stale = assert.rejects(run(), /迟到/);
  await run();
  late.reject(new Error("迟到"));
  await stale;
  assert.equal(digest().attentionNews[0].title, "新新闻");
  assert.equal(digest().previousScans.length, 0);
  assert.equal(digest().newsCoverage.ready, 1);
});

test("移除后离线加回同一证券，旧撤销动作即时消失，加回其他证券不影响撤销", async () => {
  const { createAccountStorageClient } = await import("../app/lib/accountStorage.ts");
  const { parseWatchlist } = await import("../app/lib/watchlist.ts");
  const key = "ticklens.watchlist.v1", userId = "sample";
  const addedAt = "2026-12-23T05:12:00Z";
  const first = { ...bank, addedAt };
  const other = { ...apple, addedAt };
  const client = createAccountStorageClient(async (_, init) => {
    if (init.method === "PUT") throw new Error("Failed to fetch");
    return Response.json({ userId, entries: [{ key, value: JSON.stringify([first]), revision: 2, updatedAt: addedAt, mutationId: "earlier" }] });
  });
  await client.hydrate(userId);
  let removed, current;
  const setRemovedStock = update => { removed = typeof update === "function" ? update(removed) : update; };
  const effect = body.statements.find(node => node.getText(home).includes("subscribeAccountStorageChanges(readWatchlist)"));
  const { pendingWatchlistRemoval, removeStock } = homeScope(["pendingWatchlistRemoval", "removeStock"], {
    watchlist: [first], holdings: {}, setRemovedStock, setQuotes() {}, setNotice() {},
    watchlistStorageKey: key, getConfirmedAccountEntry: client.getConfirmedEntry,
    saveWatchlist: value => { client.storage.setItem(key, JSON.stringify(value)); return true; },
  });
  vm.runInNewContext(ts.transpileModule(effect.getText(home), { compilerOptions: options }).outputText, {
    window: { requestAnimationFrame() {} }, useEffect: run => run(), setRemovedStock, pendingWatchlistRemoval,
    subscribeAccountStorageChanges: client.subscribeChanges, accountStorage: client.storage,
    watchlistStorageKey: key, fxPreferenceStorageKey: "ticklens.fx.v1", parseWatchlist, setWatchlist: list => { current = list; },
  });
  removeStock(first);
  assert.equal(removed.stock, first);
  client.storage.setItem(key, JSON.stringify([other]));
  assert.equal(removed.stock, first);
  client.storage.setItem(key, JSON.stringify([{ ...first, addedAt: "2026-12-24T06:00:00Z" }, other]));
  assert.equal(removed, null);
  await assert.rejects(client.flush());
  assert.equal(client.isPending(key), true);
  assert.deepEqual(current.map(security.stockStorageKey), ["000001", "US:AAPL"]);
  assert.equal(removed, null);
});
