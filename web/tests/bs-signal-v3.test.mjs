import assert from "node:assert/strict";
import test from "node:test";
import { benchmarkSignalBars, dailySignalBars } from "../app/lib/dailyFinality.ts";
import { calculateIndicators, formatGuide } from "../app/lib/market.ts";
import { mergeCnRealtimeDailyCandle } from "../app/lib/realtimeDailyCandle.ts";
import { backtestGuideSignals, collectGuideSignals, isGuideEntryTradable, resolveGuideExit } from "../app/lib/research.ts";
import { inspectDailySignals, signalLabel } from "../app/lib/signalEvidence.ts";
import { calculateV3Guides } from "../app/lib/signalGuideV3.ts";
import { buildStockScore } from "../app/lib/stockScore.ts";
import { emptyFinancialDataset } from "../app/lib/financials.ts";
import { compareDailySignals, evaluateProbabilities } from "../scripts/validate-bs-daily.mjs";

function series(length = 50) {
  return Array.from({ length }, (_, i) => ({
    date: new Date(Date.UTC(2026, 7, 15 + i)).toISOString().slice(0, 10), time: "",
    open: 100, high: 101, low: 99, close: 100, volume: 1000, amount: 100000, adjustedAmount: 100000,
  }));
}
const buy = { type: "buy", score: 3, confidence: "confirmed", setup: "超跌反弹", reasons: [] };
const sell = { type: "sell", score: 3, confidence: "risk", setup: "放量破位", reasons: [] };
const hot = { ...sell, confidence: "watch", score: 1, setup: "过热观察" };
const weak = { ...buy, confidence: "watch", score: 2 };

test("an intraday snapshot cannot settle today's exit, create an entry or change historical stats", () => {
  const history = series(10);
  const indicators = calculateIndicators(history);
  indicators.guidePoints.fill(null);
  indicators.guidePoints[0] = buy;
  indicators.guidePoints[9] = sell;
  const before = backtestGuideSignals(history, indicators, [10]);
  for (const price of [96, 104]) {
    const date = "2026-08-25", now = new Date(date + "T02:30:00Z");
    const { candles } = mergeCnRealtimeDailyCandle(history, { codes: ["600000"], dataLevel: "日K聚合", dailyContexts: {} },
      { code: "600000", date, time: "10:30:00", fetchedAt: now.toISOString(), price, open: 100, high: 104, low: 96, volume: 1000, amount: 100000 }, now);
    const after = backtestGuideSignals(candles, { ...indicators, guidePoints: [...indicators.guidePoints, buy] }, [10]);
    assert.equal(candles.at(-1).provisional, true);
    assert.equal(resolveGuideExit(candles, 0, 10, "buy"), null);
    assert.equal(isGuideEntryTradable(candles, 10, "buy"), false);
    assert.deepEqual(after, { ...before, excludedDate: date });
    assert.equal(after.directions.buy.horizons[0].pendingExits, 1);
    assert.equal(after.directions.sell.horizons[0].samples, 0);
    const final = [...history, { ...candles.at(-1), provisional: false }];
    assert.equal(backtestGuideSignals(final, indicators, [10]).directions.buy.horizons[0].samples, 1);
  }
});

test("unverified current-day bars and mismatched prices stay provisional across markets", () => {
  for (const [market, date, time, utc] of [["CN","2026-08-25","15:00","07"], ["US","2026-11-27","13:00","18"]]) {
    const bars = [{ ...series(1)[0], date }], now = new Date(date + "T" + utc + ":00:01Z");
    const quote = { date, time, price: 100 };
    assert.ok(benchmarkSignalBars(bars, market, new Date(now.getTime() - 60000)).at(-1).provisional);
    assert.equal(benchmarkSignalBars(bars, market, now), bars);
    for (const invalid of [null, { ...quote, price: 101 }, { ...quote, time: "10:30" }]) {
      assert.ok(dailySignalBars(bars, market, invalid, now).at(-1).provisional);
      assert.equal(inspectDailySignals(bars, [buy], market, invalid, "test", undefined, now).records[0].state, "forming");
    }
    assert.equal(dailySignalBars(bars, market, quote, now), bars);
    assert.equal(inspectDailySignals(bars, [buy], market, quote, "test", undefined, now).closed, true);
  }
});

