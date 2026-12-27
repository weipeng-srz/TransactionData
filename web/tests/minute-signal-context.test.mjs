import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import * as minuteContext from "../app/lib/minuteSignalContext.ts";
import { reviewHoldingMinute } from "../app/features/portfolio/holdingRowEvidence.ts";
import * as signalEvidence from "../app/lib/signalEvidence.ts";

const { reviewMinuteSignal } = minuteContext;
const date = "2026-12-22";
const dates = previousEquitySessions("CN", date, 20);
const daily = {
  candles: dates.map((day, index) => ({
    date: day, low: 9.5, high: 11, close: 10.2 - index / 50, volume: 10000,
  })),
  quoteDate: date, previousClose: 10.2, factorOn: () => 1,
};

function session(count, closeAt = (i) => 10 + i / 300, market = "CN") {
  return { date, closed: false, candles: Array.from({ length: count }, (_, index) => {
    const minute = index + 1;
    const clock = 570 + minute + (minute > 120 && market === "CN" ? 90 : 0);
    const time = [Math.floor(clock / 60), clock % 60].map((x) => String(x).padStart(2, "0")).join(":");
    const close = closeAt(minute);
    return { time, open: close, close, high: close + 0.01, low: close - 0.01, volume: 100, amount: close * 100 };
  }) };
}
function signal(series, minute, side = "B") {
  const trigger = series.candles[minute - 1];
  return { period: "1m", state: "confirmed", side, score: 4, date, time: trigger.time,
    price: trigger.close, reasons: ["测试信号"], changes: [] };
}

test("trend requires four rising windows and VWAP, independent of all post-trigger prices and today's daily extremes", () => {
  const series = session(166);
  const record = signal(series, 165);
  const review = reviewMinuteSignal(record, series, "CN", daily);
  assert.equal(review.label, "趋势 B");
  assert.deepEqual(review.directions, ["升", "升", "升", "升"]);
  assert.equal(review.aligned, true);
  assert.equal(review.opportunity, "5/6");
  assert.equal(review.risk, "0/7");
  assert.equal(review.invalidateAt, 9.5);
  assert.ok(Math.abs(review.vwap - (10 + 83 / 300)) < 1e-8);
  const future = session(240, (i) => i > 165 ? 20 : 10 + i / 300);
  const later = { ...daily, candles: [...daily.candles, { date, low: 1, high: 500, close: 100, volume: 1e10 }] };
  assert.deepEqual(reviewMinuteSignal(record, future, "CN", later), review);
  const prior = reviewMinuteSignal(signal(series, 119), series, "CN", daily);
  assert.equal(prior.directions[2], null);
  assert.equal(prior.aligned, false);
});

test("a minute B4 after a daily breakdown below VWAP stays a high-risk rebound, even when the nearest pair has recovered", () => {
  const series = session(205, (i) => i < 150 ? 10 : 9 + i / 1000);
  const bearish = { ...daily, previousClose: 9.15, candles: daily.candles.map((bar, i) => i ? bar : { ...bar, low: 8.9, close: 9.15 }) };
  const record = signal(series, 199);
  const review = reviewMinuteSignal(record, series, "CN", bearish);
  assert.equal(review.reference.broken, true);
  assert.equal(review.breakdown, false);
  assert.equal(review.below, true);
  assert.equal(review.label, "反弹 B");
  assert.equal(review.warning, "风险仍高");
  assert.equal(review.aligned, false);
  assert.equal(record.score, 4);
  assert.equal(record.state, "confirmed");
  const quote = {
    minuteSignals: series, dailyFetch: "ready", realtimeFetch: "ready", candles: bearish.candles,
    previousClose: bearish.previousClose, date, dailyHistory: {
      priceBasis: "不复权", bars: new Map([date, ...dates].map((day) => [day, { factor: 1 }])),
    },
  };
  assert.deepEqual(reviewHoldingMinute(record, quote, "CN"), review);
  assert.equal(reviewHoldingMinute(record, { ...quote, quoteRefreshFailed: true }, "CN").aligned, false);
  assert.equal(reviewHoldingMinute(record, { ...quote, minuteFetch: { status: "error" } }, "CN"), null);
});

