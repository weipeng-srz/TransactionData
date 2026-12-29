import { clockMinuteOfDay, cnTradingMinuteOffset } from "./cnTradingSession.ts";
import { dailySignalBars } from "./dailyFinality.ts";
import { minuteRefreshIssue, type MinuteIssue } from "./minuteQuality.ts";
import { exchangeClock, type QuoteEvidence } from "./quoteEvidence.ts";
import { analyzeRealtimeSignals, type RealtimeSignalAnalysis } from "./realtimeSignals.ts";
import type { Candle, GuidePoint } from "./market.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";
import type { StockMarket } from "./security.ts";
import { nextUSClose, usableUSMinute, usMinuteDisplaySource } from "./usMinuteSession.ts";

export type SignalState = "forming" | "confirmed" | "withdrawn" | "watch";
export type SignalPeriod = "1m" | "1d";
export const signalRules = { "1m": "minute-bs/2026-12-25.1", "1d": "daily-bs/2026-12-25.1" } as const;

export function signalEventId(stockKey: string, period: SignalPeriod, date: string, end: string) {
  return [date, stockKey.startsWith("US:") ? 1 : 0, end, period, stockKey].join("|");
}

export type SignalRecord = {
  setup?: GuidePoint["setup"];
  eventId?: string;
  ruleVersion?: string;
  invalidatedTime?: string;
  recoveredAt?: string;
  quality?: "continuous" | "recovered";
  confirmationSource?: "recorded" | "derived" | "unknown";
  key: string;
  period: SignalPeriod;
  date: string;
  time: string;
  price: number | null;
  score: number;
  side: "B" | "b" | "S";
  reasons: string[];
  state: SignalState;
  observedAt: string;
  firstConfirmedAt?: string | null;
  firstAvailableAt?: string | null;
  firstSeenAt?: string | null;
  firstReceivedAt?: string | null;
  withdrawnAt?: string | null;
  evidenceScope?: "window" | "account";
  lastReviewedAt?: string | null;
  changes: Array<{ receivedAt?: string | null; availableAt?: string | null; backfill?: "initial" | "gap" | null; source?: string; at: string; from: string; to: string; price?: number | null; reasons?: string[]; atClose?: boolean }>;
};

export type SignalSeries = {
  records: SignalRecord[];
  date: string;
  firstTime?: string;
  lastTime: string;
  count: number;
  closed: boolean;
  source: string;
  observedAt?: string;
  evaluatedAt?: string;
  minuteFetchedAt?: string;
  minuteIssue?: MinuteIssue;
  retainedRecords?: SignalRecord[];
  evaluatedBars?: Array<{ date: string; time: string; provisional: boolean }>;
};

type SignalBar = { date: string; time: string; close: number; guide: GuidePoint | null; provisional: boolean };
type MinuteSignalInput = Pick<RealtimeSnapshot, "date" | "fetchedAt" | "minuteCandles" | "source">
  & Partial<Pick<RealtimeSnapshot, "code" | "time" | "price" | "minuteSource" | "minuteFetchedAt" | "minuteStatus" | "quoteKind" | "noTradeMinutes" | "crossCheck">>;
export type MinuteSignalSeries = SignalSeries & { analysis: RealtimeSignalAnalysis; candles: RealtimeSnapshot["minuteCandles"] };

export const signalStateLabels: Record<SignalState, string> = {
  forming: "形成中",
  confirmed: "已确认",
  withdrawn: "已撤销",
  watch: "观察",
};

export function signalLabel(record: Pick<SignalRecord, "setup" | "side" | "score">) {
  const symbol = record.setup === "过热观察" ? "s" : record.setup === "放量破位" ? "强S" : record.side;
  return symbol + record.score;
}

function labelWithState(record: SignalRecord) {
  return `${signalLabel(record)} ${signalStateLabels[record.state]}`;
}

