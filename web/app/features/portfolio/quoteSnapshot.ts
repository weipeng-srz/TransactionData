import type { PortfolioRealtimeSnapshot } from "../../lib/realtimeMarket.ts";
import { describeUSMinuteCoverage } from "../../lib/minuteQuality.ts";
import { preferIncomingQuote } from "../../lib/quoteEvidence.ts";
import type { StockMarket } from "../../lib/security.ts";
import { inspectMinuteSignals, minuteObservedAt } from "../../lib/signalEvidence.ts";
import type { PortfolioQuote } from "./types.ts";

// The retained series is evidence for display, never a new observation.
export function currentMinuteSignals(quote?: PortfolioQuote) {
  return quote?.minuteFetch?.status === "ready" && !quote.quoteRefreshFailed && !quote.priceReview?.issue
    && quote.dailyFetch !== "error" && quote.dailyFetch !== "delayed" && !quote.dailyHistoryRetained ? quote.minuteSignals : undefined;
}

export function applyPortfolioSnapshot(quote: PortfolioQuote, snapshot: PortfolioRealtimeSnapshot, market: StockMarket): PortfolioQuote {
  const newerQuote = !quote.fetchedAt || snapshot.fetchedAt > quote.fetchedAt
    || (snapshot.fetchedAt === quote.fetchedAt && quote.realtimeFetch !== "ready");
  const unavailable = "quoteUnavailable" in snapshot;
  const next: PortfolioQuote = newerQuote && unavailable ? {
    ...quote, status: quote.price ? "ready" : "error",
    quoteRefreshFailed: true, realtimeFetch: "error", error: "实时行情暂不可用",
  } : newerQuote && !unavailable && preferIncomingQuote(quote, snapshot) ? {
    ...quote,
    code: snapshot.code,
    status: "ready",
    price: snapshot.price,
    previousClose: snapshot.previousClose,
    change: snapshot.change,
    changePct: snapshot.changePct,
    open: snapshot.open,
    high: snapshot.high,
    low: snapshot.low,
    volume: snapshot.volume,
    amount: snapshot.amount,
    date: snapshot.date,
    time: snapshot.time,
    marketStatus: snapshot.marketStatus,
    source: snapshot.source,
    fetchedAt: snapshot.fetchedAt,
    lastQuoteSuccess: snapshot.fetchedAt,
    quoteKind: snapshot.quoteKind,
    // These belong to this quote response only. Never use retained chart data to verify a newer close.
    minuteCandles: snapshot.minuteCandles,
    minuteSource: snapshot.minuteSource,
    minuteStatus: snapshot.minuteStatus,
    minuteFetchedAt: snapshot.minuteFetchedAt,
    quoteRefreshFailed: false,
    realtimeFetch: "ready" as const,
    error: "",
  } : quote;

  const minuteAt = minuteObservedAt(snapshot);
  if (quote.minuteFetch && Date.parse(minuteAt) <= Date.parse(quote.minuteFetch.updatedAt)) return next;
  const source = unavailable ? snapshot.minuteSource : snapshot.minuteSource || snapshot.source;
  const retained = quote.minuteSignals?.date === snapshot.date && (!quote.code || quote.code === snapshot.code)
    ? quote.minuteSignals : undefined;
  const hasMinutes = snapshot.minuteCandles?.length || ("noTradeMinutes" in snapshot && snapshot.noTradeMinutes?.length);
  const incoming = snapshot.date && snapshot.minuteStatus !== "error" && snapshot.minuteStatus !== "empty" && hasMinutes
    ? inspectMinuteSignals({ ...snapshot, source }, market, retained) : undefined;
  const correctedTrade = market === "US" && !unavailable && snapshot.quoteKind === "delayed" && next.fetchedAt === snapshot.fetchedAt
    && incoming && incoming.lastTime === retained?.lastTime && snapshot.time === incoming.lastTime + ":00"
    && incoming.candles.at(-1)?.close.toFixed(4) !== snapshot.price.toFixed(4);
  const preserveClose = retained?.closed && incoming && !incoming.closed && !correctedTrade;
  const status = snapshot.minuteStatus === "error" ? "error" : incoming?.minuteIssue
    ?? (preserveClose ? "regressed" : incoming?.count ? "ready" : "empty");
  return {
    ...next,
    lastMinuteSuccess: status === "ready" ? minuteAt : quote.lastMinuteSuccess,
    minuteSignals: status === "ready" || (retained?.minuteIssue && incoming?.count) ? incoming : retained ?? incoming,
    minuteFetch: {
      status,
      updatedAt: minuteAt,
      source,
      coverage: market === "US" && status !== "ready" ? describeUSMinuteCoverage(snapshot) : undefined,
    },
  };
}
