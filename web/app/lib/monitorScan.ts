import { fetchScreenerFeed, screenerModelVersion } from "./screenerData.ts";
import { usScoreEvidence } from "./screenerSession.ts";
import { mainBoard, mergeRound, scoreQueue, scoringCoverage } from "./scanRanking.ts";
import { readScan, writeScan } from "./scanPersistence.ts";
import { validStrategySamples } from "./strategyEvidence.ts";
import { POST as cnRealtime } from "../api/realtime-market/route.ts";
import { createRealtimeFeed } from "./realtimeFeed.ts";
import { refreshFinalists } from "./candidateRefresh.ts";
import { candidateSnapshotIssue } from "./screenerAssessment.ts";
import type { ScreenerFeed, ScreenerMarket, ScreenerOpportunity } from "./screenerTypes.ts";

type Progress = { parts: string[]; retried: string[]; repairs: number; expiresAt: string };
type Ranking = { version: string; feed: ScreenerFeed; location: Map<string, string> };
const completed = new Map<string, Ranking>();

async function scanScope(user: string, market: ScreenerMarket) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("monitor/" + user));
  return "monitor/" + Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, "0")).join("") + "/" + market + "/";
}

function queue(feed: ScreenerFeed, retried: string[]) {
  const sampling = feed.diagnostics.sampling!;
  const pending = scoreQueue(feed, false);
  // Spend the first batches on the same main-board pool as the interactive sweep.
  if (feed.market === "CN") pending.sort((a, b) => Number(mainBoard(b)) - Number(mainBoard(a)));
  const failures = sampling.failedHistory.filter(symbol => !retried.includes(symbol));
  return { pending, failures };
}

function validate(feed: ScreenerFeed, market: ScreenerMarket) {
  const symbols = new Set(feed.opportunities.map(item => item.symbol));
  if (feed.delivery === "fallback" || feed.market !== market || !feed.diagnostics.sampling
    || symbols.size !== feed.opportunities.length || symbols.size !== feed.diagnostics.analyzedCount
    || !feed.strategySamples || !validStrategySamples(feed.strategySamples, symbols, feed.tradeDate, market))
    throw new Error("本轮评分证据无法对账");
  return feed;
}

// The full chart and phase features stay in the original D1 batch. The list
// needs 21 closes, the risk penalty and research dimensions for comparisons.
// Never use this reduced representation to answer a detail request.
function rankBatch(prior: Ranking | undefined, batch: ScreenerFeed, part: string, replay?: "intermediate"): Ranking {
  const location = new Map(prior?.location);
  const opportunities = batch.opportunities.map(item => {
    if (!location.has(item.symbol)) location.set(item.symbol, part);
    return { ...item, chart: { dates: item.chart.dates.slice(-21), prices: item.chart.prices.slice(-21), volumes: item.chart.volumes.slice(-21) },
      phaseAnalysis: {
        mainUptrend: { ...item.phaseAnalysis.mainUptrend, features: [] },
        accumulation: { ...item.phaseAnalysis.accumulation, features: [] },
      } };
  });
  const reduced = { ...batch, opportunities };
  return { version: part, location, feed: prior ? mergeRound(prior.feed, reduced, replay) : reduced };
}

function remember(key: string, ranking: Ranking) {
  completed.delete(key);
  if (completed.size >= 4) completed.delete(completed.keys().next().value!);
  completed.set(key, ranking);
}

// An isolate restart replays only the parts referenced by the winning snapshot.
async function restore(db: D1Database, scope: string, market: ScreenerMarket, parts: string[], signal?: AbortSignal) {
  const prior = completed.get(scope);
  if (prior && prior.version === parts.at(-1)) return prior;
  let ranking: Ranking | undefined;
  for (const [index, part] of parts.entries()) {
    signal?.throwIfAborted();
    const batch = await readScan<ScreenerFeed>(scope + part, db);
    if (!batch) throw new Error("本轮评分批次已不可用");
    ranking = rankBatch(ranking, validate(batch, market), part, index < parts.length - 1 ? "intermediate" : undefined);
  }
  if (!ranking) throw new Error("无评分记录");
  validate(ranking.feed, market);
  return ranking;
}

