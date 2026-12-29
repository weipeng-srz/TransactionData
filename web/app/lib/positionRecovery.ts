import { accountDataMaxBytes, type AccountDataEntry } from "./accountData.ts";
import {
  accountStorage, flushAccountStorageKey, getAccountStorageStatus, getConfirmedAccountEntry,
  refreshAccountStorageKey, type createAccountStorageClient,
} from "./accountStorage.ts";
import { holdingsStorageKey, maxHoldings, portfolioIdentity, readPositionBook, type StockHolding } from "./holdings.ts";
import { monitorKey, readMonitors } from "./priceMonitor.ts";
import { currencyOf, stockStorageKey } from "./security.ts";

type Line = {
  number: number; raw: string; key?: string; holding?: StockHolding; closed: boolean;
  issue: string; duplicate: boolean;
};

function describeRow(value: unknown, index: number, storedKey?: string): Line {
  const raw = JSON.stringify(value);
  const line: Line = { number: index + 1, raw, closed: false, issue: "", duplicate: false };
  try {
    const book = readPositionBook("[" + raw + "]");
    const holding = book.active[0] ?? [...book.closed.values()][0].position;
    line.holding = holding;
    line.closed = !!book.closed.size;
    line.key = stockStorageKey(holding);
    if (storedKey !== undefined) {
      try { readPositionBook(JSON.stringify({ [storedKey]: value })); }
      catch { line.issue = `存储键 ${storedKey} 与证券 ${line.key} 不符，保留此行将按证券代码重建键`; }
    }
  } catch {
    const row = value as { position?: StockHolding } & StockHolding;
    line.closed = !!row && typeof row === "object" && Object.hasOwn(row, "closedAt");
    const candidate = line.closed ? row.position : row;
    const identity = candidate && typeof candidate === "object" && portfolioIdentity(candidate);
    if (identity) line.key = stockStorageKey(identity);
    line.issue = line.closed
      ? "归档记录无效，请核对原持仓、清仓时间和字段"
      : "余额记录无效，请核对代码、市场、币种、股数、成本、更新时间及流水";
  }
  return line;
}

function describeBook(raw: string) {
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object") throw new Error("账本必须为数组或证券键对象");
  const lines = Object.entries(value).map(([key, row], index) =>
    describeRow(row, index, Array.isArray(value) ? undefined : key));
  const counts = new Map<string, number>();
  for (const { key } of lines) if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  const overflow = new Set(lines.filter(line => line.holding && !line.closed).map(line => line.key)).size > maxHoldings;
  for (const line of lines) {
    if (line.key && counts.get(line.key)! > 1) {
      line.duplicate = true;
      line.issue = [line.issue, "同一证券多条记录，请逐项核对并保留一条"].filter(Boolean).join("。");
    } else if (overflow && line.holding && !line.closed) {
      line.issue = `活跃持仓超过 ${maxHoldings} 只，请核对实际清仓记录`;
    }
  }
  return lines;
}

// The original totals count readable rows, including duplicates. Never treat
// this diagnostic sum as a verified balance, or value an archived position.
function summarize(lines: Line[], rules: string | null) {
  const cost = { CNY: 0, USD: 0 };
  const owned = new Set<string>();
  let active = 0, closed = 0, unreadable = 0;
  for (const { holding, key, closed: archived } of lines) {
    if (!holding || !key) { unreadable++; continue; }
    if (archived) { closed++; continue; }
    active++;
    cost[currencyOf(holding)] += holding.shares * holding.cost;
    owned.add(key);
  }
  const monitors = readMonitors(rules);
  const ids = monitors && Object.keys(monitors).filter(id => id.startsWith("position:"));
  const matched = ids && ids.filter(id => owned.has(id.slice("position:".length)));
  return { cost, active, closed, unreadable, owned: owned.size, rules: ids?.length, matched: matched?.length };
}

export function diagnosePositionBook(raw: string, rules: string | null) {
  try { readPositionBook(raw); return null; } catch { /* Do not offer repair on a healthy book. */ }
  try {
    const lines = describeBook(raw);
    return { lines, before: summarize(lines, rules) };
  } catch {
    // A corrupt JSON document cannot establish row boundaries. Never salvage
    // fragments, manufacture a balance or silently turn this into an empty book.
    return { lines: null, before: null };
  }
}

export type PositionDiagnosis = NonNullable<ReturnType<typeof diagnosePositionBook>>;
export type PositionEdits = Record<number, string | null>;
type Review = { number: number; before?: string; after: string | null };

