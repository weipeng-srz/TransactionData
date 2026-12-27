import assert from "node:assert/strict";
import test from "node:test";
import { buildEventStudies } from "../app/lib/advancedResearch.ts";
import { emptyFinancialDataset } from "../app/lib/financials.ts";
import { parseSignalObservations } from "../app/lib/holdingSignalStore.ts";
import { calculateIndicators } from "../app/lib/market.ts";
import { isReplaySession, parseReplayQuotes, replayHeader } from "../app/lib/minuteReplay.ts";
import { buildNextDayPrediction, preparePredictionInput } from "../app/lib/nextDayPrediction.ts";
import { backtestGuideSignals, buildChartEvents, calculateRiskMetrics, estimateLiquidityRoundTripCostPct, isGuideEntryTradable, resolveCnPriceLimitPct } from "../app/lib/research.ts";
import { isCurrentRiskQuote } from "../app/lib/researchWindows.ts";
import { visibleCnMinute } from "../app/lib/signalEvidence.ts";
import { buildStockScore } from "../app/lib/stockScore.ts";

// After the 20-bar warmup, exactly 40 up days and then 20 down days.
function history() {
  return Array.from({ length: 81 }, (_, index) => {
    const date = new Date(Date.parse("2026-12-18") - (80 - index) * 86_400_000).toISOString().slice(0, 10);
    const close = 100 + (index <= 60 ? index : 120 - index);
    return { date, open: close, high: close + 1, low: close - 1, close, volume: 100_000, amount: close * 100_000 };
  });
}

test("the A-share midday break keeps the morning quote partial, outside labels and the close-only panel", () => {
  const candles = history();
  const forecast = (marketStatus) => buildNextDayPrediction(candles, {
    market: "CN", benchmarkCandles: candles,
    realtimeSnapshot: {
      code: "600000", date: "2026-12-21", time: "11:30:00", price: 146, previousClose: 140,
      open: 141, high: 147, low: 140, volume: 50_000, amount: 7_100_000, marketStatus,
    },
  });
  const lunch = forecast("午间休市");
  assert.equal(lunch.target.isPartialSession, true);
  assert.equal(lunch.target.sessionProgress, 0.5);
  assert.equal(lunch.trainingSamples, 60);
  assert.equal(lunch.modelValidation.panelEnabled, false);
  assert.deepEqual(lunch, forecast("交易中"));
  assert.equal(forecast("休市").target.usesCurrentSession, false);
});

test("walk-forward direction and Brier compare against the same prior labels as each fit", () => {
  const report = buildNextDayPrediction(history());
  const validation = report.modelValidation;
  assert.equal(report.trainingSamples, 60);
  assert.equal(validation.validationSamples, 20);
  assert.equal(validation.baselineUpRate, 40 / 60, "the current forecast can still see all settled labels");
  // The ascending prefix predicts up throughout validation. Each subsequent
  // loss first becomes available to the next prediction.
  assert.equal(validation.baselineAccuracy, 0);
  const expected = Array.from({ length: 20 }, (_, i) => (40 / (40 + i)) ** 2).reduce((a, b) => a + b, 0) / 20;
  assert.ok(Math.abs(validation.baselineBrierScore - expected) < 1e-12);
  const short = buildNextDayPrediction(history().slice(0, 61)).modelValidation;
  assert.equal(short.validationSamples, 0);
  assert.equal(short.baselineAccuracy, null);
  assert.equal(short.baselineBrierScore, null);
});

test("invalid OHLC, zero or negative volume and non-finite previous prices never supply a live feature", () => {
  const candles = history();
  const snapshot = {
    date: "2026-12-21", time: "10:30:00", price: 146, previousClose: 140,
    open: 141, high: 147, low: 140, volume: 50_000, amount: 7_100_000, marketStatus: "交易中",
  };
  for (const patch of [{ high: 145 }, { low: 142 }, { volume: 0, amount: 0 }, { volume: -1 },
    { amount: -1 }, { previousClose: Infinity }]) {
    const input = preparePredictionInput(candles, { realtimeSnapshot: { ...snapshot, ...patch } });
    assert.equal(input.usesCurrentSession, false);
    assert.equal(input.candles.at(-1).date, candles.at(-1).date);
  }
});

