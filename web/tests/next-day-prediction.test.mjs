import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import { buildNextDayPrediction, preparePredictionInput } from "../app/lib/nextDayPrediction.ts";
import { newsAtCutoff } from "../app/lib/predictionNews.ts";
import { parseNewsCsv } from "../app/lib/news.ts";
import * as study from "../app/lib/studyView.ts";

const pageSource = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
const cardSource = readFileSync(new URL("../app/components/NextDayPredictionCard.tsx", import.meta.url), "utf8");
const globalStyles = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const appleRefinementStyles = readFileSync(new URL("../app/apple-refinement.css", import.meta.url), "utf8");
const selects = {};
const selectCode = ts.transpileModule(readFileSync(new URL("../app/components/AppSelect.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
vm.runInNewContext(selectCode, {
  exports: selects,
  require: name => ({ react: React, "react/jsx-runtime": jsx, "react-dom": {}, "./AppSelect.module.css": { default: {} } })[name],
});

function syntheticCandles(count = 320) {
  const candles = [];
  let previousClose = 42;
  for (let index = 0; index < count; index += 1) {
    const cycle = Math.sin(index / 7) * 0.018 + Math.cos(index / 19) * 0.009;
    const drift = index % 11 === 0 ? -0.022 : 0.0018;
    const open = previousClose * (1 + Math.sin(index * 1.7) * 0.004);
    const close = previousClose * (1 + cycle + drift);
    const high = Math.max(open, close) * (1.008 + (index % 5) * 0.0015);
    const low = Math.min(open, close) * (0.992 - (index % 3) * 0.001);
    const volume = 8_000_000 * (0.76 + (index % 17) / 22 + Math.abs(cycle) * 6);
    candles.push({
      key: `2025-${String(Math.floor(index / 28) + 1).padStart(2, "0")}-${String(index % 28 + 1).padStart(2, "0")}`,
      label: `D${index}`,
      date: `2025-${String(Math.floor(index / 28) + 1).padStart(2, "0")}-${String(index % 28 + 1).padStart(2, "0")}`,
      time: "",
      open,
      high,
      low,
      close,
      volume,
      amount: close * volume,
      adjustedAmount: close * volume,
      vwap: (open + high + low + close) / 4,
      turnoverPct: 1.2,
      change: close - previousClose,
      changePct: (close / previousClose - 1) * 100,
    });
    previousClose = close;
  }
  return candles;
}

function candlesEndingOn(endDate, count = 100) {
  const end = Date.parse(`${endDate}T00:00:00Z`);
  return syntheticCandles(count).map((candle, index) => {
    const date = new Date(end - (count - 1 - index) * 86_400_000).toISOString().slice(0, 10);
    return { ...candle, key: date, date };
  });
}

test("enables the panel and regime calibration only after their separate training cutoffs", () => {
  for (const [asOf, panelEnabled, calibrationEnabled] of [
    ["2026-02-27", false, false],
    ["2026-02-28", false, false],
    ["2026-03-01", true, false],
    ["2026-08-16", true, false],
    ["2026-08-17", true, false],
    ["2026-08-18", true, true],
  ]) {
    const candles = candlesEndingOn(asOf);
    const report = buildNextDayPrediction(candles, { market: "CN", benchmarkCandles: candles });
    assert.ok(report);
    assert.equal(report.asOf, asOf);
    assert.equal(report.modelValidation.panelEnabled, panelEnabled, asOf);
    assert.equal(report.weights.panel, panelEnabled ? 0.75 : 0, asOf);
    assert.equal(report.modelValidation.panelProbability == null, !panelEnabled, asOf);
    assert.equal(report.modelValidation.regimeLogitAdjustment !== 0, calibrationEnabled, asOf);
    if (panelEnabled && !calibrationEnabled) assert.match(report.modelValidation.reason, /校准在当前切片尚不可用/);
  }
});

test("today-mode model eligibility follows the feature cutoff rather than the target date", () => {
  const panelBoundary = candlesEndingOn("2026-03-01");
  const today = buildNextDayPrediction(panelBoundary, { mode: "today", market: "CN", benchmarkCandles: panelBoundary });
  assert.equal(today.asOf, "2026-02-28");
  assert.equal(today.target.date, "2026-03-01");
  assert.equal(today.modelValidation.panelEnabled, false);

  const calibrationBoundary = candlesEndingOn("2026-08-18");
  const calibrationToday = buildNextDayPrediction(calibrationBoundary, { mode: "today", market: "CN", benchmarkCandles: calibrationBoundary });
  assert.equal(calibrationToday.asOf, "2026-08-17");
  assert.equal(calibrationToday.modelValidation.panelEnabled, true);
  assert.equal(calibrationToday.modelValidation.regimeLogitAdjustment, 0);
});

test("post-training dates still require CN, a benchmark, and a completed session", () => {
  const candles = candlesEndingOn("2026-08-18");
  const previousClose = candles.at(-1).close;
  const snapshot = {
    code: "600000", name: "测试股票", date: "2026-08-19", time: "14:00:00", marketStatus: "交易中",
    price: previousClose, previousClose, open: previousClose, high: previousClose * 1.01, low: previousClose * 0.99,
    volume: 7_000_000, amount: previousClose * 7_000_000,
  };
  for (const options of [
    { market: "CN" },
    { market: "US", benchmarkCandles: candles },
    { market: "CN", benchmarkCandles: candles, realtimeSnapshot: snapshot },
  ]) {
    const report = buildNextDayPrediction(candles, options);
    assert.ok(report);
    assert.equal(report.modelValidation.panelEnabled, false);
    assert.equal(report.modelValidation.regimeLogitAdjustment, 0);
  }
});

test("combines rules, analogs and walk-forward validation without leaking beyond the selected window", () => {
  const report = buildNextDayPrediction(syntheticCandles(), { window: 126, neighbors: 15 });

  assert.ok(report);
  assert.equal(report.analysisWindow, 126);
  assert.equal(report.similarDays.count, 15);
  assert.ok(report.trainingSamples <= 126);
  assert.ok(report.trainingSamples >= 100);
  assert.ok(report.prediction.upProbability >= 0 && report.prediction.upProbability <= 1);
  assert.ok(report.volumePrediction.volumeUpProbability >= 0 && report.volumePrediction.volumeUpProbability <= 1);
  assert.ok(report.prediction.expectedLowReturn <= report.prediction.expectedOpenGap);
  assert.ok(report.prediction.expectedHighReturn >= report.prediction.expectedOpenGap);
  assert.ok(report.prediction.q25 <= report.prediction.median);
  assert.ok(report.prediction.median <= report.prediction.q75);
  assert.equal(report.distribution.reduce((sum, item) => sum + item.count, 0), 15);
  assert.ok(Math.abs(report.weights.rule + report.weights.analog + report.weights.ml + report.weights.panel - 1) < 1e-9);
  assert.equal(report.modelValidation.panelEnabled, false);
  assert.equal(report.weights.panel, 0);
  assert.equal(report.scenarios.length, 3);
  assert.ok(Math.abs(report.scenarios.reduce((sum, scenario) => sum + scenario.probability, 0) - 1) < 1e-9);
  assert.ok(report.signal.dataSufficiency >= 30 && report.signal.dataSufficiency <= 90);
  assert.ok(report.similarDays.upRateInterval95[0] <= report.similarDays.upRate);
  assert.ok(report.similarDays.upRateInterval95[1] >= report.similarDays.upRate);
  assert.ok(report.modelValidation.brierScore == null || report.modelValidation.brierScore >= 0);
  assert.ok(report.modelValidation.baselineBrierScore == null || report.modelValidation.baselineBrierScore >= 0);
  if (report.modelValidation.mlEnabled) assert.ok(report.modelValidation.brierScore < report.modelValidation.baselineBrierScore);
});

test("adapts sample and neighbor counts to shorter histories", () => {
  const report = buildNextDayPrediction(syntheticCandles(78), { window: 60, neighbors: 30 });

  assert.ok(report);
  assert.equal(report.analysisWindow, 60);
  assert.equal(report.similarDays.count, 30);
  assert.ok(report.trainingSamples <= 60);
  assert.ok(report.modelValidation.validationSamples >= 0);
  assert.ok(Number.isFinite(report.volumePrediction.expectedVolume));
});

test("keeps today mode leakage-free and lets tomorrow mode use the current partial session", () => {
  const candles = syntheticCandles();
  const previousClose = candles.at(-1).close;
  const snapshot = {
    code: "600000",
    name: "测试股票",
    date: "2025-12-15",
    time: "10:30:00",
    marketStatus: "交易中",
    price: previousClose * 1.024,
    previousClose,
    open: previousClose * 1.006,
    high: previousClose * 1.031,
    low: previousClose * 0.998,
    change: previousClose * 0.024,
    changePct: 2.4,
    volume: 3_600_000,
    amount: 3_600_000 * previousClose * 1.018,
    bids: [],
    asks: [],
    minuteCandles: [],
    source: "test",
    fetchedAt: "2025-12-15T02:30:00.000Z",
  };
  const changedSnapshot = { ...snapshot, price: previousClose * 0.94, low: previousClose * 0.92, changePct: -6 };
  const today = buildNextDayPrediction(candles, { mode: "today", realtimeSnapshot: snapshot, market: "CN" });
  const changedToday = buildNextDayPrediction(candles, { mode: "today", realtimeSnapshot: changedSnapshot, market: "CN" });
  const tomorrow = buildNextDayPrediction(candles, { mode: "tomorrow", realtimeSnapshot: snapshot, market: "CN" });

  assert.ok(today && changedToday && tomorrow);
  assert.equal(today.asOf, candles.at(-1).date);
  assert.equal(today.target.date, snapshot.date);
  assert.equal(today.target.usesCurrentSession, false);
  assert.equal(today.prediction.upProbability, changedToday.prediction.upProbability);
  assert.equal(today.technicalState.return1d, changedToday.technicalState.return1d);
  assert.equal(tomorrow.asOf, snapshot.date);
  assert.equal(tomorrow.target.usesCurrentSession, true);
  assert.equal(tomorrow.target.isPartialSession, true);
  assert.ok(tomorrow.target.sessionProgress > 0 && tomorrow.target.sessionProgress < 1);
  assert.equal(tomorrow.trainingSamples, today.trainingSamples);
  assert.ok(Math.abs(tomorrow.technicalState.return1d - 0.024) < 1e-9);
  assert.equal(tomorrow.volumePrediction.currentVolume, snapshot.volume);
});

test("integrates same-market history and only news available at the prediction cutoff", () => {
  const candles = syntheticCandles();
  const benchmarkCandles = syntheticCandles(321).map((candle, index) => ({
    ...candle,
    // The synthetic sequence ends on Friday. The next live session is Monday.
    date: index === 320 ? "2025-12-15" : candle.date,
    open: candle.open * 90,
    high: candle.high * 90,
    low: candle.low * 90,
    close: candle.close * 90,
  }));
  const previousClose = candles.at(-1).close;
  const realtimeSnapshot = {
    code: "600000", name: "测试股票", date: "2025-12-15", time: "14:00:00", marketStatus: "交易中",
    price: previousClose * 1.01, previousClose, open: previousClose, high: previousClose * 1.02, low: previousClose * 0.99,
    change: previousClose * 0.01, changePct: 1, volume: 7_000_000, amount: 7_000_000 * previousClose,
    bids: [], asks: [], minuteCandles: [], source: "test", fetchedAt: "2025-12-15T06:00:00.000Z",
  };
  const newsItems = [{
    code: "600000", stockName: "测试股票", portal: "财经", channel: "股票", media: "测试媒体",
    publishedAt: "2025-12-15 09:00:00", relevance: 0.95, sentiment: "正面", sentimentScore: 0.9,
    positiveTerms: ["增长"], negativeTerms: [], title: "测试利好", summary: "", url: "https://example.com/a", fetchedAt: "2025-12-15T09:10:00Z",
  }];
  const today = buildNextDayPrediction(candles, { mode: "today", realtimeSnapshot, benchmarkCandles, benchmarkName: "沪深300", newsItems });
  const tomorrow = buildNextDayPrediction(candles, { mode: "tomorrow", realtimeSnapshot, benchmarkCandles, benchmarkName: "沪深300", newsItems });

  assert.ok(today && tomorrow);
  assert.equal(today.externalContext.news.itemCount, 0);
  assert.equal(today.prediction.contextAdjustment, 0);
  assert.equal(today.modelValidation.panelEnabled, false);
  assert.equal(today.modelValidation.panelWeight, 0);
  assert.equal(today.modelValidation.panelProbability, null);
  assert.equal(today.modelValidation.regimeLogitAdjustment, 0);
  assert.equal(tomorrow.modelValidation.panelEnabled, false);
  assert.equal(tomorrow.modelValidation.regimeLogitAdjustment, 0);
  assert.equal(tomorrow.externalContext.market.available, true);
  assert.equal(tomorrow.externalContext.market.name, "沪深300");
  assert.equal(tomorrow.externalContext.market.fresh, true);
  assert.equal(tomorrow.externalContext.news.itemCount, 1);
  assert.ok(tomorrow.prediction.contextAdjustment > 0 && tomorrow.prediction.contextAdjustment <= 0.05);
  assert.ok(tomorrow.signal.decisionConfidence >= 20 && tomorrow.signal.decisionConfidence <= 88);
  assert.equal(tomorrow.modelValidation.version, "ensemble-v2.2-regime");
});

test("does not append a duplicated US premarket quote as a new daily candle", () => {
  const candles = syntheticCandles();
  const latest = candles.at(-1);
  const previous = candles.at(-2);
  const realtimeSnapshot = {
    code: "AAPL", name: "Apple", date: "2025-12-15", time: "06:33:00", marketStatus: "盘前",
    price: latest.close, previousClose: previous.close, open: latest.open, high: latest.high, low: latest.low,
    change: latest.close - previous.close, changePct: (latest.close / previous.close - 1) * 100,
    volume: latest.volume, amount: latest.amount, bids: [], asks: [], minuteCandles: [], source: "test", fetchedAt: "2025-12-15T11:33:00.000Z",
  };
  const report = buildNextDayPrediction(candles, { mode: "tomorrow", realtimeSnapshot, market: "US" });
  assert.ok(report);
  assert.equal(report.asOf, latest.date);
  assert.equal(report.target.usesCurrentSession, false);
  assert.equal(report.decisionSupport.referencePrice, latest.close);
  assert.ok(Math.abs(report.decisionSupport.expectedPrice - latest.close * (1 + report.prediction.expectedCloseReturn)) < 1e-9);
  assert.ok(report.decisionSupport.riskReference < report.decisionSupport.referencePrice);
  assert.ok(report.decisionSupport.takeProfitReference > report.decisionSupport.referencePrice);
});

test("uses the raw realtime price as the decision anchor during a valid US session", () => {
  const candles = syntheticCandles();
  const latest = candles.at(-1);
  const price = latest.close * 1.01;
  const realtimeSnapshot = {
    code: "AAPL", name: "Apple", date: "2025-12-15", time: "10:30:00", marketStatus: "交易中",
    price, previousClose: latest.close, open: latest.close * 1.002, high: price * 1.005, low: latest.close * 0.997,
    change: price - latest.close, changePct: 1, volume: latest.volume / 2, amount: latest.amount / 2,
    bids: [], asks: [], minuteCandles: [], source: "test", fetchedAt: "2025-12-15T15:30:00.000Z",
  };
  const report = buildNextDayPrediction(candles, { mode: "tomorrow", realtimeSnapshot, market: "US" });
  assert.ok(report);
  assert.equal(report.asOf, realtimeSnapshot.date);
  assert.equal(report.target.usesCurrentSession, true);
  assert.equal(report.target.isPartialSession, true);
  assert.equal(report.decisionSupport.referencePrice, price);
  assert.ok(Math.abs(report.decisionSupport.expectedPrice - price * (1 + report.prediction.expectedCloseReturn)) < 1e-9);
});

test("returns no prediction when daily history cannot support labels and indicators", () => {
  assert.equal(buildNextDayPrediction(syntheticCandles(28)), null);
});

test("keeps independent prediction and daily backtest together in the models workspace", () => {
  const models = pageSource.slice(pageSource.indexOf('<WorkspacePanel id="stock" view="models"'), pageSource.indexOf('<WorkspacePanel id="stock" view="financials"'));
  assert.match(models, /<NextDayPredictionCard[\s\S]*candles=\{dailyCandles\}/);
  assert.match(models, /onInspectDate=\{inspectPredictionDate\}/);
  assert.match(models, /<SignalBacktestCard backtest=\{signalBacktest\}/);
  assert.match(models, /onCostChange=\{setRoundTripCostPct\}/);
  assert.match(models, /<AdvancedResearchPanel/);
  assert.doesNotMatch(pageSource, /className="recent-card"/);
  assert.doesNotMatch(pageSource, /RECENT BARS|最近 K 线/);
  assert.doesNotMatch(globalStyles, /\.next-day-card\s*\{[^}]*grid-row:/s);
});

test("uses the shared card theme without the prediction grid overlay", () => {
  assert.match(appleRefinementStyles, /\.next-day-card\s*\{[^}]*border:\s*1px solid var\(--apple-border\)[^}]*background:\s*var\(--apple-surface\)[^}]*box-shadow:\s*var\(--apple-shadow-card\)/s);
  assert.match(appleRefinementStyles, /\.next-day-card\s*\{[^}]*margin-top:\s*var\(--section-gap\)/s);
  assert.match(appleRefinementStyles, /\.next-day-card::before\s*\{[^}]*display:\s*none/s);
  assert.match(appleRefinementStyles, /\.next-day-grade,[\s\S]*?background:\s*color-mix\(in srgb, var\(--apple-surface-soft\) 78%, transparent\)/);
});

test("describes prediction quality without presenting heuristic sufficiency as certainty", () => {
  assert.match(cardSource, /统计今日 \/ 明日概率实验/);
  assert.match(cardSource, /数据充分度/);
  assert.match(cardSource, /决策可信度/);
  assert.match(cardSource, /Brier Score/);
  assert.match(cardSource, /相似日胜率 95% 区间/);
  assert.match(cardSource, /预测今日/);
  assert.match(cardSource, /预测明日/);
  assert.match(cardSource, /大盘与消息面验证/);
  assert.match(cardSource, /方向概率与可靠性/);
  assert.match(cardSource, /自然上涨率/);
  assert.match(cardSource, /研究倾向与统计观察带/);
  assert.match(cardSource, /统计上沿观察位/);
  assert.match(cardSource, /统计下沿观察位/);
  assert.doesNotMatch(cardSource, /信号等级|仓位与退出纪律/);
  assert.doesNotMatch(cardSource, /分析置信度|AI 隔日交易概率分析/);
});

test("announces expensive parameter recomputation", () => {
  assert.match(cardSource, /useDeferredValue/);
  assert.match(cardSource, /const isRecomputing =/);
  assert.match(cardSource, /aria-busy=\{isRecomputing\}/);
  assert.match(cardSource, /PredictionRecomputeStatus/);
  assert.match(cardSource, /正在按新参数重新计算预测，请稍候/);
  assert.match(globalStyles, /\.next-day-recompute\s*\{[^}]*min-height:\s*38px[^}]*display:\s*flex/s);
  assert.match(appleRefinementStyles, /\.next-day-recompute\s*\{[^}]*var\(--apple-accent\)[^}]*var\(--apple-secondary\)/s);
});

