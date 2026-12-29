import { exchangeClock } from "./quoteEvidence.ts";
import { clockMinuteOfDay, cnTradingMinuteOffset } from "./cnTradingSession.ts";
import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import type { Candle } from "./market.ts";
import type { RealtimeMinuteCandle } from "./realtimeMarket.ts";
import type { StockMarket } from "./security.ts";
import type { MinuteSignalSeries, SignalRecord } from "./signalEvidence.ts";

type Direction = "升" | "降" | "平" | null;
type Signal = Pick<SignalRecord, "date" | "time" | "period" | "state" | "price" | "side">;
type MinuteSeries = Pick<MinuteSignalSeries, "date" | "closed"> & Partial<Pick<MinuteSignalSeries, "candles">>;
export type MinuteDailyInput = {
  // Forward-adjusted daily prices. factorOn converts them back to the quote unit.
  candles: readonly Pick<Candle, "date" | "provisional" | "low" | "high" | "close" | "volume">[];
  factorOn: (date: string) => number | undefined;
  quoteDate: string;
  previousClose: number | null;
};

function positive(value?: number | null): value is number {
  return value != null && value > 0 && Number.isFinite(value);
}

function direction(current: number, previous: number): Direction {
  return current > previous ? "升" : current < previous ? "降" : "平";
}

function dailyReference(date: string, market: StockMarket, daily?: MinuteDailyInput) {
  if (!daily || market !== "CN" || daily.quoteDate !== date || !positive(daily.previousClose)) return null;
  const dates = previousEquitySessions(market, date, 20);
  const factor = daily.factorOn(date);
  if (dates.length !== 20 || !positive(factor) || factor !== daily.factorOn(dates[0])) return null;
  const history = new Map(daily.candles.filter((bar) => bar.date < date && !bar.provisional).map((bar) => [bar.date, bar]));
  const bars = dates.flatMap((day) => {
    const bar = history.get(day);
    return bar && positive(daily.factorOn(day)) && positive(bar.low) && positive(bar.volume)
      && bar.low <= bar.close && bar.close <= bar.high && positive(bar.high) ? [bar] : [];
  });
  if (bars.length !== dates.length || Math.abs(bars[0].close * factor - daily.previousClose) > 0.0101) return null;
  return {
    direction: direction(bars[0].close, bars[5].close),
    broken: bars[0].close < Math.min(...bars.slice(1, 11).map((bar) => bar.low)),
    support: Math.min(...bars.slice(0, 10).map((bar) => bar.low)) * factor,
    resistance: Math.max(...bars.map((bar) => bar.high)) * factor,
  };
}

// Both sources use minute-end labels. Opening markers do not complete a minute.
function offset(market: StockMarket, time: string): number {
  if (market === "US") return (clockMinuteOfDay(time) ?? 0) - 570;
  return time.slice(0, 5) === "13:00" ? 0 : cnTradingMinuteOffset(time) ?? 0;
}

function completedBars(series: MinuteSeries, market: StockMarket, asOf: string) {
  const bars = new Map<number, RealtimeMinuteCandle>();
  const close = equitySessionClose(market, series.date);
  if (!close || !series.candles || asOf > close) return bars;
  const last = series.candles.at(-1)?.time;
  for (const bar of series.candles) {
    if (bar.time > asOf || (bar.time === last && (!series.closed || bar.time !== close.slice(0, 5)))) continue;
    const minute = offset(market, bar.time);
    if (minute > 0 && positive(bar.low) && positive(bar.high) && bar.low <= bar.close && bar.close <= bar.high
      && bar.low <= bar.open && bar.open <= bar.high && positive(bar.volume)) bars.set(minute, bar);
  }
  return bars;
}

function sessionVwap(bars: ReadonlyMap<number, RealtimeMinuteCandle>, end: number) {
  let volume = 0;
  let amount = 0;
  for (let i = 1; i <= end; i++) {
    const bar = bars.get(i);
    if (!bar || !positive(bar.amount)) return null;
    const price = bar.amount / bar.volume;
    if (price < bar.low - 0.01 || price > bar.high + 0.01) return null;
    volume += bar.volume;
    amount += bar.amount;
  }
  return volume > 0 ? amount / volume : null;
}

function pairAt(bars: ReadonlyMap<number, RealtimeMinuteCandle>, end: number, size: number) {
  const finish = end - end % size;
  if (finish < 2 * size) return null;
  for (let i = finish - 2 * size + 1; i <= finish; i++) if (!bars.has(i)) return null;
  const prior = bars.get(finish - size)!;
  const recent = bars.get(finish)!;
  return { prior, recent, direction: direction(recent.close, prior.close) };
}

function evidenceScore(checks: (boolean | null)[]) {
  const known = checks.filter((check) => check != null);
  return known.length ? `${known.filter(Boolean).length}/${known.length}` : "待核验";
}