function updateSignals(bars: SignalBar[], period: SignalPeriod, observedAt: string, previous?: SignalSeries): SignalRecord[] {
  const earlier = new Map((previous?.retainedRecords ?? previous?.records)?.map((record) => [record.key, record]));
  return bars.flatMap((bar) => {
    const key = `${period}:${bar.date}:${bar.time}`;
    const prior = earlier.get(key);
    const { guide } = bar;
    if (!guide && !prior) return [];
    const next: SignalRecord = guide ? {
      key, period, date: bar.date, time: bar.time, price: bar.close, score: guide.score, reasons: guide.reasons,
      ...(guide.setup ? { setup: guide.setup } : {}),
      side: guide.type === "sell" ? "S" : guide.confidence === "watch" ? "b" : "B",
      state: bar.provisional ? "forming" : guide.confidence === "watch" ? "watch" : "confirmed",
      observedAt, changes: prior?.changes ?? [],
    } : { ...prior!, state: "withdrawn" };
    // This timestamp is the first observed confirmation, never the bar's trigger.
    // Delivery clocks come from the durable queue and API, not the chart.
    next.evidenceScope = "window";
    next.ruleVersion = prior ? prior.ruleVersion : signalRules[period];
    if (period === "1m") {
      const changed = prior && (labelWithState(prior) !== labelWithState(next) || prior.price !== next.price
        || JSON.stringify(prior.reasons) !== JSON.stringify(next.reasons));
      next.recoveredAt = prior && previous?.retainedRecords && changed ? observedAt : prior?.recoveredAt;
      if (prior?.side === next.side && prior?.invalidatedTime) next.invalidatedTime = prior.invalidatedTime;
      next.quality = next.recoveredAt || (prior && previous?.retainedRecords) ? "recovered" : "continuous";
    }
    next.firstSeenAt = prior?.firstSeenAt ?? prior?.observedAt ?? observedAt;
    next.firstConfirmedAt = prior?.firstConfirmedAt ?? (next.state === "confirmed" ? observedAt : null);
    next.withdrawnAt = next.state === "withdrawn" && prior?.state !== "withdrawn" ? observedAt : prior?.withdrawnAt;
    if (prior && labelWithState(prior) === labelWithState(next)) {
      return [{ ...next, observedAt: prior.observedAt, lastReviewedAt: observedAt }];
    }
    if (prior) next.changes = [...prior.changes, { at: observedAt, from: labelWithState(prior), to: labelWithState(next) }].slice(-8);
    return [{ ...next, observedAt, lastReviewedAt: observedAt }];
  }).reverse();
}

export function isCnMinuteCloseConfirmed(snapshot: MinuteSignalInput) {
  if (snapshot.crossCheck?.status === "conflict") return false;
  const last = snapshot.minuteCandles.at(-1);
  const fetched = new Date(snapshot.fetchedAt);
  if (!last || !Number.isFinite(last.volume) || last.volume <= 0 || snapshot.price == null
    || clockMinuteOfDay(last.time) !== 900 || (clockMinuteOfDay(snapshot.time || "") ?? -1) < 900
    || !snapshot.date || !Number.isFinite(fetched.getTime()) || Math.abs(last.close - snapshot.price) > 0.001) return false;
  const clock = exchangeClock("CN", fetched);
  return clock.date > snapshot.date || (clock.date === snapshot.date && clock.time > "15:00:00");
}

// A minute-end label may be one minute ahead while its bar is forming. It must
// never confirm another future bar, nor arrive as an already confirmed event.
export function visibleCnMinute(date: string, time: string, clock: { date: string; time: string }, forming: boolean, legacy = false) {
  if (cnTradingMinuteOffset(time) == null || !date || date > clock.date) return false;
  const minute = clockMinuteOfDay(time);
  // Old account batches can include opening labels. They are not minute ends.
  if (!legacy && (minute === 570 || minute === 780)) return false;
  if (date < clock.date) return true;
  const current = clockMinuteOfDay(clock.time);
  return current != null && minute != null && minute <= current + (forming ? 1 : 0);
}

export function minuteObservedAt(snapshot: Pick<RealtimeSnapshot, "fetchedAt" | "minuteFetchedAt">): string {
  return snapshot.minuteFetchedAt && Date.parse(snapshot.minuteFetchedAt) > Date.parse(snapshot.fetchedAt)
    ? snapshot.minuteFetchedAt : snapshot.fetchedAt;
}

