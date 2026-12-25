import { clockMinuteOfDay, cnTradingMinuteOffset } from "../../lib/cnTradingSession.ts";
import { buildHoldingDailyLevels, isNearHoldingLevel, type HoldingLevelKey } from "../../lib/holdingDailyLevels.ts";
import type { HoldingSignalHighlights, SignalObservation } from "../../lib/holdingSignalTimeline.ts";
import { minuteDecision, minuteOutcome, reviewMinuteSignal } from "../../lib/minuteSignalContext.ts";
import { stockStorageKey, type StockMarket } from "../../lib/security.ts";
import type { WatchlistStock } from "../../lib/watchlist.ts";
import { describePortfolioFeeds } from "./portfolioFeedStatus.ts";
import { currentMinuteSignals } from "./quoteSnapshot.ts";
import type { PortfolioQuote } from "./types.ts";

export type HoldingQuickFilter = "all" | "recent" | "data" | HoldingLevelKey;

export function reviewHoldingMinute(signal: Parameters<typeof reviewMinuteSignal>[0], quote: PortfolioQuote | undefined, market: StockMarket) {
  if (quote?.minuteFetch && quote.minuteFetch.status !== "ready") return null;
  const history = quote?.dailyHistory;
  const daily = quote && history?.priceBasis === "不复权" && !quote.dailyHistoryRetained && !quote.quoteRefreshFailed
    && quote.dailyFetch === "ready" && quote.realtimeFetch === "ready" ? {
      candles: quote.candles,
      factorOn: (date: string) => history.bars.get(date)?.factor
        ?? (history.liveContext?.date === date ? history.liveContext.factor : undefined),
      quoteDate: quote.date,
      previousClose: quote.previousClose,
    } : undefined;
  return reviewMinuteSignal(signal, quote?.minuteSignals, market, daily);
}

// Portfolio polling also updates unrelated rows. Keep the per-bar review
// attached to its immutable quote snapshot and release it with the snapshot.
const invalidations = new WeakMap<PortfolioQuote, Map<string, string>>();

export function annotateMinuteObservation(observation: SignalObservation, quote: PortfolioQuote, market: StockMarket) {
  const series = currentMinuteSignals(quote);
  if (!series || market !== "CN" || !quote.dailyHistory || quote.dailyFetch !== "ready") return;
  let failed = invalidations.get(quote);
  if (!failed) {
    failed = new Map();
    for (const row of series.records) {
      if (row.state !== "confirmed") continue;
      const review = reviewHoldingMinute(row, quote, market);
      const invalidated = minuteOutcome(row, series, market, review)?.invalidatedTime;
      if (invalidated) failed.set(row.time, invalidated);
    }
    invalidations.set(quote, failed);
  }
  for (const bar of observation.bars) {
    const time = failed.get(bar.time);
    if (bar.signal && time) bar.signal.invalidatedTime = time;
  }
}

export function buildHoldingRowEvidence(quote: PortfolioQuote, market: StockMarket, saved: HoldingSignalHighlights | undefined, now: Date) {
  const levels = buildHoldingDailyLevels(quote.dailyHistory, quote, market, now);
  const feeds = describePortfolioFeeds(quote, market, now);
  const series = currentMinuteSignals(quote);
  const live = series?.records.find(row => row.state === "confirmed" || row.state === "withdrawn");
  const archived = saved?.latest?.record;
  const history = live ?? archived;
  const paused = !series || series.date !== quote.date || !["ready", "close"].includes(feeds.minute.state)
    || (!["ready", "close"].includes(feeds.quote.state) && feeds.quote.label !== "延时报价");
  const minuteReview = live && !paused ? reviewHoldingMinute(live, quote, market) : null;
  const candidate = live && archived?.key === live.key && archived.side === live.side
    ? { ...live, invalidatedTime: archived.invalidatedTime, recoveredAt: archived.recoveredAt ?? live.recoveredAt } : live;
  const decision = minuteDecision(candidate, series, market, minuteReview, paused);
  return { levels, feeds, latest: decision.active, history, reason: decision.reason,
    minuteReview, followUp: decision.followUp, reversal: saved?.reversal, market };
}

export type HoldingRowEvidence = ReturnType<typeof buildHoldingRowEvidence>;

