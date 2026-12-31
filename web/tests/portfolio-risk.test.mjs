import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { readHoldingDailyHistory } from "../app/lib/holdingDailyLevels.ts";
import { parseMarketCsv } from "../app/lib/market.ts";
import { officialUSCloses } from "../app/lib/usCloseEvidence.ts";
import { updatePortfolioFeeds } from "../app/features/portfolio/portfolioClose.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { buildPortfolioRisk, buildRiskCoverage, riskCorrelation } from "../app/features/portfolio/portfolioRisk.ts";

const day = "2026-12-28";
const now = new Date(day + "T22:00:00Z"); // 17:00 ET and before the next CN opening.
const codes = ["000001", "000002"];
const holding = (code, shares = 100, market = "CN") => ({
  code, name: code + " 测试", market, shares, cost: 100, updatedAt: "2026-12-11T01:00:00Z",
});
const holdings = Object.fromEntries(codes.map(code => [code, holding(code)]));
const alternating = i => i % 2 ? -0.01 : 0.01;
const approx = (x, y) => assert.ok(Number.isFinite(x) && Math.abs(x - y) < 1e-9, String(x) + " ≠ " + y);

function quote(code, move = alternating, market = "CN") {
  const dates = [...previousEquitySessions(market, day, 120).reverse(), day];
  // Anchor each path at the same price so equal share counts have equal weights.
  const prices = Array(dates.length).fill(100);
  for (let i = dates.length - 2; i >= 0; i--) prices[i] = prices[i + 1] / (1 + move(i));
  const bars = new Map(dates.map((date, i) => [date, {
    date, open: prices[i], high: prices[i], low: prices[i], close: prices[i], volume: 500, factor: 1,
  }]));
  const us = market === "US";
  const fetchedAt = day + (us ? "T21:00:30Z" : "T07:00:30Z");
  return {
    ...bars.get(day), code, time: us ? "16:00:00" : "15:00:00", source: "quote", status: "ready",
    price: 100, previousClose: prices.at(-2), fetchedAt, realtimeFetch: "ready", dailyFetch: "ready",
    dailyHistory: { code, market, dataAt: day, bars, covered: true, priceBasis: "不复权", source: "test",
      observedAt: day + (us ? " 16:00:20" : " 15:00:20"), updatedAt: fetchedAt },
  };
}

function analyze(raw, book = holdings, days = 60, at = now) {
  return buildPortfolioRisk(book, reviewPortfolioPrices(raw, book, at), raw, days, at);
}

test("current value weights and sample covariances reconcile, including hedges above 100% and below zero", () => {
  const quotes = { "000001": quote("000001"), "000002": quote("000002", i => -0.5 * alternating(i)) };
  const [group] = analyze(quotes);
  assert.deepEqual(group.excluded, []);
  assert.equal(group.days, 60);
  assert.equal(group.first, previousEquitySessions("CN", day, 60).at(-1));
  const [a, b] = group.rows;
  approx(a.weight, 0.5);
  approx(a.varianceShare, 2);
  approx(b.varianceShare, -1);
  approx(group.dailyVolatility, 0.0025 * Math.sqrt(60 / 59));
  approx(riskCorrelation(a.deviations, b.deviations), -1);
  const [larger] = analyze(quotes, { ...holdings, "000001": holding("000001", 300) }, 120);
  approx(larger.rows[0].weight, 0.75);
  approx(larger.rows[0].varianceShare, 1.2);
  approx(larger.rows[1].varianceShare, -0.2);
  assert.equal(larger.days, 120);
});

