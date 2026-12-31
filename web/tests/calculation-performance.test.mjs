import assert from "node:assert/strict";
import test from "node:test";
import { calculateIndicators, formatNumber } from "../app/lib/market.ts";
import { reportTelemetry } from "../app/lib/telemetry.ts";

test("cached number formats preserve precision, rounding, signs and missing values", () => {
  for (const digits of [0, 2, 3, 1, 4, 5, 6, 8, 0, 2]) {
    for (const value of [-0, -2.005, 0, 0.000075, 100000000.125, NaN, Infinity]) {
      const reference = Number.isFinite(value)
        ? value.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits }) : "—";
      assert.equal(formatNumber(value, digits), reference);
    }
  }
  assert.throws(() => formatNumber(1, -1), RangeError);
});

test("BOLL and KDJ match the original ordered window formulas for every bar", () => {
  const bars = Array.from({ length: 257 }, (_, i) => {
    const close = i < 30 ? 10 : 10 + Math.sin(i / 4);
    const span = i < 30 ? 0 : i % 7 / 10;
    return { open: close, close, low: close - span, high: close + span, volume: 100 + i, vwap: close };
  });
  const actual = calculateIndicators(bars);
  let k = 50, d = 50, sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += bars[i].close;
    if (i >= 20) sum -= bars[i - 20].close;
    const mid = sum / 20;
    const variance = bars.slice(i - 19, i + 1).reduce((s, b) => s + (b.close - mid) ** 2, 0) / 20;
    assert.equal(actual.bollMid[i], i < 19 ? null : mid);
    assert.equal(actual.bollLower[i], i < 19 ? null : mid - 2 * Math.sqrt(variance));
    assert.equal(actual.bollUpper[i], i < 19 ? null : mid + 2 * Math.sqrt(variance));
    const window = bars.slice(Math.max(0, i - 8), i + 1);
    const low = Math.min(...window.map(row => row.low)), high = Math.max(...window.map(row => row.high));
    const rsv = high === low ? 50 : (bars[i].close - low) / (high - low) * 100;
    k = (k * 2 + rsv) / 3;
    d = (d * 2 + k) / 3;
    assert.deepEqual([actual.k[i], actual.d[i], actual.j[i]], [k, d, k * 3 - d * 2]);
  }
});

test("an offline telemetry fallback does not reject outside the caller", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new TypeError("offline"); });
  reportTelemetry("app_loaded");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
});
