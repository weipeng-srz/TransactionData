import { collectGuideSignals, type SavedWorkspace } from "./research.ts";
import type { Candle, GuidePoint } from "./market.ts";
import { stockRouteKey } from "./security.ts";

export type LayerPreset = "price" | "signal" | "holding" | "custom";
export type StudyView = SavedWorkspace & {
  title?: string;
  firstKey?: string;
  lastKey?: string;
  mode?: "basic" | "pro";
  benchmark?: string;
  overlay?: string;
  tab?: string;
  finance?: string;
  rule?: "stable" | "v2" | "v3";
  fee?: number;
  preset?: LayerPreset;
};
export type StudyLibrary = StudyView & { views?: StudyView[] };

// This allowlist is also the public boundary. Never serialize the account object or the current URL.
export function studyUrl(view: StudyView, origin: string) {
  const url = new URL("/", origin);
  if (!view.isDemo) url.searchParams.set("stock", stockRouteKey({ code: view.code, market: view.market ?? "CN" }));
  const fields = {
    tf: view.timeframe, lower: view.lowerIndicator, ov: view.overlays.join(","),
    from: view.range.from, to: view.range.to, first: view.firstKey, last: view.lastKey,
    mode: view.mode, benchmark: view.benchmark, overlay: view.overlay, rule: view.rule,
    fee: view.fee, tab: view.tab, finance: view.finance, layers: view.preset,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value != null) url.searchParams.set(key, String(value));
  }
  return url.href;
}

export function locateStudyRange(bars: Pick<Candle, "key">[], first: string, last: string) {
  const from = bars.findIndex((bar) => bar.key === first);
  const to = bars.findIndex((bar) => bar.key === last);
  return from < 0 || to < from ? null : { from, to };
}

export function guideSample(bars: Candle[], points: (GuidePoint | null)[]) {
  const boundary = bars.findIndex((bar) => bar.provisional);
  const signals = collectGuideSignals(points.slice(0, boundary < 0 ? bars.length : boundary));
  return signals.map(({ index, guide }) => bars[index].key + (guide.type === "buy" ? " B" : " S"));
}

export function sampleChange(before: string[], after: string[]) {
  const existing = new Set(before);
  const current = new Set(after);
  return { added: after.filter((key) => !existing.has(key)), removed: before.filter((key) => !current.has(key)) };
}
