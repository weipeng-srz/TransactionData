import type { ScanProgress, ScanReporter, ScreenerFeed, ScreenerSampling } from "./screenerTypes.ts";

export class ScanPriceBasisError extends Error {}

export function sampleQuotes(
  symbols: string[],
  groups: { label: string; ranked: string[]; limit: number }[],
  cap: number,
  reason: (symbol: string) => string | null,
  requested?: string[],
) {
  const scanned = new Set(symbols);
  const selected = new Set<string>();
  const sampling: ScreenerSampling = {
    cap, requested, groups: [], excluded: [], shortHistory: [], failedHistory: [], basisExcluded: [], researchTimedOut: false,
  };
  const lanes = requested ? [{ label: "补充批次 · 重新核验", ranked: requested, limit: cap }] : groups;
  for (const { label, ranked, limit } of lanes) {
    const before = selected.size;
    for (const symbol of ranked.slice(0, limit)) {
      if (selected.size === cap) break;
      if (scanned.has(symbol) && (!requested || !reason(symbol))) selected.add(symbol);
    }
    sampling.groups.push({ label, count: selected.size - before });
  }
  // A limit-pool member can bypass the ordinary quality screen. Only classify
  // unselected quotes, so the groups plus exclusions always reconcile.
  const exclusions = new Map<string | null, string[]>();
  for (const symbol of scanned) {
    if (selected.has(symbol)) continue;
    const label = reason(symbol);
    const entries = exclusions.get(label) ?? [];
    entries.push(symbol);
    exclusions.set(label, entries);
  }
  sampling.excluded = Array.from(exclusions, ([label, symbols]) => ({
    label: label ?? (requested ? "不在本批名单" : "样本限额"), symbols, count: symbols.length, eligible: label == null,
  }));
  return { selected: Array.from(selected), sampling };
}

export function parseScanBatch(value: string | null, market: "CN" | "US") {
  if (value === null) return undefined;
  const symbols = value.split(",");
  const pattern = market === "CN" ? /^\d{6}$/ : /^[A-Z][A-Z0-9.-]{0,14}$/;
  if (symbols.length > (market === "CN" ? 36 : 32) || symbols.some((symbol) => !pattern.test(symbol))
    || new Set(symbols).size !== symbols.length) return null;
  return symbols;
}

export function recordScanFailures(
  sampling: ScreenerSampling,
  symbols: string[],
  results: Array<{ ok: true } | { ok: false; reason: unknown }>,
) {
  results.forEach((result, index) => {
    if (result.ok) return;
    if (result.reason instanceof ScanPriceBasisError) {
      sampling.basisExcluded.push(symbols[index]);
      return;
    }
    const short = result.reason instanceof Error && /日线(?:样本|数据)不足/.test(result.reason.message);
    (short ? sampling.shortHistory : sampling.failedHistory).push(symbols[index]);
  });
}

/** Count settled tasks, including failures, without changing request concurrency or cancellation. */
export function scanStage<T, R>(
  report: ScanReporter, stage: ScanProgress["stage"], items: T[], signal: AbortSignal, task: (item: T) => Promise<R>,
) {
  let completed = 0;
  report({ stage, completed, total: items.length });
  return async (item: T) => {
    try {
      return await task(item);
    } finally {
      if (!signal.aborted) report({ stage, completed: ++completed, total: items.length });
    }
  };
}

export type ScanMessage = { progress: ScanProgress } | { result: ScreenerFeed } | { error: string; code: string };

export async function readScanStream(response: Response, signal: AbortSignal, report: ScanReporter): Promise<ScreenerFeed> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("扫描响应为空");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const maxScanBytes = 12 * 1024 * 1024;
  let bytes = 0;
  let pending = "";
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) throw new Error("扫描中断，未收到完整结果");
      bytes += value.byteLength;
      if (bytes > maxScanBytes) throw new Error("扫描响应超过安全上限");
      pending += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        const event = JSON.parse(pending.slice(0, end)) as ScanMessage;
        pending = pending.slice(end + 1);
        if (!event || typeof event !== "object" || ["progress", "result", "error"].filter(key => key in event).length !== 1)
          throw new Error("扫描消息格式异常");
        if ("error" in event) throw Object.assign(new Error(typeof event.error === "string" ? event.error : "扫描失败"), { code: event.code });
        if ("result" in event) {
          if (event.result?.market !== "CN" && event.result?.market !== "US") throw new Error("扫描结果市场无法识别");
          return event.result;
        }
        const { stage, completed, total } = event.progress ?? {};
        if (!["准备报价", "行情分页", "基准与市场数据", "日 K 评分", "八维研究", "汇总候选"].includes(stage)
          || [completed, total].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
          || (completed !== undefined && total !== undefined && completed > total)) throw new Error("扫描阶段无法识别");
        report(event.progress);
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
