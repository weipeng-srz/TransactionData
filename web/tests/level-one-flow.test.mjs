import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDailyTradesCsv } from "../app/lib/dailyTrades.ts";
import { analyzeLevelOneCsv, loadLevelOneFile, staleLevelOneFile } from "../app/lib/levelOneFlow.ts";

const request = { code: "600410", date: "2026-12-22", name: "测试,切片", previousClose: 9 };
const trade = (time, sideCode, amount) => ({
  time, sideCode, price: 10, amount, priceChange: null, volumeLots: amount / 1000, tradeCount: null,
});
const csvFor = (trades, amountBasis = "上游成交额") => buildDailyTradesCsv(request, {
  code: request.code, source: "L1 测试源", recordKind: "aggregate", granularity: "约 3 秒聚合切片",
  tradeCountBasis: "未提供", previousClose: 9, amountBasis, trades,
});

test("L1 windows use timestamp order, exclusive left boundary, inclusive thresholds and disjoint prior periods", () => {
  const csv = csvFor([
    trade("14:56:00", "1", 5_000_000),
    trade("14:46:00", "2", 3_000_000),
    trade("14:41:00", "B", 3_000_000),
    trade("14:51:00", "S", 2_999_000),
    trade("14:55:00", "B", 3_000_000),
    trade("14:55:04", "M", 2_000_000),
  ]);
  const { flow, count } = analyzeLevelOneCsv(csv, request);
  assert.equal(count, 6);
  assert.equal(flow.firstTime, "14:41:00");
  assert.equal(flow.lastTime, "14:56:00");
  assert.deepEqual(flow.totals.map((b) => b.net), [1_001_000, 4_000_000, -5_000_000]);
  const [five, fifteen] = flow.windows;
  assert.deepEqual(five.latest.map((b) => b.net), [-2_000_000, -2_000_000, -5_000_000]);
  assert.equal(five.latest[0].coverage, 0.8);
  assert.equal(five.latest[0].unknownCount, 1);
  assert.equal(five.latest[0].unknown, 2_000_000);
  assert.deepEqual(five.previous.map((b) => b.net), [-2_999_000, null, null]);
  assert.deepEqual(fifteen.latest.map((b) => b.net), [-1_999_000, 1_000_000, -5_000_000]);
  assert.deepEqual(fifteen.previous.map((b) => b.net), [3_000_000, 3_000_000, null]);
});

const closingCsv = csvFor([
  trade("09:25:00", "B", 6_000_000), trade("14:56:55", "B", 3_000_000),
  trade("14:57:00", "S", 7_000_000), trade("15:00:00", "S", 5_000_000),
  trade("15:00:02", "S", 170_000_000), trade("15:04:59", "S", 3_000_000),
  trade("15:05:00", "B", 8_000_000), trade("15:30:00", "S", 9_000_000),
  trade("15:30:01", "B", 6_000_000),
]);

test("L1 closing, ambiguous, and fixed-price records retain source timestamps without inferring aggressors", () => {
  const { flow } = analyzeLevelOneCsv(closingCsv, request);
  assert.deepEqual(flow.closingRows.map((row) => row[14]), [
    "收盘集合竞价", "收盘集合竞价", "时段待核验", "时段待核验", "盘后交易", "盘后交易", "时段待核验",
  ]);
  assert.equal(flow.afterCount, 2);
  assert.equal(flow.uncertainCount, 3);
  assert.equal(flow.windowEnd, "15:00:00");
  assert.equal(flow.windows[0].latest[0].net, 3_000_000);
  assert.equal(flow.totals[0].unknownCount, 8);
  assert.equal(flow.totals[2].coverage, 0);
  assert.equal(flow.totals[2].net, null);
});

test("missing direction, no qualifying rows and an actual balanced net have distinct values", () => {
  const csv = csvFor([
    { ...trade("11:29:57", "2", 2_000_000), amount: null },
    { ...trade("11:30:00", "1", 2_000_000), amount: null },
    { ...trade("13:01:00", "4", 3_000_000), amount: null },
  ], "成交价×成交量估算");
  const { flow } = analyzeLevelOneCsv(csv, request);
  assert.equal(flow.amountBasis, "成交价×成交量估算");
  assert.equal(flow.totals[0].net, 0);
  assert.equal(flow.totals[0].buy, 2_000_000);
  assert.equal(flow.totals[1].net, null);
  assert.equal(flow.totals[1].coverage, 0);
  assert.equal(flow.totals[2].coverage, null);
  assert.equal(flow.windows[0].latest[0].count, 1);
  assert.equal(flow.windows[0].previous[0].count, 0);
  const five = flow.trend.filter((row) => row.minutes === 5);
  assert.equal(five.length, 25);
  assert.equal(five[23].end, "11:30");
  assert.equal(five[23].buckets[0].net, 0);
  assert.equal(five[24].end, "13:05");
  assert.equal(five[24].partial, true);
  assert.equal(five[24].buckets[0].net, null);
});

