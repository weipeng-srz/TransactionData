import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { backtestGuideSignals } from "../app/lib/research.ts";
import * as performance from "../app/lib/signalPerformance.ts";
import * as audit from "../app/lib/signalAudit.ts";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../app/components/SignalBacktestCard.tsx", import.meta.url), "utf8");
const imports = {
  "../lib/signalPerformance": performance,
  "../lib/signalAudit": audit,
  "./SignalPerformanceTable": { default: () => null },
  "./SignalBacktestCard.module.css": { default: {} },
};
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText, { exports, require: name => imports[name] ?? require(name) });

const render = backtest => renderToStaticMarkup(React.createElement(exports.default, {
  backtest, dailyCandles: [], dailyGuides: [], market: "US",
}));

test("backtest identifies completed samples, delayed exits and the sign of sell outcomes", () => {
  const backtest = backtestGuideSignals([], { guidePoints: [] });
  Object.assign(backtest, { totalSignals: 8, buySignals: 5, sellSignals: 3, skippedSignals: 1 });
  Object.assign(backtest.directions.buy.horizons[1], {
    samples: 4, wins: 3, winRate: 75, averageReturn: 2.1, delayedExits: 1, pendingExits: 0,
  });
  Object.assign(backtest.directions.sell.horizons[1], {
    samples: 1, wins: 1, winRate: 100, averageReturn: 1.2, delayedExits: 0, pendingExits: 2,
  });
  const html = render(backtest);
  assert.match(html, /已完成 \/ 信号<\/dt><dd>4 \/ 5/);
  assert.match(html, /已完成 \/ 信号<\/dt><dd>1 \/ 3/);
  assert.match(html, /平均反向收益<\/dt><dd[^>]*>\+1\.20%/);
  assert.match(html, /1 个信号缺下一根开盘/);
  assert.match(html, /S · 10 根日 K<\/th><td>1<\/td><td>0<\/td><td>2<\/td><td>100\.00%/);
  assert.match(html, /B · 10 根日 K<\/th><td>4<\/td><td>1<\/td><td>0<\/td><td>75\.00%/);
  assert.doesNotMatch(html, /\+75\.00%/);
});

test("no completed samples never turn into a positive result or zero consecutive losses", () => {
  const html = render(backtestGuideSignals([], { guidePoints: [] }));
  assert.match(html, /区间内没有该方向信号/);
  assert.match(html, /最大连亏<\/span><strong[^>]*>—/);
  assert.doesNotMatch(html, /胜率<\/dt><dd>\+?0/);
});

test("empty and out-of-range fee edits leave the active backtest alone while explicit zero applies", () => {
  const updates = [];
  let draft;
  const mocked = { ...React, memo: component => component, useState: initial => {
    if (draft === undefined) draft = initial;
    return [draft, next => { draft = next; }];
  } };
  const mod = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports: mod, require: name => name === "react" ? mocked : imports[name] ?? require(name) });
  function locate(node) {
    if (Array.isArray(node)) return node.map(locate).find(Boolean);
    if (node?.type === "input") return node.props;
    if (node?.props?.children) return locate(node.props.children);
  }
  const input = () => locate(mod.default({
    backtest: backtestGuideSignals([], { guidePoints: [] }), dailyCandles: [], dailyGuides: [],
    onCostChange: value => updates.push(value),
  }));
  for (const value of ["", "-0.25", "5.5", "1e999"]) {
    const target = { value, valueAsNumber: value ? Number(value) : NaN };
    input().onChange({ target, currentTarget: target });
    assert.deepEqual(updates, []);
    assert.equal(input()["aria-invalid"], true);
    input().onBlur();
    assert.equal(input().value, 0.25);
  }
  for (const value of ["0", "0.15", "5"]) {
    const target = { value, valueAsNumber: Number(value) };
    input().onChange({ target, currentTarget: target });
  }
  assert.deepEqual(updates, [0, 0.15, 5]);
});

test("close audits, entry exclusions, recent evidence and V3 upgrades remain separate from completed trades", () => {
  const dailyCandles = Array.from({ length: 30 }, (_, index) => ({
    date: new Date(Date.UTC(2026, 6, 1 + index)).toISOString().slice(0, 10),
    open: 100, high: 101, low: 99, close: 100, volume: 1000, amount: 100000,
  }));
  Object.assign(dailyCandles[11], { open: 90, low: 89, close: 90, volume: 2000 });
  const dailyGuides = new Array(30).fill(null);
  const sell = { type: "sell", confidence: "risk", score: 2, setup: "动能转弱", reasons: [] };
  dailyGuides[0] = { type: "buy", confidence: "confirmed", score: 3, reasons: [] };
  dailyGuides[4] = { type: "buy", confidence: "watch", score: 2, benchmarkIssue: "missing", reasons: [] };
  dailyGuides[10] = dailyGuides[29] = sell;
  const backtest = backtestGuideSignals(dailyCandles, { guidePoints: dailyGuides }, [10], {
    market: "CN", ruleVersion: "v3", maxParticipationPct: 90, benchmark: dailyCandles.slice(0, 5),
  });
  const html = renderToStaticMarkup(React.createElement(exports.default, {
    backtest, dailyCandles, dailyGuides, benchmarkDetail: "加载失败", stockStatus: "历史定稿时刻未记录",
    benchmarkStatus: "基准权益未提供", trendStudy: React.createElement("span", null, "指标独立研究"),
  }));
  assert.match(html, /基准 加载失败/);
  assert.match(html, /1 次观察 b 缺少同期定稿基准/);
  assert.match(html, /无次开 1，受阻 1，已完成 0/);
  assert.match(html, /全部 S 中触及 −5% 1 \/ 1 个完整窗口/);
  assert.match(html, /S2 升级/);
  assert.match(html, /不重复交易/);
  assert.match(html, /独立信号日 1 天/);
  assert.match(html, /去掉最好一笔后均值 —/);
  assert.match(html, /基准配对 \/ 完成/);
  assert.match(html, /上限为信号日成交额的 90%/);
  assert.match(html, /历史定稿时刻未记录/);
  assert.match(html, /基准权益未提供/);
  assert.match(html, /指标独立研究/);
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ""), /undefined|NaN|Infinity/);
});

test("a missing finalized prefix and paused corporate-action review do not read as zero signals", () => {
  const backtest = backtestGuideSignals([], { guidePoints: [] });
  for (const status of [{ stockStatus: "行情加载失败" }, { priceBasis: "复权待核验" }]) {
    const html = renderToStaticMarkup(React.createElement(exports.default, {
      backtest, dailyCandles: [], dailyGuides: [], ...status,
    }));
    assert.match(html, /行情加载失败|复权待核验/);
    assert.doesNotMatch(html, /区间内没有该方向信号|胜率/);
  }
});

test("unverified V3 candidates distinguish a missing benchmark from a lack of buy signals", () => {
  const bars = [{ date: "2026-01-05", open: 100, high: 101, low: 99, close: 100, volume: 1000 }];
  const watch = { type: "buy", confidence: "watch", score: 2, reasons: [] };
  const evaluate = guide => render(backtestGuideSignals(bars, { guidePoints: [guide] }, [10], { ruleVersion: "v3" }));
  assert.match(evaluate({ ...watch, benchmarkIssue: "provisional" }), /缺同期定稿基准的观察 b，暂无可验证的 B/);
  assert.doesNotMatch(evaluate(watch), /暂无可验证的 B/);
});