test("a pending mode, window or neighbor change cannot expose an old slice or prediction", () => {
  const code = ts.transpileModule(cardSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  let previous;
  const dependencies = {
    react: { ...React, useDeferredValue: value => previous?.get(value) ?? value },
    "react/jsx-runtime": jsx,
    "./AppSelect": selects,
    "../lib/nextDayPrediction": { buildNextDayPrediction, preparePredictionInput },
  };
  vm.runInNewContext(code, { exports, require: name => dependencies[name] });
  const render = () => renderToStaticMarkup(React.createElement(exports.default, {
    candles: candlesEndingOn("2026-06-30"), benchmarkCandles: [], newsItems: [], market: "CN", realtimeSnapshot: null,
  }));
  assert.match(render(), /模型切片 2026-06-30/);
  for (const mismatch of [["tomorrow", "today"], [126, 60], [15, 30]]) {
    previous = new Map([mismatch]);
    const pending = render();
    assert.match(pending, /aria-busy="true"/);
    assert.match(pending, /正在按新参数重新计算预测/);
    assert.match(pending, /选择预测时点/);
    assert.equal((pending.match(/role="combobox"/g) ?? []).length, 2);
    assert.match(pending, /126 个交易日（推荐）/);
    assert.match(pending, />15 个</);
    assert.doesNotMatch(pending, /模型切片|方向概率与可靠性|预期收盘涨跌|至少需要 32 个/);
  }
  previous = undefined;
  assert.match(render(), /方向概率与可靠性/);
});

test("keeps scenario cards clear of the preceding divider in every style layer", () => {
  for (const source of [globalStyles, appleRefinementStyles]) {
    const rules = [...source.matchAll(/\.next-day-scenarios\s*\{([^}]*)\}/gs)];
    assert.ok(rules.length > 0);
    for (const [, declarations] of rules) {
      assert.doesNotMatch(declarations, /padding:\s*0(?:\s|;)/);
    }
  }

  assert.match(appleRefinementStyles, /\.next-day-scenarios\s*\{[^}]*padding:\s*18px 20px/s);
  assert.match(appleRefinementStyles, /\.next-day-similar-table,\s*\.next-day-method\s*\{[^}]*margin:\s*0 20px 18px/s);
  assert.match(appleRefinementStyles, /@media \(max-width: 560px\)[\s\S]*?\.next-day-scenarios\s*\{[^}]*padding:\s*15px/s);
  assert.match(appleRefinementStyles, /@media \(max-width: 560px\)[\s\S]*?\.next-day-similar-table,\s*\.next-day-method\s*\{[^}]*margin:\s*0 15px 15px/s);
});

