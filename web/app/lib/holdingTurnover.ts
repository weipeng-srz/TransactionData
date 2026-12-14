import { cnTradingMinuteOffset, clockMinuteOfDay } from "./cnTradingSession.ts";
import { previousEquitySessions } from "./equitySessions.ts";

export type TurnoverBar = { date: string; time: string; close: number; amount: number | null };

export type TurnoverComparison = {
  date: string;
  time: string;
  amount: number | null;
  median: number | null;
  ratio: number | null;
  sampleCount: number;
  delayed: boolean;
  reason: string;
};

export type IndustryReturn = { code: string; name: string; changePct: number };

export type HoldingTurnoverReading = {
  turnover: TurnoverComparison;
  turnoverFailed: boolean;
  updatedAt: string;
  source: string;
};

export type HoldingTurnoverReport = HoldingTurnoverReading & {
  industryName: string;
  peerBasis?: string;
  industry: IndustryReturn | null;
  peers: IndustryReturn[];
  industryFailed: boolean;
};

const sampleSize = 20;
const barTimes = Array.from({ length: 48 }, (_, index) => {
  const minutes = index < 24 ? 9 * 60 + 35 + index * 5 : 13 * 60 + 5 + (index - 24) * 5;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
});

function groupBars(bars: readonly TurnoverBar[]) {
  const days = new Map<string, Map<string, TurnoverBar | null>>();
  for (const bar of bars) {
    if (!barTimes.includes(bar.time)) continue;
    const day = days.get(bar.date) ?? new Map();
    // Duplicate timestamps cannot be interpreted as additional turnover.
    day.set(bar.time, day.has(bar.time) ? null : bar);
    days.set(bar.date, day);
  }
  return days;
}

function sumUntil(day: Map<string, TurnoverBar | null> | undefined, cutoff: string): number | null {
  if (!day) return null;
  let total = 0;
  for (const time of barTimes) {
    if (time > cutoff) break;
    const amount = day.get(time)?.amount;
    if (amount == null || !Number.isFinite(amount) || amount < 0) return null;
    total += amount;
  }
  return Number.isFinite(total) ? total : null;
}

export function compareHoldingTurnover(bars: readonly TurnoverBar[], date: string, latestTime: string): TurnoverComparison {
  const observations = groupBars(bars);
  const currentDay = observations.get(date);
  const expected = barTimes.findLast((time) => time <= latestTime) ?? "";
  const time = barTimes.findLast((time) => time <= expected && currentDay?.has(time)) ?? "";
  const empty = { date, time, amount: null, median: null, ratio: null, sampleCount: 0, delayed: time < expected };
  if (!time) return { ...empty, reason: expected ? "未取得当日已结束的分时数据，可能停牌或延迟" : "等待首根完整 5 分钟 K" };
  const amount = sumUntil(currentDay, time);
  const dates = previousEquitySessions("CN", date, sampleSize);
  const samples = dates
    .map((day) => sumUntil(observations.get(day), time))
    .filter((value): value is number => value != null && value > 0)
    .sort((left, right) => left - right);
  const median = samples.length === sampleSize ? (samples[9] + samples[10]) / 2 : null;
  return {
    ...empty,
    amount,
    median,
    ratio: amount != null && amount > 0 && median != null && median > 0 ? amount / median : null,
    sampleCount: samples.length,
    reason: amount == null || amount <= 0 ? "当日累计成交额缺失或无成交"
      : dates.length < sampleSize ? "交易日历不完整"
        : median == null ? "前 20 个交易日缺同刻有效样本，可能停牌或缺数" : "",
  };
}

export function sameClockReturn(bars: readonly TurnoverBar[], date: string, time: string): number | null {
  if (!barTimes.includes(time)) return null;
  const [previousDate] = previousEquitySessions("CN", date, 1);
  if (!previousDate) return null;
  const days = groupBars(bars);
  const target = days.get(date)?.get(time)?.close;
  const baseline = days.get(previousDate)?.get("15:00")?.close;
  if (!target || !baseline || target <= 0 || baseline <= 0 || !Number.isFinite(target) || !Number.isFinite(baseline)) return null;
  return (target / baseline - 1) * 100;
}

export function parseTurnoverBar(dateTime: unknown, price: unknown, turnover: unknown): TurnoverBar | null {
  const parts = typeof dateTime === "string" ? dateTime.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::00)?$/) : null;
  if (!parts) return null;
  const [, date, time] = parts;
  const minute = clockMinuteOfDay(time);
  const offset = cnTradingMinuteOffset(time);
  const close = typeof price === "string" || typeof price === "number" ? Number(price) : NaN;
  if (minute == null || offset == null || offset % 5 !== 0 || !Number.isFinite(close) || close <= 0) return null;
  const amount = typeof turnover === "number" || (typeof turnover === "string" && turnover.trim() !== "") ? Number(turnover) : NaN;
  return { date, time, close, amount: Number.isFinite(amount) && amount >= 0 ? amount : null };
}
