import { cnTradingMinuteOffset, clockMinuteOfDay } from "./cnTradingSession.ts";
import { getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";

export type TurnoverBar = { date: string; time: string; open?: number; high?: number; low?: number; close: number; amount: number | null; volume?: number | null };
export type TurnoverSample = { date: string; amount: number | null; volume: number | null };
export type TurnoverProfile = { date: string; time: string; listedAShares: number; quotedTurnoverPct: number | null };

export type TurnoverComparison = {
  date: string;
  time: string;
  amount: number | null;
  median: number | null;
  ratio: number | null;
  sampleCount: number;
  volume: number | null;
  volumeMedian: number | null;
  volumeRatio: number | null;
  volumeSampleCount: number;
  volumeReason: string;
  vwap: number | null;
  listedAShares: number | null;
  turnoverPct: number | null;
  samples: TurnoverSample[];
  lunchBreak: boolean;
  delayed: boolean;
  reason: string;
};

export type IndustryReturn = { code: string; name: string; changePct: number };

export type TurnoverFreshness = {
  origin: "monitor" | "provider";
  expectedTime: string;
  validUntil: string | null;
  status: "ready" | "partial" | "delayed" | "waiting" | "unavailable";
};

export type HoldingTurnoverReading = {
  bars5m?: TurnoverBar[];
  turnover: TurnoverComparison;
  turnoverFailed: boolean;
  turnoverError?: string;
  profile?: TurnoverProfile | null;
  profileError?: string;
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

const completedCutoff = (latest: string) => barTimes.findLast(time => time <= latest) ?? "";

// The scheduler, public feed and browser expiry must agree across lunch and
// weekends. A final bar is rechecked on the next local date change.
export function turnoverClock(now: Date) {
  const session = getHoldingDailySession("CN", now);
  const tradeDate = session?.date ?? "";
  const latest = !session ? "" : tradeDate === session.localDate ? session.localTime.slice(0, 5) : "15:00";
  const expectedTime = completedCutoff(latest);
  const next = barTimes.find(time => time > latest);
  const validUntil = !session ? null : next
    ? new Date(`${tradeDate}T${next}:00+08:00`).toISOString()
    : new Date(Date.parse(session.localDate + "T00:00:00+08:00") + 86_400_000).toISOString();
  return { tradeDate, latest, expectedTime, validUntil, session };
}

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

function sumUntil(day: Map<string, TurnoverBar | null> | undefined, cutoff: string, field: "amount" | "volume"): number | null {
  if (!day) return null;
  let total = 0;
  for (const time of barTimes) {
    if (time > cutoff) break;
    const value = day.get(time)?.[field];
    if (value == null || !Number.isFinite(value) || value < 0) return null;
    total += value;
  }
  return Number.isFinite(total) ? total : null;
}

function measure(samples: TurnoverSample[], field: "amount" | "volume", current: number | null) {
  const values = samples.map((row) => row[field])
    .filter((value): value is number => value != null && value > 0)
    .sort((left, right) => left - right);
  const mid = sampleSize / 2;
  const median = values.length === sampleSize ? (values[mid - 1] + values[mid]) / 2 : null;
  const ratio = current != null && current > 0 && median != null && median > 0 ? current / median : null;
  const reason = current == null || current <= 0 ? `当日累计成交${field === "amount" ? "额" : "量"}缺失或无成交，可能停牌或缺数`
    : samples.length < sampleSize ? "交易日历不完整"
      : median == null ? "前 20 个交易日缺同刻有效样本，可能停牌或缺数" : "";
  return { median, ratio, count: values.length, reason };
}

export function compareHoldingTurnover(bars: readonly TurnoverBar[], date: string, latestTime: string, profile?: TurnoverProfile | null): TurnoverComparison {
  const observations = groupBars(bars);
  const currentDay = observations.get(date);
  const expected = completedCutoff(latestTime);
  const time = barTimes.findLast((time) => time <= expected && currentDay?.has(time)) ?? "";
  const samples = time ? previousEquitySessions("CN", date, sampleSize).map((day) => ({
    date: day,
    amount: sumUntil(observations.get(day), time, "amount"),
    volume: sumUntil(observations.get(day), time, "volume"),
  })) : [];
  const amount = time ? sumUntil(currentDay, time, "amount") : null;
  const volume = time ? sumUntil(currentDay, time, "volume") : null;
  const amounts = measure(samples, "amount", amount);
  const volumes = measure(samples, "volume", volume);
  const listedAShares = profile?.date === date && Number.isSafeInteger(profile.listedAShares) && profile.listedAShares > 0
    ? profile.listedAShares : null;
  const missing = !date ? "交易日历不完整" : time ? ""
    : expected ? "未取得当日已结束的分时数据，可能停牌或延迟" : "等待首根完整 5 分钟 K";
  return {
    date, time, amount, volume, samples, delayed: time < expected,
    lunchBreak: latestTime >= "11:30" && latestTime < "13:00",
    median: amounts.median, ratio: amounts.ratio, sampleCount: amounts.count, reason: missing || amounts.reason,
    volumeMedian: volumes.median, volumeRatio: volumes.ratio, volumeSampleCount: volumes.count, volumeReason: missing || volumes.reason,
    vwap: amount != null && amount > 0 && volume != null && volume > 0 ? amount / volume : null,
    listedAShares,
    turnoverPct: listedAShares && volume != null && volume > 0 ? volume / listedAShares * 100 : null,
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

export function parseTurnoverBar(dateTime: unknown, price: unknown, turnover: unknown, shares?: unknown): TurnoverBar | null {
  const parts = typeof dateTime === "string" ? dateTime.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::00)?$/) : null;
  if (!parts) return null;
  const [, date, time] = parts;
  const minute = clockMinuteOfDay(time);
  const offset = cnTradingMinuteOffset(time);
  const close = typeof price === "string" || typeof price === "number" ? Number(price) : NaN;
  if (minute == null || offset == null || offset % 5 !== 0 || !Number.isFinite(close) || close <= 0) return null;
  const amount = typeof turnover === "number" || (typeof turnover === "string" && turnover.trim() !== "") ? Number(turnover) : NaN;
  const volume = typeof shares === "number" || (typeof shares === "string" && shares.trim() !== "") ? Number(shares) : NaN;
  return { date, time, close, amount: Number.isFinite(amount) && amount >= 0 ? amount : null,
    volume: Number.isSafeInteger(volume) && volume >= 0 ? volume : null };
}