test("keeps the position decision card clear of the prediction hero divider", () => {
  assert.match(globalStyles, /\.next-day-decision\s*\{[^}]*margin:\s*18px 22px 0/s);
  assert.match(appleRefinementStyles, /\.next-day-decision\s*\{[^}]*margin:\s*18px 20px 0/s);
  assert.match(appleRefinementStyles, /@media \(max-width: 560px\)[\s\S]*?\.next-day-decision\s*\{[^}]*margin:\s*15px 15px 0/s);
});

const story = (publishedAt, sentimentScore = 1) => ({
  code: "600000", title: "测试公司发布公告", stockName: "测试公司", publishedAt, relevance: 1, sentimentScore,
});

test("the previous close excludes late news, unknown same-day clocks and later preferred copies before scoring", () => {
  const candles = candlesEndingOn("2026-06-30");
  const header = "股票代码,股票名称,发布时间,新闻标题,原文链接,情绪倾向,情绪得分,相关性得分,媒体来源";
  const original = "600000,测试公司,2026-06-29 14:55:00,测试公司发布公告,https://example.com/a,正面,1,1,某媒体";
  const later = "600000,测试公司,2026-06-29 15:00:01,测试公司发布公告,https://example.com/b,负面,-1,1,公告";
  const { items } = parseNewsCsv([header, original, later].join("\n"));
  assert.equal(items.length, 1);
  assert.equal(items[0].sentimentScore, -1);
  const predict = newsItems => buildNextDayPrediction(candles, { market: "CN", mode: "today", newsItems });
  const before = predict(parseNewsCsv([header, original].join("\n")).items);
  const replay = predict([...items, story("2026-06-29 19:00:00", -1), story("2026-06-29", -1), story("2026-06-30 09:15", -1)]);
  assert.equal(replay.externalContext.news.cutoffTime, "15:00:00");
  assert.equal(replay.externalContext.news.itemCount, 1);
  assert.equal(replay.externalContext.news.weightedScore, 1);
  assert.deepEqual(replay.externalContext.news, before.externalContext.news);
  assert.deepEqual(replay.prediction, before.prediction);
  assert.equal(items[0].duplicateCount, 2);
});

