import { readScan, writeScan } from "./scanPersistence.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import type { ScanCheckpoint, ScreenerMarket } from "./screenerTypes.ts";

// Only parsed public quote pages are cached. Never retain a request, provider
// promise, account identifier, or user-supplied supplementary list.
type SavedPages = {
  market: ScreenerMarket;
  started: number;
  count: number;
  total: number;
  pages: Record<number, string>;
  context?: string;
  snapshotKind?: ScanCheckpoint["snapshotKind"];
};
const lifetime = 5 * 60_000;
const scoringLifetime = 2 * 60 * 60_000;
const local = new Map<string, SavedPages>();
const maxCheckpoints = 6;
const maxPageLength = 48_000;

export class ExpiredScan extends Error {
  constructor() { super("扫描断点已过期或不可用，请重新扫描"); }
}

function expires(state: SavedPages) {
  const duration = state.snapshotKind && state.market === "CN" ? scoringLifetime : lifetime;
  const start = new Date(state.started);
  const { time } = exchangeClock(state.market, start);
  const [hour, minute, second] = time.split(":").map(Number);
  const elapsed = ((hour * 60 + minute) * 60 + second) * 1000 + start.getUTCMilliseconds();
  return state.started + Math.min(duration, 86_400_000 - elapsed);
}

function valid(state: SavedPages, market: ScreenerMarket, now: number) {
  return state.market === market && now >= state.started && now < expires(state)
    && exchangeClock(market, new Date(now)).date === exchangeClock(market, new Date(state.started)).date;
}

// An isolate may be evicted between requests. Mirror partial scans to the
// Worker's local Cache API when available. A cache miss never fabricates pages.
async function withEdgeCache<T>(signal: AbortSignal, work: (cache: Cache) => Promise<T>) {
  if (!globalThis.caches) return;
  const guard = createRequestDeadline(signal, 450);
  try {
    return await guard.run(async () => {
      const cache = await caches.open("trendsight-scan-v1");
      guard.signal.throwIfAborted();
      return work(cache);
    });
  } catch {
    signal.throwIfAborted();
  } finally {
    guard.dispose();
  }
}

export async function scanOwner(request: Request) {
  const origin = new URL(request.url).origin;
  const session = request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith("ts_session="));
  const binding = session ? await crypto.subtle.digest("SHA-256", new TextEncoder().encode("screener:" + session)) : null;
  const owner = origin + "/" + (binding ? Array.from(new Uint8Array(binding), byte => byte.toString(16).padStart(2, "0")).join("") : "local");
  return owner;
}

export async function openQuoteScan(market: ScreenerMarket, request: Request, signal: AbortSignal, db?: D1Database) {
  const round = request.headers.get("X-TrendSight-Round");
  const frozen = round !== null && round !== "new";
  const resume = frozen ? round : request.headers.get("X-TrendSight-Resume");
  if (resume !== null && !/^[0-9a-f-]{36}$/.test(resume)) throw new ExpiredScan();
  const owner = await scanOwner(request);
  const key = (id: string) => owner + "/.scan-v1/" + market + "/" + id;
  const now = Date.now();
  for (const [id, entry] of local) if (now >= expires(entry)) local.delete(id);
  let state: SavedPages = { market, started: now, count: 0, total: 0, pages: {} };
  if (resume) {
    const prior = local.get(key(resume)) ?? await readScan<SavedPages>(key(resume), db) ?? await withEdgeCache(signal, async cache =>
      (await cache.match(key(resume)))?.json() as Promise<SavedPages> | undefined);
    // The longer window is strictly for scoring an immutable round. It
    // never permits a page refresh or another round under an old timestamp.
    if (!prior || !valid(prior, market, Date.now()) || (!frozen && Date.now() >= prior.started + lifetime)) throw new ExpiredScan();
    // Reuse the recovered immutable pages across subsequent supplements.
    if (frozen && !local.has(key(resume))) {
      if (local.size >= maxCheckpoints) local.delete(local.keys().next().value!);
      local.set(key(resume), prior);
    }
    state = { ...prior, pages: { ...prior.pages } };
  }
  // A retry starts its own immutable branch. Concurrent retries from the same
  // token cannot overwrite each other's completed pages or extend the expiry.
  const token = crypto.randomUUID();
  const id = key(token);
  // Keep the last usable token until this retry has published a checkpoint.
  // Its very first progress message can itself be the last one delivered.
  let publishedToken = resume ?? token;
  let durablePages = 0;
  const remember = () => {
    local.delete(id);
    if (local.size >= maxCheckpoints) local.delete(local.keys().next().value!);
    local.set(id, state);
    publishedToken = token;
  };
  const startedAt = new Date(state.started).toISOString();
  const describe = (): ScanCheckpoint | undefined => {
    const completedPages = Object.keys(state.pages).length;
    if (!completedPages) return;
    const cutoff = expires(state);
    const expiresAt = new Date(cutoff).toISOString();
    const freshUntil = state.snapshotKind === "versioned" ? new Date(Math.min(cutoff, state.started + lifetime)).toISOString() : undefined;
    return { token: publishedToken, startedAt, expiresAt, completedPages, totalPages: state.total,
      ...(!frozen && completedPages > durablePages && publishedToken === token ? { volatile: true } : {}),
      ...(state.snapshotKind && { snapshotKind: state.snapshotKind, freshUntil }) };
  };
  return {
    frozen, round: round !== null, startedAt,
    readContext<T>(): T | undefined { return state.context ? JSON.parse(state.context) as T : undefined; },
    saveContext(value: unknown, kind?: ScanCheckpoint["snapshotKind"]) {
      signal.throwIfAborted();
      if (!frozen) {
        const complete = state.total > 0 && Object.keys(state.pages).length === state.total;
        const snapshotKind = round === "new" && market === "CN" && complete && Date.now() < state.started + lifetime ? kind : undefined;
        state = { ...state, context: JSON.stringify(value), snapshotKind };
      }
    },
    owner, resumedFrom: resume ? startedAt : undefined, count: state.count, describe,
    read<T>(page: number): T | undefined {
      return state.pages[page] ? JSON.parse(state.pages[page]) as T : undefined;
    },
    save(page: number, total: number, count: number, value: unknown) {
      signal.throwIfAborted();
      const packed = JSON.stringify(value);
      if (packed.length > maxPageLength) return;
      state = { ...state, total, count, pages: { ...state.pages, [page]: packed } };
      remember();
    },
    async persist() {
      if (!valid(state, market, Date.now()) || !describe()) return;
      remember();
      const saved = state;
      const [stored] = await Promise.all([writeScan(id, saved, expires(saved), signal, db),
        withEdgeCache(signal, cache => cache.put(id, Response.json(saved, {
          headers: { "Cache-Control": "public, max-age=" + Math.ceil((expires(saved) - Date.now()) / 1000) },
        })))]);
      signal.throwIfAborted();
      if (stored) durablePages = Object.keys(saved.pages).length;
      if (valid(state, market, Date.now())) return describe();
    },
    finish() { local.delete(id); },
  };
}

export type QuoteScan = Awaited<ReturnType<typeof openQuoteScan>>;
