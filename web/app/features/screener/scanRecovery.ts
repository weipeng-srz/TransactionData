import { validStrategySamples } from "../../lib/strategyEvidence.ts";
import type { ScanCheckpoint, ScreenerFeed, ScreenerMarket, ScreenerStrategyEvidence } from "../../lib/screenerTypes";
import { usStockSymbolPattern } from "../../lib/security.ts";
import { cnListVenue } from "../../lib/screenerAssessment.ts";

export const completedCache = "screener-completed";
export const partialCache = "screener-partial";
export const evidenceCache = "screener-evidence";
export const partialMaxAge = 15 * 60_000;

export type EvidenceSnapshot = Pick<ScreenerFeed, "market" | "tradeDate" | "fetchedAt" | "source" | "strategyEvidence">
  & Pick<ScreenerFeed["diagnostics"], "analyzedCount" | "incomplete" | "modelVersion" | "resumedFrom">;

export function usableCheckpoint(value?: ScanCheckpoint): value is ScanCheckpoint {
  return Boolean(value && typeof value.token === "string" && value.token && Date.parse(value.expiresAt) > Date.now()
    && Number.isFinite(Date.parse(value.startedAt)) && Number.isInteger(value.completedPages) && value.completedPages > 0
    && Number.isInteger(value.totalPages) && value.completedPages <= value.totalPages);
}

