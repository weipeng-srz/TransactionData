import { marketCadence } from "./marketCadence.ts";
import type { StockMarket } from "./security.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";

// Server-only, same-isolate reuse of completed public values. No credentials,
// holdings, pending promises, responses or caller abort signals are retained.
const snapshots = new Map<string, { value: string | RealtimeSnapshot; at: number; phase: string }>();

async function shared<T extends string | RealtimeSnapshot>(market: StockMarket, key: string, signal: AbortSignal,
  load: () => Promise<T>, daily: boolean) {
  signal.throwIfAborted();
  const now = Date.now();
  const { date, session, active, settling } = marketCadence(market, new Date(now));
  const phase = date + session + settling;
  const cached = snapshots.get(key);
  const ttl = daily ? (settling ? 15_000 : 120_000) : active ? 10_000 : settling ? 15_000 : session === "休市" ? 300_000 : 60_000;
  if (cached?.phase === phase && cached.at <= now && now - cached.at < ttl) return cached.value as T;
  const value = await load();
  signal.throwIfAborted();
  const current = snapshots.get(key);
  const at = typeof value === "string" ? now : Date.parse(value.fetchedAt);
  // A retry must be able to observe a recovered US quote source even when
  // some minutes accompanied a daily fallback or an unstamped price.
  const cacheable = typeof value === "string" ? value.length < 200_000
    : value.price > 0 && value.minuteStatus !== "error"
      && (!value.quoteKind || (value.quoteKind === "delayed" && value.date && value.time));
  if (cacheable && at >= now - ttl && at <= Date.now() && (!current || at > current.at)) {
    snapshots.delete(key);
    snapshots.set(key, { at, phase, value });
    if (snapshots.size > 128) snapshots.delete(snapshots.keys().next().value!);
  }
  return value;
}

export function sharedQuote(market: StockMarket, code: string, request: Request, load: () => Promise<RealtimeSnapshot>) {
  if (request.headers.get("X-TrendSight-Snapshot") !== "shared") return load();
  return shared(market, market + ":" + code, request.signal, load, false);
}

export function sharedDaily(market: StockMarket, input: { code: string; days: number; kind?: string },
  request: Request | AbortSignal, load: () => Promise<string>) {
  if ("headers" in request && request.headers.get("X-TrendSight-Snapshot") !== "shared") return load();
  const signal = "headers" in request ? request.signal : request;
  return shared(market, [market, input.kind ?? "stock", input.code, input.days].join(":"), signal, load, true);
}
