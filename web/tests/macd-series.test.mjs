import assert from "node:assert/strict";
import test from "node:test";
import { calculateIndicators, calculateMacd } from "../app/lib/market.ts";

test("MACD seeds both averages at the first observation, with no synthetic bars or nonzero flat histogram", () => {
  assert.deepEqual(calculateMacd([]), { ema12: [], ema26: [], macdDif: [], macdDea: [], macdHist: [] });
  const flat = calculateMacd([100, 100, 100]);
  assert.deepEqual(flat.macdHist, [0, 0, 0]);
  const up = calculateMacd([100, 120]);
  const dif = 20 * (2 / 13 - 2 / 27);
  assert.ok(Math.abs(up.macdDif[1] - dif) < 1e-12);
  assert.ok(Math.abs(up.macdDea[1] - dif / 5) < 1e-12);
  assert.ok(Math.abs(up.macdHist[1] - 2 * (dif - dif / 5)) < 1e-12);
});

test("all charts share the research series, with historical values independent of future closes", () => {
  const closes = Array.from({ length: 260 }, (_, i) => 5700 + i + Math.sin(i / 6) * 90);
  const series = calculateMacd(closes);
  const prefix = calculateMacd(closes.slice(0, 120));
  const indicators = calculateIndicators(closes.map((close, i) => ({
    key: String(i), open: close, high: close + 1, low: close - 1, close, volume: 1, amount: close,
  })));
  for (const key of ["ema12", "ema26", "macdDif", "macdDea", "macdHist"]) {
    assert.deepEqual(series[key].slice(0, 120), prefix[key]);
    assert.deepEqual(series[key], indicators[key]);
  }
  assert.ok(series.macdHist.some(value => value > 0));
  assert.ok(series.macdHist.some(value => value < 0));
  assert.notEqual(series.macdDif.at(-60), calculateMacd(closes.slice(-60)).macdDif[0]);
});
