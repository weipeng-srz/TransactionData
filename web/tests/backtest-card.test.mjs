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

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../app/components/SignalBacktestCard.tsx", import.meta.url), "utf8");
const imports = {
  "../lib/signalPerformance": performance,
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
