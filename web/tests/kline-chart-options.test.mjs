import assert from "node:assert/strict";
import test from "node:test";
import { calculateIndicators } from "../app/lib/market.ts";
import { candleTones, chartEventGroups, lowerAxisTicks, minuteGuideGroups, oscillatorReadings } from "../app/lib/chartPresentation.ts";
import { chartExportPlan, chartIndicatorColumns } from "../app/lib/chartExport.ts";

const bars = Array.from({ length: 1250 }, (_, i) => {
  const close = 1500 + Math.sin(i / 3) * 12;
  return { date: String(i), key: String(i), high: close + 4, low: close - 1, close, open: close - 1,
    volume: 80 + i, vwap: close, amount: close * (80 + i), time: "" };
});
const study = calculateIndicators(bars);

test("narrow KDJ plots retain both threshold levels without displacing the lines", () => {
  for (const [height, min, max] of [[80, -20, 120], [80, -72, 200], [148, -20, 120]]) {
    const ticks = lowerAxisTicks([100, 80, 20, 0], 211, 211 + height, min, max);
    for (const level of [20, 80]) {
      const actual = ticks.find(tick => tick.value === level).y;
      assert.ok(Math.abs(actual - (211 + ((max - level) / (max - min)) * height)) < 0.001);
    }
    for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i].y - ticks[i - 1].y >= 14);
  }
});

test("the current date range and finality filter independently select absolute K-line indices", () => {
  const range = { from: 1190, to: 1209 };
  const window = chartExportPlan(bars, range, false);
  assert.deepEqual([window.first, window.last, window.indices.length], ["1190", "1209", 20]);
  assert.equal(chartExportPlan(bars, null, false).indices.length, 1250);
  const tentative = bars.map((bar, i) => [1190, 1191, 1209].includes(i) ? { ...bar, provisional: true } : bar);
  assert.equal(chartExportPlan(tentative, null, false).indices.length, 1247);
  const filtered = chartExportPlan(tentative, range, false);
  assert.deepEqual([filtered.first, filtered.last, filtered.indices.length], ["1192", "1208", 17]);
  assert.deepEqual(chartExportPlan(tentative, range, true), window);
  assert.equal(chartExportPlan([], null, false).indices.length, 0);
  assert.equal(chartExportPlan(bars.slice(0, 1195), range, false).first, "1175");
});

test("CSV uses full-history MA, BOLL and selected lower series, with blanks during warm-up", () => {
  const layers = { ma5: true, boll: true, ema: true, vwap: true };
  const window = chartExportPlan(bars, { from: 1190, to: 1209 }, false);
  const i = window.indices[0];
  const mean = count => (bars.slice(i - count + 1, i + 1).reduce((sum, bar) => sum + bar.close, 0) / count).toFixed(3);
  const rsi = Object.fromEntries(chartIndicatorColumns(study, layers, "RSI").map(({ name, value }) => [name, value]));
  assert.equal(rsi.MA5(i), mean(5));
  assert.equal(rsi["BOLL 中轨"](i), mean(20));
  assert.equal(rsi["RSI(14)"](i), study.rsi[i].toFixed(3));
  assert.equal(rsi["RSI(14)"](13), "");
  assert.equal(rsi.MA5(3), "");
  assert.equal(rsi["BOLL 中轨"](18), "");
  assert.ok(!("MA10" in rsi) && !("VWAP" in rsi) && !("KDJ K" in rsi));
  const kdj = chartIndicatorColumns(study, {}, "KDJ");
  assert.deepEqual(kdj.map(column => column.value(7)), ["", "", ""]);
  for (const cursor of [8, i - 1, i, i + 1]) {
    const plotted = oscillatorReadings(study, "KDJ", cursor);
    assert.deepEqual(kdj.map(column => column.value(cursor)), plotted.map(item => item.value.toFixed(3)));
  }
  assert.equal(chartIndicatorColumns(study, {}, "MACD")[2].value(i), String(study.macdHist[i]));
  assert.equal(chartIndicatorColumns(study, {}, "VOL")[1].value(i), String(study.volumeMa10[i]));
});

test("event groups preserve each source item and its actual date at both phone and desktop widths", () => {
  const entries = new Map(["1", "2", "3", "40"].map((date, i) =>
    [date, Array.from({ length: i === 2 ? 8 : 1 }, (_, j) => ({ date, label: date + "-" + j }))]));
  const window = bars.slice(0, 50);
  const narrow = chartEventGroups(window, entries, 390);
  assert.deepEqual(narrow.map(group => group.items.length), [10, 1]);
  assert.deepEqual(narrow.flatMap(group => group.items.map(item => item.event)), [...entries.values()].flat());
  assert.ok(narrow[1].x - narrow[0].x >= 18);
  for (const { items } of narrow) for (const item of items) assert.equal(window[item.offset].date, item.event.date);
  assert.deepEqual(chartEventGroups(window, entries, 1500).map(group => group.items.length), [1, 1, 8, 1]);
});

test("dense minute markers keep each time, original index, direction and confirmation state", () => {
  const rows = ["14:44", "14:45", "14:46", "14:47"].map((time, i) =>
    ({ index: 220 + i, candle: { time, high: 101, low: 99 } }));
  const guides = Array(220).fill(null).concat([{ type: "sell", confidence: "risk" }, { type: "sell", confidence: "watch" },
    { type: "buy", confidence: "watch" }, { type: "sell", provisional: true }]);
  const plot = { x: i => 100 + 1.5 * i, y: price => 300 - price, top: 20, priceBottom: 280 };
  const [sell, buy] = minuteGuideGroups(rows, guides, plot);
  assert.equal(sell.state, "混合");
  assert.deepEqual(sell.items.map(item => [item.index, item.time, item.state]),
    [[220, "14:44", "已确认"], [221, "14:45", "观察"], [223, "14:47", "形成中"]]);
  assert.ok(buy.y > sell.y);
  assert.equal(buy.state, "观察");
  assert.equal(minuteGuideGroups(rows, guides, { ...plot, x: i => 50 * i }).length, 4);
  assert.deepEqual(minuteGuideGroups(rows, [], plot), []);
});

test("a bullish candle at the previous close retains a neutral daily return", () => {
  assert.deepEqual(candleTones({ open: 1567.9, close: 1568, changePct: 0 }), { body: "is-up", returnPct: "is-flat" });
  assert.deepEqual(candleTones({ open: 18, close: 17, changePct: 2 }), { body: "is-down", returnPct: "is-up" });
});
