import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import { emptyFinancialDataset, parseFinancialResponse } from "../app/lib/financials.ts";
import { emptyNewsDataset } from "../app/lib/news.ts";
import { backtestGuideSignals, buildResearchReport } from "../app/lib/research.ts";
import { buildResearchEvidence, dailyProvider, evidenceMarkdown } from "../app/lib/researchEvidence.ts";

const now = new Date("2026-12-24T19:00:00Z");
const day = "2026-12-24";
const success = { phase: "success" };

function inputs(market = "CN") {
  const us = market === "US";
  const code = us ? "TEST" : "600000";
  const stamp = us ? "2026-12-24T18:10:00Z" : "2026-12-24T07:10:00Z";
  const time = us ? "13:00:00" : "15:00:00";
  const bar = { date: day, open: 80, high: 85, low: 75, close: 84, volume: 10000 };
  const history = { code, market, priceBasis: "不复权", bars: new Map([[day, bar]]), source: "日线来源",
    covered: true, observedAt: day + " " + time, updatedAt: stamp, dataAt: day };
  const quote = { ...bar, code, price: bar.close, previousClose: 78, time, fetchedAt: stamp, source: "行情来源" };
  const data = emptyFinancialDataset();
  data.code = code;
  data.source = us ? "SEC" : "东方财富";
  data.fetchedAt = "2026-12-23T16:00:00Z";
  Object.assign(data.snapshot, { asOfDate: day, totalMarketCap: 84000, closePrice: 84, totalShares: 1000, pb: 2.4, peTtm: 16 });
  data.valuationEvidence = { code, market, asOfDate: day, source: "估值来源", fetchedAt: stamp,
    currency: us ? "USD" : "CNY", time: us ? "12:15:00" : undefined, sharesFiled: us ? "2026-11-12" : undefined };
  data.analysis.latestReportDate = "2026-09-30";
  data.analysis.periods = [{ reportDate: "2026-09-30", noticeDate: "2026-10-21", balance: { parentEquity: 35000 } }];
  return { code, market, observations: { quote, history }, marketLoad: success, financialDataset: data,
    financialLoad: success, priceBasis: "前复权" };
}

function report(input) {
  const candles = [{ date: day, key: day, close: 42 }];
  return buildResearchReport({ ...input, candles, timeframe: "1d", newsDataset: emptyNewsDataset(),
    generatedAt: now.toISOString(), backtest: backtestGuideSignals(candles, { guidePoints: [] }) });
}

test("CN stock report preserves the raw vs adjusted close, financial version, units and exact PB inputs", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs();
  const { code, snapshot, analysis } = input.financialDataset;
  input.financialDataset = parseFinancialResponse({ result: { data: [{
    SECURITY_CODE: code, REPORT_DATE: "2026-09-30", NOTICE_DATE: "2026-10-21", PARENTNETPROFIT: 1,
  }] } }, code, snapshot, analysis);
  const body = report(input);
  assert.match(body, /最新收盘：42.000/);
  assert.match(body, /2026-12-24 · 84.000 CNY/);
  assert.match(body, /开 80 · 高 85 · 低 75 · 收 84 CNY/);
  assert.match(body, /2026-09-30 期末 · 已知披露日 2026-10-21/);
  assert.match(body, /总市值 84000 CNY ÷ 归母权益 35000 CNY = 2.4000 倍/);
  assert.match(body, /交易所时间（北京）.*规则 v1/);
  assert.match(body, /日线来源.*不复权/);
  assert.match(body, /RPT.*VALUEANALYSIS/);
  input.financialDataset.analysis.periods[0].balance.parentEquity = 0;
  assert.doesNotMatch(report(input), /2\.40 倍|2\.4000 倍/);
});

test("US early close evidence separates quote time, SEC retrieval and the share-count filing", () => {
  const input = inputs("US");
  const evidence = buildResearchEvidence(input, now);
  assert.equal(evidence.close.status, "checked");
  assert.equal(evidence.valuation.status, "checked");
  const text = evidenceMarkdown(evidence).join("\n");
  assert.match(text, /2026-12-24 13:00:00/);
  assert.match(text, /2026-12-24 12:15:00 · 采集 2026-12-24T18:10:00Z/);
  assert.match(text, /已知披露日 2026-10-21 · 采集 2026-12-23T16:00:00Z/);
  assert.match(text, /84 USD × 1000 股（申报 2026-11-12）/);
  assert.match(text, /本地同源计算/);
  for (const change of [{ sharesFiled: "2026-12-25" }, { sharesFiled: day }, { time: "13:12:00" }, { time: undefined }]) {
    Object.assign(input.financialDataset.valuationEvidence, { time: "12:15:00", sharesFiled: "2026-11-12" }, change);
    assert.equal(buildResearchEvidence(input, now).valuation.status, "unavailable");
  }
});

