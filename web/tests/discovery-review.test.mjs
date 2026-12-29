import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as formatting from "../app/features/portfolio/formatting.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { checkCandidate, recordCandidateCheck } from "../app/lib/candidateQuote.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { formatNumber } from "../app/lib/market.ts";
import { buildPortfolioInsights } from "../app/lib/portfolioPresentation.ts";
import * as workbench from "../app/lib/portfolioWorkbench.ts";
import * as assessment from "../app/lib/screenerAssessment.ts";
import { scoreScreenerOpportunity } from "../app/lib/screenerData.ts";
import * as security from "../app/lib/security.ts";

const { candidateStage, candidateDecision, candidateSnapshotIssue } = assessment;
const { reviewPortfolioDiscovery, selectPortfolioDiscoveryIdeas } = workbench;
const cnNow = new Date("2026-12-29T01:31:05Z");
const usNow = new Date("2026-12-29T15:00:30Z");
const tradeDate = "2026-12-29";
const scoreDate = "2026-12-28";

// The report's synthetic 60-day score. These fixtures never enter a persisted ranking.
const rows = previousEquitySessions("CN", tradeDate, 60).reverse().map((date, index) => ({
  date, open: 10 + index * .05, high: 10.2 + index * .05, low: 9.99 + index * .05,
  close: 10.15 + index * .05, volume: 1000000 + index * 10000,
  amount: (10.15 + index * .05) * (1000000 + index * 10000),
}));
const cnStock = scoreScreenerOpportunity({
  market: "CN", symbol: "600001", name: "测试股份", exchange: "沪市", price: 13.6, change: 3.82,
  previousClose: 13.10, open: 13.25, high: 13.62, low: 13.22, volume: 2800000, amount: 37800000,
  marketCap: 10000000000, turnover: 3.2, sector: "测试板块", themes: ["测试板块"], streak: 0, evaluationDate: tradeDate,
  securityType: "股票", qualityTier: "standard", wasYesterdayLimit: false, isCurrentLimit: false, limitStatus: { state: "not-listed", date: tradeDate },
}, rows);
cnStock.quoteEvidence = { tradeDate, time: "09:30:00", capturedAt: "2026-12-29T01:30:01Z", session: "连续竞价", finality: "日 K 定稿待核验" };

function cnCheck(price, previous) {
  const snapshot = {
    code: cnStock.symbol, date: tradeDate, time: "09:31:05", fetchedAt: cnNow.toISOString(), marketStatus: "交易中",
    minuteStatus: "ready", minuteCandles: [{ time: "09:31", close: price, volume: 3000000, open: 13.25, high: 13.62, low: 13.02, amount: 39650000 }],
    price, volume: 3050000, amount: 40300000, asks: [{ price: price + .01, volume: 200 }], source: "模拟核验",
  };
  return recordCandidateCheck(cnStock, checkCandidate(cnStock, snapshot, cnNow), previous);
}
const feed = (item, now) => ({
  market: item.market, tradeDate: item.quoteEvidence.tradeDate, fetchedAt: now.toISOString(), opportunities: [item], diagnostics: {},
});

test("同一 81 分候选始终按独立核验价判断失效，等于风险位也不分级，失效后反弹不恢复原计划", () => {
  assert.equal(cnStock.score, 81);
  assert.equal(cnStock.plan.stopPrice, 13.18);
  for (const price of [13.03, 13.17, 13.18, 13.19]) {
    const item = { ...cnStock, check: cnCheck(price) };
    const expired = price <= 13.18;
    const feeds = { CN: feed(item, cnNow) };
    const result = reviewPortfolioDiscovery(feeds, [], 6, cnNow);
    assert.equal(result.verified.CN, 1);
    assert.equal(result.invalid.length, Number(expired));
    assert.equal(candidateStage(item, cnNow) === "计划失效", expired);
    assert.equal(candidateDecision(item, false, cnNow).startsWith("失效"), expired);
    assert.equal(selectPortfolioDiscoveryIdeas(feeds, [], 6, cnNow).length, Number(!expired));
    const stale = new Date(+cnNow + 120_000);
    assert.equal(candidateStage(item, stale), "待分时核验");
    assert.match(candidateDecision(item, false, stale), /过期/);
    assert.match(candidateDecision(item, true, stale), /历史快照/);
    assert.equal(reviewPortfolioDiscovery(feeds, [], 6, stale).verified.CN, 0);
  }
  const rebound = cnCheck(13.60, cnCheck(13.03));
  assert.equal(rebound.firstStop.price, 13.03);
  assert.equal(candidateStage({ ...cnStock, check: rebound }, cnNow), "计划失效");
  assert.equal(cnCheck(13.60).firstStop, undefined);
});

