import { clockMinuteOfDay, cnTradingMinuteOffset } from "./cnTradingSession.ts";
import { dailySignalBars } from "./dailyFinality.ts";
import { exchangeClock, type QuoteEvidence } from "./quoteEvidence.ts";
import { analyzeRealtimeSignals, type RealtimeSignalAnalysis } from "./realtimeSignals.ts";
import type { Candle, GuidePoint } from "./market.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";
import type { StockMarket } from "./security.ts";

export type SignalState = "forming" | "confirmed" | "withdrawn" | "watch";
export type SignalPeriod = "1m" | "1d";
export type SignalRecord = {
  setup?: GuidePoint["setup"];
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
  lastReviewedAt?: string | null;
  changes: Array<{ at: string; from: string; to: string; price?: number | null; reasons?: string[]; atClose?: boolean }>;
};

export type SignalSeries = {
  records: SignalRecord[];
  date: string;
  lastTime: string;
  count: number;
  closed: boolean;
  source: string;
  observedAt?: string;
  evaluatedBars?: Array<{ date: string; time: string; provisional: boolean }>;
};

type SignalBar = { date: string; time: string; close: number; guide: GuidePoint | null; provisional: boolean };
type MinuteSignalInput = Pick<RealtimeSnapshot, "date" | "fetchedAt" | "minuteCandles" | "source">
  & Partial<Pick<RealtimeSnapshot, "time" | "price">>;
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
  const earlier = new Map(previous?.records.map((record) => [record.key, record]));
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
    if (prior && labelWithState(prior) === labelWithState(next)) {
      return [{ ...next, observedAt: prior.observedAt, lastReviewedAt: observedAt }];
    }
    if (prior) next.changes = [...prior.changes, { at: observedAt, from: labelWithState(prior), to: labelWithState(next) }].slice(-8);
    return [{ ...next, observedAt, lastReviewedAt: observedAt }];
  }).reverse();
}

export function isCnMinuteCloseConfirmed(snapshot: MinuteSignalInput) {
  const last = snapshot.minuteCandles.at(-1);
  const fetched = new Date(snapshot.fetchedAt);
  if (!last || snapshot.price == null || clockMinuteOfDay(last.time) !== 900 || (clockMinuteOfDay(snapshot.time || "") ?? -1) < 900
    || !snapshot.date || !Number.isFinite(fetched.getTime()) || Math.abs(last.close - snapshot.price) > 0.001) return false;
  const clock = exchangeClock("CN", fetched);
  return clock.date > snapshot.date || (clock.date === snapshot.date && clock.time > "15:00:00");
}

export function inspectMinuteSignals(snapshot: MinuteSignalInput, market: StockMarket, previous?: SignalSeries): MinuteSignalSeries {
  // The CN sources publish minute-end labels. Ignore auction/non-session rows and collapse duplicate labels.
  const candles = [...new Map((snapshot.minuteCandles ?? [])
    .filter((bar) => market === "CN" && cnTradingMinuteOffset(bar.time) != null && Number.isFinite(bar.close) && bar.close > 0)
    .map((bar) => [bar.time.slice(0, 5), { ...bar, time: bar.time.slice(0, 5) }])).values()]
    .sort((a, b) => a.time.localeCompare(b.time));
  const closed = market === "CN" && isCnMinuteCloseConfirmed({ ...snapshot, minuteCandles: candles });
  const analysis = analyzeRealtimeSignals(candles, snapshot.date, closed);
  const bars = candles.map((bar, index) => ({
    date: snapshot.date, time: bar.time, close: bar.close,
    guide: analysis.guidePoints[index], provisional: index === candles.length - 1 && !closed,
  }));
  return {
    analysis, candles, date: snapshot.date, lastTime: candles.at(-1)?.time ?? "", count: candles.length, closed,
    source: snapshot.source,
    observedAt: snapshot.fetchedAt,
    evaluatedBars: bars.map(({ date, time, provisional }) => ({ date, time, provisional })),
    records: updateSignals(bars, "1m", snapshot.fetchedAt, previous),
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
