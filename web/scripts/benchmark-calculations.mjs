// Offline comparison. Pass a trusted baseline web/ directory as the optional argument.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

async function load(directory) {
  const { formatNumber, calculateIndicators } = await import(new URL("app/lib/market.ts", directory));
  const { backtestGuideSignals } = await import(new URL("app/lib/research.ts", directory));
  const { buildNextDayPrediction } = await import(new URL("app/lib/nextDayPrediction.ts", directory));
  return { formatNumber, calculateIndicators, backtestGuideSignals, buildNextDayPrediction };
}

function sample(count) {
  let previous = 42;
  const bars = [];
  for (let i = 0; bars.length < count; i++) {
    const day = new Date(Date.UTC(2025, 0, 1 + i));
    if ([0, 6].includes(day.getUTCDay())) continue;
    const date = day.toISOString().slice(0, 10);
    const open = previous * (1 + 0.003 * Math.sin(i));
    const close = previous * (1 + Math.sin(i / 7) * 0.018 + Math.cos(i / 19) * 0.009 + (i % 11 ? 0.0018 : -0.022));
    const high = Math.max(open, close) * 1.01, low = Math.min(open, close) * 0.99;
    const volume = 8_000_000 + (i % 17) * 320_000, vwap = (open + close + low + high) / 4;
    bars.push({ key: date, label: date, date, time: "", open, high, low, close, volume, vwap,
      amount: volume * vwap, adjustedAmount: volume * vwap, turnoverPct: 1.2,
      change: close - previous, changePct: (close / previous - 1) * 100 });
    previous = close;
  }
  return bars;
}

const current = await load(new URL("../", import.meta.url));
const baseline = process.argv[2] && await load(pathToFileURL(resolve(process.argv[2]) + "/"));
const versions = baseline ? [baseline, current] : [current];
const daily = sample(320);
const dense = Array.from({ length: 12_000 }, (_, i) => ({ ...daily[i % daily.length], key: String(i) }));

if (baseline) {
  for (const n of [0, 1, 8, 9, 10, 19, 20, 21, 52, 180, 320, dense.length]) {
    const bars = n <= daily.length ? daily.slice(0, n) : dense;
    for (const version of ["stable", "v2", "v3"]) {
      const values = versions.map(v => v.calculateIndicators(bars, { version }));
      assert.deepEqual(...values);
      if (n <= daily.length) assert.deepEqual(...versions.map((v, i) =>
        v.backtestGuideSignals(bars, values[i], [5, 10, 20], { ruleVersion: version })));
    }
  }
  let reports = 0;
  for (const length of [40, 60, 78, 110, 180, 320]) {
    const bars = daily.slice(-length);
    for (const market of ["CN", "US"]) for (const window of [60, 126, 250]) {
      for (const benchmarkCandles of [undefined, bars]) {
        const results = versions.map(v => v.buildNextDayPrediction(bars, { market, window, benchmarkCandles }));
        assert.deepEqual(...results);
        if (results[0]) reports++;
      }
    }
  }
  assert.ok(reports > 0);
  console.log(`指标、回测和 72 组预测结果一致，其中 ${reports} 组有预测报告。`);
}

const tasks = {
  "格式化 3000 次": v => {
    let length = 0;
    for (let i = 0; i < 3000; i++) length += v.formatNumber(i * 23.567, i % 5).length;
    return length;
  },
  "指标 12000 根": v => v.calculateIndicators(dense),
  "预测 126 日": v => v.buildNextDayPrediction(daily, { window: 126 }),
  "预测 250 日": v => v.buildNextDayPrediction(daily, { window: 250 }),
};
const summary = [];
for (const [task, run] of Object.entries(tasks)) {
  const samples = versions.map(() => []);
  const order = versions.map((_, i) => i);
  for (let round = 0; round < 12; round++) {
    for (const i of order) {
      const start = performance.now();
      const result = run(versions[i]);
      const elapsed = performance.now() - start;
      assert.ok(result != null);
      if (round >= 3) samples[i].push(elapsed);
    }
    order.reverse();
  }
  const ms = samples.map(values => Number(values.sort((a, b) => a - b)[4].toFixed(2)));
  summary.push({ task, ...(baseline && { baselineMs: ms[0] }), currentMs: ms.at(-1) });
}
console.table(summary);
