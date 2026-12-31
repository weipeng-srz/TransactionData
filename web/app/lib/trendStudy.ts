import { calculateIndicators, type Candle, type GuidePoint } from "./market.ts";
import { backtestGuideSignals, type SignalBacktestOptions } from "./research.ts";

export type TrendFilter = "quality" | "trend" | "combined";
export type TrendReading = {
  kama: number;
  adx: number;
  plusDI: number;
  minusDI: number;
  falling: boolean;
  strongDown: boolean;
};

// KAMA(10,2,30), directional movement and ADX(14). Use the previous close
// as the initial KAMA. Seed Wilder's sums with 13 changes, then smooth the
// 14th. The first ADX averages DX at indices 14..27 (TA-Lib conventions).
export function dailyTrendReadings(bars: readonly Candle[]): Array<TrendReading | null> {
  const readings = Array<TrendReading | null>(bars.length).fill(null);
  let noise = 0, kama = 0, range = 0, plus = 0, minus = 0, adx = 0;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (bar.provisional || ![bar.low, bar.high, bar.close].every(value => Number.isFinite(value) && value > 0)
      || bar.low > bar.close || bar.high < bar.close || (i > 0 && bar.date <= bars[i - 1].date)) break;
    if (i === 0) continue;
    const prev = bars[i - 1];
    noise += Math.abs(bar.close - prev.close);
    if (i > 10) noise -= Math.abs(bars[i - 10].close - bars[i - 11].close);
    const previousKama = i === 10 ? prev.close : kama;
    if (i >= 10) {
      const efficiency = noise <= 1e-14 ? 1 : Math.min(1, Math.abs(bar.close - bars[i - 10].close) / noise);
      const weight = (2 / 31 + efficiency * (2 / 3 - 2 / 31)) ** 2;
      kama = previousKama + weight * (bar.close - previousKama);
    }
    const up = bar.high - prev.high, down = prev.low - bar.low;
    if (i >= 14) {
      range -= range / 14;
      plus -= plus / 14;
      minus -= minus / 14;
    }
    range += Math.max(bar.high, prev.close) - Math.min(bar.low, prev.close);
    if (up > 0 && up > down) plus += up;
    if (down > 0 && down > up) minus += down;
    if (i < 14) continue;
    const plusDI = range ? 100 * plus / range : 0;
    const minusDI = range ? 100 * minus / range : 0;
    const sum = plusDI + minusDI;
    const dx = sum ? 100 * Math.abs(plusDI - minusDI) / sum : 0;
    if (i <= 27) adx += dx / 14;
    else if (sum) adx += (dx - adx) / 14;
    if (i < 27) continue;
    const falling = kama < previousKama;
    readings[i] = { kama, adx, plusDI, minusDI, falling,
      strongDown: adx >= 25 && minusDI > plusDI && falling && bar.close < kama };
  }
  return readings;
}

// These are research subsets of the original V3 events. A downgrade keeps
// its initial date and cannot reset the cooldown or cause a new trade.
export function filterV3Guides(
  points: readonly (GuidePoint | null)[], readings: readonly (TrendReading | null)[], rule: TrendFilter,
): Array<GuidePoint | null> {
  return points.map((point, index) => {
    if (!point || point.confidence === "watch") return point;
    const trend = readings[index];
    const buy = point.type === "buy";
    let reason = "";
    if (rule !== "trend" && buy && point.score < 4) reason = "未达到 B4";
    else if (rule !== "quality") {
      if (!trend || index < 60) reason = "趋势数据不足";
      else if (buy && trend.strongDown) reason = "下行趋势较强";
      else if (!buy && !trend.strongDown) reason = "下行趋势未确认";
    }
    return reason ? { ...point, confidence: "watch", reasons: [...point.reasons, reason] } : point;
  });
}

export const trendRuleNames = {
  stable: "标准版", v3: "原 V3", quality: "V3 · B4+", trend: "V3 · 趋势", combined: "V3 · B4+ 与趋势",
} as const;

export function compareDailyTrends(
  daily: Candle[], benchmark: Candle[], execution: SignalBacktestOptions, periods: number,
) {
  const boundary = daily.findIndex(bar => bar.provisional);
  const bars = boundary < 0 ? daily : daily.slice(0, boundary);
  const readings = dailyTrendReadings(bars);
  const base = calculateIndicators(bars, { version: "v3", benchmark });
  const rows = (Object.keys(trendRuleNames) as (keyof typeof trendRuleNames)[]).map(rule => {
    const study = rule === "stable" ? calculateIndicators(bars, { version: "stable" }) : base;
    const points = rule === "stable" || rule === "v3" ? study.guidePoints : filterV3Guides(base.guidePoints, readings, rule);
    const guidePoints = points.map((g, i) => i < 60 ? null : g);
    const result = backtestGuideSignals(bars, { ...study, guidePoints }, [periods],
      { ...execution, ruleVersion: rule, benchmark, exitRule: "fixed" });
    return { rule, name: trendRuleNames[rule], buy: result.directions!.buy.horizons[0],
      sell: result.directions!.sell.horizons[0], skipped: result.skippedSignals };
  });
  return { date: bars.at(-1)?.date, reading: bars.length > 60 ? readings.at(-1) : null,
    rows, start: bars[60]?.date, missing: !benchmark.some(bar => !bar.provisional && bar.close > 0) };
}