test("reprinting a dated personnel announcement cannot increase its weight against another event", () => {
  const candles = candlesEndingOn("2026-06-30");
  const predict = newsItems => buildNextDayPrediction(candles, { market: "CN", mode: "today", newsItems }).externalContext.news;
  const resignation = { ...story("2026-06-29 10:00:00", -1), title: "测试公司总裁张小明辞职", url: "https://example.test/1" };
  const copy = { ...resignation, title: "测试公司：张小明辞去公司总裁职务", url: "https://example.test/2" };
  const other = { ...story("2026-06-29 11:00:00"), title: "测试公司业绩预增" };
  const baseline = predict([resignation, other]);
  assert.equal(baseline.itemCount, 2);
  assert.equal(baseline.weightedScore, 0);
  assert.deepEqual(predict([resignation, other, copy]), baseline);
});

test("a live intraday cutoff is inclusive to the snapshot second, not the close of the same day", () => {
  const candles = candlesEndingOn("2026-06-29");
  const previousClose = candles.at(-1).close;
  const snapshot = {
    date: "2026-06-30", time: "10:30:04", marketStatus: "交易中", previousClose,
    open: previousClose, high: previousClose, low: previousClose, price: previousClose, volume: 2000, amount: 50000,
  };
  const items = [story("2026-06-30 10:30:04"), story("2026-06-30 10:30:05", -1), story("2026-06-30T02:30:04.001Z", -1)];
  const predict = mode => buildNextDayPrediction(candles, { market: "CN", mode, realtimeSnapshot: snapshot, newsItems: items }).externalContext.news;
  assert.equal(predict("today").itemCount, 0);
  const live = predict("tomorrow");
  assert.equal(live.cutoffTime, "10:30:04");
  assert.equal(live.itemCount, 1);
  assert.equal(live.weightedScore, 1);
});