const usStock = {
  ...cnStock, market: "US", currency: "USD", symbol: "XYZ", name: "样本", price: 13.6,
  limitStatus: undefined, volumeRatio: 3, confidence: 80, risk: 30,
  plan: { ...cnStock.plan, breakoutPrice: 13.5, watchHigh: 14, rewardRisk: 2 },
  audit: { ...cnStock.audit, lastBarDate: scoreDate },
  quoteEvidence: { tradeDate: scoreDate, session: "常规会话（日 K）", time: "", capturedAt: usNow.toISOString(), finality: "日 K 定稿待核验" },
};
const observation = {
  code: "XYZ", date: tradeDate, time: "10:00:00", fetchedAt: usNow.toISOString(), volume: 333, price: 13.77,
  source: "测试常规盘延时报价", amount: 4585, marketStatus: "交易中", quoteKind: "delayed", previousClose: 13.6,
};
const quote = { ...observation, crossCheck: { status: "matched", primary: observation, secondary: { ...observation, time: "10:00:18" } } };

test("美股独立核验保留两个交易日，前一日量比不能触发当日突破，报价从成交时点起计时", () => {
  const check = checkCandidate(usStock, quote, usNow);
  assert.equal(check.ready, true, check.reason);
  assert.equal(check.validUntil, Date.parse("2026-12-29T15:02:00Z"));
  const item = { ...usStock, check };
  const feeds = { US: feed(item, usNow) };
  assert.equal(candidateSnapshotIssue(feeds.US, usNow), "");
  assert.deepEqual(selectPortfolioDiscoveryIdeas(feeds, [], 6, usNow), [item]);
  assert.equal(item.quoteEvidence.tradeDate, scoreDate);
  assert.equal(item.check.date, tradeDate);
  assert.notEqual(candidateStage(item, usNow), "突破触发");
  assert.doesNotMatch(candidateDecision(item, false, usNow), /^触发/);
  assert.deepEqual(selectPortfolioDiscoveryIdeas(feeds, [], 6, new Date(check.validUntil)), []);
  assert.deepEqual(selectPortfolioDiscoveryIdeas({ US: feed(usStock, usNow) }, [], 6, usNow), []);
});

test("美股拒绝前收错位、日 K 回退、单源、矛盾、非同刻、过期、未来时间和收盘后的候选", () => {
  for (const change of [
    { code: "ABCD" }, { date: scoreDate }, { marketStatus: "盘后" }, { previousClose: 6.8 },
    { quoteKind: "daily-close" }, { quoteKind: "daily-bar" }, { volume: 0 }, { crossCheck: undefined },
    { crossCheck: { ...quote.crossCheck, status: "conflict" } }, { crossCheck: { ...quote.crossCheck, status: "incomparable" } },
    { crossCheck: { ...quote.crossCheck, secondary: { ...observation, volume: 334 } } },
    { crossCheck: { ...quote.crossCheck, secondary: { ...observation, time: "10:00:31" } } },
    { time: "09:58:30" }, { time: "10:00:31" }, { fetchedAt: new Date(+usNow + 1).toISOString() },
  ]) assert.equal(checkCandidate(usStock, { ...quote, ...change }, usNow).ready, false, JSON.stringify(change));
  assert.equal(checkCandidate({ ...usStock, audit: { lastBarDate: "2026-12-24" } }, quote, usNow).ready, false);
  for (const time of ["09:29:59", "16:00:00", "16:00:01"]) {
    const at = new Date(tradeDate + "T" + time + "-05:00");
    assert.ok(candidateSnapshotIssue(feed(usStock, at), at));
  }
  const round = { freshUntil: usNow.toISOString(), expiresAt: new Date(+usNow + 2000).toISOString() };
  assert.ok(candidateSnapshotIssue({ ...feed(usStock, usNow), diagnostics: { round } }, usNow));
});

