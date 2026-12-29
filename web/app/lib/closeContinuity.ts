import { reviewDailyClose } from "./dailyCloseReview.ts";
import { equitySessionClose, isObservedRegularClose } from "./equitySessions.ts";
import type { HoldingDailyHistory, HoldingLevelQuote } from "./holdingDailyLevels.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { StockMarket } from "./security.ts";

// Page-local only. Store the two original observations as a pair. In particular,
// a new CN quote cannot borrow a 15:00 candle from the previous response.
export type CloseProof<T extends HoldingLevelQuote> = {
  code: string;
  market: StockMarket;
  at: string;
  history: HoldingDailyHistory;
  quote: T;
};

export function selectCloseProof<T extends HoldingLevelQuote>(
  previous: CloseProof<T> | undefined, code: string, market: StockMarket,
  history: HoldingDailyHistory | undefined, quote: T | null, ready: boolean, now = new Date(),
): CloseProof<T> | undefined {
  if ((history?.code && history.code !== code) || (quote?.code && quote.code !== code)
    || quote?.crossCheck?.status === "conflict") return;
  const review = reviewDailyClose(history, quote, market, now);
  if (!review.postClose) return;
  const date = review.date;
  const complete = ready && quote && history && history.covered !== false && history.dataAt === date
    && quote.date === date && quote.code === code && !quote.quoteRefreshFailed
    && Date.parse(quote.fetchedAt ?? "") <= now.getTime();
  // A cross-checked valuation with a disputed daily bar stays valuation-only
  // when a later request fails. It can never certify a return or daily signal.
  if (complete && (review.verified || review.evidence?.valuationOnly)) {
    if (previous?.quote === quote && previous.history === history) return previous;
    return { code, market, quote, history, at: now.toISOString() };
  }
  if (!previous || previous.market !== market || previous.code !== code || previous.quote.date !== date
    || Date.parse(previous.at) > now.getTime() || (quote?.date && quote.date !== date)
    || (history && history.dataAt > date)) return;

  const clock = exchangeClock(market, now);
  const prior = previous.quote;
  const close = equitySessionClose(market, date);
  const bar = history?.bars.get(date);
  if (history && history !== previous.history && history.priceBasis === "不复权" && history.covered !== false
    && history.dataAt === date && bar && close && history.observedAt >= date + " " + close
    && history.observedAt >= previous.history.observedAt && history.observedAt <= clock.date + " " + clock.time) {
    const old = previous.history.bars.get(date);
    if (!old || bar.volume === 0 || (["open", "high", "low", "close"] as const).some(field => bar[field] !== old[field])
      || history.unverifiedDates?.some(day => !previous.history.unverifiedDates?.includes(day))
      || history.actions?.some(action => !previous.history.actions?.some(item =>
        item.date === action.date && item.ratio === action.ratio && item.cash === action.cash))
      || history.officialCloses?.some(row => row.date === date && row.price !== prior.price)
      || (!history.officialCloses?.some(row => row.date === date) && history.publicClose?.date === date
        && history.publicClose.price !== prior.price && review.conflict)) return;
  }
  // Only a properly observed regular close can supersede a proven quote.
  // Empty data, malformed fields and extended-hours prints are not corrections.
  // An independently verified US final trade can precede the scheduled bell by
  // one minute. A correction to that same trade also revokes its attestation.
  const correctedLastTrade = market === "US" && quote?.quoteKind === "delayed" && prior.quoteKind === "delayed"
    && quote.time.padEnd(8, ":00") === prior.time.padEnd(8, ":00") && prior.time < (close ?? "");
  if (quote && !quote.quoteRefreshFailed && quote.volume && quote.volume > 0
    && Date.parse(quote.fetchedAt ?? "") >= Date.parse(prior.fetchedAt ?? "")
    && Date.parse(quote.fetchedAt ?? "") <= now.getTime()
    && (isObservedRegularClose(quote, market, clock) || correctedLastTrade)
    && (["price", "open", "high", "low", "previousClose"] as const).some(field => {
      const value = quote[field];
      return value != null && Number.isFinite(value) && value > 0 && value !== prior[field];
    })) return;
  return previous;
}
