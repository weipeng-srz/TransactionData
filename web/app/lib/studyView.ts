import { collectGuideSignals, type SavedWorkspace } from "./research.ts";
import type { Candle, GuidePoint } from "./market.ts";
import type { PredictionMode, PredictionNeighborCount, PredictionWindow } from "./nextDayPrediction.ts";
import { stockRouteKey } from "./security.ts";

export type LayerPreset = "price" | "signal" | "holding" | "custom";
export type StudyPrediction = {
  mode: PredictionMode;
  target: string | null;
  asOf: string;
  cutoff: string;
  window: PredictionWindow;
  neighbors: PredictionNeighborCount;
};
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
  prediction?: StudyPrediction | "invalid";
};
export type StudyLibrary = StudyView & { views?: StudyView[] };

function validDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(value);
}

function validPrediction(value: Partial<Record<keyof StudyPrediction, unknown>>): value is StudyPrediction {
  return (value.mode === "today" || value.mode === "tomorrow")
    && (value.target === null || validDay(value.target))
    && validDay(value.asOf)
    && typeof value.cutoff === "string"
    && /^(?:close|check|(?:partial|live)-(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)$/.test(value.cutoff)
    && typeof value.window === "number" && [60, 126, 250].includes(value.window)
    && typeof value.neighbors === "number" && [5, 10, 15, 20, 30].includes(value.neighbors);
}

export function studyPredictionLabel(value: StudyPrediction) {
  const action = value.mode === "tomorrow" ? "预测" : value.cutoff === "check" ? "检验" : "回看";
  const time = value.cutoff.includes("-") ? value.cutoff.split("-")[1] : "收盘";
  return `${action} ${value.target ?? "下一交易日（待核验）"} · 截至 ${value.asOf} ${time}`;
}

// Missing settings mean a legacy link. Incomplete settings require an explicit choice.
export function readStudyPrediction(params: URLSearchParams): StudyView["prediction"] {
  const fields = ["prediction", "target", "asOf", "cutoff", "window", "neighbors"];
  if (!fields.some(key => params.has(key))) return undefined;
  if (fields.some(key => params.getAll(key).length !== 1)) return "invalid";
  const value = {
    mode: params.get("prediction"), target: params.get("target") === "pending" ? null : params.get("target"),
    asOf: params.get("asOf"), cutoff: params.get("cutoff"),
    window: Number(params.get("window")), neighbors: Number(params.get("neighbors")),
  };
  return validPrediction(value) ? value : "invalid";
}

export function writeStudyPrediction(params: URLSearchParams, value: StudyView["prediction"]) {
  if (value === undefined) return;
  if (!value || value === "invalid" || !validPrediction(value)) {
    params.set("prediction", "invalid");
    return;
  }
  params.set("prediction", value.mode);
  params.set("target", value.target ?? "pending");
  params.set("asOf", value.asOf);
  params.set("cutoff", value.cutoff);
  params.set("window", String(value.window));
  params.set("neighbors", String(value.neighbors));
}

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
  if (view.tab === "models") writeStudyPrediction(url.searchParams, view.prediction);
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