// Rankings and the two percentile labels change after each supplement. All
// other evidence comes verbatim from the batch that first scored the symbol.
async function detailRows(db: D1Database, scope: string, ranking: Ranking, offset: number, count = 36) {
  const rows = ranking.feed.opportunities.slice(offset, offset + count);
  const symbols = new Set(rows.map(row => row.symbol));
  const parts = [...new Set(rows.map(row => ranking.location.get(row.symbol)))];
  const details = new Map<string, ScreenerOpportunity>();
  for (let i = 0; i < parts.length; i += 4) {
    await Promise.all(parts.slice(i, i + 4).map(async part => {
      const batch = part && await readScan<ScreenerFeed>(scope + part, db);
      if (!batch || batch.market !== ranking.feed.market || batch.diagnostics.round?.token !== ranking.feed.diagnostics.round?.token
        || batch.fetchedAt !== ranking.feed.fetchedAt || batch.diagnostics.modelVersion !== ranking.feed.diagnostics.modelVersion)
        throw new Error("评分原始批次不匹配");
      for (const row of batch.opportunities) if (symbols.has(row.symbol) && ranking.location.get(row.symbol) === part)
        details.set(row.symbol, row);
    }));
  }
  return rows.map(rank => {
    const item = details.get(rank.symbol);
    if (!item) throw new Error("缺少证券证据");
    const phase = (key: "mainUptrend" | "accumulation") => {
      const { rankPercentile, rankLabel } = rank.phaseAnalysis[key];
      return { ...item.phaseAnalysis[key], rankPercentile, rankLabel };
    };
    return { ...item, strategies: rank.strategies,
      phaseAnalysis: { mainUptrend: phase("mainUptrend"), accumulation: phase("accumulation") } };
  });
}

export async function advanceScan(db: D1Database, user: string, market: ScreenerMarket, signal: AbortSignal,
  previous?: Progress, load = fetchScreenerFeed) {
  const scope = await scanScope(user, market);
  const continuing = previous && Date.now() < Date.parse(previous.expiresAt);
  const saved = continuing ? await restore(db, scope, market, previous.parts) : undefined;
  const prior = saved?.feed;
  const point = prior?.diagnostics.round;
  const repair = !!(point && point.completedPages < point.totalPages && previous!.repairs < 2);
  const headers = new Headers({ "X-TrendSight-Round": !point || repair ? "new" : point.token });
  if (repair) headers.set("X-TrendSight-Resume", point!.token);
  const request = new Request("https://" + scope.split("/")[1].slice(0, 32) + ".monitor.invalid/", { headers });
  let retried = previous && prior && !repair ? previous.retried : [];
  let symbols: string[] | undefined;
  if (prior && !repair) {
    const { pending, failures } = queue(prior, retried);
    symbols = (pending.length ? pending : failures).slice(0, prior.diagnostics.sampling!.cap);
    if (!pending.length) retried = [...retried, ...symbols];
    if (!point || !symbols.length) throw new Error("本轮没有可续评的批次");
  }
  const batch = await load(market, signal, true, undefined, symbols, request);
  signal.throwIfAborted();
  const part = crypto.randomUUID();
  const ranking = rankBatch(symbols ? saved : undefined, batch, part);
  const feed = validate(ranking.feed, market);
  const round = feed.diagnostics.round;
  const repairs = prior ? previous!.repairs + Number(repair) : 0;
  const { pending, failures } = queue(feed, retried);
  const work = pending.length || failures.length || (round && round.completedPages < round.totalPages && repairs < 2);
  if (!await writeScan(scope + part, batch, Date.now() + 9 * 3600_000, signal, db)) throw new Error("评分批次未保存");
  const parts = [...(symbols ? previous!.parts : []), part];
  if (!await writeScan(scope + part + "/parts", parts, Date.now() + 6 * 3600_000, signal, db))
    throw new Error("评分快照索引未保存");
  const progress = work && round && Date.now() < Date.parse(round.expiresAt)
    ? { parts, repairs, retried, expiresAt: round.expiresAt } : undefined;
  remember(scope, ranking);
  return { feed, progress, parts, pending: pending.length, version: part };
}