test("uncorrelated assets contribute by variance, zero variance leaves contribution and undefined correlations blank", () => {
  const [group] = analyze({ "000001": quote("000001"), "000002": quote("000002", i => i % 4 < 2 ? 0.02 : -0.02) });
  const [a, b] = group.rows;
  approx(a.varianceShare, 0.8);
  approx(b.varianceShare, 0.2);
  approx(riskCorrelation(a.deviations, b.deviations), 0);
  const [flat] = analyze({ "000001": quote("000001", () => 0), "000002": quote("000002", () => 0) });
  assert.equal(flat.dailyVolatility, null);
  assert.ok(flat.rows.every(row => row.varianceShare === null));
  assert.equal(riskCorrelation(flat.rows[0].deviations, flat.rows[1].deviations), null);
  const [hedged] = analyze({ "000001": quote("000001"), "000002": quote("000002", i => -alternating(i)) });
  assert.equal(hedged.rows[0].varianceShare, null);
  approx(riskCorrelation(hedged.rows[0].deviations, hedged.rows[1].deviations), -1);
});

test("holdings only, separate currencies, no truncation at 60 and no hidden removal of unpriced holdings", () => {
  const book = { ...holdings, "US:QQQ": holding("QQQ", 10, "US") };
  const [cn, us] = analyze({ "000001": quote("000001"), "US:QQQ": quote("QQQ", alternating, "US"), "000003": quote("000003") }, book);
  assert.deepEqual([cn.currency, cn.total, cn.priced, cn.coverage, cn.rows.length], ["CNY", 2, 1, 1, 1]);
  assert.match(cn.excluded[0].reason, /报价/);
  assert.equal(us.currency, "USD");
  assert.equal(us.rows[0].key, "US:QQQ");
  approx(us.rows[0].varianceShare, 1);
  const many = Array.from({ length: 200 }, (_, i) => String(600000 + i));
  const [all] = analyze(Object.fromEntries(many.map(k => [k, quote(k)])), Object.fromEntries(many.map(k => [k, holding(k)])));
  assert.equal(all.rows.length, 200);
  approx(all.rows.reduce((s, r) => s + r.varianceShare, 0), 1);
  approx(all.rows[199].weight, 1 / 200);
});

test("rebuild returns from raw closes and factors, never assume one or mix a replacement chart into verified history", () => {
  const split = quote("000002");
  for (const bar of [...split.dailyHistory.bars.values()].slice(0, 95)) {
    bar.close *= 2;
    bar.factor *= 2;
  }
  const quotes = { "000001": quote("000001"), "000002": split };
  const [adjusted] = analyze(quotes);
  approx(adjusted.rows[0].varianceShare, 0.5);
  approx(riskCorrelation(...adjusted.rows.map(row => row.deviations)), 1);
  const first = updatePortfolioFeeds({}, () => quotes, now);
  const failed = updatePortfolioFeeds(first, prev => ({ ...prev, "000002": {
    ...prev["000002"], realtimeFetch: "error", quoteRefreshFailed: true, candles: [],
  } }), now);
  const [preserved] = analyze(failed);
  assert.ok(preserved.rows.find(row => row.code === "000002").retained);
  approx(preserved.rows[0].varianceShare, 0.5);
});

test("missing sessions, absent factors, weak evidence and unverified actions reduce coverage without bridging a gap", () => {
  // Before acquisition, an uncertain adjustment impairs history only.
  const middle = previousEquitySessions("CN", day, 20).at(-1);
  for (const tamper of [
    h => h.bars.delete(middle),
    h => { h.bars.get(middle).volume = 0; },
    h => { delete h.bars.get(middle).factor; },
    h => { h.bars.get(middle).factor = -3; },
    h => { h.unverifiedDates = [middle]; },
    h => { h.adjustmentGap = true; },
    h => { h.observedAt = day + " 14:59:00"; },
  ]) {
    const bad = quote("000002");
    tamper(bad.dailyHistory);
    const [group] = analyze({ "000001": quote("000001"), "000002": bad });
    assert.deepEqual([group.priced, group.coverage], [2, 0.5]);
    assert.equal(group.excluded[0].key, "000002");
    assert.equal(group.rows.length, 1);
  }
  // An unresolved split since acquisition makes the share basis unusable even for valuation.
  const unresolved = quote("000002");
  unresolved.dailyHistory.unverifiedDates = ["2026-12-15"];
  const [blocked] = analyze({ "000001": quote("000001"), "000002": unresolved });
  assert.deepEqual([blocked.priced, blocked.total, blocked.rows.length], [1, 2, 1]);
  assert.match(blocked.excluded[0].reason, /股数口径待核验/);
  for (const change of [{ adjustmentUnavailable: true }, { officialCloses: [{ code: "QQQ", date: "2026-12-15", price: 10 }] }]) {
    const q = quote("QQQ", alternating, "US");
    Object.assign(q.dailyHistory, change);
    const [us] = analyze({ "US:QQQ": q }, { "US:QQQ": holding("QQQ", 10, "US") });
    assert.equal(us.days, 0);
    assert.equal(us.rows.length, 0);
    assert.match(us.excluded[0].reason, /复权|冲突/);
  }
});