const require = createRequire(import.meta.url);
const options = { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, module: ts.ModuleKind.CommonJS };
const read = name => readFileSync(new URL("../app/components/" + name + ".tsx", import.meta.url), "utf8");

function workbenchModule(current, now, fetch) {
  const modules = {
    react: { ...React, useState: initial => [initial?.feeds ? {
      feeds: { [current.market]: current }, markets: { CN: "ready", US: "ready" }, errors: {},
    } : typeof initial === "function" ? now : initial, () => {}] },
    "./AppSelect": { AppSelect: "app-select", SelectOption: "select-option" },
    "next/link": "a", "../lib/portfolioWorkbench": workbench, "../lib/security": security,
    "../features/portfolio/formatting": formatting, "../lib/requestDeadline": {},
    "../features/screener/useCandidateQuotes": { useCandidateQuotes: targets => targets && Object.fromEntries(
      targets.opportunities.map(item => [item.symbol, item.check])) },
    "../lib/screenerAssessment": assessment, "./PortfolioWorkbenchSummary.module.css": {},
  };
  const sandbox = { exports: {}, require: id => modules[id] ?? require(id), fetch };
  vm.runInNewContext(ts.transpileModule(read("PortfolioWorkbenchSummary"), { compilerOptions: options }).outputText, sandbox);
  return sandbox.exports;
}

test("工作台卡片标明评分与核验时点、核验通过和有效计数，日 K 研究单列入口", () => {
  const render = (item, now) => renderToStaticMarkup(React.createElement(workbenchModule(feed(item, now), now).default, {
    digest: workbench.buildPortfolioWorkbenchDigest([], {}, {}), watchlist: [], active: true,
  }));
  const invalid = render({ ...cnStock, check: cnCheck(13.03) }, cnNow);
  assert.match(invalid, /行情核验通过 1 只 · 计划有效 0 只/);
  assert.match(invalid, /09:31:05 核验价 ¥13.03 已触及失效位 ¥13.18/);
  assert.doesNotMatch(invalid, /[AB]级候选/);
  const valid = render({ ...cnStock, check: cnCheck(13.19) }, cnNow);
  assert.match(valid, /评分价 ¥13.60 · 2026-12-29 09:30:00/);
  assert.match(valid, /核验价 ¥13.19 · 2026-12-29 09:31:05/);
  assert.match(valid, /B级候选/);
  const research = render(usStock, usNow);
  assert.match(research, /美股收盘研究 · 评分截至 2026-12-28/);
  assert.match(research, /href="\/screener\?market=US"/);
  assert.doesNotMatch(research, /[AB]级候选|请重试或刷新/);
});

test("工作台优先读后台完成版本，显式刷新请求最新版本，仅 404 回退普通选股", async () => {
  const paths = [];
  let status = 200;
  const { readDiscoveryFeed } = workbenchModule(null, null, async path => {
    paths.push(path);
    return Response.json(feed(cnStock, cnNow), { status: path.includes("monitor") ? status : 200 });
  });
  const { signal } = new AbortController();
  await readDiscoveryFeed("CN", false, signal);
  await readDiscoveryFeed("CN", true, signal);
  status = 503;
  await assert.rejects(readDiscoveryFeed("CN", false, signal));
  status = 404;
  await readDiscoveryFeed("CN", false, signal);
  assert.deepEqual(paths, ["/api/screener?market=CN&source=monitor", "/api/screener?market=CN&source=monitor&snapshot=latest",
    "/api/screener?market=CN&source=monitor", "/api/screener?market=CN&source=monitor", "/api/screener?market=CN"]);
});