export function matchesHoldingFilter(evidence: HoldingRowEvidence, filter: HoldingQuickFilter) {
  const { levels, feeds, reversal, market } = evidence;
  if (filter === "all") return true;
  if (filter !== "recent" && filter !== "data") return isNearHoldingLevel(levels[filter]?.distancePct);
  const session = levels.session;
  if (filter === "recent") {
    if (!reversal || !session || reversal.record.date !== session.date || session.localDate !== session.date || session.localTime < "09:30:00") return false;
    if (market === "US") {
      const end = clockMinuteOfDay(session.localTime > session.closeTime ? session.closeTime : session.localTime);
      const start = clockMinuteOfDay(reversal.record.time);
      return end != null && start != null && start > 570 && end >= start && end - start <= 30;
    }
    const end = cnTradingMinuteOffset(session.localTime) ?? (session.localTime < "13:00:00" ? 120 : 240);
    const start = cnTradingMinuteOffset(reversal.record.time);
    return start != null && end >= start && end - start <= 30;
  }
  const abnormal = (state: string) => state === "failed" || state === "unavailable" || state === "delayed";
  const afterClose = session && (session.localDate > session.date || session.localTime >= session.closeTime);
  const regularUsDelay = market === "US" && feeds.quote.label === "延时报价";
  // Planned non-coverage stays visible on the row, separate from a failed update.
  return (!regularUsDelay && abnormal(feeds.quote.state)) || abnormal(feeds.minute.state) || feeds.minute.state === "insufficient" || abnormal(feeds.daily.state)
    || Boolean(afterClose && feeds.daily.state === "pending");
}

function assessLevel({ levels, feeds }: HoldingRowEvidence, filter: HoldingLevelKey) {
  const distance = levels[filter]?.distancePct;
  if (distance != null && Number.isFinite(distance)) return distance;
  if (!levels.session) return { group: "交易日待核验", reason: "交易日历未覆盖评估日" };
  const { quote, daily } = feeds;
  const quoteGroup = "报价待核验";
  if (["failed", "unavailable", "loading"].includes(quote.state)) return { group: quoteGroup, reason: quote.label };
  if (quote.tradeDate !== levels.session.date) {
    return { group: quoteGroup, reason: `报价日期 ${quote.tradeDate || "未知"} 与交易日 ${levels.session.date} 不符` };
  }
  // A regular delayed U.S. quote may still be within the accepted time window.
  if (quote.state === "delayed" && quote.label !== "延时报价") return { group: quoteGroup, reason: quote.label };
  if (!levels[filter] && daily && ["failed", "loading", "not-covered", "delayed"].includes(daily.state)) {
    return { group: "日 K 不足", reason: daily.label };
  }
  if (levels.levelBasis === "复权口径待核验") return { group: "价格口径待核验", reason: levels.levelBasis };
  if (!levels[filter]) return { group: "日 K 不足", reason: `历史交易日或复权因子不足 · 已取得 ${levels.historyCount} 根日 K` };
  if (levels.priceIssue) return { group: levels.priceIssue.includes("报价") ? quoteGroup : "价格口径待核验", reason: levels.priceIssue };
  return { group: quoteGroup, reason: `现价或收盘尚未核验 · ${quote.finality}` };
}

export function unavailableHoldingReason(evidence: HoldingRowEvidence, filter: HoldingQuickFilter) {
  if (filter === "all" || filter === "data" || filter === "recent") return "";
  const result = assessLevel(evidence, filter);
  return typeof result === "number" ? "" : result.reason;
}

/** Count each position once, even when both its quote and history are unavailable. */
export function filterHoldingLevels(
  stocks: readonly WatchlistStock[], evidenceByKey: Record<string, HoldingRowEvidence>, filter: HoldingLevelKey,
) {
  const visible: WatchlistStock[] = [];
  const outside: { stock: WatchlistStock; distancePct: number }[] = [];
  const undecided: { stock: WatchlistStock; reason: string }[] = [];
  const reasons = new Map<string, number>();
  for (const stock of stocks) {
    const evidence = evidenceByKey[stockStorageKey(stock)];
    const result = assessLevel(evidence, filter);
    if (typeof result !== "number") {
      undecided.push({ stock, reason: result.reason });
      reasons.set(result.group, (reasons.get(result.group) ?? 0) + 1);
    } else if (isNearHoldingLevel(result)) {
      visible.push(stock);
    } else {
      outside.push({ stock, distancePct: result });
    }
  }
  return { visible, outside, undecided, reasons, evaluated: visible.length + outside.length };
}
