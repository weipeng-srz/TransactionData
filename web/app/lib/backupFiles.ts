import type { JournalState } from "./tradingJournal.ts";

export async function sha256Hex(value: string) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function backupFilename(scope: string, at = new Date()) {
  // ISO calendar in UTC+8, safe on platforms which disallow ':' in file names.
  const stamp = new Date(at.getTime() + 8 * 3600_000).toISOString().slice(0, 23).replace("T", "_").replaceAll(":", "-");
  const label = scope.replace(/[\\/:*?"<>|]/g, "-").slice(0, 48);
  return `TrendSight-${label}-${stamp}-UTC+08.json`;
}

export function journalCounts(state: JournalState) {
  return `${state.entries.length} 篇复盘、${state.rules.length} 条规则、${state.strategies.length} 个策略`;
}

export function categoryCount(key: string, raw: string) {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return 1; }
  if (Array.isArray(value)) return value.length;
  if (key === "ticklens.holdings.v1" && value && typeof value === "object") return Object.keys(value).length;
  return 1;
}

/** Per-file binding. It discloses neither the account ID nor a stable cross-file identifier. */
export function journalSourceId(userId: string, exportedAt: string) {
  return sha256Hex(JSON.stringify(["TrendSight/journal/1", exportedAt, userId]));
}

export async function journalBackup(state: JournalState, userId: string, at = new Date()) {
  const exportedAt = at.toISOString();
  const sourceId = await journalSourceId(userId, exportedAt);
  const metadata = {
    sourceId, exportedAt, recordCount: state.entries.length, ruleCount: state.rules.length, strategyCount: state.strategies.length,
  };
  // No prior file names or batch authorization in a portable single-category export.
  const { version, entries, rules, strategies } = state;
  return { version, entries, rules, strategies, metadata };
}