test("intraday uses previous completed session and rejects stale marks, fallback marks and conflicting providers", () => {
  const at = new Date(day + "T02:00:00Z");
  const active = { ...quote("000001"), time: "10:00:00", fetchedAt: at.toISOString() };
  active.dailyHistory.observedAt = day + " 09:59:00";
  active.dailyHistory.bars.get(day).factor = 0;
  const [intraday] = analyze({ "000001": active }, holdings, 60, at);
  assert.equal(intraday.last, "2026-12-25");
  assert.equal(intraday.rows.length, 1);
  for (const patch of [{ time: "09:55:00" }, { quoteKind: "daily-bar" }, { quoteRefreshFailed: true },
    { crossCheck: { status: "conflict" } }, { code: "000002" }, { price: null }]) {
    const [group] = analyze({ "000001": { ...active, ...patch } }, holdings, 60, at);
    assert.deepEqual([group.coverage, group.priced, group.rows.length], [null, 0, 0]);
  }
});

test("a subsequent price conflict disqualifies an otherwise retained, independently verified close", () => {
  const book = { "000001": holdings["000001"] };
  const ready = updatePortfolioFeeds({}, () => ({ "000001": quote("000001") }), now);
  assert.ok(ready["000001"].closeProof);
  const failed = updatePortfolioFeeds(ready, prev => ({ "000001": {
    ...prev["000001"], realtimeFetch: "error", quoteRefreshFailed: true,
  } }), now);
  assert.equal(analyze(failed, book)[0].rows[0].retained, true);
  const conflict = updatePortfolioFeeds(failed, prev => ({ "000001": {
    ...prev["000001"], realtimeFetch: "ready", quoteRefreshFailed: false, crossCheck: { status: "conflict" },
  } }), now);
  const [group] = analyze(conflict, book);
  assert.deepEqual([group.rows.length, group.priced, group.coverage], [0, 0, null]);
  assert.match(group.excluded[0].reason, /冲突/);
});

test("a retained valuation cannot hide a later official close dispute in the selected risk window", () => {
  const key = "US:QQQ", book = { [key]: holding("QQQ", 10, "US") };
  const ready = updatePortfolioFeeds({}, () => ({ [key]: quote("QQQ", alternating, "US") }), now);
  const refreshed = date => {
    const observedAt = day + " 16:20:00";
    const officialCloses = officialUSCloses(JSON.stringify([{
      code: "QQQ", date, venue: "Nasdaq", price: 97, publishedAt: day + "T21:15:00Z", reference: "mock",
    }]), "QQQ", observedAt);
    assert.equal(officialCloses.length, 1);
    return updatePortfolioFeeds(ready, prev => ({ [key]: {
      ...prev[key], realtimeFetch: "error", quoteRefreshFailed: true,
      dailyHistory: { ...prev[key].dailyHistory, observedAt, updatedAt: now.toISOString(), officialCloses },
    } }), now);
  };
  const raw = refreshed("2026-12-15");
  assert.ok(raw[key].retainedClose);
  const [group] = analyze(raw, book);
  assert.deepEqual([group.priced, group.rows.length, group.coverage], [1, 0, 0]);
  assert.match(group.excluded[0].reason, /2026-12-15 收盘价冲突/);
  const older = refreshed(previousEquitySessions("US", day, 70).at(-1));
  assert.equal(analyze(older, book, 60)[0].rows[0].retained, true);
  assert.equal(analyze(older, book, 120)[0].rows.length, 0);
});