test("aligned 5/15 minute intervals count the opening print once, keep boundary trades and leave gaps unfilled", () => {
  const csv = csvFor([trade("09:30:00", "B", 4_000_000), trade("09:35:00", "S", 3_000_000), trade("09:45:01", "B", 5_000_000)]);
  const { flow } = analyzeLevelOneCsv(csv, request);
  assert.deepEqual(flow.trend.map((row) => row.buckets[0].net), [1_000_000, null, null, 5_000_000, 1_000_000, 5_000_000]);
});

test("rejects wrong symbols, dates, malformed or empty files", () => {
  assert.throws(() => analyzeLevelOneCsv(closingCsv, { ...request, code: "600411" }), /匹配/);
  assert.throws(() => analyzeLevelOneCsv(closingCsv.replace("2026-12-22,09:", "2026-12-21,09:"), request), /交易日/);
  assert.throws(() => analyzeLevelOneCsv(closingCsv.replace("15:00:02", "15:00:90"), request), /时间/);
  assert.throws(() => analyzeLevelOneCsv(csvFor([]), request), /有效明细/);
});

test("L1 loading retries 502 once, reuses exactly the same bytes for analysis and export, and honors cancellation", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => ++attempts === 1 ? new Response("", { status: 502 }) : new Response(closingCsv));
  const controller = new AbortController();
  const result = await loadLevelOneFile("/test", request, controller.signal);
  assert.equal(attempts, 2);
  assert.equal(result.csv, closingCsv.replace(/^\uFEFF/, ""));
  assert.equal(result.metadata.count, 9);
  controller.abort();
  await assert.rejects(loadLevelOneFile("/test", request, controller.signal), { name: "AbortError" });
  assert.equal(attempts, 2);
});

function levelOneRenderer() {
  const source = readFileSync(new URL("../app/components/LevelOneFlow.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: (name) => name === "react" ? React : name === "react/jsx-runtime" ? jsxRuntime : { default: {} } });
  return (metadata) => renderToStaticMarkup(jsxRuntime.jsx(exports.default, { metadata, loading: !metadata }));
}

test("the after-close details target is mounted while loading, and shows uncertain records alongside actual after-hours rows", () => {
  const render = levelOneRenderer();
  assert.match(render(null), /<details id="level1-after-close">/);
  const html = render(analyzeLevelOneCsv(closingCsv, request));
  assert.match(html, /15:00:02<\/th><td>时段待核验/);
  assert.match(html, /盘后 2 条 · 时段待核验 3 条/);
  assert.match(html, /上游提供成交笔数 否/);
  assert.match(html, /不能证明机构身份/);
});

test("L1 labels reserve 0% and 100% for exact coverage and suppress stale trends", () => {
  const render = levelOneRenderer();
  const sample = (known, unknown) => csvFor([
    trade("14:55:11", "2", known), trade("14:55:12", "M", unknown),
  ]);
  const full = sample(5_000_000, 1_000);
  const html = render(analyzeLevelOneCsv(full, request));
  assert.match(html, /大于 99\.9%<small>未知 小于 0\.1%/);
  assert.match(html, /100\.0%<small>未知 0\.0%/); // The larger threshold excludes the unknown slice.
  assert.match(html, /相邻窗口买卖与方向覆盖[\s\S]*?大于 99\.9%/);
  assert.match(html, /15 分钟分段趋势[\s\S]*?大于 99\.9%/);
  const low = render(analyzeLevelOneCsv(sample(1_000, 5_000_000), request));
  assert.match(low, /小于 0\.1%<small>未知 大于 99\.9%/);
  assert.match(low, /0\.0%<small>未知 100\.0%/);
  const stale = render(staleLevelOneFile(full, request, "测试超时").metadata);
  assert.match(stale, /净差暂停/);
  assert.doesNotMatch(stale, /分钟分段趋势/);
});