test("live prediction checks acquisition-time freshness and keeps a real morning close during lunch", () => {
  const candles = history();
  const uses = (patch, market = "CN") => preparePredictionInput(candles, { market, realtimeSnapshot: {
    date: "2026-12-21", time: "10:00:00", fetchedAt: "2026-12-21T02:00:10Z", marketStatus: "交易中",
    price: 146, previousClose: 140, open: 141, high: 147, low: 140, volume: 50_000, amount: 7_100_000, ...patch,
  } }).usesCurrentSession;
  assert.equal(uses({}), true);
  assert.equal(uses({ time: "09:32:00" }), false);
  assert.equal(uses({ fetchedAt: "invalid" }), false);
  assert.equal(uses({ quoteKind: "daily-bar" }), false);
  const lunch = { marketStatus: "午间休市", fetchedAt: "2026-12-21T03:58:15Z" };
  assert.equal(uses({ ...lunch, time: "11:30:00" }), true);
  assert.equal(uses({ ...lunch, time: "11:58:00" }), false);
  const delayed = { quoteKind: "delayed", fetchedAt: "2026-12-21T15:15:00Z" };
  assert.equal(uses(delayed, "US"), true);
  assert.equal(uses({ ...delayed, time: "09:32:00" }, "US"), false);
});

test("today-mode price estimates share the pre-target anchor, while the observed return can change", () => {
  const candles = history();
  const fixed = candles.slice(0, -1);
  const prices = report => [report.decisionSupport.referencePrice, report.decisionSupport.expectedPrice,
    report.decisionSupport.takeProfitReference, report.decisionSupport.riskReference];
  const replay = close => buildNextDayPrediction([...fixed, { ...candles.at(-1), close, high: 149, low: 130 }], { mode: "today" });
  const up = replay(145), down = replay(135);
  assert.deepEqual(prices(up), prices(down));
  assert.equal(up.decisionSupport.referencePrice, fixed.at(-1).close);
  assert.notEqual(up.decisionSupport.currentReturn, down.decisionSupport.currentReturn);
  const live = price => buildNextDayPrediction(candles, { mode: "today", realtimeSnapshot: {
    date: "2026-12-21", time: "10:30:00", price, previousClose: 280, open: 282, high: 295, low: 260,
    volume: 50_000, amount: 14_100_000, marketStatus: "交易中",
  } });
  assert.deepEqual(prices(live(290)), prices(live(270)));
  assert.equal(live(290).decisionSupport.referencePrice, 280, "use the raw prior close on the live price scale");
});

test("an earlier benchmark remains dated history, never same-day panel or risk evidence", () => {
  const candles = history();
  const forecast = lag => {
    const benchmarkCandles = candles.slice(0, candles.length - lag);
    benchmarkCandles[benchmarkCandles.length - 1] = { ...benchmarkCandles.at(-1), close: 100, low: 99 };
    return buildNextDayPrediction(candles, { benchmarkCandles, benchmarkName: "TEST" });
  };
  assert.equal(forecast(0).modelValidation.panelEnabled, true);
  for (const lag of [1, 20]) {
    const report = forecast(lag);
    const { market } = report.externalContext;
    assert.equal(market.available, true);
    assert.equal(market.fresh, false);
    assert.equal(market.asOf, candles.at(-1 - lag).date);
    assert.ok(market.role.includes(market.asOf));
    assert.equal(report.modelValidation.panelEnabled, false);
    assert.equal(report.modelValidation.regimeLogitAdjustment, 0);
    assert.equal(report.weights.panel, 0);
    assert.doesNotMatch([...report.bullishFactors, ...report.riskFactors].join(" "), /TEST/);
  }
});

test("zero-history rule reminders never claim an observed hit rate or average return", () => {
  const candles = history();
  for (const patch of [{ close: 120, low: 118 }, { close: 157, high: 158, volume: 250_000 }]) {
    const report = buildNextDayPrediction([...candles.slice(0, -1), { ...candles.at(-1), ...patch }]);
    assert.ok(report.activeRules.some(rule => !rule.sampleSize));
    const reminders = [...report.bullishFactors, ...report.riskFactors].join(" ");
    assert.match(reminders, /暂无历史样本/);
    assert.doesNotMatch(reminders, /历史 0 次.*隔日/);
  }
});