test("day detail, readout and chart agree on watch, confirmed and escalated labels", () => {
  const guides = [weak, buy, hot, sell];
  const labels = ["b2", "B3", "s1", "强S3"];
  assert.deepEqual(guides.map(formatGuide), labels);
  const events = inspectDailySignals(series(4), guides, "CN", null, "test", undefined, new Date("2026-08-25T00:00:00Z"));
  assert.deepEqual(events.records.reverse().map(signalLabel), labels);
  assert.deepEqual(collectGuideSignals(guides).map(s => s.index), [1, 3]);
});

test("a forming signal never changes the recent B/S score", () => {
  const bars = series();
  bars.at(-1).provisional = true;
  const indicators = calculateIndicators(bars);
  indicators.guidePoints.fill(null);
  indicators.guidePoints[bars.length - 5] = buy;
  const score = () => buildStockScore({ candles: bars, indicators, financials: emptyFinancialDataset(), newsItems: [],
    risk: {}, backtest: backtestGuideSignals(bars, indicators), dataQuality: { warnings: [], duplicateRate: 0 } });
  const original = score();
  indicators.guidePoints[bars.length - 1] = sell;
  assert.deepEqual(score(), original);
  bars.at(-1).provisional = false;
  assert.notDeepEqual(score().dimensions.find(d => d.key === "momentum"), original.dimensions.find(d => d.key === "momentum"));
});

test("V3 checks volume and matched benchmark endpoints and never uses tomorrow's quote", () => {
  const bars = series(24), benchmark = series(24), v = calculateIndicators(bars);
  v.rsi[19] = 29; v.rsi[20] = 33; v.macdHist[20] = 1;
  const at = () => calculateV3Guides(bars, v, benchmark)[20];
  assert.equal(at().setup, "超跌反弹");
  assert.equal(formatGuide(at()), "B3");
  benchmark[21].close = 200;
  assert.equal(formatGuide(at()), "B3");
  benchmark[20].provisional = true;
  assert.equal(formatGuide(at()), "b2");
  benchmark[20].provisional = false;
  bars[20].volume = 999;
  assert.equal(formatGuide(at()), "b2");
  bars[20].volume = 1000;
  benchmark[20].close = 95; bars[20].close = 93;
  assert.equal(formatGuide(at()), "b2");
  bars[20].close = 98;
  assert.equal(formatGuide(at()), "B4");
});

test("breakouts and pullbacks stay on watch and do not suppress formal buy or risk signals", () => {
  const bars = series(32), benchmark = series(32);
  Object.assign(bars[20], { high: 103, close: 102, volume: 1800 });
  Object.assign(bars[21], { high: 102, close: 101, volume: 1300 });
  const v = calculateIndicators(bars);
  v.rsi[20] = 32; v.rsi[21] = 37; v.macdHist[21] = 5;
  v.ma20[26] = 99; v.ma20[21] = 98; v.ma5[25] = 100; v.ma5[26] = 100;
  bars[25].volume = 400; bars[26].close = 101;
  Object.assign(bars[27], { low: 95, close: 96, volume: 1800 });
  const guides = calculateV3Guides(bars, v, benchmark);
  assert.equal(guides[20].setup, "放量突破");
  assert.equal(guides[26].setup, "趋势回踩");
  assert.equal(formatGuide(guides[20]), "b2");
  assert.equal(formatGuide(guides[26]), "b2");
  assert.equal(guides[21].confidence, "confirmed");
  assert.equal(formatGuide(guides[27]), "强S3");
  assert.equal(calculateV3Guides(bars, v, benchmark, "all-candidates")[20].confidence, "confirmed");
});

