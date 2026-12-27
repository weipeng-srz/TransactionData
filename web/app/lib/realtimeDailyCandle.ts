import { equitySessionLabel } from "./equitySessions.ts";
import type { Candle, ParsedDataset } from "./market.ts";
import { exchangeClock, wasQuoteObserved } from "./quoteEvidence.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";

const sessionCloseTime = "15:00:00";

export type RealtimeDailyCandleMerge = {
  candles: Candle[];
  included: boolean;
  provisional: boolean;
  date: string;
  time: string;
};

// Both chart paths must reject a non-trade or an observation that could not
// yet have been received. Never repair a bad high/low by moving it to the last.
export function validCnDailySnapshot(snapshot: RealtimeSnapshot, now: Date) {
  return [snapshot.open, snapshot.high, snapshot.low, snapshot.price, snapshot.volume].every(isPositiveFinite)
    && snapshot.high >= Math.max(snapshot.open, snapshot.price) && snapshot.low <= Math.min(snapshot.open, snapshot.price)
    && Number.isFinite(snapshot.amount) && snapshot.amount >= 0
    && Date.parse(snapshot.fetchedAt) <= now.getTime() && wasQuoteObserved(snapshot, "CN");
}

export function mergeCnRealtimeDailyCandle(
  candles: Candle[],
  dataset: ParsedDataset,
  snapshot: RealtimeSnapshot | null,
  now = new Date(),
): RealtimeDailyCandleMerge {
  const unchanged = {
    candles,
    included: false,
    provisional: false,
    date: "",
    time: "",
  };
  if (!snapshot || !dataset.dataLevel.includes("日K聚合")) return unchanged;
  if (!dataset.codes.includes(snapshot.code) || !isCurrentTradingDaySnapshot(snapshot, now)) return unchanged;
  if (!validCnDailySnapshot(snapshot, now)) return unchanged;

  const context = contextForDate(dataset, snapshot.date);
  const adjustmentFactor = context?.adjustmentFactor && context.adjustmentFactor > 0 ? context.adjustmentFactor : 1;
  // A prior adjustment factor may still apply. A prior observation of float may not.
  const listedAShares = dataset.dailyContexts[snapshot.date]?.listedAShares ?? dataset.listedAShares;
  const open = snapshot.open / adjustmentFactor;
  const close = snapshot.price / adjustmentFactor;
  const high = snapshot.high / adjustmentFactor;
  const low = snapshot.low / adjustmentFactor;
  const volume = Math.round(snapshot.volume);
  const amount = snapshot.amount;
  const typicalPrice = (open + high + low + close) / 4;
  const adjustedAmount = amount > 0 ? amount / adjustmentFactor : typicalPrice * volume;
  const withoutCurrentDay = candles.filter((candle) => candle.date !== snapshot.date);
  const previousClose = withoutCurrentDay.at(-1)?.close ?? open;
  const change = close - previousClose;
  const snapshotTime = normalizeClock(snapshot.time);
  const candle: Candle = {
    provisional: snapshotTime < sessionCloseTime,
    key: snapshot.date,
    label: snapshot.date.slice(5),
    date: snapshot.date,
    time: "",
    open,
    high,
    low,
    close,
    volume,
    amount,
    adjustedAmount,
    vwap: volume > 0 ? adjustedAmount / volume : close,
    turnoverPct: listedAShares && listedAShares > 0 ? (volume / listedAShares) * 100 : null,
    listedAShares,
    change,
    changePct: previousClose ? (change / previousClose) * 100 : 0,
  };
  const merged = [...withoutCurrentDay, candle].sort((left, right) => left.date.localeCompare(right.date));
  return {
    candles: merged,
    included: true,
    provisional: snapshotTime < sessionCloseTime,
    date: snapshot.date,
    time: snapshotTime,
  };
}

function isCurrentTradingDaySnapshot(snapshot: RealtimeSnapshot, now: Date): boolean {
  const clock = exchangeClock("CN", now);
  const snapshotTime = normalizeClock(snapshot.time);
  const session = equitySessionLabel("CN", snapshot.date, snapshotTime);
  return snapshot.date === clock.date && snapshotTime <= clock.time
    && (session === "连续竞价" || session === "收盘集合竞价");
}

function contextForDate(dataset: ParsedDataset, date: string) {
  if (dataset.dailyContexts[date]) return dataset.dailyContexts[date];
  return Object.values(dataset.dailyContexts)
    .filter((context) => context.date <= date)
    .sort((left, right) => right.date.localeCompare(left.date))[0];
}

function normalizeClock(value: string): string {
  return value.length === 5 ? value + ":00" : value;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}