// Last two completed continuous-auction blocks. The 14:57–15:00 auction
// cannot complete a third one, and the first afternoon pair ends at 13:10.
export function candidateFiveMinuteCloses(series: MinuteSeries, through: string) {
  const asOf = through < "14:57" ? through : "14:57";
  const end = offset("CN", asOf);
  if (asOf >= "13:00" && end < 130) return null;
  const pair = pairAt(completedBars(series, "CN", asOf), end, 5);
  return pair && [pair.prior, pair.recent].map(bar => ({ time: bar.time, price: bar.close }));
}

/** Research overlay only. No quote after the trigger enters the classification or its scores. */
export function reviewMinuteSignal(signal: Signal, series: MinuteSeries | undefined, market: StockMarket, daily?: MinuteDailyInput) {
  const price = signal.price;
  if (!series || signal.period !== "1m" || signal.state !== "confirmed" || series.date !== signal.date
    || !positive(price) || signal.side === "b") return null;
  const end = offset(market, signal.time);
  const bars = completedBars(series, market, signal.time);
  const trigger = bars.get(end);
  if (!trigger || trigger.time !== signal.time || Math.abs(trigger.close - price) > 0.0001) return null;
  const reference = dailyReference(signal.date, market, daily);
  const vwap = sessionVwap(bars, end);
  const five = pairAt(bars, end, 5);
  const directions = [five?.direction ?? null, pairAt(bars, end, 15)?.direction ?? null,
    pairAt(bars, end, 60)?.direction ?? null, reference?.direction ?? null];
  // Do not carry an unfinished two-close confirmation across the midday recess.
  const consecutive = five && (market !== "CN" || end <= 120 || end >= 130);
  const breakout = reference && consecutive
    ? Math.min(five.prior.close, five.recent.close, price) > reference.resistance : null;
  const breakdown = reference && consecutive
    ? Math.max(five.prior.close, five.recent.close, price) < reference.support : null;
  const below = vwap == null ? null : price < vwap;
  const above = vwap == null ? null : price > vwap;
  const breached = reference && (reference.broken || price < reference.support);
  const highRisk = Boolean(breakdown || (breached && below));
  const aligned = Boolean(above && directions.every((d) => d === "升") && !breached && breakout != null);
  const buy = signal.side === "B";
  const label = buy
    ? breakout ? "突破 B" : aligned ? "趋势 B" : reference ? "反弹 B" : "B 分类待核验"
    : breakdown ? "破位 S" : "风险 S";
  const warning = highRisk ? "风险仍高" : buy && aligned ? "多周期共振" : buy ? "仅观察" : "复核持仓";
  const opportunity = evidenceScore([...directions.map((d) => d && d === "升"), above, breakout]);
  const risk = evidenceScore([...directions.map((d) => d && d === "降"), below, reference?.broken ?? null, breakdown]);
  const invalidateAt = reference && (buy ? breakout ? reference.resistance : reference.support
    : breakdown ? reference.support : reference.resistance);
  return {
    label, warning, highRisk, aligned, directions, vwap, below, reference, breakout, breakdown,
    opportunity, risk, invalidateAt,
    closes: consecutive ? [five.prior, five.recent].map((bar) => ({ time: bar.time, price: bar.close })) : [],
  };
}

export type MinuteReview = ReturnType<typeof reviewMinuteSignal>;

/** Display after the trigger assessment. Never use these later observations to label a past signal. */
export function minuteOutcome(signal: Signal, series: MinuteSeries | undefined, market: StockMarket, review: MinuteReview) {
  if (!series || signal.date !== series.date || !review?.reference || review.invalidateAt == null) return null;
  const close = equitySessionClose(market, series.date);
  if (!close) return null;
  const bars = completedBars(series, market, close.slice(0, 5));
  const end = Math.max(0, ...bars.keys());
  const start = offset(market, signal.time);
  const buy = signal.side === "B";
  const limit = review.invalidateAt;
  const crossed = (price: number) => buy ? price < limit : price > limit;
  // Both 5-minute closes must occur after the trigger. Missing rows cannot confirm a cross.
  for (let i = start - start % 5 + 10; i <= end; i += 5) {
    if (market === "CN" && i === 125) continue;
    const pair = pairAt(bars, i, 5);
    if (pair && crossed(pair.prior.close) && crossed(pair.recent.close)) {
      return { invalidatedTime: pair.recent.time, text: `${pair.recent.time} 两根 5 分钟 K 确认失效` };
    }
  }
  const last = bars.get(end);
  if (!buy || !last || end <= start || !(review.reference.broken || last.close < review.reference.support)) return null;
  const vwap = sessionVwap(bars, end);
  return vwap != null && last.close < vwap ? { invalidatedTime: null, text: `${last.time} 日线承压且低于 VWAP，风险仍高` } : null;
}

