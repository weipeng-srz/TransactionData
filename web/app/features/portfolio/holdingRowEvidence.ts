import { cnTradingMinuteOffset } from "../../lib/cnTradingSession.ts";
import { buildHoldingDailyLevels, isNearHoldingLevel, type HoldingLevelKey } from "../../lib/holdingDailyLevels.ts";
import type { HoldingSignalHighlights } from "../../lib/holdingSignalTimeline.ts";
import type { StockMarket } from "../../lib/security.ts";
import { confirmedSignals } from "../../lib/signalEvidence.ts";
import { describePortfolioFeeds } from "./portfolioFeedStatus.ts";
import type { PortfolioQuote } from "./types.ts";

export type HoldingQuickFilter = "all" | "recent" | "data" | HoldingLevelKey;

export function buildHoldingRowEvidence(quote: PortfolioQuote, market: StockMarket, saved: HoldingSignalHighlights | undefined, now: Date) {
  const levels = buildHoldingDailyLevels(quote.dailyHistory, quote, market, now);
  const feeds = describePortfolioFeeds(quote, market, now);
  const live = confirmedSignals(quote.minuteSignals).find((record) => record.side === "B" || record.side === "S");
  const archived = saved?.latest?.record;
  const latest = live && (!archived || `${live.date} ${live.time}` >= `${archived.date} ${archived.time}`) ? live : archived;
  return { levels, feeds, latest, reversal: saved?.reversal, market };
}

export type HoldingRowEvidence = ReturnType<typeof buildHoldingRowEvidence>;

export function matchesHoldingFilter(evidence: HoldingRowEvidence, filter: HoldingQuickFilter) {
  const { levels, feeds, reversal, market } = evidence;
  if (filter === "all") return true;
  if (filter !== "recent" && filter !== "data") return isNearHoldingLevel(levels[filter]?.distancePct);
  const session = levels.session;
  if (filter === "recent") {
    if (!reversal || !session || reversal.record.date !== session.date || session.localDate !== session.date || session.localTime < "09:30:00") return false;
    const end = cnTradingMinuteOffset(session.localTime) ?? (session.localTime < "13:00:00" ? 120 : 240);
    const start = cnTradingMinuteOffset(reversal.record.time);
    return start != null && end >= start && end - start <= 30;
  }
  const abnormal = (state: string) => state === "failed" || state === "unavailable" || state === "delayed";
  const afterClose = session && (session.localDate > session.date || session.localTime >= session.closeTime);
  const regularUsDelay = market === "US" && feeds.quote.label === "延时报价";
  // Planned non-coverage stays visible on the row, separate from a failed update.
  return (!regularUsDelay && abnormal(feeds.quote.state)) || abnormal(feeds.minute.state) || abnormal(feeds.daily.state)
    || Boolean(afterClose && feeds.daily.state === "pending");
}

export function unavailableHoldingReason({ levels, feeds }: HoldingRowEvidence, filter: HoldingQuickFilter) {
  if (filter === "all" || filter === "data" || filter === "recent" || levels[filter]?.distancePct != null) return "";
  if (!levels.session) return "交易日待核验";
  if (levels.levelBasis === "复权口径待核验") return levels.levelBasis;
  if (!levels[filter]) return `历史交易日或复权因子不足 · 已取得 ${levels.historyCount} 根日 K`;
  if (feeds.quote.tradeDate !== levels.session.date) return `报价日期 ${feeds.quote.tradeDate || "未知"} 与交易日 ${levels.session.date} 不符`;
  if (["failed", "unavailable", "loading"].includes(feeds.quote.state)) return feeds.quote.label;
  return levels.priceIssue || `现价或收盘尚未核验 · ${feeds.quote.finality}`;
}