function trades(row: { position?: StockHolding; trades?: StockHolding["trades"] } | null) {
  return JSON.stringify(row?.position?.trades ?? row?.trades);
}

export function previewPositionRecovery(source: PositionDiagnosis, edits: PositionEdits, rules: string | null) {
  const review: Review[] = [];
  let value: string;
  if (!source.lines) {
    value = edits[0] ?? "";
    readPositionBook(value);
    for (const line of describeBook(value)) review.push({ number: line.number, after: line.raw });
  } else {
    const kept: string[] = [];
    const omitted: Line[] = [];
    for (const line of source.lines) {
      const edit = edits[line.number];
      const after = edit === undefined ? line.raw : edit;
      if (!line.issue && after !== line.raw) throw new Error("正常记录不能通过修复面板修改");
      if (line.issue) review.push({ number: line.number, before: line.raw, after });
      if (after === null) {
        if (!line.duplicate) throw new Error("仅可排除已确认的重复记录");
        omitted.push(line);
        continue;
      }
      if (after !== line.raw) {
        if (line.duplicate && line.holding) throw new Error("有效的重复记录只能选择保留或排除");
        let corrected;
        try { corrected = JSON.parse(after); readPositionBook(JSON.stringify([corrected])); }
        catch { throw new Error(`第 ${line.number} 行仍无法读取，请核对修正内容`); }
        const original = JSON.parse(line.raw);
        if (trades(original) !== trades(corrected)) throw new Error("修复不能新增、修改或删除成交流水");
        if (line.holding && JSON.stringify(corrected.position) !== line.raw) throw new Error("余额有效时只能按原值归档");
      }
      kept.push(after);
    }
    value = "[" + kept.join(",") + "]";
    const book = readPositionBook(value);
    const positions = new Map([...book.active, ...[...book.closed.values()].map(row => row.position)]
      .map(row => [stockStorageKey(row), row]));
    for (const line of omitted) {
      const retained = positions.get(line.key!);
      if (!retained) throw new Error(`${line.key} 必须保留一条记录`);
      const history = trades(JSON.parse(line.raw));
      if (history !== undefined && history !== trades(retained)) throw new Error("排除这条记录会丢失不同的成交流水");
    }
  }
  if (new TextEncoder().encode(value).byteLength > accountDataMaxBytes) throw new Error("修复结果超过账户数据上限");
  const lines = describeBook(value);
  if (!lines.length || !review.length) throw new Error("不能用空账本恢复");
  return { value, review, after: summarize(lines, rules) };
}

export type PositionPreview = ReturnType<typeof previewPositionRecovery>;

type RecoveryClient = Pick<ReturnType<typeof createAccountStorageClient>,
  "getStatus" | "refreshKey" | "getConfirmedEntry" | "storage" | "flushKey">;
const client: RecoveryClient = {
  getStatus: getAccountStorageStatus, refreshKey: refreshAccountStorageKey, getConfirmedEntry: getConfirmedAccountEntry,
  storage: accountStorage, flushKey: flushAccountStorageKey,
};

export async function savePositionRecovery(userId: string, base: AccountDataEntry, rules: AccountDataEntry | null,
  preview: PositionPreview, confirmed: ReadonlySet<number>, store = client) {
  if (!preview.review.length || preview.review.some(row => !confirmed.has(row.number))) throw new Error("请先逐项确认");
  if (base.value === preview.value) throw new Error("修复结果与已保存版本相同，无需重复提交");
  const book = readPositionBook(preview.value);
  if (!book.active.length && !book.closed.size) throw new Error("不能用空账本恢复");
  const current = () => store.getStatus().userId === userId && !store.getStatus().pending
    && store.getConfirmedEntry(holdingsStorageKey) === base && store.getConfirmedEntry(monitorKey) === rules;
  // Check object identity as well as revision. A rehydrate of the same owner
  // also invalidates a review. The server CAS covers changes after the read.
  if (!current() || !(await store.refreshKey(holdingsStorageKey)) || !current()
    || !(await store.refreshKey(monitorKey)) || !current()) throw new Error("账户、版本或盯盘规则已变化，请重新核对");
  store.storage.setItem(holdingsStorageKey, preview.value);
  await store.flushKey(holdingsStorageKey);
  const receipt = store.getConfirmedEntry(holdingsStorageKey);
  if (store.getStatus().userId !== userId || receipt?.revision !== base.revision + 1 || receipt.value !== preview.value) {
    throw new Error("无法确认本次修复，请重新核对服务器");
  }
  return receipt;
}