test("US valuation respects the regular session and same-time close even on a half day", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs("US");
  const { valuationEvidence, snapshot } = input.financialDataset;
  valuationEvidence.time = "13:00:00";
  assert.equal(buildResearchEvidence(input, now).valuation.status, "checked");
  Object.assign(snapshot, { closePrice: 42, totalMarketCap: 42000, pb: 1.2 });
  const conflict = report(input);
  assert.match(conflict, /估值快照与同日常规收盘不一致/);
  assert.match(conflict, /同日常规收盘 84 USD/);
  assert.doesNotMatch(conflict, /PE TTM|股息率 TTM|1\.20 倍|计算过程/);
  for (const time of ["03:00:00", "09:29:59", "13:00:01", "13:09:00"]) {
    valuationEvidence.time = time;
    const body = report(input);
    assert.match(body, /美股估值报价缺少有效常规时段证据/);
    assert.doesNotMatch(body, /PE TTM|股息率 TTM|1\.20 倍|计算过程/);
  }
  for (const time of ["09:30:00", "12:15:00", "12:59:59"]) {
    valuationEvidence.time = time;
    assert.equal(buildResearchEvidence(input, now).valuation.status, "checked");
  }
});

test("receipt cannot precede acquisition and a retained check cannot precede either input", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs();
  input.observations.history.updatedAt = "2026-12-20T10:01:02Z";
  assert.match(report(input), /日 K 采集、接收与收盘核验时刻先后不符/);
  input.observations.history.updatedAt = "2026-12-24T07:00:01Z";
  input.observations.retainedAt = "2026-12-24T07:01:01Z";
  assert.equal(buildResearchEvidence(input, now).close.status, "unavailable");
  input.observations.retainedAt = "2026-12-24T07:10:01Z";
  assert.equal(buildResearchEvidence(input, now).close.status, "checked");
});

test("missing PB inputs leave other supported multiples intact, missing price evidence suspends valuation", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs();
  input.financialDataset.snapshot.pb = null;
  assert.match(report(input), /PE TTM：16\.00/);
  assert.match(report(input), /PB 暂停引用/);
  delete input.financialDataset.valuationEvidence;
  assert.doesNotMatch(report(input), /PE TTM|股息率 TTM/);
});

test("wrong units, dates, mixed identities and incomplete reports cannot produce PB proof", () => {
  for (const invalidate of [
    d => { d.valuationEvidence.currency = "USD"; }, d => { d.valuationEvidence.asOfDate = "2026-12-23"; },
    d => { d.valuationEvidence.market = "US"; }, d => { d.valuationEvidence.code = "000001"; },
    d => { d.valuationEvidence = undefined; }, d => { d.analysis.periods[0].noticeDate = "2026-12-25"; },
    d => { d.analysis.periods[0].noticeDate = ""; }, d => { d.analysis.periods.push(d.analysis.periods[0]); },
    d => { d.snapshot.pb = NaN; }, d => { d.snapshot.totalMarketCap = null; },
    d => { d.analysis.periods[0].balance.parentEquity = -40; }, d => { d.fetchedAt = "2027-01-01T00:00:00Z"; },
    d => { d.code = "000001"; }, d => { d.valuationEvidence.source = ""; },
    d => { d.fetchedAt = "2026-11-31T01:00:00Z"; },
  ]) {
    const input = inputs();
    invalidate(input.financialDataset);
    const evidence = buildResearchEvidence(input, now);
    assert.notEqual(evidence.valuation.status, "checked");
    assert.doesNotMatch(evidenceMarkdown(evidence).join("\n"), /2\.40|NaN|Infinity/);
  }
  for (const change of [{ isFund: true }, { financialLoad: { phase: "error" } }, { pricePending: true }]) {
    assert.equal(buildResearchEvidence({ ...inputs(), ...change }, now).valuation.status, "unavailable");
  }
});

test("daily source is the provider on the original CSV and an unverified close is labelled separately", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  assert.equal(dailyProvider("#META,价格口径=前复权,数据来源=新浪公开K线\n日线"), "新浪公开K线");
  assert.equal(dailyProvider("#META,市场=US", "新浪美股日K · 前复权"), "新浪美股日K");
  const input = inputs();
  input.marketLoad = { ...success, cachedAt: input.observations.history.updatedAt };
  assert.match(report(input), /缓存保存 2026-12-24T07:10:00Z/);
  input.observations.history.source = dailyProvider("#META,市场=CN", "前复权");
  assert.match(report(input), /常规收盘未核验/);
  assert.doesNotMatch(report(input), /最新收盘：/);
});

test("a failed or pending daily refresh cannot erase a conflict or authorize a stale valuation", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs();
  for (const pending of [{ pricePending: true }, { priceBasis: "权益待核验" }]) {
    const body = report({ ...input, ...pending });
    assert.match(body, /暂停引用估值/);
    assert.doesNotMatch(body, /PE TTM|股息率 TTM|2\.40|计算过程/);
  }
  const { quote } = input.observations;
  quote.crossCheck = { status: "conflict", detail: "同刻成交量冲突", primary: { ...quote, provider: "甲源" },
    secondary: { ...quote, provider: "乙源", volume: 555, amount: 45000 } };
  for (const phase of ["loading", "error", "success"]) {
    const body = report({ ...input, marketLoad: { phase } });
    assert.match(body, /同刻成交量冲突/);
    assert.match(body, /乙源.*成交 555 股.*成交额 45000 CNY/);
    assert.match(body, /暂停引用估值/);
    assert.doesNotMatch(body, /PE TTM|股息率 TTM|2\.40|计算过程/);
  }
});

