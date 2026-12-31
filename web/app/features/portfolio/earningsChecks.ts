import type { ClosedPosition, StockHoldings } from "../../lib/holdings.ts";
import { positionDayEvidence } from "../../lib/holdingTrades.ts";
import { earningsMarketDate, type EarningsDay, type EarningsQuote } from "../../lib/portfolioEarnings.ts";
import { provisionalProfitReason } from "../../lib/quoteEvidence.ts";
import { currencyOf, stockStorageKey } from "../../lib/security.ts";

export type EarningsCheck = {
  key: string;
  kind: "opening" | "trade" | "exit" | "price";
  reason: string;
};

/** Explain the current observation only. Never infer historical gaps from today's balances. */
export function earningsChecks(
  day: EarningsDay,
  current: EarningsDay | undefined,
  holdings: StockHoldings,
  quotes: Record<string, EarningsQuote | undefined>,
  closed: readonly ClosedPosition[],
): EarningsCheck[] {
  if (day.profit !== null || !current || current.date !== day.date || current.currency !== day.currency
    || current.signature !== day.signature) return [];
  const checks: EarningsCheck[] = [];
  const exited = (at: string) => earningsMarketDate(day.currency, new Date(at)) === day.date;
  const addExit = (key: string) => checks.push({ key, kind: "exit", reason: "清仓缺少卖出流水，请核对券商成交单。" });
  if (day.unrecordedExit) {
    for (const { position, closedAt } of closed) {
      if (currencyOf(position) === day.currency && exited(closedAt)) addExit(stockStorageKey(position));
    }
  }
  for (const holding of Object.values(holdings)) {
    if (currencyOf(holding) !== day.currency) continue;
    const key = stockStorageKey(holding);
    if (day.unrecordedExit && holding.priorClosedAt && exited(holding.priorClosedAt)) addExit(key);
    const evidence = positionDayEvidence(holding, day.date);
    if (evidence.issue) {
      const gap = evidence.unexplainedShares != null;
      checks.push({
        key, kind: gap ? "trade" : "opening",
        reason: gap ? evidence.issue : holding.trades?.length
          ? "期初股数待核，已录成交不能证明原有余额。"
          : "期初股数待核，请核对隔夜余额和已含成交。",
      });
    }
    const quote = quotes[key];
    const reason = !quote || quote.date !== day.date ? "缺少当日报价"
      : quote.crossCheck?.status === "conflict" ? "多源报价冲突"
      : quote.priceReview?.issue || provisionalProfitReason(quote)
        || (quote.status !== "ready" || !quote.price || !quote.previousClose ? "报价或前收待核验" : "");
    if (reason) checks.push({ key, kind: "price", reason });
  }
  return checks;
}
