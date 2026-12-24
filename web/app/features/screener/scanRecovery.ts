import type { ScanCheckpoint, ScreenerFeed, ScreenerMarket, ScreenerStrategyEvidence } from "../../lib/screenerTypes";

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

export function cachedScan(text: string, market: ScreenerMarket, partial: boolean): ScreenerFeed | null {
  try {
    const feed = JSON.parse(text) as ScreenerFeed;
    if (feed.market !== market || !Number.isFinite(Date.parse(feed.fetchedAt)) || feed.delivery === "fallback"
      || feed.diagnostics?.incomplete !== partial || feed.diagnostics.sampling?.requested || !feed.snapshot
      || !Array.isArray(feed.opportunities) || !Array.isArray(feed.themes) || !Array.isArray(feed.sourceLinks)
      || !Array.isArray(feed.structure?.rows) || !Array.isArray(feed.structure.stats) || !feed.brief
      || !Array.isArray(feed.diagnostics.warnings)) return null;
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

export function rememberLatest<T extends { market: ScreenerMarket; fetchedAt: string }>(value: T) {
  return (current: Partial<Record<ScreenerMarket, T>>) => {
    const prior = current[value.market];
    return prior && Date.parse(prior.fetchedAt) >= Date.parse(value.fetchedAt) ? current : { ...current, [value.market]: value };
  };
}
