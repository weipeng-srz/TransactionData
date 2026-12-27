import { isReplaySession, type ObservedBook, type ReplayEvent, type ReplayQuote } from "./minuteReplay.ts";
import { observedPath, type SignalSample } from "./signalPerformance.ts";

type Book = ObservedBook | ReplayQuote;

function quoteIndex(rows: Book[], at: number, field: "at" | "receivedAt") {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid][field] <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Ignore late arrivals that would move the book backwards. The resulting
// series is ordered by both market and receipt time, for as-of lookups.
function indexBooks(quotes: readonly Book[]) {
  const books = new Map<string, Book[]>();
  for (const quote of [...quotes].sort((a, b) => a.receivedAt - b.receivedAt || b.at - a.at)) {
    const key = quote.stockKey + "|" + quote.date;
    const rows = books.get(key) ?? [];
    if ((rows.at(-1)?.at ?? -Infinity) >= quote.at || !isReplaySession(quote)) continue;
    rows.push(quote);
    books.set(key, rows);
  }
  return books;
}

function forwardMidpoints(rows: Book[], event: ReplayEvent, minutes: number) {
  const start = quoteIndex(rows, event.at, "at");
  const prices: number[] = [];
  let previous = event.at;
  for (let i = start; i < rows.length; i++) {
    const quote = rows[i];
    if (quote.at - previous > 60_000 || quote.status !== "trading" || !quote.bid || !quote.ask
      || quote.bidSize <= 0 || quote.askSize <= 0) return null;
    previous = quote.at;
    prices.push((quote.ask + quote.bid) / 2);
    if (quote.at >= rows[start].at + minutes * 60_000) return observedPath(prices, quote.date);
  }
  return null;
}

export function minuteSignalSamples(events: readonly ReplayEvent[], quotes: readonly Book[], minutes: 5 | 15) {
  const books = indexBooks(quotes);
  const seen = new Set<string>();
  const samples: SignalSample[] = [];
  let estimated = 0;
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    if (event.kind !== "confirm" || event.side !== "B" || seen.has(event.timelineKey)) continue;
    seen.add(event.timelineKey);
    if (![3, 4, 5].includes(event.score)) continue;
    if (event.estimated) { estimated++; continue; }
    if (event.exclusion || !event.ruleVersion) continue;
    const rows = books.get(event.stockKey + "|" + event.date) ?? [];
    // Never use a label from the forward observation window, even on the entry quote.
    const known = rows[quoteIndex(rows, event.at - 1, "receivedAt") - 1];
    samples.push({
      market: event.stockKey.startsWith("US:") ? "US" : "CN", date: event.date, score: event.score,
      industry: known?.industry || "", volatility: known?.volatility || "",
      outcome: forwardMidpoints(rows, event, minutes),
    });
  }
  return { samples, estimated };
}