export function inspectMinuteSignals(snapshot: MinuteSignalInput, market: StockMarket, previous?: SignalSeries, paused = false): MinuteSignalSeries {
  const us = market === "US";
  const observedAt = minuteObservedAt(snapshot);
  const minuteStamp = snapshot.minuteFetchedAt || snapshot.fetchedAt;
  const clock = Number.isFinite(Date.parse(minuteStamp)) ? exchangeClock(market, new Date(minuteStamp)) : null;
  const usStamp = us && snapshot.minuteStatus === "ready" && usMinuteDisplaySource(snapshot.minuteSource) ? clock : null;
  // Both markets use local minute-end labels. US data must have an identified minute source.
  const candles = [...new Map((snapshot.minuteCandles ?? [])
    .filter((bar) => us ? usStamp && usableUSMinute(snapshot.date, bar, usStamp)
      : clock && visibleCnMinute(snapshot.date, bar.time, clock, true) && Number.isFinite(bar.close) && bar.close > 0)
    .map((bar) => [bar.time.slice(0, 5), { ...bar, time: bar.time.slice(0, 5) }])).values()]
    .sort((a, b) => a.time.localeCompare(b.time));
  // Display-only bars cannot add, confirm or withdraw a signal, even in the
  // prefix before a gap. A cache read is also display-only until refreshed.
  const minuteIssue = minuteRefreshIssue({ ...snapshot, minuteCandles: candles }, market,
    previous?.minuteIssue ? undefined : previous);
  const eligible = paused || minuteIssue || snapshot.crossCheck?.status === "conflict" ? [] : candles;
  const closeTime = us ? nextUSClose(snapshot.date) : null;
  const last = eligible.at(-1);
  const quoteClock = Number.isFinite(Date.parse(snapshot.fetchedAt)) ? exchangeClock(market, new Date(snapshot.fetchedAt)) : null;
  const closed = us ? Boolean(usStamp && quoteClock && closeTime && last?.time === closeTime && snapshot.time === closeTime + ":00"
    && snapshot.quoteKind === "delayed" && snapshot.price && last.close.toFixed(4) === snapshot.price.toFixed(4)
    && quoteClock.date + " " + quoteClock.time > snapshot.date + " " + closeTime + ":00"
    && usStamp.date + " " + usStamp.time > snapshot.date + " " + closeTime + ":00")
    : Boolean(clock && clock.date + " " + clock.time > snapshot.date + " 15:00:00"
      && isCnMinuteCloseConfirmed({ ...snapshot, minuteCandles: eligible }));
  const analysis = analyzeRealtimeSignals(eligible, snapshot.date, closed);
  const bars = eligible.map((bar, index) => ({
    date: snapshot.date, time: bar.time, close: bar.close,
    guide: analysis.guidePoints[index], provisional: index === eligible.length - 1 && !closed,
  }));
  const records = updateSignals(bars, "1m", observedAt, previous);
  if (snapshot.code) {
    const stockKey = us ? "US:" + snapshot.code : snapshot.code;
    for (const row of records) row.eventId = signalEventId(stockKey, row.period, row.date, row.time);
  }
  return {
    analysis, candles, date: snapshot.date, firstTime: candles[0]?.time, lastTime: candles.at(-1)?.time ?? "", count: candles.length, closed,
    source: snapshot.minuteSource || snapshot.source,
    observedAt, evaluatedAt: new Date().toISOString(), minuteFetchedAt: minuteStamp, minuteIssue,
    evaluatedBars: bars.map(({ date, time, provisional }) => ({ date, time, provisional })),
    ...(!eligible.length && previous?.date === snapshot.date
      ? { retainedRecords: previous.retainedRecords ?? previous.records } : {}),
    records,
  };
}

export function inspectDailySignals(
  candles: Candle[],
  guides: readonly (GuidePoint | null)[],
  market: StockMarket,
  quote: Pick<QuoteEvidence, "date" | "time" | "price"> | null,
  source: string,
  previous?: SignalSeries,
  now = new Date(),
  verifiedLatestClose?: boolean,
): SignalSeries {
  const clock = exchangeClock(market, now);
  const date = candles.at(-1)?.date ?? "";
  const closed = verifiedLatestClose ?? Boolean(date && !dailySignalBars(candles, market, quote, now).at(-1)?.provisional);
  const bars = candles.slice(-5).map((bar, offset, tail) => ({
    date: bar.date, time: "", close: bar.close,
    guide: guides[candles.length - tail.length + offset],
    provisional: Boolean(bar.provisional) || (bar.date >= clock.date && !(bar.date === date && closed)),
  }));
  return {
    date, lastTime: "", count: candles.length, closed, source,
    observedAt: now.toISOString(),
    evaluatedBars: bars.map(({ date, time, provisional }) => ({ date, time, provisional })),
    records: updateSignals(bars, "1d", now.toISOString(), previous),
  };
}

export function confirmedSignals(series: SignalSeries | undefined) {
  return series?.records.filter((row) => row.state === "confirmed") ?? [];
}

export function selectSignalEvents(series: SignalSeries) {
  const confirmed = confirmedSignals(series);
  return series.records.map((record) => {
    const confirmedIndex = confirmed.indexOf(record);
    return {
      record,
      fresh: confirmedIndex >= 0 && record.date === series.date,
      reversal: record.side === "S" && confirmedIndex >= 0 && confirmed[confirmedIndex + 1]?.side === "B"
        && confirmed[confirmedIndex + 1]?.date === record.date && confirmed[confirmedIndex + 1]?.period === record.period,
      atClose: series.closed && confirmedIndex === 0 && record.date === series.date,
    };
  });
}
