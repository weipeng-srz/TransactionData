import type { Timeframe } from "./market.ts";

/** A trading date alone does not establish the source's session or venue coverage. */
export function volumeAuditFields(
  code: string, period: Timeframe, provider?: string, quoteSource?: string, demo = false,
): [string, string, string, string, string] {
  const live = quoteSource !== undefined;
  const source = demo ? "演示数据" : live ? quoteSource.trim() || "实时快照" : provider?.trim() || "来源未知";
  const scope = demo ? "模拟时段" : live ? "报价累计 · 时段范围未知"
    : period === "1d" ? "日 K 汇总 · 时段范围未知" : "分段汇总 · 时段范围未知";
  return [code, source, "股", scope, demo ? "不适用" : "未知"];
}

// Accept grouped share counts pasted from a quote table without silently
// converting malformed groupings, exponential notation, lots or fractions.
export function compareShareVolume(volume: number, reference: string) {
  if (!Number.isSafeInteger(volume) || volume < 0) return null;
  const value = reference.trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)) return null;
  const shares = Number(value.replaceAll(",", ""));
  return Number.isSafeInteger(shares) ? { shares, difference: volume - shares } : null;
}