test("US news follows exchange time across DST and early closes, with no fallback clock for unknown sessions", () => {
  const us = (date, ...times) => newsAtCutoff(times.map(time => story(time)), "US", date).map(item => item.publishedAt);
  assert.deepEqual(us("2026-11-27", "2026-11-27T18:00:00Z", "2026-11-27 13:00:01", "2026-11-27T18:00:01Z"), ["2026-11-27 13:00:00"]);
  assert.deepEqual(us("2026-06-29", "2026-06-30T04:00:00+08:00", "2026-06-29T20:00:01Z"), ["2026-06-29 16:00:00"]);
  assert.deepEqual(us("2026-06-29", "2026-06-15", "2026-06-14 23:59:59", "2026-06-29", "2026-06-29 12:63", "2026-06-29 bad"), ["2026-06-15"]);
  assert.deepEqual(us("2026-03-02", "2026-02-29T09:30:00Z"), []);
  assert.deepEqual(us("2030-12-03", "2030-12-02 16:00:00"), []);
  const report = buildNextDayPrediction(candlesEndingOn("2026-11-28"), {
    mode: "today", market: "US", newsItems: [story("2026-11-27 13:00:00"), story("2026-11-27 13:00:01", -1)],
  });
  assert.equal(report.externalContext.news.cutoffTime, "13:00:00");
  assert.equal(report.externalContext.news.itemCount, 1);
});