test("920 codes share the existing Beijing entry limit convention", () => {
  const candles = [{ date: "2026-12-21", close: 100 }, { date: "2026-12-22", open: 115, volume: 100 }];
  for (const code of ["920001", "bj920001", "920001.BJ"]) {
    assert.equal(resolveCnPriceLimitPct(code, candles[1].date), 29.8);
    assert.equal(isGuideEntryTradable(candles, 1, "buy", { code }), true);
  }
  assert.equal(isGuideEntryTradable(candles, 1, "buy", { code: "600000" }), false);
});

test("the liquidity premium never lowers a configured round-trip cost", () => {
  const cost = adjustedAmount => estimateLiquidityRoundTripCostPct({ amount: 800_000, adjustedAmount, close: 100, volume: 80_000 });
  for (const adjusted of [800_000, 8_000_000, undefined]) {
    assert.ok(Math.abs(cost(adjusted) - (0.25 + 1.5 * Math.sqrt(0.1))) < 1e-12);
  }
  const rows = [100, 100, 103].map((close, i) => ({
    date: "2026-12-" + (21 + i), volume: 1_000_000, amount: 100_000_000, adjustedAmount: 100_000_000,
    open: 100, high: 105, low: 95, close,
  }));
  for (const type of ["buy", "sell"]) {
    const result = backtestGuideSignals(rows, { guidePoints: [{ type }, null, null] }, [2],
      { market: "CN", roundTripCostPct: 5, costModel: "liquidity" });
    const horizon = result.directions[type].horizons[0];
    assert.ok(horizon.averageCostPct > 5 && horizon.averageCostPct <= 5.75);
    assert.ok(horizon.averageReturn < 0);
    assert.equal(horizon.wins, 0);
  }
});

test("disputed interior bars cannot supply a confirmed guide or bridge a training label", () => {
  const candles = history();
  candles.at(-3).provisional = true;
  const indicators = calculateIndicators(candles);
  indicators.guidePoints = candles.map(bar => bar.provisional ? { type: "sell", score: 4 } : null);
  const score = buildStockScore({ candles, indicators, currentPrice: 140, financials: emptyFinancialDataset(), newsItems: [],
    intent: { basis: "daily-price-volume", activeNetRatio: 100, largeNetRatio: 100, score: 0, closeVsVwapPct: 3 },
    risk: calculateRiskMetrics(candles), backtest: backtestGuideSignals(candles, indicators), dataQuality: { warnings: [] } });
  assert.doesNotMatch(JSON.stringify(score.dimensions[1]), /S 卖出/);
  assert.match(JSON.stringify(score.dimensions[2]), /日 K.*代理/);
  assert.doesNotMatch(JSON.stringify(score.dimensions[2]), /主动净比|大额净比/);
  assert.deepEqual(preparePredictionInput(candles, {}).candles, candles.slice(-2));
  assert.equal(buildNextDayPrediction(candles), null);
});

test("CN minute starts are not bar ends and a risk quote needs a traded session or verified close", () => {
  const date = "2026-12-21";
  const clock = { date, time: "15:20:00" };
  for (const time of ["09:30", "13:00"]) assert.equal(visibleCnMinute(date, time, clock, true), false);
  assert.equal(visibleCnMinute(date, "13:01", clock, true), true);
  const current = (time, receipt, volume, verifiedDate) => {
    const fetchedAt = date + "T" + receipt + "Z";
    return isCurrentRiskQuote({ date, time, fetchedAt, price: 10, volume }, "CN", new Date(fetchedAt), verifiedDate);
  };
  assert.equal(current("10:00", "02:00:03", 0), false);
  assert.equal(current("11:58", "03:58:05", 100), false);
  assert.equal(current("15:18", "07:18:05", 100), false);
  assert.equal(current("15:00", "07:18:05", 100), false);
  assert.equal(current("15:00", "07:18:05", 100, date), true);
});

test("S direction excursions use the same entry notional as the gross direction return", () => {
  const rows = [100, 90, 80].map((close, i) => ({
    date: "2026-12-" + (21 + i), volume: 500, open: 100, high: 110, low: 80, close,
  }));
  const result = backtestGuideSignals(rows, { guidePoints: [{ type: "sell", setup: "放量破位" }, null, null] },
    [2], { market: "US", roundTripCostPct: 0 });
  const s = result.directions.sell.horizons[0];
  assert.equal(result.directions.sell.tradable, false);
  assert.ok(Math.abs(s.averageReturn - 20) < 1e-9);
  assert.ok(Math.abs(s.worstAdverseMove + 10) < 1e-9);
  assert.ok(Math.abs(s.bestFavorableMove - 20) < 1e-9);
  assert.ok(Math.abs(s.setups[0].meanMove + 20) < 1e-9, "setup studies still show the underlying's actual return");
});

