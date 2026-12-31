import type { AccountComparison } from "./accountStorage.ts";
import { emptyJournal, JOURNAL_STORAGE_KEY, parseJournal, type JournalState } from "./tradingJournal.ts";

const categories: Record<string, string> = {
  "ticklens.price-monitors.v1": "持仓与自选监控", "ticklens.watchlist.v1": "自选股", "ticklens.holdings.v1": "持仓",
  "ticklens.fx-preference.v1": "汇率偏好", "ticklens.portfolio-earnings.v1": "组合收益",
  "ticklens.recent-stocks.v1": "最近浏览", "ticklens.saved-workspace.v1": "研究视图",
  "ticklens.annotations.v1": "个股标注", "ticklens.view-mode.v1": "工作台视图",
  "ticklens.benchmark-code.v1": "对照基准", "ticklens.screener-research-pool.v1": "选股研究池",
  "ticklens.screener-mode.v1": "选股模式", "ticklens.screener-professional-preset.v1.named.CN": "A 股选股预设",
  "ticklens.screener-professional-preset.v1.named.US": "美股选股预设",
  "ticklens.screener-followup.v1.CN": "A 股候选跟踪", "ticklens.screener-followup.v1.US": "美股候选跟踪",
  [JOURNAL_STORAGE_KEY]: "复盘、规则与策略", "trendsight.review-draft.v1": "复盘编辑草稿",
  "ticklens.risk-profile.v1": "风险偏好", "ticklens.appearance.v1": "外观",
};

export function accountCategory(key: string) {
  return categories[key] ?? key.replace("ticklens.investment-memo.v1:", "投资备忘录 · ");
}

type Difference = { label: string; local: unknown; server: unknown };
const sections = { entries: "复盘", rules: "规则", strategies: "策略", importBatches: "导入批次" };
const parse = (value: string | null | undefined) => value == null ? emptyJournal() : parseJournal(value);
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Only combine independent edits. Server-side deletion/edit versus local change needs manual review. */
export function compareJournal(comparison: AccountComparison) {
  if (comparison.key !== JOURNAL_STORAGE_KEY) throw new Error("请选择复盘数据");
  const local = parse(comparison.local.value);
  const server = parse(comparison.server?.value);
  const base = parse(comparison.base?.value);
  const combined = emptyJournal();
  const changes: Difference[] = [];
  let overlaps = 0;
  for (const section of Object.keys(sections) as (keyof typeof sections)[]) {
    type Item = NonNullable<JournalState[typeof section]>[number];
    const index = (rows: Item[]) => new Map(rows.map((item) => [item.id, item]));
    const left = index(local[section] ?? []);
    const right = index(server[section] ?? []);
    const previous = index(base[section] ?? []);
    if (section === "importBatches" && (left.size || right.size)) combined.importBatches = [];
    for (const id of new Set([...right.keys(), ...left.keys()])) {
      const ours = left.get(id);
      const theirs = right.get(id);
      const before = previous.get(id);
      const item = ours ?? theirs!;
      if (!equal(ours, theirs)) {
        changes.push({ label: `${sections[section]} · ${("name" in item && !("title" in item) ? item.name : item.title) || item.id}`, local: ours, server: theirs });
        if (!equal(ours, before) && !equal(theirs, before)) overlaps += 1;
      }
      const selected = equal(ours, before) ? theirs : ours;
      if (selected) (combined[section] as Item[]).push(selected);
    }
  }
  // One window may delete the source while the other adds a rule. Preserve
  // historical imports that already lacked a source, but never create a new gap.
  if (!overlaps && combined.rules.length) {
    const retained = new Set(combined.entries.map((entry) => entry.id));
    const original = new Set(base.entries.map((entry) => entry.id));
    const sources = new Map(base.rules.map((rule) => [rule.id, rule.sourceEntryId]));
    for (const { id, sourceEntryId } of combined.rules) {
      if (sourceEntryId && !retained.has(sourceEntryId) &&
        (original.has(sourceEntryId) || sources.get(id) !== sourceEntryId)) overlaps += 1;
    }
  }
  return { changes, overlaps, combined: overlaps ? null : JSON.stringify(parseJournal(combined)) };
}

function decoded(raw: string | null | undefined): unknown {
  if (raw == null) return undefined;
  try { return JSON.parse(raw); } catch { return raw; }
}

export function compareAccountData(comparison: AccountComparison) {
  if (comparison.key === JOURNAL_STORAGE_KEY) {
    try { return compareJournal(comparison); } catch { /* Keep malformed originals exportable. */ }
  }
  const local = decoded(comparison.local.value);
  const server = decoded(comparison.server?.value);
  // A 409 signals a stale revision even if both windows chose the same value.
  const changes = sameContent(local, server) ? [] : [{ label: accountCategory(comparison.key), local, server }];
  return { changes, overlaps: 0, combined: null };
}

const fields: Record<string, string> = {
  market: "市场", code: "代码", name: "名称", date: "操作日", title: "标题", quantity: "数量",
  fees: "费用", operationPrice: "操作时价格", entryPrice: "入场价", exitPrice: "出场价",
  operation: "操作类型", status: "状态", kind: "复盘类型", direction: "方向", lesson: "核心经验",
  thesis: "判断依据", nextAction: "下一步", marketContext: "市场背景", setup: "交易策略",
  reviewDate: "计划复核日", followUps: "复核历史", tags: "标签", mistakes: "偏差",
  ruleChecks: "规则检查", action: "执行动作", condition: "适用条件", invalidation: "失效条件",
  updatedAt: "更新时间", createdAt: "创建时间", version: "版本", description: "说明",
};

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Only for preview. Object property order is immaterial, but the order of
// watchlists and other arrays is part of the user's data.
function sameContent(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((value, index) => sameContent(value, right[index]));
  }
  if (!record(left) || !record(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameContent(left[key], right[key]));
}

export function differingFields(local: unknown, server: unknown) {
  if (!record(local) || !record(server)) return sameContent(local, server) ? [] : [{ name: "内容", local, server }];
  const keys = new Set([...Object.keys(local), ...Object.keys(server)]);
  return [...keys].filter((key) => !sameContent(local[key], server[key])).map((key) => ({
    name: Object.hasOwn(fields, key) ? fields[key] : key, local: local[key], server: server[key],
  }));
}