export function minuteFollowUp(signal: Signal, series: MinuteSeries | undefined, market: StockMarket, review: MinuteReview) {
  return minuteOutcome(signal, series, market, review)?.text ?? null;
}

// Only join evidence from the same event. Never substitute the archive's
// price, score or observation time for the current evaluation.
export function withMinuteArchive(live: SignalRecord, row?: SignalRecord): SignalRecord {
  if (!row || row.key !== live.key || row.side !== live.side
    || (row.eventId && live.eventId && row.eventId !== live.eventId)
    || (row.ruleVersion && live.ruleVersion && row.ruleVersion !== live.ruleVersion)) return live;
  if (row.invalidatedTime) return row;
  if (row.state === "withdrawn" && row.observedAt >= (live.lastReviewedAt ?? live.observedAt)) return row;
  if (row.state !== live.state || row.score !== live.score) return live;
  return { ...live, changes: row.changes, eventId: row.eventId ?? live.eventId, ruleVersion: row.ruleVersion,
    confirmationSource: row.confirmationSource, quality: row.quality ?? live.quality,
    recoveredAt: row.recoveredAt ?? live.recoveredAt, invalidatedTime: row.invalidatedTime ?? live.invalidatedTime,
    firstSeenAt: row.firstSeenAt, firstConfirmedAt: row.firstConfirmedAt, firstAvailableAt: row.firstAvailableAt,
    firstReceivedAt: row.firstReceivedAt, withdrawnAt: row.withdrawnAt, evidenceScope: "account" };
}

// A newer event in the ledger can retire a stale local decision. The ledger
// alone cannot activate a signal without the corresponding market snapshot.
export function latestMinuteEvidence(live: SignalRecord | undefined, archived: SignalRecord | undefined,
  date: string | undefined, paused: boolean) {
  const saved = archived?.date === date ? archived : undefined;
  const superseded = !!(live && saved && (saved.time > live.time
    || (saved.key === live.key && saved.observedAt >= (live.lastReviewedAt ?? live.observedAt)
      && (saved.side !== live.side || saved.score !== live.score || saved.state !== live.state
        || (saved.ruleVersion && live.ruleVersion && saved.ruleVersion !== live.ruleVersion)))));
  const history = superseded ? saved : live ? withMinuteArchive(live, saved) : archived;
  const blocked = paused || superseded || !!(!live && saved);
  const candidate = history?.date === date ? history : undefined;
  return { history, candidate, paused: blocked || !!live && !candidate };
}

function minuteDeliveryDelay(signal: SignalRecord, market: StockMarket) {
  const stamp = signal.changes?.find(change => change.at === signal.firstConfirmedAt);
  const end = Date.parse(signal.date + "T" + signal.time + ":00Z");
  if (!Number.isFinite(end)) return NaN;
  const local = exchangeClock(market, new Date(end));
  const trigger = 2 * end - Date.parse(local.date + "T" + local.time + "Z");
  return Date.parse(stamp?.receivedAt ?? signal.firstConfirmedAt ?? "") - trigger;
}

// Never fall back to an older confirmation after a withdrawal or failure.
export function minuteDecision(signal: SignalRecord | undefined, series: MinuteSeries | undefined,
  market: StockMarket, review: MinuteReview, paused: boolean) {
  const outcome = signal && !paused ? minuteOutcome(signal, series, market, review) : null;
  const invalidatedTime = signal?.invalidatedTime || outcome?.invalidatedTime;
  const retired = signal?.state === "withdrawn" ? "已撤销"
    : invalidatedTime ? invalidatedTime + " 两根 5 分钟 K 确认失效" : "";
  const late = signal && signal.period === "1m" && signal.firstConfirmedAt
    && minuteDeliveryDelay(signal, market) > 120_000;
  const missingProof = signal?.evidenceScope === "account" && (signal.confirmationSource !== "recorded"
    || !signal.ruleVersion || signal.changes[0]?.backfill
    || !signal.changes.some(c => c.at === signal.firstConfirmedAt && c.availableAt && c.receivedAt
      && c.at <= c.availableAt && c.availableAt <= c.receivedAt));
  const reason = paused ? (retired ? retired + " · " : "") + "数据待核验，暂停分钟判断"
    : !signal ? "暂无确认信号"
    : retired ? retired
    : signal.state !== "confirmed" || signal.side === "b" ? "仅观察"
    : late ? "确认或投递晚于触发 120 秒，仅供复盘"
    : missingProof ? "首次确认、策略版本或投递证据不足，仅供复盘"
    : !review?.reference ? "关键位待核验"
    : signal.side === "B" && !review.breakout && !review.aligned ? "反弹 B 仅观察"
    : "";
  return { active: reason ? undefined : signal, reason, followUp: outcome?.text ?? null, invalidatedTime };
}