test("provider CSV → raw holding history → reviewed adjusted returns uses each split factor exactly once", () => {
  const code = "000002", source = quote(code);
  const bars = [...source.dailyHistory.bars.values()].slice(-61);
  const meta = ["#META,价格口径=前复权,成交数据级别=HTTPS日K聚合行情,采集时间=" + source.fetchedAt];
  const rows = ["交易日期,成交时间,股票代码,原始成交价格(元),前复权成交价格(元),成交量(股)"];
  bars.forEach(({ date, close }, index) => {
    const factor = index < 30 ? 2 : 1;
    meta.push(["#DAY", "交易日期=" + date, "前复权因子=" + factor].join(","));
    for (const time of ["09:30:00", "10:30:00", "14:00:00", "15:00:00"]) {
      rows.push([date, time, code, close * factor, close, 125].join(","));
    }
  });
  const csv = meta.concat(rows).join("\n");
  source.dailyHistory = readHoldingDailyHistory(parseMarketCsv(csv), code, "CN", "测试", source.fetchedAt, csv);
  const raw = { "000001": quote("000001"), "000002": source };
  const [group] = analyze(raw);
  assert.deepEqual(group.excluded, []);
  approx(group.rows[0].varianceShare, 0.5);
  approx(riskCorrelation(...group.rows.map(row => row.deviations)), 1);
  const [insufficient] = analyze(raw, holdings, 120);
  assert.equal(insufficient.rows.length, 1);
  assert.match(insufficient.excluded[0].reason, /缺有效收盘/);
});

test("risk panel exposes group coverage, signed shares, reference selector, correlations and per-holding reasons", () => {
  const require = createRequire(import.meta.url);
  const file = readFileSync(new URL("../app/features/portfolio/PortfolioRiskPanel.tsx", import.meta.url), "utf8");
  const modules = {
    "../../components/AppSelect": { AppSelect: "app-select", SelectOption: "select-option" },
    "./portfolioRisk": { riskCorrelation, buildPortfolioRisk }, "./PortfolioRiskPanel.module.css": {},
  };
  const sandbox = { exports: {}, require: id => modules[id] ?? require(id) };
  const compilerOptions = { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, module: ts.ModuleKind.CommonJS };
  const share = readFileSync(new URL("../app/features/portfolio/RiskShareBar.tsx", import.meta.url), "utf8");
  const component = { exports: {}, require: id => id === "./RiskShareBar.module.css" ? {} : require(id) };
  vm.runInNewContext(ts.transpileModule(share, { compilerOptions }).outputText, component);
  modules["./RiskShareBar"] = component.exports;
  vm.runInNewContext(ts.transpileModule(file, { compilerOptions }).outputText, sandbox);
  const [group] = analyze({ "000001": quote("000001"), "000002": quote("000002", i => -0.5 * alternating(i)) },
    { ...holdings, "000003": holding("000003") });
  const html = renderToStaticMarkup(React.createElement(sandbox.exports.PortfolioRiskGroup, { group, open() {} }));
  for (const label of ["有效报价 2/3", "仅分析已纳入持仓", "占有效报价市值 100.00%", "CNY 相关性对照",
    "不能代表全仓", "1 只市值未知", "样本内风险贡献", "样本日波动率",
    "200.00%", "-100.00%", "抵消波动", "-1.000", "000003", "缺少有效报价"]) assert.ok(html.includes(label), label);
  const missing = quote("SOXL", alternating, "US");
  missing.dailyHistory.bars.delete(previousEquitySessions("US", day, 10).at(-1));
  const [us] = analyze({ "US:QQQ": quote("QQQ", alternating, "US"), "US:SOXL": missing },
    { "US:QQQ": holding("QQQ", 10, "US"), "US:SOXL": holding("SOXL", 90, "US") });
  const markup = renderToStaticMarkup(React.createElement(sandbox.exports.PortfolioRiskGroup, { group: us, open() {} }));
  assert.match(markup, /SOXL 市值最大，占有效报价市值 90.00%.*缺有效收盘.*样本内风险贡献/);
});