test("daily risk stops at the first unfinished bar and only compares settled benchmark closes", () => {
  const rows = history().slice(-6);
  const partial = rows.map((bar, i) => ({ ...bar, provisional: i === 3 }));
  assert.deepEqual(calculateRiskMetrics(partial, rows), calculateRiskMetrics(rows.slice(0, 3), rows));
  const benchmark = rows.map((bar, i) => ({ ...bar, provisional: i === 5 }));
  assert.deepEqual(calculateRiskMetrics(rows, benchmark), calculateRiskMetrics(rows, rows.slice(0, -1)));
  assert.equal(calculateRiskMetrics(partial.slice(2)).samples, 0);
});

test("Sortino measures losses around the zero target across all returns, including tied losses", () => {
  const risk = prices => calculateRiskMetrics(prices.map(close => ({ close })), [], 252);
  const constant = risk([100, 99, 98.01]);
  assert.ok(Math.abs(constant.sortino + Math.sqrt(252)) < 1e-9);
  assert.ok(Math.abs(constant.downsideVolatility - Math.sqrt(252)) < 1e-9);
  const mixed = risk([100, 99, 100.98]);
  assert.ok(Math.abs(mixed.downsideVolatility - Math.sqrt(252 / 2)) < 1e-9);
  assert.ok(Math.abs(mixed.sortino - Math.sqrt(252 / 2)) < 1e-9);
  assert.equal(risk([100, 101, 102]).sortino, null);
  assert.equal(risk([100]).downsideVolatility, null);
});

test("event returns require a real disclosure date and a finished observation window", () => {
  const report = { reportDate: "2026-09-30", periodLabel: "2026三季报", noticeDate: "" };
  const chart = noticeDate => buildChartEvents([], {
    code: "600410", reports: [{ ...report, noticeDate }], snapshot: { latestDividendDate: "" },
  }, "600410");
  assert.deepEqual(chart(""), []);
  const candles = history();
  const events = chart(candles[0].date);
  const [completed] = buildEventStudies(events, candles);
  assert.ok(Math.abs(completed.onePeriod - 1) < 1e-9);
  const pending = candles.map((candle, i) => ({ ...candle, provisional: i === 5 }));
  const [incomplete] = buildEventStudies(events, pending);
  assert.equal(incomplete.onePeriod, completed.onePeriod);
  assert.equal(incomplete.fivePeriods, null);
  assert.equal(incomplete.twentyPeriods, null);
});

test("daily confirmation cannot precede the exchange close on either observation or receipt clocks", () => {
  for (const [stockKey, date, before, after] of [
    ["600410", "2026-12-21", "06:59", "07:01"],
    ["US:AAPL", "2026-12-24", "17:59", "18:01"],
  ]) {
    const iso = time => date + "T" + time + ":00.000Z";
    const parse = (seen, received, provisional = false) => parseSignalObservations([{
      stockKey, period: "1d", source: "test", observedAt: iso(seen),
      bars: [{ date, time: "", provisional, signal: {
        side: "B", score: 3, price: 100, state: provisional ? "forming" : "confirmed", atClose: !provisional, reasons: [],
      } }],
    }], iso(received));
    assert.equal(parse(before, after), null);
    assert.equal(parse(after, before), null);
    assert.equal(parse(before, before, true)[0].bars[0].signal.state, "forming");
    assert.equal(parse(after, after)[0].bars[0].signal.state, "confirmed");
  }
});

test("the Shanghai lunch boundary also checks the milliseconds on the receipt clock", () => {
  const quote = (time, receipt) => parseReplayQuotes([
    replayHeader, `600410,2026-12-21,${time},${receipt},10,300,10.2,300,交易,11,9,1,0,,`,
  ].join("\n"))[0];
  assert.equal(isReplaySession(quote("11:29:59", "11:30:00.000")), true);
  assert.equal(isReplaySession(quote("11:29:59", "11:30:00.001")), false);
  assert.equal(isReplaySession(quote("11:30:00.001", "11:30:00.003")), false);
  assert.equal(isReplaySession(quote("13:00:00.001", "13:00:00.003")), true);
});
