import { accountDataMaxBytes } from "./accountData.ts";
import { parseEarningsHistory, type EarningsDay, type EarningsHistory } from "./portfolioEarnings.ts";

// One account key and one revision protect the entire calendar. In v2 each
// position string is interned, then each ordered position list is interned.
// A one-position change costs only that position and a new list of indices.
type PackedDay = Omit<EarningsDay, "signature" | "closeTimes" | "dailyTimes" | "recheck"> & {
  signature: number;
  closeTimes?: number | string;
  dailyTimes?: number | string;
  recheck?: { observedAt: string; closeOffsets?: number | string; dailyOffsets?: number | string };
};
type PackedHistory = { version: 2; positions: string[]; signatures: number[][]; days: PackedDay[] };
class EarningsStorageError extends Error {}

/** Measure the actual UTF-8 account payload, including non-ASCII source names. */
export function earningsCapacityWarning(raw: string | null) {
  if (!raw) return;
  const used = Math.floor(100 * new TextEncoder().encode(raw).byteLength / accountDataMaxBytes);
  if (used >= 80) return `收益历史已使用单项 2 MiB 容量的 ${used}%，建议导出快照。达到上限后，新增记录可能无法保存。`;
}

export function earningsStorageWarning(error: unknown) {
  if (error instanceof EarningsStorageError) return error.message;
  return "收益历史暂未保存，请查看账户同步状态并重试。";
}

function invalid(): never {
  throw new EarningsStorageError("收益历史格式异常，已停止自动覆盖。请在账户页备份后核对记录。");
}

// Use a scalar for a shared timestamp, or an exact millisecond offset from
// the earliest non-zero timestamp. Empty fields retain missing evidence (0).
function packTimes(times?: number[]) {
  if (!times) return;
  if (times.every(time => time === times[0])) return times[0] ?? 0;
  const base = Math.min(...times.filter(Boolean));
  return [base.toString(36), ...times.map(time => time ? (time - base).toString(36) : "")].join(".");
}

function unpackTimes(times: number | string | undefined, count: number, observedAt: string) {
  if (times === undefined) return;
  if (!Number.isInteger(count) || count < 0 || count > 200) invalid();
  const latest = Date.parse(observedAt);
  const check = (time: number) => Number.isSafeInteger(time) && time >= 0 && time <= latest ? time : invalid();
  if (typeof times === "number") return Array<number>(count).fill(check(times));
  if (typeof times !== "string" || times.length > (count + 1) * 13) invalid();
  const [first, ...offsets] = times.split(".");
  const base = parseInt(first, 36);
  if (offsets.length !== count || base <= 0 || check(base).toString(36) !== first) invalid();
  return offsets.map(offset => {
    if (offset === "") return 0;
    const delta = parseInt(offset, 36);
    if (delta < 0 || delta.toString(36) !== offset) invalid();
    return check(base + delta);
  });
}

export function serializeEarningsHistory(history: EarningsHistory): string {
  // Keep small histories readable by older clients. Don't materialize a
  // multi-megabyte uncompressed snapshot on each update of a long calendar.
  const encoder = new TextEncoder();
  if (history.days.length <= 31) {
    const raw = JSON.stringify(history);
    if (encoder.encode(raw).byteLength <= 256 * 1024) return raw;
  }
  const positions = new Map<string, number>();
  const indices = new Map<string, number>();
  const signatures: number[][] = [];
  const days = history.days.map(({ signature, closeTimes, dailyTimes, recheck, ...day }) => {
    if (!indices.has(signature)) {
      indices.set(signature, signatures.length);
      signatures.push(signature.split("|").map(position => {
        if (!positions.has(position)) positions.set(position, positions.size);
        return positions.get(position)!;
      }));
    }
    // A later sweep often advances all receipts by the same interval. Preserve
    // exact per-symbol differences and leave the original v2 fields intact.
    const offsets = (values?: number[], original?: number[]) => packTimes(values?.map((value, i) => value - (original?.[i] ?? 0)));
    return { ...day, signature: indices.get(signature)!, closeTimes: packTimes(closeTimes), dailyTimes: packTimes(dailyTimes),
      recheck: recheck && { observedAt: recheck.observedAt, closeOffsets: offsets(recheck.closeTimes, closeTimes),
        dailyOffsets: offsets(recheck.dailyTimes, dailyTimes) } };
  });
  const packed: PackedHistory = { version: 2, positions: [...positions.keys()], signatures, days };
  const value = JSON.stringify(packed);
  if (encoder.encode(value).byteLength > accountDataMaxBytes) {
    throw new EarningsStorageError("收益历史压缩后仍超过单项 2 MiB 保存上限。本轮仅在页面显示，原记录已保留，请在账户页备份并核对容量。");
  }
  return value;
}

function unpackHistory(packed: PackedHistory): EarningsHistory {
  const { positions, signatures, days } = packed;
  if (!Array.isArray(positions) || !Array.isArray(signatures) || !Array.isArray(days)
    || days.length > 3_660 || signatures.length > days.length
    || !positions.every(position => typeof position === "string" && !position.includes("|"))) invalid();
  const resolved = signatures.map(indices => {
    if (!Array.isArray(indices) || !indices.length || indices.length > 200) invalid();
    let length = indices.length - 1;
    return indices.map(index => {
      if (!Number.isInteger(index) || index < 0 || index >= positions.length) invalid();
      length += positions[index].length;
      if (length > 24_000) invalid();
      return positions[index];
    }).join("|");
  });
  return { version: 1, days: days.map(({ signature, closeTimes, dailyTimes, recheck, ...day }) => {
    if (!Number.isInteger(signature) || signature < 0 || signature >= resolved.length) invalid();
    const quotes = unpackTimes(closeTimes, day.positions, day.observedAt);
    const daily = unpackTimes(dailyTimes, day.positions, day.observedAt);
    const restore = (offsets: number | string | undefined, original?: number[]) =>
      unpackTimes(offsets, day.positions, recheck!.observedAt)?.map((offset, i) => (original?.[i] ?? 0) + offset);
    return {
      ...day, signature: resolved[signature], closeTimes: quotes, dailyTimes: daily,
      recheck: recheck && { observedAt: recheck.observedAt,
        closeTimes: restore(recheck.closeOffsets, quotes), dailyTimes: restore(recheck.dailyOffsets, daily) },
    };
  }) };
}

// The display parser tolerates incomplete rows. The automatic writer must
// never migrate a subset of a damaged history over the only confirmed copy.
export function readEarningsHistory(raw: string | null): EarningsHistory {
  if (raw === null) return parseEarningsHistory(null);
  try {
    const saved = JSON.parse(raw);
    const value: EarningsHistory = saved.version === 2 ? unpackHistory(saved) : saved;
    if (value.version !== 1 || !Array.isArray(value.days)) invalid();
    const history = parseEarningsHistory(value);
    if (history.days.length !== value.days.length) invalid();
    const byDay = new Map(history.days.map(day => [day.currency + day.date, day]));
    for (const day of value.days) {
      const parsed = byDay.get(day.currency + day.date);
      if (!parsed || (day.closeTimes !== undefined && !parsed.closeTimes)
        || (day.dailyTimes !== undefined && !parsed.dailyTimes)
        || (day.disputedClocks !== undefined && !parsed.disputedClocks)
        || (day.corrections?.length ?? 0) !== (parsed.corrections?.length ?? 0)) invalid();
    }
    return history;
  } catch { return invalid(); }
}