test("a short history discloses observed and required closes without assuming the listing date", () => {
  const source = quote("000002");
  source.dailyHistory.bars = new Map([...source.dailyHistory.bars].slice(-24));
  for (const days of [60, 120]) {
    const [group] = analyze({ "000001": quote("000001"), "000002": source }, holdings, days);
    assert.equal(group.scope, "partial");
    assert.equal(group.dailyVolatility, null);
    assert.ok(group.excluded[0].reason.includes("24/" + (days + 1) + " 根"));
  }
});

test("the workbench exposes excluded capital, unknown values and damaged minutes above the tabs", () => {
  const source = readFileSync(new URL("../app/features/portfolio/RiskCoverage.tsx", import.meta.url), "utf8");
  const modules = {
    "./portfolioRisk": { buildRiskCoverage: (book, quotes, feeds) => buildRiskCoverage(book, quotes, feeds, now) },
    "../../lib/security": { marketOf: h => h.market },
    "../../lib/minuteQuality": { minuteIssueText: () => "分钟缺口" },
    "./PortfolioChecks.module.css": {},
  };
  const load = createRequire(import.meta.url);
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText,
  { exports, require: name => modules[name] ?? load(name) });
  const book = { "US:A": holding("A", 65, "US"), "US:B": holding("B", 35, "US"), "US:C": holding("C", 20, "US") };
  const feeds = { "US:A": quote("A", alternating, "US"), "US:B": quote("B", alternating, "US") };
  feeds["US:B"].dailyHistory.unverifiedDates = ["2026-11-23"]; // Before the position, inside the risk window.
  feeds["US:B"].minuteFetch = { status: "gap" };
  const view = paused => renderToStaticMarkup(React.createElement(exports.default, {
    holdings: book, quotes: reviewPortfolioPrices(feeds, book, now), feeds, paused, retry() {},
  }));
  const markup = view(false);
  assert.match(markup, /全仓波动率不可用/);
  assert.match(markup, /市值未知/);
  assert.match(markup, /最大缺口 B 35.00%/);
  assert.match(markup, /分钟缺口/);
  assert.match(view(true), /暂停计算/);
  const page = readFileSync(new URL("../app/components/PortfolioHome.tsx", import.meta.url), "utf8");
  assert.ok(page.indexOf("<RiskCoverage ") > 0 && page.indexOf("<RiskCoverage ") < page.indexOf("<WorkspaceTabs "));
});

test("a reviewed after-hours valuation is distinct from both missing value and eligible risk capital", () => {
  const late = { ...quote("000002"), time: "15:28:00", fetchedAt: day + "T07:28:30Z",
    dailyHistory: undefined, dailyFetch: "loading" };
  const feeds = { "000001": quote("000001"), "000002": late };
  const reviewed = reviewPortfolioPrices(feeds, holdings, now);
  const [summary] = buildRiskCoverage(holdings, reviewed, feeds, now);
  assert.deepEqual([summary.count, summary.priced, summary.total, summary.coverage, summary.valuationOnly], [1, 1, 2, 1, 1]);
  assert.equal(summary.excluded[0].quotedAt, day + " 15:28:00");
  assert.equal(summary.excluded[0].pricedWeight, null);
  for (const days of [20, 60, 120]) {
    const [group] = buildPortfolioRisk(holdings, reviewed, feeds, days, now);
    assert.equal(group.dailyVolatility, null);
    assert.match(group.warning, /1 只可估值，风险权重待核验/);
    assert.doesNotMatch(group.warning, /市值未知/);
    assert.match(group.excluded[0].reason, /报价时点不在沪深成交时段/);
  }
  const [mixed] = analyze(feeds, { ...holdings, "000003": holding("000003") });
  assert.match(mixed.warning, /1 只可估值.*1 只市值未知/);
  const [blocked] = buildRiskCoverage(holdings, { ...reviewed, "000002": {
    ...reviewed["000002"], priceReview: { valuationBlocked: true },
  } }, feeds, now);
  assert.equal(blocked.valuationOnly, 0);
  const [restored] = analyze({ ...feeds, "000002": quote("000002") });
  assert.equal(restored.scope, "full");
  assert.equal(restored.warning, null);
});

