import { reviewPrice } from "../../lib/corporateActions.ts";
import { reviewDailyClose } from "../../lib/dailyCloseReview.ts";
import type { StockHoldings } from "../../lib/holdings.ts";
import { parseStockRoute } from "../../lib/security.ts";
import type { PortfolioQuote } from "./types.ts";

// Only derive the display/analysis view. Retain the provider quote intact so a
// refresh, a late daily response or a corrected holding cannot apply cash twice.
export function reviewPortfolioPrices(raw: Record<string, PortfolioQuote>, holdings: StockHoldings, now = new Date()) {
  return Object.fromEntries(Object.entries(raw).map(([key, quote]): [string, PortfolioQuote] => {
    const stock = parseStockRoute(key);
    if (!stock || !quote.price) return [key, quote];
    const close = stock.market === "US" ? reviewDailyClose(quote.dailyHistory, quote, "US", now) : undefined;
    const corporate = reviewPrice(stock.code, stock.market, quote, quote.dailyHistory, holdings[key]);
    const priceReview = close?.conflict ? {
      price: quote.price, splitPending: false, ...corporate, result: undefined,
      issue: [corporate?.issue, close.reason].filter(Boolean).join(" · "),
    } : corporate;
    const paused = close?.pendingUSClose || close?.conflict;
    const blocked = paused || priceReview?.issue || quote.dailyHistory?.unverifiedDates?.length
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
        price: close?.conflict || (holdings[key] && priceReview.issue) ? null : quote.price,
        previousClose: priceReview.rawPrevious ?? quote.previousClose,
        change: priceReview.issue ? null : priceReview.result?.change ?? null,
        changePct: priceReview.issue ? null : priceReview.result?.totalPct ?? null,
      } : {}),
      ...(paused ? {
        intent: null,
        minuteSignals: quote.minuteSignals && {
          ...quote.minuteSignals, closed: false, records: [], evaluatedBars: [],
        },
      } : {}),
      ...(blocked ? {
        partial: true, dailySignals: undefined, technicalSignal: null, score: null, prediction: null, predictionStatus: "error",
      } : {}),
    }];
  }));
}
