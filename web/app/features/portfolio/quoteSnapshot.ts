import type { PortfolioRealtimeSnapshot } from "../../lib/realtimeMarket.ts";
import { preferIncomingQuote } from "../../lib/quoteEvidence.ts";
import type { StockMarket } from "../../lib/security.ts";
import { inspectMinuteSignals, minuteObservedAt } from "../../lib/signalEvidence.ts";
import type { PortfolioQuote } from "./types.ts";

export function applyPortfolioSnapshot(quote: PortfolioQuote, snapshot: PortfolioRealtimeSnapshot, market: StockMarket): PortfolioQuote {
  const newerQuote = !quote.fetchedAt || snapshot.fetchedAt > quote.fetchedAt
    || (snapshot.fetchedAt === quote.fetchedAt && quote.realtimeFetch !== "ready");
  const unavailable = "quoteUnavailable" in snapshot;
  const next: PortfolioQuote = newerQuote && unavailable ? {
    ...quote, status: quote.price ? "ready" : "error",
    quoteRefreshFailed: true, realtimeFetch: "error", error: "实时行情暂不可用",
  } : newerQuote && !unavailable && preferIncomingQuote(quote, snapshot) ? {
    ...quote,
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
    quoteKind: snapshot.quoteKind,
    // These belong to this quote response only. Never use retained chart data to verify a newer close.
    minuteCandles: snapshot.minuteCandles,
    minuteStatus: snapshot.minuteStatus,
    minuteFetchedAt: snapshot.minuteFetchedAt,
    quoteRefreshFailed: false,
    realtimeFetch: "ready" as const,
    error: "",
  } : quote;

  const minuteAt = minuteObservedAt(snapshot);
  if ((market === "US" && (!snapshot.minuteStatus || !snapshot.minuteSource))
    || (quote.minuteFetch && Date.parse(minuteAt) <= Date.parse(quote.minuteFetch.updatedAt))) return next;
  const source = unavailable ? snapshot.minuteSource : snapshot.minuteSource || snapshot.source;
  const incoming = snapshot.date && snapshot.minuteStatus !== "error" && snapshot.minuteCandles?.length
    ? inspectMinuteSignals({ ...snapshot, source }, market, quote.minuteSignals) : undefined;
  const retained = quote.minuteSignals;
  const fresh = incoming?.count && (!retained?.count
    || `${incoming.date} ${incoming.lastTime}` >= `${retained.date} ${retained.lastTime}`);
  const preserveClose = retained?.closed && incoming && retained.date === incoming.date && !incoming.closed;
  return {
    ...next,
    minuteSignals: fresh && !preserveClose ? incoming : retained,
    minuteFetch: {
      status: snapshot.minuteStatus === "error" ? "error" : fresh ? "ready" : "empty",
      updatedAt: minuteAt,
      source,
    },
  };
}
