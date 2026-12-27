import { describeQuote, exchangeClock, wasQuoteObserved, type QuoteEvidence } from "./quoteEvidence.ts";
import { equitySessionClose, equitySessionLabel } from "./equitySessions.ts";
import type { StockMarket } from "./security.ts";

export function nextTradingDate(market: StockMarket, after?: string): string | null {
  if (!after || equitySessionClose(market, after) === undefined) return null;
  const day = new Date(after + "T00:00:00Z");
  while (true) {
    day.setUTCDate(day.getUTCDate() + 1);
    const date = day.toISOString().slice(0, 10);
    const close = equitySessionClose(market, date);
    if (close === undefined) return null;
    if (close) return date;
  }
}

export function newsAgeDays(publishedAt: string, cutoff: string) {
  const day = publishedAt?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  if (!day) return null;
  const age = (Date.parse(cutoff) - Date.parse(day)) / 86_400_000;
  return age >= 0 && age <= 14 && new Date(day).toISOString().startsWith(day) ? age : null;
}

export function isCurrentRiskQuote(quote: QuoteEvidence & { volume?: number | null }, market: StockMarket, now = new Date(), verifiedDate = "") {
  if (quote.volume !== undefined && (quote.volume == null || !Number.isFinite(quote.volume) || quote.volume <= 0)) return false;
  const evidence = describeQuote(quote, market, "", now);
  if (!["available", "delayed", "close"].includes(evidence.kind) || !wasQuoteObserved(quote, market)) return false;
  const close = equitySessionClose(market, quote.date);
  if (!close) return false;
  const time = quote.time.length === 5 ? quote.time + ":00" : quote.time;
  const clock = exchangeClock(market, now);
  if (clock.time < time) return false;
  if (time < "09:30:00" || time > close || equitySessionLabel(market, quote.date, time) === "午休") return false;
  if (clock.time >= close) return time === close && verifiedDate === quote.date;
  if (market === "CN") return true;
  // Allow the US provider's delayed regular-session feed, but never reuse it indefinitely.
  const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
  return minutes(clock.time) - minutes(time) <= 20;
}
