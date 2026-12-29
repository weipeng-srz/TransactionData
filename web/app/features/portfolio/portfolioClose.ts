import { selectCloseProof, type CloseProof } from "../../lib/closeContinuity.ts";
import { dailyReviewSession, retainUSHistoryEvidence, type HoldingLevelQuote } from "../../lib/holdingDailyLevels.ts";
import { parseStockRoute, type StockMarket } from "../../lib/security.ts";
import type { PortfolioQuote } from "./types.ts";

type Quotes = Record<string, PortfolioQuote>;
type ClosingQuote = HoldingLevelQuote & Pick<PortfolioQuote, "change" | "changePct" | "amount" | "marketStatus">;
export type PortfolioCloseProof = CloseProof<ClosingQuote>;

// Keep the proof separate from acquisition state. Never save derived P&L,
// holdings, models, other account data or a recursive reference to the row.
function closingFields(quote: PortfolioQuote): ClosingQuote {
  const { code, date, time, fetchedAt, crossCheck, price, previousClose, change, changePct, open, high, low, volume, amount,
    marketStatus, source, quoteKind, quoteRefreshFailed, minuteCandles, minuteSource, minuteFetchedAt, minuteStatus } = quote;
  return { code, date, time, fetchedAt, crossCheck, price, previousClose, change, changePct, open, high, low, volume, amount,
    marketStatus, source, quoteKind, quoteRefreshFailed, minuteCandles, minuteSource, minuteFetchedAt, minuteStatus };
}

export function updatePortfolioFeeds(current: Quotes, update: (rows: Quotes) => Quotes, now = new Date()): Quotes {
  const next = update(current);
  if (next === current) return current;
  let result = next;
  for (const [key, row] of Object.entries(next)) {
    const prior = current[key];
    if (prior === row || (!row.dailyHistory && !prior?.closeProof)) continue;
    const stock = parseStockRoute(key);
    if (!stock) continue;
    const ready = row.dailyFetch === "ready" && row.realtimeFetch === "ready" && !row.dailyHistoryRetained;
    // Provider corrections can keep the original quote and collection timestamps.
    const changed = !prior || (["code", "date", "time", "fetchedAt", "price", "previousClose", "open", "high", "low",
      "volume", "quoteKind", "minuteCandles", "minuteStatus", "minuteFetchedAt", "minuteSource", "quoteRefreshFailed",
      "dailyHistory", "dailyFetch", "dailyHistoryRetained", "realtimeFetch", "crossCheck"] as const).some(field => row[field] !== prior[field]);
    if (!changed) continue;
    const history = stock.market === "US" && row.dailyHistory?.code === stock.code
      ? retainUSHistoryEvidence(prior?.dailyHistory, row.dailyHistory) : row.dailyHistory;
    const closeProof = selectCloseProof(prior?.closeProof, stock.code, stock.market, history, closingFields(row), ready, now);
    const retainedClose = closeProof && closeProof === prior?.closeProof ? {
      at: closeProof.at,
      reason: row.quoteRefreshFailed || row.realtimeFetch === "error" ? "报价刷新失败"
        : row.dailyFetch === "error" ? "日 K 刷新失败"
        : row.dailyFetch === "loading" || row.realtimeFetch === "loading" ? "行情刷新中" : "本次收盘证据不足",
    } : undefined;
    if (!closeProof && !row.closeProof && !row.retainedClose && history === row.dailyHistory) continue;
    if (result === next) result = { ...next };
    result[key] = { ...row, dailyHistory: history, closeProof, retainedClose };
  }
  return result;
}

export function portfolioCloseView(row: PortfolioQuote, market: StockMarket, now: Date) {
  const proof = row.closeProof;
  if (!proof || !row.retainedClose || row.crossCheck?.status === "conflict" || proof.market !== market || proof.code !== row.code
    || dailyReviewSession(market, now)?.date !== proof.quote.date || Date.parse(proof.at) > now.getTime()) return row;
  // Recalculate corporate actions and holdings against the original close.
  // Fetch counters and retries continue to read the raw row, not this view.
  return {
    ...row, ...proof.quote, dailyHistory: proof.history, status: "ready" as const,
    dailyFetch: "ready" as const, dailyHistoryRetained: false, realtimeFetch: "ready" as const,
    partial: true, minuteSignals: undefined, dailySignals: undefined, technicalSignal: null,
    score: null, prediction: null, intent: null,
  };
}