test("only a same-day post-close CN valuation can conflict with a final raw close", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs();
  const { snapshot, valuationEvidence } = input.financialDataset;
  snapshot.closePrice = 42;
  const body = report(input);
  assert.match(body, /估值快照与同日常规收盘不一致/);
  assert.match(body, /同日常规收盘 84 CNY/);
  assert.doesNotMatch(body, /PE TTM|股息率 TTM|2\.40|计算过程/);
  assert.match(body, /共识别 0 个去重信号/);
  valuationEvidence.fetchedAt = "2026-12-24T06:59:59Z";
  assert.equal(buildResearchEvidence(input, now).valuation.status, "checked");
  snapshot.asOfDate = valuationEvidence.asOfDate = "2026-12-23";
  assert.equal(buildResearchEvidence(input, now).valuation.status, "checked");
  const us = inputs("US");
  Object.assign(us.financialDataset.snapshot, { closePrice: 42, totalShares: 2000 });
  assert.equal(buildResearchEvidence(us, now).valuation.status, "checked");
});

test("cross-source disagreement pauses chart, PB and backtest while exposing both source observations", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs();
  const { quote } = input.observations;
  quote.crossCheck = { status: "conflict", detail: "同刻报价冲突", primary: { ...quote, provider: "甲源" },
    secondary: { ...quote, provider: "乙源", price: 82 } };
  const body = report(input);
  assert.match(body, /同刻报价冲突/);
  assert.match(body, /甲源.*84 CNY/);
  assert.match(body, /乙源.*82 CNY/);
  assert.match(body, /暂停日 K 回测/);
  assert.doesNotMatch(body, /42\.000|2\.40|PE TTM|共识别|计算过程/);
});

test("valuation mismatch quarantines that multiple without revoking a verified regular close", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs();
  input.financialDataset.snapshot.pb = 8;
  const body = report(input);
  assert.match(body, /复算与参考值不一致/);
  assert.doesNotMatch(body, /- PB：8/);
  assert.match(body, /84.000 CNY/);
  assert.match(body, /共识别 0 个去重信号/);
});

test("a difference in PB alone cannot diagnose a quote error or authorize the disputed valuation", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const input = inputs();
  // Synthetic balances reproduce the two observed multiples without assuming a cause.
  input.financialDataset.analysis.periods[0].balance.parentEquity = 1000000;
  Object.assign(input.financialDataset.snapshot, { totalMarketCap: 421100, pb: 0.49176211 });
  const evidence = buildResearchEvidence(input, now);
  assert.equal(evidence.valuation.status, "conflict");
  assert.equal(evidence.close.status, "checked");
  const body = report(input);
  assert.match(body, /复算口径不同或输入差异，不能证明行情出错/);
  assert.match(body, /0\.4211 倍/);
  assert.match(body, /0\.49176211 倍/);
  assert.match(body, /暂停引用估值/);
  assert.doesNotMatch(body, /- PB：|PE TTM|股息率 TTM|收盘价冲突|暂停日 K 回测/);
});

test("retained pair and its final minute stay distinguishable from a new failed or foreign quote", () => {
  const input = inputs();
  const { quote } = input.observations;
  quote.time = "15:06:00";
  quote.minuteFetchedAt = quote.fetchedAt;
  quote.minuteStatus = "ready";
  quote.minuteCandles = [{ time: "15:00", close: 84, volume: 100 }];
  input.observations.retainedAt = quote.fetchedAt;
  const saved = buildResearchEvidence(input, now);
  assert.equal(saved.close.status, "checked");
  assert.match(evidenceMarkdown(saved).join("\n"), /尾盘分钟.*15:00 收 84 CNY[\s\S]*沿用核验/);
  quote.minuteCandles = [];
  assert.equal(buildResearchEvidence(input, now).close.status, "unavailable");
  quote.code = "000001";
  const failed = buildResearchEvidence(input, now);
  assert.equal(failed.close.status, "conflict");
  assert.doesNotMatch(evidenceMarkdown(failed).join("\n"), /84 CNY/);
  assert.match(evidenceMarkdown(saved).join("\n"), /84 CNY/);
});

test("the evidence disclosure renders the same dated inputs and the two independent states", () => {
  const src = readFileSync(new URL("../app/components/ResearchEvidenceCard.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(src, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: id => id === "react/jsx-runtime" ? jsxRuntime : { default: {} } });
  const input = inputs();
  input.financialDataset.snapshot.pb = null;
  const html = renderToStaticMarkup(exports.default({ evidence: buildResearchEvidence(input, now) }));
  assert.match(html, /data-status="checked"/);
  assert.match(html, /data-status="unavailable"/);
  assert.match(html, /估值来源/);
  assert.match(html, /收 84 CNY/);
});
