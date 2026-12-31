import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { buildNextDayPrediction, preparePredictionInput } from "../app/lib/nextDayPrediction.ts";
import { parseNewsCsv } from "../app/lib/news.ts";
import { displayNewsCounts, displayNewsEvents, priceReportBasis } from "../app/lib/newsEvents.ts";
import { buildPortfolioWorkbenchDigest } from "../app/lib/portfolioWorkbench.ts";

function loadComponent(file, imports) {
  const source = readFileSync(new URL(`../app/components/${file}.tsx`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: name => name.endsWith(".css") ? { default: {} } : { "react/jsx-runtime": jsx, ...imports }[name],
  });
  return exports.default;
}

function bars() {
  const last = Date.parse("2026-12-31");
  return Array.from({ length: 160 }, (_, i) => {
    const date = new Date(last - (159 - i) * 86400000).toISOString().slice(0, 10);
    const close = i >= 157 ? 1568 : 1510 + Math.round(10 * Math.sin(i / 5));
    return { date, close, open: close, high: close + 2, low: close - 2, volume: 100 + i % 50 };
  });
}

test("an equal 20-close high keeps the numeric feature and names the most recent tie in the selected slice", () => {
  const candles = bars();
  candles.at(-1).high += 32;
  const tie = buildNextDayPrediction(candles);
  assert.equal(tie.technicalState.newHigh20, true);
  assert.match(tie.bullishFactors.join(" "), /持平前高.*2026-12-30/);
  assert.doesNotMatch(tie.signal.state, /新高/);
  candles.at(-1).close += 0.01;
  const record = buildNextDayPrediction(candles);
  assert.equal(record.technicalState.newHigh20, true);
  assert.match(record.bullishFactors.join(" "), /收盘创近 20 日新高/);
  assert.equal(tie.bullishFactors.length, record.bullishFactors.length);
  const replay = buildNextDayPrediction(candles, { mode: "today" });
  assert.match(replay.bullishFactors.join(" "), /持平前高.*2026-12-29/);
});

test("each analog weight reconstructs the weighted rate while flat days count only in the denominator", () => {
  const candles = bars();
  const { similarDays: days } = buildNextDayPrediction(candles);
  assert.equal(days.count, 15);
  const winners = days.items.filter(day => day.nextCloseReturn > 0);
  assert.ok(days.items.some(day => day.nextCloseReturn === 0));
  const sum = items => items.reduce((total, day) => total + day.weight, 0);
  assert.ok(days.items.every(item => item.weight > 0 && item.weight <= item.similarity));
  assert.equal(days.upCount, winners.length);
  assert.equal(days.rawUpRate, winners.length / 15);
  assert.equal(days.upRate, sum(winners) / sum(days.items));
  assert.notEqual(days.upRate, days.rawUpRate);
  const [low, high] = days.rawUpRateInterval95;
  assert.ok(low <= days.rawUpRate && high >= days.rawUpRate);
  assert.deepEqual(days.upRateInterval95, [Math.min(days.upRate, low), Math.max(days.upRate, high)]);
});

test("the folded probability card shows data gaps, validation and actual weights, and discloses rounding", () => {
  const candles = bars();
  const report = buildNextDayPrediction(candles, { benchmarkCandles: candles });
  report.modelValidation = { ...report.modelValidation, baselineUpRate: 0.561, probabilityLift: -0.081,
    accuracy: 28 / 51, baselineAccuracy: 33 / 51, validationSamples: 51 };
  report.weights = { ml: 0, panel: 0.75, analog: 0.20, rule: 0.05 };
  report.prediction.upProbability = 0.48;
  report.volumePrediction = { ...report.volumePrediction, quietProbability: 0.348, normalProbability: 0.526, activeProbability: 0.126 };
  const Card = loadComponent("NextDayPredictionCard", {
    react: React, "./AppSelect": { AppSelect: () => null, SelectOption: () => null },
    "../lib/nextDayPrediction": { buildNextDayPrediction: () => report, preparePredictionInput },
  });
  const render = () => renderToStaticMarkup(React.createElement(Card, {
    candles, market: "CN", newsItems: [], benchmarkName: "沪深300", realtimeSnapshot: null,
    dailySource: "日 K 只读缓存", newsSource: "新闻只读缓存", financialSource: "财务未取得",
  }));
  const html = render();
  const summary = html.split('class="next-day-trust-summary"')[1].split("</div>")[0];
  assert.match(summary, /日 K 只读缓存.*模型切片 2026-12-31.*新闻只读缓存.*实时特征不可用.*财务未取得/);
  assert.match(summary, /51 个样本.*54\.9%.*64\.7%.*落后基准 9\.8 个百分点/);
  assert.match(summary, /个股 ML 0%（未启用）.*跨股面板 75%/);
  const difference = html.match(/上涨概率 ([\d.]+)% − 自然上涨率 ([\d.]+)%.*得到 (-?[\d.]+) 个百分点/);
  assert.equal((Number(difference[1]) - Number(difference[2])).toFixed(1), difference[3]);
  assert.equal(difference[3], "-8.1");
  assert.match(html, /title="明显缩量 34\.8%"/);
  assert.match(html, /取整后合计 101%（有舍入差）.*未取整合计 100\.00000000%/);
  report.modelValidation.baselineAccuracy = null;
  assert.doesNotMatch(render(), /落后基准|领先基准|与基准持平/);
});

