import type { Candle, DailyContext, TickRow } from "./market.ts";
import { usAmountOutOfRange } from "./usDailyAmount.ts";

export type DailySignalInputs = {
  /** New shares per old share on this ex-date. Never a cash adjustment. */
  splitRatio?: number;
  rawClose?: number;
  amountEstimated?: boolean;
  amountOutOfRange?: boolean;
};
type RawDay = Pick<Candle, "date" | "high" | "low" | "close" | "volume" | "amount" | "amountEstimated" | "amountOutOfRange">;
type Split = { date: string; ratio: number };

// Only the Sina US feed with original OHLC and turnover is eligible. An
// estimated amount cannot prove that the source still reports old shares.
function sinaDailyInputs(raw: readonly RawDay[], splits: readonly Split[]) {
  const ratios = new Map(splits.map(event => [event.date, event.ratio]));
  const inputs = new Map<string, DailySignalInputs>();
  for (const [i, row] of raw.entries()) {
    const day: DailySignalInputs = { rawClose: row.close };
    if (row.amountEstimated) day.amountEstimated = true;
    else if (row.amountOutOfRange || usAmountOutOfRange(row)) day.amountOutOfRange = true;
    const ratio = ratios.get(row.date);
    if (i > 0 && ratio !== undefined && ratio !== 1 && ratio > 0 && Number.isFinite(ratio)) {
      const prior = raw.slice(Math.max(0, i - 5), i);
      if (prior.every(bar => bar.volume > 0 && bar.amount > 0 && !bar.amountEstimated
        && !inputs.get(bar.date)?.amountOutOfRange)) day.splitRatio = ratio;
    }
    inputs.set(row.date, day);
  }
  return inputs;
}

/** Replay the same ex-date and liquidity checks against frozen Sina US rows. */
export function withSinaDailyInputs(candles: readonly Candle[], splits: readonly Split[], raw: readonly RawDay[]): Candle[] {
  const inputs = sinaDailyInputs(raw, splits);
  return candles.map((bar, i) => {
    if (bar.date !== raw[i]?.date || bar.volume !== raw[i].volume) throw new Error("美股日 K 与原始日期或股数不一致");
    return { ...bar, ...inputs.get(bar.date) };
  });
}

// The four chart points split one session's total. Validate only the joined
// session, then carry its metadata into daily candles, never minute buckets.
export function attachSinaDailyInputs(rows: TickRow[], contexts: Map<string, DailyContext>) {
  const raw: RawDay[] = [];
  const splits: Split[] = [];
  for (const row of rows) {
    const day = raw.at(-1);
    if (!day || day.date !== row.date) {
      const context = contexts.get(row.date);
      if (!context?.actionUnverified && context?.action?.source === "新浪美股复权") splits.push(context.action);
      raw.push({ date: row.date, high: row.rawPrice, low: row.rawPrice, close: row.rawPrice,
        volume: row.volume, amount: row.amount, amountEstimated: context?.amountEstimated,
        amountOutOfRange: context?.amountOutOfRange });
    } else {
      day.close = row.rawPrice;
      day.low = Math.min(day.low, row.rawPrice);
      day.high = Math.max(day.high, row.rawPrice);
      day.volume += row.volume;
      day.amount += row.amount;
    }
  }
  const inputs = sinaDailyInputs(raw, splits);
  for (const row of rows) row.dailyInputs = inputs.get(row.date);
}

type Volume = Pick<Candle, "volume" | "splitRatio">;

// A split takes effect before the ex-date's open. Express the window in the
// last bar's units, so a later split cannot change today's displayed average.
export function signalVolumeMa(bars: readonly Volume[], index: number, period: number): number | null {
  if (period <= 0 || index + 1 < period || index >= bars.length) return null;
  let shares = 0;
  for (let i = index + 1 - period; i <= index; i++) {
    shares = shares * (bars[i].splitRatio ?? 1) + bars[i].volume;
  }
  return shares / period;
}

export function priorSignalVolume(bars: readonly Volume[], index: number, period = 5): number | null {
  const prior = signalVolumeMa(bars, index - 1, period);
  return prior === null || !bars[index] ? null : prior * (bars[index].splitRatio ?? 1);
}
