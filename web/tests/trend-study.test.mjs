import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as trend from "../app/lib/trendStudy.ts";
import * as versions from "../app/lib/researchVersions.ts";
import { collectGuideSignals } from "../app/lib/research.ts";

function fixture(fn, n = 160) {
  return Array.from({ length: n }, (_, i) => {
    const close = fn(i);
    const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    return { date, close, open: close, high: close + 1 + i % 3, low: close - 1 - i % 5,
      volume: 10000 + 1000 * (i % 9), amount: 1000000 };
  });
}
const bars = fixture(i => 80 + Math.sin(i / 3) * 5 - i * 0.2);

test("Wilder and KAMA agree with the TA-Lib 0.6.4 fixture after the 27-bar lookback", () => {
  const readings = trend.dailyTrendReadings(bars);
  assert.deepEqual(readings.slice(0, 27), Array(27).fill(null));
  assert.ok(readings[27]);
  const expected = { kama: 63.34756718842331, adx: 24.513155880031043, plusDI: 14.737801908096651,
    minusDI: 14.902329172931603 };
  for (const [k, n] of Object.entries(expected)) assert.ok(Math.abs(readings[78][k] - n) < 1e-9);
  assert.deepEqual(readings.slice(0, 80), trend.dailyTrendReadings(bars.slice(0, 80)));
});

test("flat series, upward and downward moves and a broken or provisional prefix", () => {
  const flat = bars.map(r => ({ ...r, high: 80, low: 80, close: 80 }));
  assert.deepEqual(trend.dailyTrendReadings(flat).at(-1), {
    kama: 80, adx: 0, plusDI: 0, minusDI: 0, falling: false, strongDown: false,
  });
  assert.equal(trend.dailyTrendReadings(fixture(i => 1000 - i * 5)).at(-1).strongDown, true);
  assert.equal(trend.dailyTrendReadings(fixture(i => 1000 + i * 5)).at(-1).strongDown, false);
  for (const problem of [{ low: NaN }, { date: bars[70].date }, { provisional: true }]) {
    const readings = trend.dailyTrendReadings(bars.map((r, i) => i === 71 ? { ...r, ...problem } : r));
    assert.ok(readings[70]);
    assert.ok(readings.slice(71).every(x => x === null));
  }
});

test("downgrades never create signals or change V3 cooldown, including a watch with a high score", () => {
  const buy = { type: "buy", score: 4, confidence: "confirmed", reasons: [] };
  const sell = { type: "sell", score: 2, confidence: "risk", reasons: [] };
  const points = [...Array(57).fill(null), buy, null, null, buy, null, null, sell, null, null, { ...buy, score: 3 },
    null, null, sell, null, null, { ...buy, confidence: "watch" }];
  const readings = points.map((_, i) => ({ strongDown: i === 60 || i === 63 }));
  const indices = rule => collectGuideSignals(trend.filterV3Guides(points, readings, rule)).map(r => r.index);
  assert.deepEqual(indices("quality"), [57, 60, 63, 69]);
  assert.deepEqual(indices("trend"), [63, 66]);
  assert.deepEqual(indices("combined"), [63]);
  assert.deepEqual(buy.reasons, []);
  assert.equal(points[60].confidence, "confirmed");
});

test("page comparison uses a common finalized prefix and respects costs, capacity and missing benchmark", () => {
  const opt = { ...versions.dailyStudyExecution, market: "US", code: "ABC", roundTripCostPct: 0.25 };
  const run = (candles, extra, bench = bars) => trend.compareDailyTrends(candles, bench, { ...opt, ...extra }, 10);
  const study = run(bars);
  assert.deepEqual(run([...bars, { ...bars.at(-1), provisional: true }]), study);
  assert.equal(study.start, bars[60].date);
  assert.equal(run(bars.slice(0, 60)).reading, null);
  const missing = run(bars, {}, []);
  assert.ok(missing.missing);
  assert.ok(missing.rows.slice(1).every(r => r.buy.samples === 0));
  const capped = run(bars, { maxParticipationPct: 0.1 });
  assert.ok(capped.rows.every(r => r.buy.samples + r.sell.samples === 0));
  assert.ok(capped.rows[0].skipped > 0);
  const dearer = run(bars, { roundTripCostPct: 0.5 });
  assert.ok(study.rows[0].sell.samples > 0);
  assert.ok(Math.abs(study.rows[0].sell.averageReturn - dearer.rows[0].sell.averageReturn - 0.25) < 1e-8);
});

test("research panel renders comparisons on expansion only, with an explicit benchmark warning", () => {
  const require = createRequire(import.meta.url);
  const source = readFileSync(new URL("../app/components/TrendStudy.tsx", import.meta.url), "utf8");
  let expanded = false, first = true;
  const imports = {
    react: { ...React, useState: initial => { const value = first ? expanded : initial; first = false; return [value, () => {}]; } },
    "../lib/trendStudy": trend, "../lib/researchVersions": versions, "./TrendStudy.module.css": { default: {} },
  };
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports, require: name => imports[name] ?? require(name) });
  const render = () => renderToStaticMarkup(React.createElement(exports.default, {
    candles: bars, benchmark: [], fee: 0.25, market: "US", code: "ABC", name: "Example",
  }));
  assert.doesNotMatch(render(), /<table/);
  expanded = true; first = true;
  const html = render();
  assert.match(html, /aria-pressed="true">10 根/);
  assert.match(html, /未取得同期基准/);
  assert.match(html, /B4\+ 与趋势/);
  assert.match(html, /0.25%/);
});