export function publicSnapshot(feed: ScreenerFeed): ScreenerFeed {
  // Continuation tokens belong to one authenticated scan. Public data is reusable without them.
  return { ...feed, diagnostics: { ...feed.diagnostics, checkpoint: undefined, round: undefined } };
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function count(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

// Both a cached snapshot and a streamed response can be incomplete. Validate
// the fields used by the table and the detail drawer before adopting either.
export function isValidScreenerFeed(value: unknown, market: ScreenerMarket): value is ScreenerFeed {
  const feed = value as ScreenerFeed | null;
  if (!feed || feed.market !== market || !Number.isFinite(Date.parse(feed.fetchedAt))
    || typeof feed.tradeDate !== "string" || typeof feed.source !== "string" || !feed.snapshot || !feed.brief
    || !Number.isFinite(feed.snapshot.moodScore) || !Array.isArray(feed.opportunities)
    || (feed.snapshot.indexEvidence != null && !strings(feed.snapshot.indexEvidence))
    || !Array.isArray(feed.themes) || !feed.themes.every(theme => theme && typeof theme.name === "string"
      && Number.isFinite(theme.change) && Number.isInteger(theme.heat) && theme.heat >= 1 && theme.heat <= 5)
    || !Array.isArray(feed.sourceLinks) || !feed.sourceLinks.every(link => link && typeof link.url === "string")
    || !Array.isArray(feed.structure?.rows) || !feed.structure.rows.every(row => row && strings(row.names))
    || !Array.isArray(feed.structure.stats) || !feed.structure.stats.every(item => item && typeof item.label === "string")
    || !Array.isArray(feed.strategyEvidence) || (feed.strategyEvidence.length && !validItems(feed.strategyEvidence))
    || typeof feed.diagnostics?.incomplete !== "boolean" || !strings(feed.diagnostics.warnings)
  ) return false;
  const d = feed.diagnostics;
  const monitor = d.monitor;
  if (monitor && (!d.round || d.round.token !== "" || d.checkpoint || d.sampling?.requested || !d.sampling
    || !/^[0-9a-f-]{36}$/.test(monitor.version) || !Number.isSafeInteger(monitor.batches) || monitor.batches < 1
    || d.round.startedAt !== monitor.startedAt || d.round.expiresAt !== monitor.expiresAt
    || d.round.freshUntil !== monitor.freshUntil || d.round.snapshotKind !== monitor.snapshotKind
    || !(Date.parse(monitor.startedAt) < Date.parse(monitor.freshUntil))
    || !(Date.parse(monitor.freshUntil) <= Date.parse(monitor.expiresAt))
    || monitor.completedPages !== d.round.completedPages || monitor.totalPages !== d.round.totalPages
    || typeof monitor.finished !== "boolean" || (monitor.finished && monitor.completedPages !== monitor.totalPages))) return false;
  if (![d.universeCount, d.scannedCount, d.analyzedCount, d.qualityCount, d.expandedQualityCount, d.prefilterCount,
    d.failedHistoryCount, d.requestedPageCount, d.failedPageCount].every(count)
    || d.analyzedCount !== feed.opportunities.length || d.analyzedCount + d.failedHistoryCount !== d.prefilterCount
    || d.prefilterCount > d.scannedCount || d.qualityCount > d.scannedCount || d.expandedQualityCount > d.scannedCount
    || d.failedPageCount > d.requestedPageCount || (!d.incomplete && (d.failedPageCount || d.failedHistoryCount))) return false;
  const sample = d.sampling;
  if (sample && (!Number.isSafeInteger(sample.cap) || sample.cap <= 0
    || !Array.isArray(sample.excluded) || !sample.excluded.every(g => g && strings(g.symbols) && g.count === g.symbols.length)
    || !Array.isArray(sample.groups) || !sample.groups.every(g => g && count(g.count)) || !strings(sample.shortHistory)
    || !strings(sample.failedHistory) || !strings(sample.basisExcluded) || (sample.requested != null && !strings(sample.requested)))) return false;
  const seen = new Set<string>();
  for (const stock of feed.opportunities) {
    if (!stock || stock.market !== market || typeof stock.symbol !== "string"
      || (market === "CN" ? !cnListVenue(stock.symbol) || stock.currency !== "CNY"
        : !usStockSymbolPattern.test(stock.symbol) || stock.currency !== "USD")
      || seen.has(stock.symbol) || typeof stock.name !== "string" || !stock.audit || !stock.plan || !stock.chart
      || !strings(stock.chart.dates) || !Array.isArray(stock.chart.prices) || !Array.isArray(stock.chart.volumes)
      || stock.chart.dates.length !== stock.chart.prices.length || stock.chart.dates.length !== stock.chart.volumes.length
      || !stock.chart.prices.every(n => Number.isFinite(n) && n > 0) || !stock.chart.volumes.every(n => Number.isFinite(n) && n >= 0)
      || !strings(stock.strategies) || !strings(stock.themes) || !strings(stock.reasons) || !strings(stock.risks)
      || (stock.riskEvidence && !Array.isArray(stock.riskEvidence.factors))
      || (stock.researchScore && (!Array.isArray(stock.researchScore.dimensions) || !stock.researchScore.dimensions.every(Boolean)))
      || ![stock.price, stock.score, stock.risk, stock.change, stock.volumeRatio, stock.turnover,
        stock.phaseAnalysis?.mainUptrend?.score, stock.phaseAnalysis?.accumulation?.score,
        stock.plan.stopPrice, stock.plan.watchLow, stock.plan.watchHigh, stock.plan.rewardRisk].every(Number.isFinite)
      || stock.price <= 0) return false;
    seen.add(stock.symbol);
  }
  if (sample) {
    const failed = [...sample.shortHistory, ...sample.failedHistory, ...sample.basisExcluded];
    if (failed.length !== d.failedHistoryCount) return false;
    for (const code of failed) {
      if (seen.has(code)) return false;
      seen.add(code);
    }
  }
  return true;
}

export function cachedScan(text: string, market: ScreenerMarket, partial: boolean): ScreenerFeed | null {
  try {
    const feed: unknown = JSON.parse(text);
    if (!isValidScreenerFeed(feed, market) || feed.delivery === "fallback" || feed.diagnostics.monitor
      || feed.diagnostics.incomplete !== partial || feed.diagnostics.sampling?.requested) return null;
    return publicSnapshot(feed);
  } catch { return null; }
}

function validItems(items: ScreenerStrategyEvidence[]) {
  return Array.isArray(items) && items.length > 0 && items.every(item => item && typeof item.strategy === "string"
    && Number.isInteger(item.sampleSize) && item.sampleSize > 0
    && [item.winRate1D, item.medianReturn1D, item.averageReturn3D, item.averageMfe3D, item.averageMae3D].every(Number.isFinite));
}

export function evidenceSnapshot(feed?: ScreenerFeed): EvidenceSnapshot | null {
  if (!feed?.diagnostics || !validItems(feed.strategyEvidence)) return null;
  const { market, tradeDate, fetchedAt, source, strategyEvidence } = feed;
  const { incomplete, analyzedCount, modelVersion, resumedFrom } = feed.diagnostics;
  if (feed.diagnostics.round && (!modelVersion || analyzedCount !== feed.opportunities.length
    || !feed.strategySamples || !validStrategySamples(feed.strategySamples, new Set(feed.opportunities.map(item => item.symbol)), tradeDate, market))) return null;
  return { market, tradeDate, fetchedAt, source, strategyEvidence, incomplete, analyzedCount, modelVersion, resumedFrom };
}

export function cachedEvidence(text: string, market: ScreenerMarket): EvidenceSnapshot | null {
  try {
    const entry = JSON.parse(text) as EvidenceSnapshot;
    return entry.market === market && Number.isFinite(Date.parse(entry.fetchedAt)) && typeof entry.source === "string"
      && typeof entry.tradeDate === "string" && typeof entry.modelVersion === "string" && typeof entry.incomplete === "boolean"
      && Number.isInteger(entry.analyzedCount) && entry.analyzedCount > 0 && validItems(entry.strategyEvidence) ? entry : null;
  } catch { return null; }
}

export function rememberLatest<T extends { market: ScreenerMarket; fetchedAt: string; analyzedCount?: number }>(value: T) {
  return (current: Partial<Record<ScreenerMarket, T>>) => {
    const prior = current[value.market];
    const newer = !prior || Date.parse(prior.fetchedAt) < Date.parse(value.fetchedAt)
      || (prior.fetchedAt === value.fetchedAt && (value.analyzedCount ?? 0) > (prior.analyzedCount ?? 0));
    return newer ? { ...current, [value.market]: value } : current;
  };
}
