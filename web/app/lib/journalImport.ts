import { mergeJournal, type JournalBatch, type JournalBatchItem, type JournalState, type ReviewEntry } from "./tradingJournal.ts";
import { accountDataMaxBytes } from "./accountData.ts";
import { sha256Hex } from "./backupFiles.ts";

function tradeKey(entry: ReviewEntry) {
  if (entry.kind !== "trade" || entry.status !== "complete" || !entry.code.trim() ||
    entry.quantity === null || entry.entryPrice === null || !entry.entryDate) return null;
  return JSON.stringify([
    entry.market, entry.code.trim().toUpperCase(), entry.tradeMode ?? "ordinary", entry.direction,
    entry.date, entry.entryDate, entry.exitDate, entry.quantity, entry.entryPrice, entry.exitPrice, entry.fees,
  ]);
}

/** ID equality always wins. Only distinct completed executions need a second decision. */
export function planJournalImport(base: JournalState, incoming: JournalState, keep: ReadonlySet<string> = new Set()) {
  const ids = new Set(base.entries.map(item => item.id));
  const trades = new Map<string, ReviewEntry>();
  const skipped = new Set<string>();
  const suspects: { entry: ReviewEntry; match: ReviewEntry; inFile: boolean }[] = [];
  for (const item of base.entries) {
    const key = tradeKey(item);
    if (key) trades.set(key, item);
  }
  const entries = incoming.entries.filter(entry => {
    if (ids.has(entry.id)) return true;
    const key = tradeKey(entry);
    if (!key) return true;
    const match = trades.get(key);
    if (!match) {
      trades.set(key, entry);
      return true;
    }
    suspects.push({ entry, match, inFile: !ids.has(match.id) });
    if (keep.has(entry.id)) return true;
    skipped.add(entry.id);
    return false;
  });
  // A skipped source must not silently leave a newly imported rule or strategy dangling.
  const localRules = new Set(base.rules.map(item => item.id));
  const skippedRules = new Set(incoming.rules.filter(item => !localRules.has(item.id) && skipped.has(item.sourceEntryId)).map(item => item.id));
  const rules = incoming.rules.filter(item => !skippedRules.has(item.id));
  const localStrategies = new Set(base.strategies.map(item => item.id));
  const strategies = incoming.strategies.filter(item => localStrategies.has(item.id) || !item.ruleIds.some(id => skippedRules.has(id)));
  const dependentSkips = skippedRules.size + incoming.strategies.length - strategies.length;
  const merged = mergeJournal(base, { version: 1, entries, rules, strategies });
  const duplicates = entries.length + rules.length + strategies.length
    - merged.addedEntries - merged.addedRules - merged.addedStrategies - merged.conflicts.length;
  return { ...merged, suspects, duplicates, dependentSkips, skippedCount: skipped.size };
}

export function entryIdentity(entry: ReviewEntry) {
  const symbol = entry.code ? `${entry.market === "US" ? "美股" : "A 股"} ${entry.code}` : "市场观察";
  const size = entry.kind === "trade" ? ` · ${entry.quantity == null ? "股数未填" : entry.quantity + " 股"}` : "";
  const dates = entry.entryDate || entry.exitDate ? ` · 开仓 ${entry.entryDate || "—"} · 平仓 ${entry.exitDate || "—"}` : "";
  return `${symbol} · 操作日 ${entry.date || "未填"}${size}${dates}`;
}

const sections = ["entries", "rules", "strategies"] as const;
type ImportedItem = JournalState[typeof sections[number]][number];
const itemKey = ({ section, id }: Pick<JournalBatchItem, "section" | "id">) => `${section}:${id}`;

function describe(item: ImportedItem) {
  if ("code" in item) return `复盘 · ${item.title || "未命名"} · ${entryIdentity(item)}`;
  return "title" in item ? `规则 · ${item.title}` : `策略 · ${item.name}`;
}

