import { reviewPrice } from "../../lib/corporateActions.ts";
import { reviewDailyClose } from "../../lib/dailyCloseReview.ts";
import { equitySessionClose, equitySessionLabel, previousEquitySessions } from "../../lib/equitySessions.ts";
import type { StockHoldings } from "../../lib/holdings.ts";
import { exchangeClock, provisionalProfitReason, staleTradingQuote, wasQuoteObserved } from "../../lib/quoteEvidence.ts";
import { accountRegularClose, independentReturnQuote } from "./verifiedRiskCloses.ts";
import { parseStockRoute, stockStorageKey, type StockMarket } from "../../lib/security.ts";
import type { PortfolioQuote } from "./types.ts";
import { portfolioCloseView } from "./portfolioClose.ts";

function pendingReturn(quote: PortfolioQuote, market: StockMarket, close: ReturnType<typeof reviewDailyClose>, now: Date) {
  const pending = provisionalProfitReason(quote);
  if (pending) return pending;
  const history = quote.dailyHistory;
  if (!history?.dataAt || history.covered === false || !history.bars.has(history.dataAt)) return "缺少有效日 K";
  if (history.priceBasis !== "不复权" || !history.observedAt) return "原始日 K 口径或时点待核验";
  if (!close.date) return "交易日历待核验";
  const fetchedAt = Date.parse(quote.fetchedAt ?? "");
  const clock = exchangeClock(market, now);
  if (!wasQuoteObserved(quote, market) || fetchedAt > now.getTime() || history.dataAt > quote.date
    || history.observedAt > `${clock.date} ${clock.time}`) return "报价与日 K 采集时点待核验";
  // A regular-session fetch can still contain a premarket trade timestamp.
  if (market === "US" && equitySessionLabel(market, quote.date, quote.time) !== "常规盘") return "报价时点不在美股常规时段";
  if (quote.date === close.date) {
    if (close.postClose) return close.verified ? undefined : "收盘报价与日 K 待核验";
    if (staleTradingQuote(quote, market, now)) return "盘中报价延迟，等待更新";
    if (market === "CN") {
      const session = equitySessionLabel(market, quote.date, quote.time);
      if (session !== "连续竞价" && session !== "收盘集合竞价" && !/^09:25(?::00)?$/.test(quote.time)) {
        return "报价时点不在沪深成交时段";
      }
    }
    if (!Number.isFinite(quote.volume) || (quote.volume ?? 0) <= 0) return "报价缺有效成交量";
    const prior = previousEquitySessions(market, quote.date, 1)[0];
    const priorClose = prior && equitySessionClose(market, prior);
    if (!priorClose || history.dataAt < prior || history.observedAt < `${prior} ${priorClose}`) return "日 K 未更新至前一交易日收盘";
    return undefined;
  }
  // When a newer session has opened, a prior quote must still stand on its
  // own evidence. Advancing the clock must never certify a retained 15:58 mark.
  if (quote.date < close.date) {
    const priorClose = reviewDailyClose(history, quote, market, new Date(fetchedAt));
    if (priorClose.date === quote.date && priorClose.verified) return undefined;
  }
  return "报价交易日或收盘证据待核验";
}

