import { reviewPrice } from "../../lib/corporateActions.ts";
import type { StockHoldings } from "../../lib/holdings.ts";
import { parseStockRoute } from "../../lib/security.ts";
import type { PortfolioQuote } from "./types.ts";

// Only derive the display/analysis view. Retain the provider quote intact so a
// refresh, a late daily response or a corrected holding cannot apply cash twice.
export function reviewPortfolioPrices(raw: Record<string, PortfolioQuote>, holdings: StockHoldings) {
  return Object.fromEntries(Object.entries(raw).map(([key, quote]): [string, PortfolioQuote] => {
    const stock = parseStockRoute(key);
    if (!stock || !quote.price) return [key, quote];
    const priceReview = reviewPrice(stock.code, stock.market, quote, quote.dailyHistory, holdings[key]);
    const blocked = priceReview?.issue || quote.dailyHistory?.unverifiedDates?.length
      || (priceReview?.action && !quote.dailyHistory?.bars.has(quote.date));
    const context = quote.dailyHistory?.liveContext;
    const turnover = context && context.date === quote.date && quote.volume && quote.volume > 0
      ? quote.volume / context.listedAShares * 100 : null;
    if (!priceReview && !blocked && turnover === null) return [key, quote];
    return [key, {
      ...quote,
      turnoverPct: turnover ?? quote.turnoverPct,
      priceReview,
      ...(priceReview ? {
        price: holdings[key] && priceReview.issue ? null : quote.price,
        previousClose: priceReview.rawPrevious ?? quote.previousClose,
        change: priceReview.issue ? null : priceReview.result?.change ?? null,
        changePct: priceReview.issue ? null : priceReview.result?.totalPct ?? null,
      } : {}),
      ...(blocked ? {
        partial: true, dailySignals: undefined, technicalSignal: null, score: null, prediction: null, predictionStatus: "error",
      } : {}),
    }];
  }));
}