test("two completed 5-minute closes are necessary, with a post-trigger and lunch gap barrier", () => {
  const series = session(170, (i) => i < 155 ? 10 : 11.2);
  const first = reviewMinuteSignal(signal(series, 159), series, "CN", daily);
  assert.equal(first.breakout, false);
  const second = reviewMinuteSignal(signal(series, 160), series, "CN", daily);
  assert.equal(second.label, "突破 B");
  assert.equal(second.invalidateAt, 11);
  assert.deepEqual(second.closes.map((b) => b.time), ["13:35", "13:40"]);
  const missing = { ...series, candles: series.candles.filter((_, i) => i !== 157) };
  const gap = reviewMinuteSignal(signal(series, 160), missing, "CN", daily);
  assert.equal(gap.breakout, null);
  assert.equal(gap.vwap, null);
  assert.equal(gap.aligned, false);
  const down = session(139, () => 8.9);
  const half = reviewMinuteSignal(signal(down, 125, "S"), down, "CN", daily);
  assert.equal(half.breakdown, null);
  const full = reviewMinuteSignal(signal(down, 130, "S"), down, "CN", daily);
  assert.equal(full.label, "破位 S");
  assert.equal(full.invalidateAt, 9.5);
  assert.equal(full.warning, "风险仍高");
});

test("no promotions on absent daily bars, corporate actions, missing amounts, provisional tails, mismatches or withdrawals", () => {
  const series = session(211);
  const record = signal(series, 210);
  for (const bad of [
    undefined, { ...daily, previousClose: 11 }, { ...daily, candles: daily.candles.slice(1) },
    { ...daily, factorOn: (day) => day === date ? 2 : 1 },
    { ...daily, candles: daily.candles.map((bar, index) => ({ ...bar, provisional: index === 4 })) },
  ]) {
    const reviewed = reviewMinuteSignal(record, series, "CN", bad);
    assert.equal(reviewed.reference, null);
    assert.equal(reviewed.aligned, false);
  }
  assert.equal(reviewMinuteSignal(signal(series, 211), series, "CN", daily), null);
  for (const edit of [{ date: dates[0] }, { state: "withdrawn" }, { state: "forming" }, { price: 5 }, { price: null }, { side: "b" }]) {
    assert.equal(reviewMinuteSignal({ ...record, ...edit }, series, "CN", daily), null);
  }
  series.candles[19].amount = 0;
  const incomplete = reviewMinuteSignal(record, series, "CN", daily);
  assert.equal(incomplete.vwap, null);
  assert.equal(incomplete.aligned, false);
  const us = session(211, undefined, "US");
  us.candles.forEach((bar) => { bar.amount = 0; });
  const review = reviewMinuteSignal(signal(us, 210), us, "US", daily);
  assert.deepEqual(review.directions, ["升", "升", "升", null]);
  assert.equal(review.vwap, null);
  assert.equal(review.aligned, false);
});

test("post-trigger risk and two-close invalidation stay separate from trigger classification", () => {
  const series = session(166);
  const record = signal(series, 165);
  const review = reviewMinuteSignal(record, series, "CN", daily);
  const drop = (i) => i > 165 ? 9 : 10 + i / 300;
  const first = session(175, drop);
  const second = session(176, drop);
  assert.match(minuteContext.minuteFollowUp(record, first, "CN", review), /风险仍高/);
  assert.match(minuteContext.minuteFollowUp(record, second, "CN", review), /13:55.*确认失效/);
  assert.deepEqual(reviewMinuteSignal(record, second, "CN", daily), review);
  second.candles.splice(167, 1);
  assert.equal(minuteContext.minuteFollowUp(record, second, "CN", review), null);
});

