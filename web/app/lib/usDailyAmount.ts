import type { Candle } from "./market.ts";

type RawDay = {
  high: number;
  low: number;
  volume: number;
  amount: number;
  amountEstimated?: boolean;
};

// A different reporting session is possible. Keep the provider amount for
// audit and VWAP. Only use the fallback in a cash participation estimate.
export function usAmountOutOfRange(row: RawDay): boolean {
  if (row.amountEstimated || !(row.volume > 0 && row.amount > 0 && row.high >= row.low && row.low > 0)) return false;
  const average = row.amount / row.volume;
  // Exactly 0.1% outside either boundary is still within tolerance.
  const tolerance = 8 * Number.EPSILON;
  return average / row.low < 0.999 - tolerance || average / row.high > 1.001 + tolerance;
}

export function usBacktestAmount(candle: Candle): number {
  if (!candle.amountOutOfRange) return candle.amount;
  if (!candle.rawClose || candle.rawClose <= 0 || !(candle.volume > 0)) return 0;
  const amount = candle.rawClose * candle.volume;
  return Number.isFinite(amount) ? amount : 0;
}