test("session-ineligible prints cannot skew priced capital, including US half days and CN lunch", () => {
  const book = { "US:QQQ": holding("QQQ", 10, "US"), "US:SOXL": holding("SOXL", 90, "US") };
  const feeds = { "US:QQQ": quote("QQQ", alternating, "US"), "US:SOXL": { ...quote("SOXL", alternating, "US"),
    time: "16:12:00", fetchedAt: day + "T21:12:30Z" } };
  const [g] = analyze(feeds, book);
  assert.deepEqual([g.priced, g.unpriced, g.coverage, g.scope, g.dailyVolatility], [1, 1, 1, "partial", null]);
  assert.equal(g.excluded[0].pricedWeight, null);
  assert.match(g.excluded[0].reason, /美股常规时段/);
  for (const [market, date, time, stamp, priced] of [
    ["US", day, "09:29:59", "14:30:30", 0], ["US", day, "09:30:00", "14:30:30", 1],
    ["US", "2026-12-24", "13:00", "18:00:30", 1], ["US", "2026-12-24", "13:00:01", "18:00:30", 0],
    ["CN", day, "09:25:00", "01:30:30", 1], ["CN", day, "09:25:01", "01:30:30", 0],
    ["CN", day, "11:30", "04:12:30", 1], ["CN", day, "12:12:00", "04:12:30", 0],
    ["CN", day, "15:01", "07:01:30", 0],
  ]) {
    const code = market === "US" ? "SOXL" : "000001";
    const key = market === "US" ? "US:SOXL" : code;
    const at = new Date(date + "T" + stamp + "Z");
    const q = { ...quote(code, alternating, market), time, date, fetchedAt: at.toISOString(), dailyHistory: undefined };
    const [group] = analyze({ [key]: q }, { [key]: holding(code, 10, market) }, 60, at);
    assert.equal(group.priced, priced, market + " " + time);
  }
  const fixed = { ...quote("000001"), time: "15:01:00", fetchedAt: day + "T07:01:00Z", minuteStatus: "ready",
    minuteCandles: [{ time: "15:00", close: 100, volume: 1 }], minuteFetchedAt: day + "T07:00:30Z" };
  assert.equal(analyze({ "000001": fixed })[0].rows.length, 1);
});

test("a corrupt acquisition stamp or overflow in the variance calculation excludes that history only", () => {
  for (const bad of [
    h => { h.observedAt = day + " 15:90:00"; },
    h => { h.bars.get(previousEquitySessions("CN", day, 20).at(-1)).factor = 1e-200; },
  ]) {
    const q = quote("000002");
    bad(q.dailyHistory);
    const [g] = analyze({ "000001": quote("000001"), "000002": q });
    assert.deepEqual([g.priced, g.coverage, g.scope, g.dailyVolatility], [2, 0.5, "partial", null]);
    assert.ok(g.sampleDailyVolatility > 0);
  }
});

test("workbench risk coverage matches the full analysis without returning individual risk vectors", () => {
  const book = { "US:ABC": holding("ABC", 10, "US"), "US:XYZ": holding("XYZ", 90, "US") };
  const feeds = { "US:ABC": quote("ABC", alternating, "US"), "US:XYZ": quote("XYZ", alternating, "US") };
  for (const status of ["ready", "error"]) {
    feeds["US:XYZ"].dailyFetch = status;
    const reviewed = reviewPortfolioPrices(feeds, book, now);
    const [full] = buildPortfolioRisk(book, reviewed, feeds, 60, now);
    const [short] = buildRiskCoverage(book, reviewed, feeds, now);
    assert.equal(short.count, full.rows.length);
    for (const key of ["market", "total", "priced", "unpriced", "excluded", "coverage"])
      assert.deepEqual(short[key], full[key]);
    assert.ok(!("inputs" in short) && !("rows" in short));
  }
});
