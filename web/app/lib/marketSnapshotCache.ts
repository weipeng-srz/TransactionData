import { marketCadence } from "./marketCadence.ts";
import { needsCnCloseMinute } from "./equitySessions.ts";
import { dailyReviewSession } from "./holdingDailyLevels.ts";
import { preferIncomingQuote, rechecksCnClose, unresolvedQuoteConflict, type QuoteCheckStamp } from "./quoteEvidence.ts";
import type { StockMarket } from "./security.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";

// Server-only, same-isolate reuse of completed public values. No credentials,
// holdings, pending promises, responses or caller abort signals are retained.
type Entry = { value?: string | RealtimeSnapshot; at: number; phase: string; disputed?: QuoteCheckStamp };
const snapshots = new Map<string, Entry>();

function reachesDisputedPrint(prior: QuoteCheckStamp | undefined, next: QuoteCheckStamp) {
  if (!prior) return true;
  if (next.date !== prior.date) return next.date > prior.date;
  // Agreement on an earlier trade says nothing about the disputed print.
  // The two CN sources may timestamp the same close differently.
  return Boolean(next.time) && (next.time.padEnd(8, ":00") >= prior.time.padEnd(8, ":00")
    || rechecksCnClose(prior.time, next));
}

function remember(key: string, entry: Entry) {
  snapshots.delete(key);
  snapshots.set(key, entry);
  if (snapshots.size > 128) snapshots.delete(snapshots.keys().next().value!);
}

async function shared<T extends string | RealtimeSnapshot>(market: StockMarket, key: string, signal: AbortSignal,
  load: () => Promise<T>, daily: boolean) {
  signal.throwIfAborted();
  const now = Date.now();
  const { date, session, active, settling } = marketCadence(market, new Date(now));
  const phase = date + session + settling;
  const cached = snapshots.get(key);
  const ttl = daily ? (settling ? 15_000 : 120_000) : active ? 10_000 : settling ? 15_000 : session === "休市" ? 300_000 : 60_000;
  if (cached?.value !== undefined && cached.phase === phase && cached.at <= now && now - cached.at < ttl) {
    // Coalesce nearby readers, but let a scheduled 30s retry reach the source.
    if (now - cached.at < 15_000 || market !== "CN" || typeof cached.value === "string"
      || !needsCnCloseMinute(cached.value, new Date(now))) return cached.value as T;
  }
  const value = await load();
  signal.throwIfAborted();
  const current = snapshots.get(key);
  const at = typeof value === "string" ? now : Date.parse(value.fetchedAt);
  // A retry must be able to observe a recovered US quote source even when
  // some minutes accompanied a daily fallback or an unstamped price.
  const cacheable = typeof value === "string" ? value.length < 200_000
    : value.price > 0 && value.minuteStatus !== "error"
      && value.crossCheck?.status !== "conflict" && value.crossCheck?.status !== "unavailable"
      // A later HTTP capture can still contain an older trade. Keep the last
      // watermark without extending its TTL so the next poll can recover.
      && (!current?.value || typeof current.value === "string" || preferIncomingQuote(current.value, value))
      && reachesDisputedPrint(current?.disputed, value) && !unresolvedQuoteConflict(current?.disputed, value)
      // US premarket and holidays still review the last open session. A wrong-day
      // response must not hide a recovered quote for the entire closed-market TTL.
      && (!value.quoteKind || (value.quoteKind === "delayed" && value.date && value.time
        && (market !== "US" || value.date === dailyReviewSession("US")?.date)));
  if (cacheable && at >= now - ttl && at <= Date.now() && (!current || at > current.at)) {
    remember(key, { at, phase, value });
  }
  return value;
}

export function sharedQuote(market: StockMarket, code: string, request: Request, load: () => Promise<RealtimeSnapshot>) {
  const key = market + ":" + code;
  const read = async () => {
    const value = await load();
    request.signal.throwIfAborted();
    if (value.crossCheck?.status === "conflict") {
      // A direct refresh may find a disagreement while an old shared quote is
      // still warm. Retain just the disputed stamp so an older response or
      // inconclusive retry cannot mask recovery for the full closed-session TTL.
      const at = Date.parse(value.fetchedAt);
      const current = snapshots.get(key);
      if (at <= Date.now() && at >= (current?.at ?? 0) && reachesDisputedPrint(current?.disputed, value)) {
        const { date, time, quoteKind } = value;
        const disputed: QuoteCheckStamp | undefined = date && time ? { date, time, quoteKind, crossCheck: { status: "conflict" } } : undefined;
        remember(key, { at, phase: "", disputed });
      }
    }
    return value;
  };
  if (request.headers.get("X-TrendSight-Snapshot") !== "shared") return read();
  return shared(market, key, request.signal, read, false);
}

export function sharedDaily(market: StockMarket, input: { code: string; days: number; kind?: string },
  request: Request | AbortSignal, load: () => Promise<string>) {
  if ("headers" in request && request.headers.get("X-TrendSight-Snapshot") !== "shared") return load();
  const signal = "headers" in request ? request.signal : request;
  return shared(market, [market, input.kind ?? "stock", input.code, input.days].join(":"), signal, load, true);
}
