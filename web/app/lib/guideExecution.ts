import { equitySessionClose } from "./equitySessions.ts";
import type { Candle } from "./market.ts";
import type { StockMarket } from "./security.ts";
import { usBacktestAmount } from "./usDailyAmount.ts";

export type EntryBlock = "noNextOpen" | "limit" | "invalid" | "suspension" | "capacity";

// CN adjusted daily bars carry up to four decimals. Compare both sides
// in the same price units and basis points, including the exact boundary.
export function atGuidePriceLimit(
  price: number, previous: number, limitPct: number, order: "buy" | "sell", legacyV1 = false,
): boolean {
  const sign = order === "buy" ? 1 : -1;
  if (legacyV1) return sign * (price / previous - 1) * 100 >= limitPct;
  const base = Math.round(previous * 10_000);
  return sign * (Math.round(price * 10_000) - base) * 10_000 >= base * Math.round(limitPct * 100);
}

export function signalAmount(candle: Candle, legacyV1 = false): number {
  if (!legacyV1 && candle.amountOutOfRange) return usBacktestAmount(candle);
  return [candle.amount, candle.adjustedAmount, candle.close * candle.volume]
    .find(value => Number.isFinite(value) && value > 0) ?? 0;
}

export function participationCap(value?: number): number | null {
  return value != null && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}

export function nominalPosition(value?: number): number {
  return value != null && Number.isFinite(value) ? Math.max(0, value) : 80_000;
}

// Each row covers the interval (previous date, this date]. A missing stock
// date alone proves neither a suspension nor that the exchange was open.
export function guideCoverage(
  candles: Candle[], market: StockMarket, benchmark: Map<string, Candle>, suspendedDates: readonly string[] = [],
) {
  const suspended = new Set(suspendedDates);
  return candles.map((row, index) => {
    const previous = candles[index - 1]?.date ?? row.date;
    let unknown = equitySessionClose(market, previous) === undefined || equitySessionClose(market, row.date) === undefined;
    let suspension = suspended.has(row.date);
    let benchmarkGap = false;
    let missing = false;
    const end = Date.parse(row.date);
    for (let day = Date.parse(previous) + 86_400_000; day < end; day += 86_400_000) {
      const date = new Date(day).toISOString().slice(0, 10);
      const session = equitySessionClose(market, date);
      if (session === null) continue;
      if (session === undefined) unknown = true;
      if (suspended.has(date)) {
        suspension = true;
        continue;
      }
      const close = benchmark.get(date)?.close;
      if (close != null && Number.isFinite(close) && close > 0) benchmarkGap = true;
      if (session || benchmarkGap) missing = true;
    }
    const invalid = !suspended.has(row.date) && (![row.open, row.close, row.high, row.low, row.volume]
      .every(value => Number.isFinite(value) && value > 0) || row.high < row.low);
    return { missing, benchmarkGap, unknown, suspension, invalid };
  });
}

type ExecutionSample = {
  signal: Candle;
  strategyReturn: number;
  excessReturn: number | null;
  missingBenchmarkEntry: boolean;
  coverage: ReturnType<typeof guideCoverage>;
};

export function auditExecutions(blocks: EntryBlock[], samples: ExecutionSample[]) {
  const count = (reason: EntryBlock) => blocks.filter(value => value === reason).length;
  const noNextOpen = count("noNextOpen");
  const benchmarkSamples = samples.filter(row => row.excessReturn != null).length;
  const missingBenchmarkEntry = samples.filter(row => row.missingBenchmarkEntry).length;
  const continuous = samples.filter(row => !row.coverage.some(bar => bar.missing || bar.invalid));
  const returns = samples.map(row => row.strategyReturn);
  const bestIndex = returns.indexOf(Math.max(...returns));
  const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  return {
    noNextOpen,
    blockedEntries: blocks.length - noNextOpen,
    capacityBlockedEntries: count("capacity"),
    invalidEntries: count("invalid"),
    suspendedEntries: count("suspension"),
    limitBlockedEntries: count("limit"),
    benchmarkSamples,
    missingBenchmarkEntry,
    missingBenchmarkExit: samples.length - benchmarkSamples - missingBenchmarkEntry,
    signalDays: new Set(samples.map(row => row.signal.date)).size,
    averageReturnExBest: mean(returns.filter((_, index) => index !== bestIndex)),
    gapSamples: samples.length - continuous.length,
    benchmarkGapSamples: samples.filter(row => row.coverage.some(bar => bar.benchmarkGap)).length,
    invalidSamples: samples.filter(row => row.coverage.some(bar => bar.invalid)).length,
    unknownCalendarSamples: samples.filter(row => row.coverage.some(bar => bar.unknown)).length,
    suspendedSamples: samples.filter(row => row.coverage.some(bar => bar.suspension)).length,
    averageReturnExGaps: mean(continuous.map(row => row.strategyReturn)),
    amountProxySamples: samples.filter(({ signal }) => signal.amountOutOfRange || signal.amountEstimated
      || !Number.isFinite(signal.amount) || signal.amount <= 0).length,
    amountOutOfRangeSamples: samples.filter(row => row.signal.amountOutOfRange).length,
  };
}