// Only derive the display/analysis view. Retain the provider quote intact so a
// refresh, a late daily response or a corrected holding cannot apply cash twice.
export function reviewPortfolioPrices(raw: Record<string, PortfolioQuote>, holdings: StockHoldings, now = new Date()) {
  return Object.fromEntries(Object.entries(raw).map(([key, row]): [string, PortfolioQuote] => {
    const stock = parseStockRoute(key);
    if (!stock) return [key, row];
    const quote = portfolioCloseView(row.valuationProof || row.returnQuote
      ? { ...row, valuationProof: undefined, returnQuote: undefined } : row, stock.market, now);
    if (!quote.price) return [key, quote];
    const close = reviewDailyClose(quote.dailyHistory, quote, stock.market, now);
    const corporate = reviewPrice(stock.code, stock.market, quote, quote.dailyHistory, holdings[key]);
    const outside = stock.market === "US" && quote.quoteKind === "delayed" && !!quote.time
      && equitySessionLabel("US", quote.date, quote.time) !== "常规盘";
    const priceReview = outside ? {
      price: quote.price, splitPending: false, ...corporate, result: undefined, valuationBlocked: true,
      issue: [corporate?.issue, close.conflict ? close.reason : "", "报价时点不在美股常规时段"].filter(Boolean).join(" · "),
    } : close.conflict ? {
      price: quote.price, splitPending: false, ...corporate, result: undefined, valuationBlocked: !close.evidence?.valuationOnly || !!corporate?.valuationBlocked,
      issue: [corporate?.issue, close.reason].filter(Boolean).join(" · "),
    } : corporate;
    const profitPending = outside ? "报价时点不在美股常规时段" : !priceReview?.issue && !quote.quoteRefreshFailed ? pendingReturn(quote, stock.market, close, now) : undefined;
    const paused = outside || close.pendingUSClose || close.conflict;
    const blocked = paused || priceReview?.issue || quote.dailyHistory?.adjustmentGap || quote.dailyHistory?.unverifiedDates?.length
      || (priceReview?.action && !quote.dailyHistory?.bars.has(quote.date));
    const context = quote.dailyHistory?.liveContext;
    const turnover = context && context.date === quote.date && quote.volume && quote.volume > 0
      ? quote.volume / context.listedAShares * 100 : null;
    // Older gaps can disqualify a historical model without affecting the
    // holding's price basis. reviewPrice still rejects gaps since acquisition.
    const verifiedCloseDate = close.verified && close.date === quote.date && !profitPending && !priceReview?.issue
      && !quote.dailyHistory?.unverifiedDates?.includes(quote.date)
      && quote.dailyFetch === "ready" && quote.realtimeFetch === "ready" && !quote.dailyHistoryRetained ? quote.date : undefined;
    if (!priceReview && !blocked && turnover === null && !profitPending && !verifiedCloseDate && !quote.verifiedCloseDate) return [key, quote];
    const view: PortfolioQuote = {
      ...quote,
      verifiedCloseDate,
      turnoverPct: turnover ?? quote.turnoverPct,
      priceReview,
      profitPending,
      ...(priceReview ? {
        price: priceReview.valuationBlocked ? null : quote.price,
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
    };
    const holding = holdings[key];
    if (stock.market === "US" && holding && stockStorageKey(holding) === key && quote.status === "ready"
      && close.postClose && close.date === quote.date && (priceReview?.issue || profitPending)) {
      const proof = (priceReview?.valuationBlocked || profitPending) ? accountRegularClose(holding, view, now) : undefined;
      if (proof) {
        view.valuationProof = proof;
        view.price = proof.price;
        if (priceReview) view.priceReview = { ...priceReview, valuationBlocked: false };
      }
      const independent = independentReturnQuote(holding, view, close.verified && !close.conflict, now);
      if (independent) view.returnQuote = independent;
    }
    return [key, view];
  }));
}

// A separate projection keeps the raw dispute, time, bars and signal gates on
// the reviewed holding. Never feed this view back into quote acquisition.
export function earningsView(view: PortfolioQuote): PortfolioQuote {
  const incoming = view.returnQuote;
  // The calendar's dispute clock must include a real closing print even
  // when only the secondary provider advanced to the bell. Otherwise a new
  // tab could supersede the dispute with the very same disputed close.
  if (!incoming && view.quoteKind === "delayed" && view.crossCheck?.status === "conflict") {
    const close = equitySessionClose("US", view.date);
    const disputed = [view.crossCheck.primary, view.crossCheck.secondary].find(item =>
      item && item.code === view.code && item.date === view.date && item.time === close
      && wasQuoteObserved({ ...item, source: item.provider }, "US")
      && Date.parse(item.fetchedAt) <= Date.parse(view.fetchedAt ?? ""));
    if (disputed && disputed.time > view.time) return { ...view, time: disputed.time };
  }
  if (!incoming) return view;
  return {
    ...view, time: incoming.time, source: incoming.source, verifiedCloseDate: incoming.verifiedCloseDate,
    crossCheck: incoming.crossCheck, priceReview: undefined, profitPending: undefined,
  };
}

export function portfolioReturnViews(quotes: Record<string, PortfolioQuote>, feeds: Record<string, PortfolioQuote>) {
  let earnings = quotes, datedFeeds = feeds;
  for (const [key, view] of Object.entries(quotes)) {
    const projected = earningsView(view);
    if (projected === view) continue;
    if (earnings === quotes) earnings = { ...quotes };
    earnings[key] = projected;
    // A retained intraday conflict cannot date a single-holding portfolio.
    // The independently verified regular print can date its return.
    if (view.returnQuote) {
      if (datedFeeds === feeds) datedFeeds = { ...feeds };
      datedFeeds[key] = projected;
    }
  }
  return { earnings, datedFeeds };
}