test("share preview identifies the prediction, excluded news filters and member sections before copying", () => {
  const source = readFileSync(new URL("../app/components/StudyShare.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const dependencies = { react: React, "react/jsx-runtime": jsx, "../lib/studyView": study };
  vm.runInNewContext(code, {
    exports, require: name => dependencies[name], navigator: {}, window: { location: { origin: "https://example.test" } },
  });
  const view = {
    code: "600519", market: "CN", timeframe: "1d", range: { from: 0, to: 59 }, overlays: [], lowerIndicator: "VOL",
    prediction: { mode: "today", target: "2026-06-30", asOf: "2026-06-29", cutoff: "close", window: 60, neighbors: 5 },
    title: "私人标题", newsQuery: "私人关键词", newsFilter: "负面",
  };
  const render = tab => renderToStaticMarkup(React.createElement(exports.StudyShare, { view: { ...view, tab } }));
  const models = render("models");
  assert.match(models, /回看 2026-06-30 · 截至 2026-06-29 收盘/);
  assert.match(models, /分析窗口 60 个交易日 · 相似日 5 个/);
  assert.match(models, /模型与风险、交易复盘需登录/);
  const news = render("news");
  assert.match(news, /搜索词、情绪筛选和历史查询条件不会分享/);
  assert.doesNotMatch(news, /私人标题|私人关键词|负面|prediction=/);
});

test("shared prediction renders the requested slice or asks before switching to the latest one", () => {
  const code = ts.transpileModule(cardSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const dependencies = {
    react: React, "react/jsx-runtime": jsx, "./AppSelect": selects, "../lib/studyView": study,
    "../lib/nextDayPrediction": { buildNextDayPrediction, preparePredictionInput },
    "./NextDayPredictionCard.module.css": { default: {} },
  };
  vm.runInNewContext(code, { exports, require: name => dependencies[name] });
  const candles = candlesEndingOn("2026-06-30");
  const render = initialPrediction => renderToStaticMarkup(React.createElement(exports.default, {
    candles, benchmarkCandles: [], newsItems: [], market: "CN", realtimeSnapshot: null, initialPrediction,
  }));
  const review = { mode: "today", target: "2026-06-30", asOf: "2026-06-29", cutoff: "close", window: 60, neighbors: 5 };
  const html = render(review);
  assert.match(html, /回看 2026-06-30上涨/);
  assert.match(html, /模型切片 2026-06-29/);
  assert.match(html, />60 个交易日</);
  assert.match(html, />5 个</);
  assert.match(render(undefined), /预测 2026-07-01上涨/);
  for (const value of ["invalid", { ...review, target: "2026-06-29" }, { ...review, asOf: "2026-06-28" },
    { ...review, mode: "tomorrow", target: "2026-07-01", asOf: "2026-06-30", cutoff: "partial-10:30:01" }]) {
    const unavailable = render(value);
    assert.match(unavailable, /查看最新预测/);
    assert.doesNotMatch(unavailable, /上涨概率|模型强度/);
  }
});

test("expanded prediction evidence exposes all selected neighbors and labels probability differences in points", () => {
  const code = ts.transpileModule(cardSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const dependencies = {
    react: {
      ...React,
      useState(initial) {
        return React.useState(initial === false ? true : initial === 15 ? 30 : initial);
      },
    },
    "react/jsx-runtime": jsx,
    "./AppSelect": selects,
    "../lib/nextDayPrediction": { buildNextDayPrediction, preparePredictionInput },
    "./NextDayPredictionCard.module.css": { default: {} },
  };
  vm.runInNewContext(code, { exports, require: name => dependencies[name] });
  const candles = candlesEndingOn("2026-06-30");
  const report = buildNextDayPrediction(candles, { neighbors: 30, market: "CN" });
  assert.equal(report.similarDays.items.length, 30);
  const html = renderToStaticMarkup(React.createElement(exports.default, {
    candles, benchmarkCandles: [], newsItems: [], market: "CN", realtimeSnapshot: null,
  }));
  assert.match(html, /较自然上涨率（百分点）/);
  assert.match(html, /滚动基准准确率/);
  assert.match(html, /未作消息面修正/);
  const evidence = html.split("历史相似交易日明细")[1].split("</table>")[0];
  assert.equal((evidence.match(/<button/g) ?? []).length, 30);
  for (const item of report.similarDays.items) assert.ok(evidence.includes(item.date));

  // The model retains its priors, but a zero-count rule has no observed return.
  dependencies["../lib/nextDayPrediction"].buildNextDayPrediction = () => ({
    ...report,
    decisionSupport: { ...report.decisionSupport, expectedPrice: 0.0049, takeProfitReference: 0.0051, riskReference: 0.0048 },
    activeRules: [{ key: "zero", name: "无历史命中", tone: "risk", sampleSize: 0, upRate: 0.5, averageReturn: 0 }],
    modelValidation: { ...report.modelValidation, baselineAccuracy: null },
    externalContext: {
      ...report.externalContext,
      market: { ...report.externalContext.market, available: true, fresh: false, asOf: "2026-06-29" },
    },
  });
  const missing = renderToStaticMarkup(React.createElement(exports.default, {
    candles, benchmarkCandles: [], newsItems: [], market: "CN", realtimeSnapshot: null,
  }));
  assert.match(missing, /无样本<\/td><td>—<\/td><td>—<\/td>/);
  assert.match(missing, /滚动基准准确率<\/span><strong>样本不足/);
  assert.match(missing, /基准日走势/);
  assert.match(missing, /统计期望价<\/span><strong>0\.0049.*统计上沿观察位<\/span><strong>0\.0051.*统计下沿观察位<\/span><strong>0\.0048/);
  const current = { realtimeSnapshot: { code: "TEST", date: "2026-12-23", time: "10:00:01", price: 0.0049 } };
  const replaced = { realtimeSnapshot: { ...current.realtimeSnapshot, price: 0.0051, time: "10:00:08" } };
  const compare = exports.default.compare ?? ((a, b) => Object.keys(a).every(key => Object.is(a[key], b[key])));
  assert.equal(compare(current, replaced), false);
  assert.equal(compare(current, { realtimeSnapshot: { ...current.realtimeSnapshot, quoteKind: "daily-bar" } }), false);
});