test("冲突报价区分请求和估值，单价保留厘美元精度，金额保留美分", () => {
  const home = ts.createSourceFile("PortfolioHome.tsx", read("PortfolioHome"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const code = home.statements.find(node => node.name?.text === "PortfolioDecisionBrief").getText(home);
  const env = { ...formatting, formatNumber, toneClass: () => "", styles: {}, exports: {}, require };
  vm.runInNewContext(ts.transpileModule(code + "\nthis.render=PortfolioDecisionBrief", { compilerOptions: options }).outputText, env);
  const stock = { code: "ABC", market: "US", currency: "USD", name: "示例" };
  const holdings = { "US:ABC": { ...stock, shares: 10000, cost: .002, updatedAt: "2026-12-23T02:00:00Z" } };
  const now = new Date(scoreDate + "T15:01:00Z");
  const base = {
    code: stock.code, date: scoreDate, time: "10:01:00", price: .003, high: .003, low: .003, open: .003, change: 0, changePct: 0,
    previousClose: .003, status: "ready", dailyFetch: "ready", realtimeFetch: "ready", fetchedAt: now.toISOString(),
    source: "测试源", quoteKind: "delayed", volume: 1000000,
    dailyHistory: { code: stock.code, market: "US", priceBasis: "不复权", covered: true, dataAt: "2026-12-24",
      observedAt: "2026-12-28 10:00:00", bars: new Map([["2026-12-24", { date: "2026-12-24", close: .003, volume: 10000, factor: 1 }]]) },
  };
  for (const conflict of [true, false]) {
    const quote = conflict ? { ...base, crossCheck: { status: "conflict", detail: "多源报价冲突" } } : base;
    const prices = reviewPortfolioPrices({ "US:ABC": quote }, holdings, now);
    const summary = buildPortfolioInsights([stock], holdings, prices);
    const digest = workbench.buildPortfolioWorkbenchDigest([stock], holdings, prices);
    assert.equal(summary.ready, 1);
    assert.equal(summary.priced, Number(!conflict));
    assert.equal(summary.priced, digest.quoteCoverage.priced);
    const html = renderToStaticMarkup(env.render({ summary }));
    assert.match(html, /行情请求成功 1\/1/);
    if (conflict) {
      assert.match(html, /可估值 0\/1/);
      assert.doesNotMatch(html, /100% 行情可用/);
      assert.equal(summary.bestHolding, null);
    } else {
      assert.match(html, /\$0\.003 \/ \$0\.002/);
      assert.match(html, /\+\$10\.00/);
    }
  }
  const reviewed = { "US:ABC": { ...base, partial: true } };
  const failed = { "US:ABC": { ...base, realtimeFetch: "error", quoteRefreshFailed: true } };
  const retained = buildPortfolioInsights([stock], holdings, reviewed, failed);
  assert.deepEqual([retained.ready, retained.failed, retained.priced], [0, 1, 1]);
  const coverage = workbench.buildPortfolioWorkbenchDigest([stock], holdings, reviewed, undefined, failed).quoteCoverage;
  assert.deepEqual([coverage.ready + coverage.partial, coverage.failed, coverage.priced], [0, 1, 1]);
});

test("选股与工作台在美股常规盘用 US 行情，隐藏时停止发起，迟到响应不能恢复过期状态", async () => {
  let now = usNow;
  let state;
  let verify;
  let resolve;
  let requests = 0;
  const document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const modules = {
    react: {
      useState: () => [state, value => { state = typeof value === "function" ? value(state) : value; }],
      useEffect: callback => callback(),
    },
    "../../lib/screenerAssessment": assessment,
    "../../lib/candidateQuote": { recordCandidateCheck, checkCandidate: (item, snapshot) => checkCandidate(item, snapshot, now) },
    "../../lib/marketCadence": { pollMarket: (_, markets, interval, tick) => {
      assert.equal(markets.join(), "US");
      assert.equal(interval, 15000);
      verify = tick;
      return () => {};
    } },
    "../../lib/realtimeFeed": { realtimeFeed: { request(stock) {
      requests++;
      assert.equal(stock.market, "US");
      assert.equal(stock.code, usStock.symbol);
      return new Promise(done => { resolve = done; });
    } } },
  };
  const env = { exports: {}, require: name => modules[name], AbortController, document, window: {},
    Date: class extends Date { constructor() { super(+now); } } };
  const source = readFileSync(new URL("../app/features/screener/useCandidateQuotes.ts", import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: options }).outputText, env);
  const current = feed(usStock, now);
  env.exports.useCandidateQuotes(current, null, true);
  assert.equal(requests, 0);
  env.exports.useCandidateQuotes(current, null, false);
  resolve(quote);
  await new Promise(done => setImmediate(done));
  assert.equal(state.checks.XYZ.ready, true);
  document.hidden = true;
  await verify();
  assert.equal(requests, 1);
  assert.equal(state.checks.XYZ.ready, false);
  document.hidden = false;
  const delayed = verify();
  now = new Date(+usNow + 300000);
  resolve(quote);
  await delayed;
  assert.equal(state.checks.XYZ.ready, false);
  await verify();
  assert.equal(requests, 2);
});