test("price reports have one display classification in stock and portfolio, with no change to scoring inputs", t => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-31T08:00:00Z"));
  const { items } = parseNewsCsv([
    "股票代码,发布时间,新闻标题,原文链接,正向词,负向词,情绪得分,情绪倾向",
    "600519,2026-12-30,13只白酒股上涨 贵州茅台上涨2.35%,https://example.org/up,上涨,,0.3,正面",
    "600519,2026-12-29,贵州茅台下跌1.3%,https://example.org/down,,下跌,-0.25,负面",
    "600519,2026-12-28,贵州茅台营收上涨3%,https://example.org/business,上涨,,0.3,正面",
  ].join("\n"), "600519");
  const copy = structuredClone(items);
  assert.deepEqual(displayNewsCounts(items), { 正面: 1, 中性: 0, 负面: 0, 行情报道: 2 });
  assert.equal(displayNewsEvents(items, "全部", false).length, 3);
  assert.deepEqual(displayNewsEvents(items, "全部", true).map(e => e.item.title), ["贵州茅台营收上涨3%"]);
  assert.equal(displayNewsEvents(items, "负面", false).length, 0);
  const digest = buildPortfolioWorkbenchDigest([{ code: "600519", name: "贵州茅台" }], {}, {
    "600519": { status: "ready", newsStatus: "ready", date: "2026-12-31", newsItems: items },
  });
  assert.equal(digest.negativeNewsCount, 0);
  for (const item of items.slice(0, 2)) {
    const row = digest.attentionNews.find(entry => entry.url === item.url);
    assert.equal(row.attention, "行情报道");
    assert.equal(row.eventSummary, "行情报道依据 · " + priceReportBasis(item));
  }
  assert.deepEqual(items, copy);
});

test("only a complete score for the same security, day and model can explain lost coverage", async () => {
  let state, saved;
  const Card = loadComponent("ScoreComparison", {
    react: {
      useState(initial) { state ??= initial; return [state, next => { state = next; }]; },
      useEffect(run) { run(); },
    },
    "../lib/browserCache": {
      readCachedText: async () => ({ text: saved }),
      writeCachedText: async (_name, _key, text) => { saved = text; },
    },
  });
  const scope = "CN:600519:stable";
  const render = (provisional, overrides = {}) => {
    const dimensions = ["profitability", "growth", "valuation", "capital"].map((key, i) => ({
      key, label: ["盈利质量", "成长能力", "估值吸引力", "资金行为"][i], coverage: i === 3 ? 80 : provisional ? 0 : 100,
    }));
    const report = { score: provisional ? 53 : 58, coverage: provisional ? 57 : 94, dimensions };
    return renderToStaticMarkup(Card({ report, date: "2026-12-31", scope, provisional, financialMissing: provisional, ...overrides }));
  };
  assert.equal(render(false), "");
  const baseline = saved;
  const message = render(true);
  assert.match(message, /完整评分.*58 分 · 覆盖 94%.*暂评.*53 分 · 覆盖 57%.*盈利质量、成长能力、估值吸引力/);
  assert.doesNotMatch(message, /机构持仓变化/);
  for (const overrides of [{ scope: "US:AAPL:stable" }, { scope: "CN:600519:v3" }, { date: "2026-12-30" }]) {
    assert.match(render(true, overrides), /暂无同日同口径基准/);
    await Promise.resolve();
    assert.doesNotMatch(render(true, overrides), /58 分/);
  }
  assert.equal(saved, baseline);
  state = undefined;
  render(true);
  await Promise.resolve();
  assert.match(render(true), /58 分/);
  assert.equal(render(false), "");
});
