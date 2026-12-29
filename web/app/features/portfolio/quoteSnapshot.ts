import type { SharedRealtimeSnapshot } from "../../lib/realtimeFeed.ts";
import { describeUSMinuteCoverage, missingUSSession } from "../../lib/minuteQuality.ts";
import { preferIncomingQuote, staleTradingQuote } from "../../lib/quoteEvidence.ts";
import { isUSStockSymbol, type StockMarket } from "../../lib/security.ts";
import { inspectMinuteSignals, minuteObservedAt } from "../../lib/signalEvidence.ts";
import type { PortfolioQuote } from "./types.ts";

function observedBook(snapshot: Exclude<SharedRealtimeSnapshot, { quoteUnavailable: true }>) {
  const bid = snapshot.bids?.[0], ask = snapshot.asks?.[0];
  const { code: stockKey, date, time, source } = snapshot;
  const at = Date.parse(date + "T" + time + "+08:00");
  const receivedAt = Date.parse(snapshot.fetchedAt);
  if (snapshot.marketStatus !== "交易中" || bid?.level !== 1 || ask?.level !== 1 || ![at, receivedAt, bid.price, ask.price, bid.volume, ask.volume].every(Number.isFinite) || receivedAt < at || receivedAt - at > 10_000
    || !(bid.price > 0 && bid.price < ask.price && bid.volume > 0 && ask.volume > 0)) return;
  return { stockKey, date, time, source, at, receivedAt, status: "trading" as const,
    bid: bid.price, ask: ask.price, bidSize: bid.volume, askSize: ask.volume };
}

// The retained series is evidence for display, never a new observation.
export function currentMinuteSignals(quote?: PortfolioQuote) {
  if (quote?.minuteFetch?.status !== "ready" || quote.quoteRefreshFailed || quote.priceReview?.issue || quote.crossCheck?.status === "conflict"
    || quote.retainedClose || quote.dailyFetch === "error" || quote.dailyFetch === "delayed" || quote.dailyHistoryRetained
    || quote.quoteKind === "daily-bar" || quote.quoteKind === "daily-close" || !quote.minuteSignals
    || quote.minuteSignals.minuteIssue || quote.minuteSignals.date !== quote.date) return;
  const observed = new Date(quote.minuteSignals.observedAt ?? "");
  const market = quote.quoteKind === "delayed" || isUSStockSymbol(quote.code) ? "US" : "CN";
  if (!Number.isFinite(observed.getTime()) || staleTradingQuote(quote, market, observed)) return;
  return quote.minuteSignals;
}

export function applyPortfolioSnapshot(quote: PortfolioQuote, snapshot: SharedRealtimeSnapshot, market: StockMarket): PortfolioQuote {
  const incomingAt = Date.parse(snapshot.fetchedAt);
  if (!Number.isFinite(incomingAt) || (quote.code && quote.code !== snapshot.code)
    || (snapshot.date && snapshot.date < quote.date)) return quote;
  const previousAt = Date.parse(quote.fetchedAt ?? "");
  const unavailable = "quoteUnavailable" in snapshot;
  const corrected = incomingAt === previousAt && !unavailable
    && (snapshot.crossCheck?.status !== quote.crossCheck?.status
      || (["price", "previousClose", "open", "high", "low", "volume", "time"] as const).some(field => snapshot[field] !== quote[field]));
  const newerQuote = !Number.isFinite(previousAt) || incomingAt > previousAt || corrected
    || (incomingAt === previousAt && quote.realtimeFetch !== "ready");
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
    usExtended: market === "US" ? snapshot.usExtended : undefined,
    source: snapshot.source,
    crossCheck: snapshot.crossCheck,
    fetchedAt: snapshot.fetchedAt,
    lastQuoteSuccess: snapshot.fetchedAt,
    book: market === "CN" && snapshot.crossCheck?.status !== "conflict" ? observedBook(snapshot) : undefined,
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
  if (quote.minuteFetch) {
    const delta = Date.parse(minuteAt) - Date.parse(quote.minuteFetch.updatedAt);
    // A corrected closing print must recheck the minute it previously confirmed.
    if (delta < 0 || (delta === 0 && !(corrected && next !== quote))) return next;
  }
  const source = unavailable ? snapshot.minuteSource : snapshot.minuteSource || snapshot.source;
  const retained = quote.minuteSignals?.date === snapshot.date && (!quote.code || quote.code === snapshot.code)
    ? quote.minuteSignals : undefined;
  const hasMinutes = snapshot.minuteCandles?.length || ("noTradeMinutes" in snapshot && snapshot.noTradeMinutes?.length);
  const incoming = snapshot.date && snapshot.minuteStatus !== "error" && snapshot.minuteStatus !== "empty" && hasMinutes
    ? inspectMinuteSignals({ ...snapshot, source }, market, retained, Boolean(snapshot.sharedMinuteIssue) || next.crossCheck?.status === "conflict") : undefined;
  if (incoming && snapshot.sharedMinuteIssue) incoming.minuteIssue = snapshot.sharedMinuteIssue;
  const correctedTrade = market === "US" && !unavailable && snapshot.quoteKind === "delayed" && next.fetchedAt === snapshot.fetchedAt
    && incoming && incoming.lastTime === retained?.lastTime && snapshot.time === incoming.lastTime + ":00"
    && incoming.candles.at(-1)?.close.toFixed(4) !== snapshot.price.toFixed(4);
  const preserveClose = retained?.closed && incoming && !incoming.closed && !correctedTrade;
  const status = snapshot.minuteStatus === "error" ? "error" : incoming?.minuteIssue
    ?? (preserveClose ? "regressed" : incoming?.count ? "ready" : "empty");
  return {
    ...next,
    lastMinuteSuccess: status === "ready" ? minuteAt : retained ? quote.lastMinuteSuccess : undefined,
    minuteSignals: status === "ready" || (retained?.minuteIssue && incoming?.count) ? incoming : retained ?? incoming,
    minuteFetch: {
      status,
      updatedAt: minuteAt,
      source,
      coverage: market === "US" && status !== "ready" ? describeUSMinuteCoverage(snapshot) ?? missingUSSession(snapshot)
        : market === "CN" && !unavailable && status === "gap" ? snapshot.minuteBackupNote : undefined,
    },
  };
}
