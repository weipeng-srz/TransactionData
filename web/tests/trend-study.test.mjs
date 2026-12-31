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

test("collapsing a trend study retains its choices while the download stays independent of daily archives", () => {
  const require = createRequire(import.meta.url);
  const source = readFileSync(new URL("../app/components/TrendStudy.tsx", import.meta.url), "utf8");
  let slot = 0;
  const state = [];
  const imports = {
    react: { ...React, useMemo: run => run(), useState(initial) {
      const index = slot++;
      if (!(index in state)) state[index] = initial;
      return [state[index], next => { state[index] = next; }];
    } },
    "../lib/trendStudy": trend, "../lib/researchVersions": versions, "./TrendStudy.module.css": { default: {} },
  };
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports, require: name => imports[name] ?? require(name) });
  const render = () => {
    slot = 0;
    return exports.default.type({ candles: bars, benchmark: bars, benchmarkCode: "SPY", fee: 0.4,
      market: "US", code: "ABC", name: "PRIVATE" });
  };
  const toggle = open => render().props.onToggle({ currentTarget: { open } });
  const controls = () => {
    const results = render().props.children[1];
    const content = results.type(results.props);
    const visit = node => !React.isValidElement(node) ? [] : [node, ...React.Children.toArray(node.props.children).flatMap(visit)];
    const nodes = visit(content);
    const link = nodes.find(node => node.type === "a");
    return { checkbox: nodes.find(node => node.type === "input"), periods: nodes.filter(node => node.type === "button"),
      download: link.props.download, settings: JSON.parse(decodeURIComponent(link.props.href.split(",")[1])) };
  };
  toggle(true);
  assert.equal(controls().settings.period, 10);
  assert.equal(controls().settings.maxParticipationPct, null);
  controls().periods[2].props.onClick();
  controls().checkbox.props.onChange({ target: { checked: true } });
  toggle(false);
  assert.equal(render().props.children[1], false);
  toggle(true);
  const { checkbox, periods, download, settings } = controls();
  assert.equal(checkbox.props.checked, true);
  assert.equal(periods[2].props["aria-pressed"], true);
  assert.match(download, /-trend-20-capped\.json$/);
  assert.equal(settings.format, "trendsight-trend-settings-v1");
  assert.equal(settings.period, 20);
  assert.equal(settings.maxParticipationPct, 0.1);
  assert.equal(settings.roundTripCostPct, 0.4);
  assert.equal(settings.benchmarkCode, "SPY");
  assert.equal(settings.through, bars.at(-1).date);
  assert.equal(settings.currency, "USD");
  assert.doesNotMatch(JSON.stringify(settings), /PRIVATE|candles|shares|daily-bs|adjustedAmount/);
  assert.deepEqual(versions.dailyStudyPeriods, [5, 10, 20]);
  const panel = readFileSync(new URL("../app/components/ResearchVersions.tsx", import.meta.url), "utf8");
  for (const heading of ["随账户保留", "随文件保留", "本次临时选择"]) assert.ok(panel.includes(heading));
});