test("overheating cannot close a B or prevent the following risk alert", () => {
  const bars = series(34);
  const v = calculateIndicators(bars);
  v.nineTurn[20] = { completed: true, direction: "sell", count: 9 };
  bars[21].close = 99; v.macdHist[21] = -1;
  const guides = calculateV3Guides(bars, v);
  assert.equal(formatGuide(guides[20]), "s1");
  assert.equal(formatGuide(guides[21]), "S2");
  const options = { market: "CN", exitRule: "sell-signal" };
  assert.equal(resolveGuideExit(bars, 17, 10, "buy", options, guides).index, 22);
  guides[21] = null;
  assert.equal(resolveGuideExit(bars, 17, 10, "buy", options, guides).index, 27);
});

test("classification distinguishes B net returns from S raw downside and uses actual holding range", () => {
  const bars = series(18), v = calculateIndicators(bars);
  v.guidePoints.fill(null);
  v.guidePoints[0] = buy; v.guidePoints[6] = sell; v.guidePoints[12] = hot;
  bars[5].close = 100.1;
  Object.assign(bars[11], { close: 96, low: 92, high: 103 });
  const result = backtestGuideSignals(bars, v, [5], { roundTripCostPct: .25 });
  const [b, s] = result.horizons[0].setups;
  assert.equal(b.hitRate, 0);
  assert.ok(Math.abs(b.meanMove + .15) < 1e-8);
  assert.equal(s.hitRate, 100);
  assert.ok(Math.abs(s.meanMove + 4) < 1e-8);
  assert.ok(Math.abs(s.averageHigh - 3) < 1e-8);
  assert.equal(s.lossRisk, 100);
  assert.equal(result.totalSignals, 2);
});

test("future bars cannot rewrite V3, and offline comparison keeps the same filled B samples", () => {
  const benchmark = series(400);
  const bars = benchmark.map((bar, i) => {
    const close = 100 + 7 * Math.sin(i / 5);
    return { ...bar, close, high: close + 0.5, low: close - 0.5, open: close - 0.1 };
  });
  const full = calculateIndicators(bars, { version: "v3", benchmark });
  for (let n = 24; n < bars.length; n += 13) {
    assert.deepEqual(calculateIndicators(bars.slice(0,n), { version: "v3", benchmark: benchmark.slice(0,n) }).guidePoints, full.guidePoints.slice(0,n));
  }
  const stock = { code: "600000", rows: bars.length, firstDate: bars[0].date, lastDate: bars.at(-1).date };
  const report = compareDailySignals([stock, { ...stock, code: "600001" }], benchmark, item => item === stock ? bars : benchmark);
  const h = backtestGuideSignals(bars, full, [10], { market: "CN", code: stock.code, costModel: "liquidity" }).directions.buy.horizons[0];
  assert.ok(h.samples > 0);
  assert.equal(report.versions.v3.samples, h.samples);
  assert.ok(Math.abs(report.versions.v3.meanPct - h.averageReturn) < 1e-8);
  assert.ok(report.versions.v3.matchedDates > 0);
  assert.throws(() => compareDailySignals([stock], benchmark, () => bars.slice(1)), /缓存不完整/);
});

test("annual probability experiments exclude unresolved outcomes and held-out stocks from fitting", () => {
  const sample = (year, n) => Array.from({ length: n }, (_, i) => ({
    date: year + "-02-01", exit: year + "-02-15", net: i % 2 ? -1 : 2,
    low: i % 3 ? -0.08 : 0, x: [i % 3], heldOut: year === 2025,
  }));
  const history = [...sample(2023, 110), ...sample(2024, 55), ...sample(2025, 12)];
  const original = evaluateProbabilities(history);
  assert.equal(original[0].test, 12);
  const pending = { ...history[0], exit: "2024-01-01" };
  const late = { ...history[125], exit: "2025-01-01" };
  assert.deepEqual(evaluateProbabilities([...history, pending, late, { ...history[1], heldOut: true }]), original);
  const changed = evaluateProbabilities(history.map(row => row.heldOut ? { ...row, net: 2 } : row));
  assert.equal(changed[0].profit.predictedPct, original[0].profit.predictedPct);
  assert.notEqual(changed[0].profit.actualPct, original[0].profit.actualPct);
});