export async function candidatePage(db: D1Database, user: string, market: ScreenerMarket, cursor: string | null,
  refresh?: AbortSignal) {
  const row = await db.prepare("SELECT payload FROM monitor_snapshots WHERE user_key=? AND key=?")
    .bind(user, "scan-" + market).first<{ payload: string }>();
  const saved = row && JSON.parse(row.payload);
  const version: string | undefined = cursor?.split(":")[0] ?? saved?.batch?.version;
  if (!version || !saved) return null;
  const scope = await scanScope(user, market);
  const parts: string[] | undefined = !refresh && version === saved.batch?.version ? saved.parts
    : await readScan<string[]>(scope + version + "/parts", db);
  if (!parts || parts.at(-1) !== version) return null;
  const offset = cursor ? Number(cursor.split(":")[1]) : 0;
  // Hold one historical read per market separately from the advancing writer.
  const cached = completed.get(scope + "read");
  const ranking = cached?.version === version ? cached : await restore(db, scope, market, parts, refresh);
  const { feed } = ranking;
  if (offset > 0 && (offset >= feed.opportunities.length || offset % 36 !== 0)) return null;
  if (refresh && (offset !== 0 || market !== "CN" || feed.diagnostics.modelVersion !== screenerModelVersion
    || feed.diagnostics.resumedFrom || feed.diagnostics.roundUnavailable)) return null;
  if (completed.get(scope)?.version !== version) remember(scope + "read", ranking);
  const rows = await detailRows(db, scope, ranking, offset);
  const symbols = new Set(rows.map(item => item.symbol));
  const strategySamples = Object.fromEntries(Object.entries(feed.strategySamples!).map(([key, events]) =>
    [key, events.filter(event => symbols.has(event.security))]));
  const finalists = refresh ? await refreshFinalists(rows, feed.tradeDate, refresh,
    createRealtimeFeed(async (path, init) => cnRealtime(new Request("https://monitor.invalid" + path, init))).request) : undefined;
  return { market, version, fetchedAt: feed.fetchedAt, tradeDate: feed.tradeDate, model: feed.diagnostics.modelVersion,
    priceBasis: "rows.price 为评分时点原价", quoteIssue: candidateSnapshotIssue(feed, new Date()),
    ...(finalists && { finalists }),
    ...(market === "US" ? usScoreEvidence(feed.tradeDate, new Date()) : {}),
    total: feed.opportunities.length, rows, strategySamples, strategyEvidence: feed.strategyEvidence,
    rankStart: offset + 1, startedAt: feed.diagnostics.round?.startedAt, resumed: !!feed.diagnostics.resumedFrom,
    next: offset + rows.length < feed.opportunities.length ? version + ":" + (offset + rows.length) : null };
}

type RankingPointer = {
  version: string; market: ScreenerMarket; model: string; fetchedAt: string; tradeDate: string; scored: number;
};
type StoredRanking = {
  batch?: RankingPointer & { pending: number; completedPages: number; totalPages: number };
  progress?: Progress;
  lastFinished?: RankingPointer;
  status: string;
};

// Exhausted retries or short histories count as completed work, never as scores.
export function finishedRanking(saved?: StoredRanking | null): RankingPointer | undefined {
  const batch = saved?.batch;
  if (!batch || saved?.progress || batch.pending !== 0 || !(batch.totalPages > 0)
    || batch.completedPages !== batch.totalPages || !batch.scored) return saved?.lastFinished;
  const { version, market, model, fetchedAt, tradeDate, scored } = batch;
  return { version, market, model, fetchedAt, tradeDate, scored };
}