/** Capture only the additions. Never import a file's authority to undo prior writes. */
export async function recordJournalImport(base: JournalState, state: JournalState, name: string): Promise<JournalState> {
  const items = await Promise.all(sections.flatMap(section =>
    state[section].slice(base[section].length).map(async item => ({
      section, id: item.id, label: describe(item), digest: await sha256Hex(JSON.stringify(item)),
    }))));
  if (!items.length) throw new Error("本次没有可新增的内容。");
  const batch: JournalBatch = {
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    name, items, importedAt: new Date().toISOString(),
  };
  const next = { ...state, importBatches: [batch, ...base.importBatches ?? []] };
  if (new TextEncoder().encode(JSON.stringify(next)).length > accountDataMaxBytes) {
    throw new Error("含批次明细的复盘超过账户 2 MiB 保存上限，未提交。请减少导入记录后重试。");
  }
  return next;
}

/** Latest import of an ID owns it, even if an older import had identical content. */
export function latestImports(state: JournalState) {
  const owners = new Map<string, JournalBatch>();
  for (const batch of [...state.importBatches ?? []].sort((a, b) => b.importedAt.localeCompare(a.importedAt))) {
    for (const item of batch.items) if (!owners.has(itemKey(item))) owners.set(itemKey(item), batch);
  }
  return owners;
}

export async function previewWithdrawal(base: JournalState, id: string) {
  const batch = base.importBatches?.find(item => item.id === id);
  if (!batch || batch.withdrawal) throw new Error("批次已撤回或不存在。");
  const owners = latestImports(base);
  const current = new Map<string, ImportedItem>();
  for (const section of sections) for (const item of base[section]) current.set(itemKey({ section, id: item.id }), item);
  const rows = await Promise.all(batch.items.map(async item => {
    const key = itemKey(item);
    const record = current.get(key);
    const reason = owners.get(key)?.id !== id ? "此 ID 后来已重新导入" : !record ? "已删除" : "";
    const edited = !reason && record && (!item.digest || item.digest !== await sha256Hex(JSON.stringify(record)));
    return { key, label: item.label, current: record && describe(record), reason, edited: Boolean(edited) };
  }));
  return { base, batch, rows };
}

export type Withdrawal = Awaited<ReturnType<typeof previewWithdrawal>>;

/** Keep references from retained entries, rules and strategies intact, including indirect links. */
export function planWithdrawal(preview: Withdrawal, confirmed: ReadonlySet<string>) {
  const { rows, base } = preview;
  const remove = new Set(rows.filter(row => !row.reason && (!row.edited || confirmed.has(row.key))).map(row => row.key));
  const links = new Map<string, string[]>();
  for (const entry of base.entries) {
    const targets = entry.ruleChecks.map(check => "rules:" + check.ruleId);
    if (entry.strategyId) targets.push("strategies:" + entry.strategyId);
    links.set("entries:" + entry.id, targets);
  }
  for (const rule of base.rules) {
    if (rule.sourceEntryId) links.set("rules:" + rule.id, ["entries:" + rule.sourceEntryId]);
  }
  for (const strategy of base.strategies) links.set("strategies:" + strategy.id, strategy.ruleIds.map(id => "rules:" + id));
  const retained = [...links.keys()].filter(key => !remove.has(key));
  for (const source of retained) {
    for (const target of links.get(source) ?? []) if (remove.delete(target)) retained.push(target);
  }
  return remove;
}

export function withdrawJournalImport(latest: JournalState, preview: Withdrawal, confirmed: ReadonlySet<string>) {
  const { base, batch, rows } = preview;
  if (JSON.stringify(base) !== JSON.stringify(latest)) throw new Error("复盘数据已更新，请重新预览撤回。");
  const remove = planWithdrawal(preview, confirmed);
  if (!remove.size) throw new Error("没有可撤回的项目。");
  const withdrawal = { at: new Date().toISOString(), removed: rows.flatMap((row, i) => remove.has(row.key) ? [i] : []) };
  return {
    ...latest,
    entries: latest.entries.filter(item => !remove.has("entries:" + item.id)),
    rules: latest.rules.filter(item => !remove.has("rules:" + item.id)),
    strategies: latest.strategies.filter(item => !remove.has("strategies:" + item.id)),
    importBatches: latest.importBatches?.map(item => item.id === batch.id ? { ...item, withdrawal } : item),
  };
}