test("a verified session close can complete a pair, and detail renders reasons, labels and invalidation at the trigger", () => {
  const series = session(240, (i) => i < 235 ? 10 : 11.23);
  const record = signal(series, 240);
  assert.equal(reviewMinuteSignal(record, series, "CN", daily), null);
  const minuteReview = reviewMinuteSignal(record, { ...series, closed: true }, "CN", daily);
  assert.equal(minuteReview.label, "突破 B");
  const source = readFileSync(new URL("../app/components/SignalInspection.tsx", import.meta.url), "utf8");
  const require = createRequire(import.meta.url);
  const dependencies = { "../lib/signalEvidence": signalEvidence, "../lib/minuteSignalContext": minuteContext, "./SignalInspection.module.css": { default: {} } };
  const sandbox = { exports: {}, require: (name) => dependencies[name] ?? require(name) };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  } }).outputText, sandbox);
  const html = renderToStaticMarkup(React.createElement(sandbox.exports.default,
    { signal: record, source: "fixture", currency: "CNY", minuteReview }));
  assert.match(html, /突破 B/);
  assert.match(html, /B4 · 历史确认/);
  assert.match(html, /11\.23/);
  assert.match(html, /失效条件/);
  assert.match(html, /买入机会.*卖出风险/);
});

test("two complete five-minute closes retire S signals without undoing their confirmations", () => {
  for (const [trigger, end, failure] of [[97, 105, "11:15"], [192, 200, "14:20"], [228, 235, "14:55"]]) {
    const series = session(end + 1, i => i > trigger ? 11.2 : 10);
    const record = signal(series, trigger, "S");
    const review = reviewMinuteSignal(record, series, "CN", daily);
    const before = { ...series, candles: series.candles.slice(0, end) };
    assert.equal(minuteContext.minuteDecision(record, before, "CN", review, false).active, record);
    const decision = minuteContext.minuteDecision(record, series, "CN", review, false);
    assert.equal(decision.active, undefined);
    assert.equal(decision.invalidatedTime, failure);
    assert.equal(record.state, "confirmed");
    assert.match(minuteContext.minuteDecision(record, before, "CN", review, true).reason, /暂停/);
    assert.match(minuteContext.minuteDecision({ ...record, state: "withdrawn" }, series, "CN", null, false).reason, /撤销/);
  }
});

test("the collapsed signal retains four USD decimals and distinguishes missing and withdrawn trigger prices", () => {
  const source = readFileSync(new URL("../app/components/SignalInspection.tsx", import.meta.url), "utf8");
  const require = createRequire(import.meta.url);
  const dependencies = { "../lib/signalEvidence": signalEvidence, "../lib/minuteSignalContext": minuteContext, "./SignalInspection.module.css": { default: {} } };
  const sandbox = { exports: {}, require: name => dependencies[name] ?? require(name) };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  } }).outputText, sandbox);
  const render = (state, price) => renderToStaticMarkup(React.createElement(sandbox.exports.default, {
    signal: { ...signal(session(10, () => 1), 5), state, price }, source: "fixture", currency: "USD",
  })).split("</summary>")[0];
  assert.match(render("confirmed", 0.4371), /触发价.*0\.4371/);
  assert.match(render("withdrawn", 0.4372), /撤销前触发价.*0\.4372/);
  assert.match(render("forming", null), /暂态触发价 未取得/);
});

test("14:48 触发的 S2 在 15:01 确认只能复盘，120 秒边界按账户接收判定", () => {
  const at = "2026-12-25T06:49:00.000Z";
  const decision = receivedAt => minuteContext.minuteDecision({
    period: "1m", side: "S", score: 2, state: "confirmed", date: "2026-12-25", time: "14:48",
    firstConfirmedAt: at, confirmationSource: "recorded", ruleVersion: "minute-bs/2026-12-25.1", evidenceScope: "account",
    changes: [{ at, availableAt: at, receivedAt }],
  }, undefined, "CN", { reference: true }, false);
  assert.equal(decision("2026-12-25T06:50:00.000Z").active.score, 2);
  assert.match(decision("2026-12-25T06:50:00.001Z").reason, /120 秒/);
  assert.equal(decision("2026-12-25T07:01:00.000Z").active, undefined);
  assert.match(decision(null).reason, /证据不足/);
});