export async function readMonitorRanking(db: D1Database, user: string, market: ScreenerMarket,
  signal: AbortSignal, latest = false, detail?: { version: string; symbol: string }) {
  const row = await db.prepare("SELECT payload FROM monitor_snapshots WHERE user_key=? AND key=?")
    .bind(user, "scan-" + market).first<{ payload: string }>();
  if (!row) return null;
  const saved: StoredRanking = JSON.parse(row.payload);
  const current = saved.batch;
  if (!current) return null;
  const scope = await scanScope(user, market);
  const load = async (version: string) => {
    signal.throwIfAborted();
    // Check the durable expiry even on a warm isolate. A version is not a
    // credential and cannot address a different account or market.
    const parts = await readScan<string[]>(scope + version + "/parts", db);
    if (!Array.isArray(parts) || parts.at(-1) !== version || new Set(parts).size !== parts.length
      || parts.some(part => !/^[0-9a-f-]{36}$/.test(part))) return;
    const cached = completed.get(scope + "read");
    const ranking = cached?.version === version ? cached : await restore(db, scope, market, parts, signal);
    signal.throwIfAborted();
    const { feed } = ranking;
    const d = feed.diagnostics;
    const round = d.round;
    if (!round?.token || d.modelVersion !== screenerModelVersion || d.roundUnavailable
      || !Number.isSafeInteger(round.completedPages) || !Number.isSafeInteger(round.totalPages)
      || round.completedPages < 1 || round.completedPages > round.totalPages
      || !Number.isFinite(Date.parse(round.startedAt)) || Date.parse(round.startedAt) > Date.now()
      || !(Date.parse(round.expiresAt) > Date.parse(round.startedAt))
      || !(Date.parse(feed.fetchedAt) <= Date.now()) || !feed.opportunities.length
      || !scoringCoverage(feed, false).balanced || (market === "CN" && !scoringCoverage(feed, true).balanced)) return;
    if (completed.get(scope)?.version !== version) remember(scope + "read", ranking);
    return { ranking, round, batches: parts.length };
  };
  if (detail) {
    const found = await load(detail.version);
    if (!found) return null;
    const { ranking } = found;
    const index = ranking.feed.opportunities.findIndex(item => item.symbol === detail.symbol);
    if (index < 0) return null;
    const [stock] = await detailRows(db, scope, ranking, index, 1);
    return { version: detail.version, market, fetchedAt: ranking.feed.fetchedAt, stock };
  }
  const eligible = (point?: RankingPointer): point is RankingPointer => !!point && point.market === market
    && point.model === screenerModelVersion && point.scored > 0 && !!point.version
    && (market !== "US" || usScoreEvidence(point.tradeDate, new Date()).scoreDateStatus === "aligned");
  const finished = finishedRanking(saved);
  const prefer = eligible(finished) && (!eligible(current) || finished.tradeDate === current.tradeDate)
    ? finished : undefined;
  const choices = !latest && prefer && prefer.version !== current.version ? [prefer, current] : [current];
  for (const point of choices) {
    if (!eligible(point)) continue;
    const found = await load(point.version);
    if (!found) continue;
    const { ranking: { feed }, round, batches } = found;
    const d = feed.diagnostics;
    if (feed.tradeDate !== point.tradeDate || feed.fetchedAt !== point.fetchedAt
      || d.analyzedCount !== point.scored || feed.opportunities.some(item => item.audit.modelVersion !== point.model)) return null;
    const freshUntil = new Date(Math.min(Date.parse(round.expiresAt), Date.parse(round.startedAt) + 300_000,
      Date.parse(round.freshUntil ?? round.expiresAt))).toISOString();
    const done = point.version === finished?.version;
    if (done && (round.completedPages !== round.totalPages || scoreQueue(feed, false).length)) return null;
    const times = { startedAt: round.startedAt, freshUntil, expiresAt: round.expiresAt,
      completedPages: round.completedPages, totalPages: round.totalPages, snapshotKind: round.snapshotKind };
    const monitor = { version: point.version, latestVersion: current.version, finishedVersion: prefer?.version,
      finished: done, batches, ...times };
    const failed = saved.status === "unavailable";
    const warnings = [...d.warnings];
    if (!done) warnings.push("后台尚未完成全轮评分，仅展示已保存批次");
    if (failed) warnings.push("最近一次后台更新失败，已保存榜单仅供回看");
    // Reuse the browser's expiry and validation gates, but never grant it a
    // continuation token or turn an unfinished scan into complete coverage.
    return { ...feed, diagnostics: { ...d, checkpoint: undefined, monitor,
      incomplete: d.incomplete || !done || failed, warnings, roundUnavailable: failed,
      round: { ...times, token: "" } } };
  }
  return null;
}
