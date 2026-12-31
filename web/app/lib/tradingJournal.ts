/** Versioned, local-first journal. Invalid backups fail as a whole; history is never truncated. */
import { cnStockCodePattern, usStockSymbolPattern } from "./security.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { accountDataMaxBytes, isAccountDataKey } from "./accountData.ts";
import { maxReviewCitations, reviewCitationId, validReviewCitation, type ReviewCitation } from "./reviewCitation.ts";

export const JOURNAL_STORAGE_KEY = "trendsight.trading-journal.v1";
const MAX_ENTRIES = 10_000;
const MAX_RULES = 1_000;
const MAX_STRATEGIES = 1_000;
const MAX_BACKUP_LENGTH = 20 * 1024 * 1024;
const MAX_TEXT_LENGTH = 20_000;
const MAX_NUMBER = 1_000_000_000_000;
const chinaDateFormatter = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });

function todayInChina(): string {
  return chinaDateFormatter.format(new Date());
}

export type JournalMarket = "CN" | "US";
export type ReviewOperation = "buy" | "sell" | "add" | "reduce" | "observe";
export type RuleCheck = {
  ruleId: string;
  ruleVersion: number;
  title: string;
  condition: string;
  action: string;
  invalidation: string;
  result: "pending" | "followed" | "broken" | "na";
  note: string;
};

export type ReviewDecision = {
  verdict: "confirmed" | "refuted" | "undetermined";
  citations: ReviewCitation[];
};

export type FollowUp = {
  plannedDate: string;
  reviewedDate: string;
  action: "done" | "postpone" | "observe";
  result: string;
  nextDate: string;
  assessment?: ReviewDecision & { thesis: string; nextAction: string; reviewedAt: string };
};

export type ReviewEntry = {
  id: string;
  date: string;
  title: string;
  /** Generated fill titles follow the instrument until the author edits them. */
  autoTitle?: boolean;
  /** Only an unsubmitted editor snapshot may contain an unresolved instrument change. */
  priorSecurity?: string;
  tradeMode?: "ordinary" | "adjustment" | "simulation";
  adjustmentReason?: string;
  dateBasis?: "decision" | "confirmed";
  status: "draft" | "complete";
  market: JournalMarket;
  code: string;
  name: string;
  kind: "trade" | "observation";
  operation: ReviewOperation;
  operationPrice: number | null;
  /** Present only when the author chose a qualitative review. Drafts may still lack a reason. */
  qualitativeReason?: string;
  quoteTime?: string;
  /** When the user adopted the automatic quote, independent of later edits. */
  quoteRecordedAt?: string;
  marketContext: string;
  setup: string;
  strategyId: string;
  thesis: string;
  plannedEntry: number | null;
  stopLoss: number | null;
  targetPrice: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  quantity: number | null;
  fees: number | null;
  entryDate: string;
  exitDate: string;
  direction: "long" | "short";
  emotion: string;
  tags: string[];
  mistakes: string[];
  wentWell: string;
  lesson: string;
  nextAction: string;
  reviewDate: string;
  followUps?: FollowUp[];
  ruleChecks: RuleCheck[];
  createdAt: string;
  updatedAt: string;
};

export type TradingRule = {
  id: string;
  title: string;
  condition: string;
  action: string;
  invalidation: string;
  category: "entry" | "exit" | "risk" | "discipline";
  status: "testing" | "active" | "retired";
  version: number;
  sourceEntryId: string;
  createdAt: string;
  updatedAt: string;
};

export type TradingStrategy = {
  id: string;
  name: string;
  description: string;
  status: "active" | "archived";
  ruleIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type JournalBatchItem = {
  section: "entries" | "rules" | "strategies";
  id: string;
  label: string;
  digest: string | null;
};
export type JournalBatch = {
  id: string;
  name: string;
  importedAt: string;
  items: JournalBatchItem[];
  withdrawal?: { at: string; removed: number[] };
};
export type JournalState = {
  version: 1; entries: ReviewEntry[]; rules: TradingRule[]; strategies: TradingStrategy[];
  importBatches?: JournalBatch[];
};
export type JournalStorage = Pick<Storage, "getItem" | "setItem">;
export type TradeMetrics = {
  netPnl: number | null;
  returnPct: number | null;
  rMultiple: number | null;
  plannedRR: number | null;
};
export type JournalStats = {
  total: number;
  drafts: number;
  completed: number;
  closedTrades: number;
  wins: number;
  winRate: number | null;
  netPnl: number | null;
  executionRate: number | null;
  followedChecks: number;
  brokenChecks: number;
};

function newId(prefix: string): string {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`}`;
}

function today(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function emptyJournal(): JournalState {
  return { version: 1, entries: [], rules: [], strategies: [] };
}

export function createReviewEntry(
  date = today(),
  stock?: { code: string; name: string; market?: JournalMarket },
): ReviewEntry {
  const now = new Date().toISOString();
  return {
    id: newId("review"), date, title: "", status: "draft", market: stock?.market ?? "CN",
    code: stock?.code ?? "", name: stock?.name ?? "", kind: "trade", operation: "observe", operationPrice: null,
    marketContext: "", setup: "", strategyId: "", thesis: "",
    plannedEntry: null, stopLoss: null, targetPrice: null, entryPrice: null, exitPrice: null,
    quantity: null, fees: null, entryDate: "", exitDate: "", direction: "long", emotion: "",
    tags: [], mistakes: [], wentWell: "", lesson: "", nextAction: "", reviewDate: "", ruleChecks: [],
    createdAt: now, updatedAt: now,
  };
}

export function createTradingRule(entry?: ReviewEntry): TradingRule {
  const now = new Date().toISOString();
  return {
    id: newId("rule"), title: "", condition: entry?.setup ?? "", action: entry?.nextAction ?? "",
    invalidation: "", category: "discipline", status: "testing", version: 1,
    sourceEntryId: entry?.id ?? "", createdAt: now, updatedAt: now,
  };
}

export function createTradingStrategy(): TradingStrategy {
  const now = new Date().toISOString();
  return { id: newId("strategy"), name: "", description: "", status: "active", ruleIds: [], createdAt: now, updatedAt: now };
}

/** Capture all wording now: subsequent rule edits must not rewrite past checks. */
export function snapshotTradingRule(rule: TradingRule): RuleCheck {
  return {
    ruleId: rule.id, ruleVersion: rule.version, title: rule.title, condition: rule.condition,
    action: rule.action, invalidation: rule.invalidation, result: "pending", note: "",
  };
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function positive(value: number | null): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_NUMBER;
}

const numericFields = {
  operationPrice: "操作时价格",
  plannedEntry: "计划入场价", stopLoss: "止损价", targetPrice: "目标价", entryPrice: "实际入场价",
  exitPrice: "实际出场价", quantity: "数量", fees: "总费用",
} as const;

export function canUseQualitativeReview(entry: ReviewEntry): boolean {
  return entry.kind === "observation" && entry.operation === "observe" && Boolean(entry.code.trim())
    && entry.operationPrice === null && !entry.quoteTime && !entry.quoteRecordedAt
    && entry.entryPrice === null && entry.exitPrice === null && entry.quantity === null && entry.fees === null
    && !entry.entryDate && !entry.exitDate;
}

const operationNames = { buy: "买入", sell: "卖出", add: "加仓", reduce: "减仓", observe: "观察" };

/** Pure checks shared by completion, old account data, backup previews and insight drill-down. */
export function reviewTradeIssues(entry: ReviewEntry) {
  const issues: { field: string; message: string; canConfirm?: boolean }[] = [];
  if (entry.kind !== "trade") return issues;
  if (entry.tradeMode === "simulation") return issues;
  if (entry.tradeMode === "adjustment") {
    if (!entry.adjustmentReason?.trim()) issues.push({ field: "adjustmentReason", message: "请说明特殊调整的原因和依据" });
  } else if (entry.market === "CN" && positive(entry.quantity) && !Number.isInteger(entry.quantity)) {
    issues.push({ field: "quantity", message: "普通 A 股成交数量须为整数股。特殊调整请另选类型并说明原因，美股可填碎股" });
  }
  const usToday = entry.market === "US" ? exchangeClock("US").date : undefined;
  for (const [field, label] of [["date", "操作"], ["entryDate", "开仓"], ["exitDate", "平仓"]] as const) {
    const date = entry[field];
    if (!date || !validDate(date)) continue;
    if (usToday && date > usToday) issues.push({ field, message: `${label}日期不能晚于美东今日 ${usToday}` });
    if (field === "date" && entry.dateBasis === "decision") continue;
    const close = equitySessionClose(entry.market, date);
    if (!close) issues.push({ field, message: `${label}日 ${date} ${close === null ? "休市" : "超出交易日历覆盖范围"}，请核对` });
  }
  if (!validDate(entry.date)) return issues;
  const action = operationNames[entry.operation];
  const opening = (entry.operation === "buy" && entry.direction === "long") || (entry.operation === "sell" && entry.direction === "short");
  const closing = (entry.operation === "sell" && entry.direction === "long") || (entry.operation === "buy" && entry.direction === "short");
  const target = opening ? entry.entryDate : closing ? entry.exitDate : "";
  const beforeOpen = validDate(entry.entryDate) && entry.date < entry.entryDate;
  if (validDate(entry.exitDate) && entry.date > entry.exitDate) {
    issues.push({ field: "date", message: `${action}日 ${entry.date} 晚于平仓日 ${entry.exitDate}，请核对操作顺序` });
  } else if ((beforeOpen || (target && validDate(target) && entry.date !== target)) && !entry.dateBasis) {
    const reference = beforeOpen ? entry.entryDate : target;
    const days = Math.abs(Date.parse(entry.date) - Date.parse(reference)) / 86_400_000;
    issues.push({ field: "date", canConfirm: true, message: `${action}日${entry.date < reference ? "早于" : "晚于"}${beforeOpen || opening ? "开仓" : "平仓"}日 ${days} 天，请核对日期口径` });
  }
  return issues;
}

export function reviewComplete(entry: ReviewEntry) {
  return entry.status === "complete" && !reviewTradeIssues(entry).length;
}

export function reviewInPerformance(entry: ReviewEntry) {
  return entry.kind !== "trade" || !entry.tradeMode || entry.tradeMode === "ordinary";
}

export function validateReviewEntry(entry: ReviewEntry, completing = entry.status === "complete", restoring = false): string[] {
  const errors: string[] = [];
  if (entry.priorSecurity) errors.push("换股后请确认沿用原成交信息或清空重填");
  const qualitative = entry.qualitativeReason !== undefined;
  if (qualitative) {
    if (!canUseQualitativeReview(entry)) errors.push("仅定性复核须关联证券，且不能包含报价或成交信息");
    if (typeof entry.qualitativeReason !== "string" || entry.qualitativeReason.length > 300) errors.push("缺价原因须为 300 字以内的文字");
    else if (completing && !entry.qualitativeReason.trim()) errors.push("完成前请说明不记录价格的原因");
  }
  if (!validDate(entry.date)) errors.push("请填写有效的复盘日期");
  for (const [key, label] of Object.entries(numericFields)) {
    const value = entry[key as keyof typeof numericFields];
    if (value !== null && (key === "fees"
      ? !Number.isFinite(value) || value < 0 || value > MAX_NUMBER
      : !positive(value))) errors.push(`${label}须为${key === "fees" ? "不小于 0" : "大于 0"}的有效数字`);
  }
  for (const [key, label] of [["entryDate", "入场日期"], ["exitDate", "出场日期"], ["reviewDate", "再次复查日期"]] as const) {
    if (entry[key] && !validDate(entry[key])) errors.push(`${label}无效`);
  }
  if (entry.entryDate && entry.exitDate && entry.exitDate < entry.entryDate) errors.push("出场日期不能早于入场日期");
  if (entry.reviewDate && entry.reviewDate < entry.date) errors.push("再次复查日期不能早于复盘日期");
  if (entry.code && !(entry.market === "CN" ? cnStockCodePattern : usStockSymbolPattern).test(entry.code)) {
    errors.push(entry.market === "CN" ? "A 股代码须为 6 位数字且不含空格" : "美股代码须为最多 10 位的大写代码且不含空格");
  }
  if (entry.title.length > 300) errors.push("标题不能超过 300 字");
  for (const key of ["marketContext", "setup", "thesis", "wentWell", "lesson", "nextAction"] as const) {
    if (entry[key].length > MAX_TEXT_LENGTH) errors.push("单个文本字段不能超过 20000 字");
  }
  if (completing) {
    const currentDate = todayInChina();
    for (const [key, label] of [["date", "操作 / 观察日期"], ["entryDate", "入场日期"], ["exitDate", "出场日期"]] as const) {
      if (entry[key] && entry[key] > currentDate) errors.push(`${label}不能晚于北京时间今日；未来计划请保存草稿`);
    }
    if (!entry.title.trim()) errors.push("完成前请填写复盘标题");
    if (!entry.thesis.trim()) errors.push("完成前请记录交易或观察逻辑");
    if (!entry.lesson.trim()) errors.push("完成前请写下复盘结论");
    if (!entry.nextAction.trim()) errors.push("完成前请明确下一次的行动");
    if ((entry.kind === "trade" || (entry.code.trim() && !qualitative)) && !positive(entry.operationPrice)) errors.push("完成前请记录操作时价格");
    if (entry.kind === "trade") {
      // Legacy v1 records with questionable fills stay readable. Their effective
      // status and every performance calculation re-evaluate the same checks.
      if (!restoring) errors.push(...reviewTradeIssues(entry).map(issue => issue.message));
      if (!entry.code.trim()) errors.push("交易复盘需要股票代码");
      if (!positive(entry.entryPrice)) errors.push("交易复盘需要实际入场价");
      if (!positive(entry.quantity)) errors.push("交易复盘需要数量");
      if (!entry.entryDate) errors.push("交易复盘需要入场日期");
      if ((entry.exitPrice !== null) !== Boolean(entry.exitDate)) errors.push("平仓时请同时填写出场价和出场日期");
    }
    if (entry.ruleChecks.some((check) => check.result === "pending")) errors.push("请逐条评价关联规则的执行情况");
    if (entry.ruleChecks.some((check) => check.result === "broken" && !check.note.trim())) errors.push("请为未遵守的规则补充原因");
  }
  return [...new Set(errors)];
}

export function validateTradingRule(rule: TradingRule): string[] {
  const errors: string[] = [];
  for (const [key, label] of [["title", "规则名称"], ["condition", "触发条件"], ["action", "执行动作"], ["invalidation", "失效条件"]] as const) {
    if (!rule[key].trim()) errors.push(`请填写${label}`);
    if (rule[key].length > (key === "title" ? 300 : MAX_TEXT_LENGTH)) errors.push(`${label}过长`);
  }
  if (!Number.isSafeInteger(rule.version) || rule.version < 1) errors.push("规则版本无效");
  return errors;
}

export function validateTradingStrategy(strategy: TradingStrategy): string[] {
  const errors: string[] = [];
  if (!strategy.name.trim()) errors.push("请填写策略名称");
  if (strategy.name.length > 300) errors.push("策略名称不能超过 300 字");
  if (strategy.description.length > MAX_TEXT_LENGTH) errors.push("策略说明不能超过 20000 字");
  if (strategy.status !== "active" && strategy.status !== "archived") errors.push("策略状态无效");
  if (strategy.ruleIds.length > MAX_RULES) errors.push("关联规则数量超过上限");
  if (strategy.ruleIds.some((id) => !id.trim() || id.length > 200)) errors.push("策略关联规则 ID 无效");
  if (new Set(strategy.ruleIds).size !== strategy.ruleIds.length) errors.push("策略不能重复关联相同规则");
  return errors;
}

function object(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}格式无效`);
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !keys.includes(key))) throw new Error(`${label}包含不支持的字段，请使用兼容版本导入`);
  if (keys.some((key) => !Object.prototype.hasOwnProperty.call(result, key))) throw new Error(`${label}缺少必要字段`);
  return result;
}

function string(value: unknown, label: string, max = MAX_TEXT_LENGTH, required = false): asserts value is string {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) throw new Error(`${label}为空、过长或格式无效`);
}

function oneOf(value: unknown, options: readonly string[], label: string): void {
  if (typeof value !== "string" || !options.includes(value)) throw new Error(`${label}无效`);
}

function timestamp(value: unknown, label: string): void {
  string(value, label, 40, true);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value)) || !validDate(value.slice(0, 10))) {
    throw new Error(`${label}无效`);
  }
}

function list(value: unknown, label: string, max: number): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${label}格式无效或超过 ${max} 条上限，未删减任何记录`);
}

function uniqueIds(items: { id: string }[], label: string): void {
  if (new Set(items.map((item) => item.id)).size !== items.length) throw new Error(`${label}包含重复 ID，导入已取消`);
}

const checkKeys = ["ruleId", "ruleVersion", "title", "condition", "action", "invalidation", "result", "note"];
const ruleKeys = ["id", "title", "condition", "action", "invalidation", "category", "status", "version", "sourceEntryId", "createdAt", "updatedAt"];
const strategyKeys = ["id", "name", "description", "status", "ruleIds", "createdAt", "updatedAt"];
const entryKeys = [
  "id", "date", "title", "status", "market", "code", "name", "kind", "operation", "operationPrice", "marketContext", "setup", "strategyId", "thesis",
  "plannedEntry", "stopLoss", "targetPrice", "entryPrice", "exitPrice", "quantity", "fees", "entryDate", "exitDate",
  "direction", "emotion", "tags", "mistakes", "wentWell", "lesson", "nextAction", "reviewDate", "ruleChecks", "createdAt", "updatedAt",
];

function parseCheck(value: unknown): RuleCheck {
  const check = object(value, checkKeys, "规则执行快照");
  string(check.ruleId, "规则 ID", 200, true);
  string(check.title, "规则名称", 300, true);
  for (const key of ["condition", "action", "invalidation"]) string(check[key], "规则快照", MAX_TEXT_LENGTH, true);
  string(check.note, "规则执行备注");
  if (!Number.isSafeInteger(check.ruleVersion) || Number(check.ruleVersion) < 1) throw new Error("规则快照版本无效");
  oneOf(check.result, ["pending", "followed", "broken", "na"], "规则执行结果");
  return { ...check } as RuleCheck;
}

function parseAssessment(raw: unknown, check: FollowUp, entry: ReviewEntry) {
  const data = object(raw, ["verdict", "citations", "thesis", "nextAction", "reviewedAt"], "复核判定");
  oneOf(data.verdict, check.action === "done" ? ["confirmed", "refuted", "undetermined"] : ["undetermined"], "假设判定");
  string(data.thesis, "复核时的假设", MAX_TEXT_LENGTH, data.verdict !== "undetermined");
  string(data.nextAction, "复核时的下一步");
  timestamp(data.reviewedAt, "复核时刻");
  const reviewed = new Date(String(data.reviewedAt));
  if (chinaDateFormatter.format(reviewed) !== check.reviewedDate) throw new Error("复核时刻与复核日期不符");
  if (reviewed.valueOf() > Date.now() || reviewed.valueOf() > Date.parse(entry.updatedAt)) {
    throw new Error("复核时刻不能晚于现在或记录更新时间");
  }
  list(data.citations, "复核事件", maxReviewCitations);
  const ids = new Set<string>();
  const citations = data.citations.map(item => {
    if (!validReviewCitation(item, entry.market, entry.code) || Date.parse(item.receivedAt) > reviewed.valueOf()) {
      throw new Error("复核事件的证券、来源或时刻无效，请核对证券与原记录");
    }
    const id = reviewCitationId(item);
    if (ids.has(id)) throw new Error("复核事件重复");
    ids.add(id);
    return { ...item };
  });
  return { ...data, citations } as NonNullable<FollowUp["assessment"]>;
}

function parseFollowUps(value: unknown, entry: ReviewEntry): FollowUp[] {
  list(value, "复核历史", 1000);
  let planned = entry.reviewDate;
  return value.map((row) => {
    const keys = ["plannedDate", "reviewedDate", "action", "result", "nextDate"];
    if (row && typeof row === "object" && Object.hasOwn(row, "assessment")) keys.push("assessment");
    const item = object(row, keys, "复核");
    oneOf(item.action, ["done", "postpone", "observe"], "复核操作");
    string(item.result, "复核结果", 2000, true);
    for (const key of ["plannedDate", "reviewedDate", "nextDate"]) string(item[key], "复核日期", 10);
    const check = item as FollowUp;
    if (!validDate(check.plannedDate) || check.plannedDate !== planned || !validDate(check.reviewedDate)
      || check.reviewedDate > todayInChina() || check.reviewedDate < planned) throw new Error("复核日期与计划不符");
    if (check.action === "done" ? check.nextDate !== "" : !validDate(check.nextDate) || check.nextDate <= check.reviewedDate) {
      throw new Error("请为延期或再次观察选择晚于复核日的日期");
    }
    planned = check.nextDate;
    return "assessment" in item ? { ...check, assessment: parseAssessment(item.assessment, check, entry) } : { ...check };
  });
}

export function nextReviewDate(entry: ReviewEntry): string {
  return entry.followUps?.at(-1)?.nextDate ?? entry.reviewDate;
}

export function followUpReview(entry: ReviewEntry, action: FollowUp["action"], result: string, nextDate: string, decision?: ReviewDecision): ReviewEntry {
  const now = new Date();
  const updatedAt = now.toISOString();
  const check: FollowUp = {
    plannedDate: nextReviewDate(entry), reviewedDate: chinaDateFormatter.format(now), action,
    result: result.trim(), nextDate: action === "done" ? "" : nextDate,
    ...(decision && { assessment: { ...decision, thesis: entry.thesis, nextAction: entry.nextAction, reviewedAt: updatedAt } }),
  };
  const updated = { ...entry, updatedAt };
  return { ...updated, followUps: parseFollowUps([...(entry.followUps ?? []), check], updated) };
}

function parseEntry(value: unknown, validate = true): ReviewEntry {
  // Version 1 predates strategy assignment. Add only that missing field, never normalize existing values.
  const compatible = value && typeof value === "object" && !Array.isArray(value) && !Object.prototype.hasOwnProperty.call(value, "strategyId")
    ? { ...value, strategyId: "" } : value;
  const optional = ["followUps", "quoteTime", "quoteRecordedAt", "qualitativeReason", "tradeMode", "adjustmentReason", "dateBasis",
    "autoTitle", ...(!validate ? ["priorSecurity"] : [])].filter((key) => compatible && Object.hasOwn(compatible, key));
  const entry = object(compatible, optional.length ? [...entryKeys, ...optional] : entryKeys, "复盘记录");
  if ("autoTitle" in entry && typeof entry.autoTitle !== "boolean") throw new Error("自动标题标识无效");
  if ("priorSecurity" in entry) string(entry.priorSecurity, "原证券", 40, true);
  if ("tradeMode" in entry) oneOf(entry.tradeMode, ["ordinary", "adjustment", "simulation"], "成交性质");
  if ("adjustmentReason" in entry) string(entry.adjustmentReason, "调整原因", 300);
  if ("dateBasis" in entry) oneOf(entry.dateBasis, ["decision", "confirmed"], "日期口径");
  string(entry.id, "复盘 ID", 200, true);
  string(entry.strategyId, "策略 ID", 200);
  for (const key of ["date", "entryDate", "exitDate", "reviewDate"]) string(entry[key], "日期", 10);
  string(entry.title, "复盘标题", 300);
  string(entry.code, "股票代码", 30);
  string(entry.name, "股票名称", 200);
  string(entry.emotion, "情绪", 200);
  for (const key of ["marketContext", "setup", "thesis", "wentWell", "lesson", "nextAction"]) string(entry[key], "复盘文本");
  oneOf(entry.status, ["draft", "complete"], "复盘状态");
  oneOf(entry.market, ["CN", "US"], "市场");
  oneOf(entry.kind, ["trade", "observation"], "复盘类型");
  oneOf(entry.operation, ["buy", "sell", "add", "reduce", "observe"], "操作类型");
  oneOf(entry.direction, ["long", "short"], "交易方向");
  for (const key of Object.keys(numericFields)) {
    if (entry[key] !== null && (typeof entry[key] !== "number" || !Number.isFinite(entry[key]))) throw new Error("价格、数量和费用必须为有限数字或空值");
  }
  for (const key of ["tags", "mistakes"]) {
    list(entry[key], "标签", 50);
    for (const item of entry[key]) string(item, "标签", 100, true);
  }
  list(entry.ruleChecks, "关联规则", MAX_RULES);
  const ruleChecks = entry.ruleChecks.map(parseCheck);
  if (new Set(ruleChecks.map((check) => check.ruleId)).size !== ruleChecks.length) throw new Error("同一复盘不能重复关联相同规则");
  timestamp(entry.createdAt, "创建时间");
  timestamp(entry.updatedAt, "更新时间");
  const result = { ...entry, tags: [...entry.tags as string[]], mistakes: [...entry.mistakes as string[]], ruleChecks } as ReviewEntry;
  if ("qualitativeReason" in entry) {
    string(entry.qualitativeReason, "缺价原因", 300);
    if (!canUseQualitativeReview(result)) throw new Error("仅定性复核须关联证券，且不能包含报价或成交信息");
  }
  if ("followUps" in entry) result.followUps = parseFollowUps(entry.followUps, result);
  if ("quoteTime" in entry) string(entry.quoteTime, "行情时点", 120, true);
  if ("quoteRecordedAt" in entry) {
    timestamp(entry.quoteRecordedAt, "观察取价时间");
    if (!entry.quoteTime || !positive(result.operationPrice)) throw new Error("观察取价缺少原始行情时点或价格");
  }
  const errors = validate ? validateReviewEntry(result, result.status === "complete", true) : [];
  if (errors.length) throw new Error(`复盘「${result.title || result.id}」：${errors.join("；")}`);
  return result;
}

/** Restore an editor's intermediate state without applying completed-record business rules. */
export function parseEditingReviewEntry(value: unknown): ReviewEntry {
  return parseEntry(value, false);
}

function parseRule(value: unknown): TradingRule {
  const rule = object(value, ruleKeys, "交易规则");
  string(rule.id, "规则 ID", 200, true);
  string(rule.sourceEntryId, "来源复盘 ID", 200);
  string(rule.title, "规则名称", 300);
  for (const key of ["condition", "action", "invalidation"]) string(rule[key], "规则文本");
  oneOf(rule.category, ["entry", "exit", "risk", "discipline"], "规则分类");
  oneOf(rule.status, ["testing", "active", "retired"], "规则状态");
  timestamp(rule.createdAt, "规则创建时间");
  timestamp(rule.updatedAt, "规则更新时间");
  const result = { ...rule } as TradingRule;
  const errors = validateTradingRule(result);
  if (errors.length) throw new Error(`规则「${result.title || result.id}」：${errors.join("；")}`);
  return result;
}

function parseStrategy(value: unknown): TradingStrategy {
  const strategy = object(value, strategyKeys, "交易策略");
  string(strategy.id, "策略 ID", 200, true);
  string(strategy.name, "策略名称", 300, true);
  string(strategy.description, "策略说明");
  oneOf(strategy.status, ["active", "archived"], "策略状态");
  list(strategy.ruleIds, "策略关联规则", MAX_RULES);
  strategy.ruleIds.forEach((id) => string(id, "关联规则 ID", 200, true));
  timestamp(strategy.createdAt, "策略创建时间");
  timestamp(strategy.updatedAt, "策略更新时间");
  const result = { ...strategy, ruleIds: [...strategy.ruleIds] } as TradingStrategy;
  const errors = validateTradingStrategy(result);
  if (errors.length) throw new Error(`策略「${result.name}」：${errors.join("；")}`);
  return result;
}

function parseImportBatch(value: unknown): JournalBatch {
  const keys = ["id", "name", "importedAt", "items"];
  if (value && Object.hasOwn(value, "withdrawal")) keys.push("withdrawal");
  const batch = object(value, keys, "导入批次");
  string(batch.id, "批次 ID", 200, true);
  string(batch.name, "文件名", 1000, true);
  timestamp(batch.importedAt, "导入时间");
  list(batch.items, "批次新增明细", MAX_ENTRIES + MAX_RULES + MAX_STRATEGIES);
  const size = batch.items.length;
  if (!size) throw new Error("导入批次缺少新增明细");
  const seen = new Set<string>();
  for (const row of batch.items) {
    const item = object(row, ["section", "id", "label", "digest"], "批次明细");
    oneOf(item.section, ["entries", "rules", "strategies"], "批次类别");
    string(item.id, "批次记录 ID", 200, true);
    string(item.label, "批次记录说明", 1000, true);
    const key = `${item.section}:${item.id}`;
    if (seen.has(key)) throw new Error("批次明细包含重复 ID");
    seen.add(key);
    if (item.digest !== null && (typeof item.digest !== "string" || !/^[a-f0-9]{64}$/.test(item.digest))) throw new Error("批次内容摘要无效");
  }
  if ("withdrawal" in batch) {
    const undo = object(batch.withdrawal, ["at", "removed"], "撤回明细");
    timestamp(undo.at, "撤回时间");
    list(undo.removed, "已撤回项目", size);
    if (new Set(undo.removed).size !== undo.removed.length ||
      undo.removed.some(i => typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= size)) throw new Error("撤回明细无效");
  }
  return structuredClone(batch) as JournalBatch;
}

/** Accept a parsed JSON value or a JSON string. Never silently recover by deleting history. */
export function parseJournal(value: unknown): JournalState {
  let input = value;
  if (typeof input === "string") {
    if (input.length > MAX_BACKUP_LENGTH) throw new Error("复盘备份超过 20 MB 上限，未导入任何记录");
    try { input = JSON.parse(input); } catch { throw new Error("复盘数据不是有效的 JSON，原始数据已保留"); }
  }
  const compatible = input && typeof input === "object" && !Array.isArray(input) ? { strategies: [], ...input } : input;
  const fields = ["version", "entries", "rules", "strategies"];
  if (compatible && Object.hasOwn(compatible, "importBatches")) fields.push("importBatches");
  const state = object(compatible, fields, "复盘数据");
  if (state.version !== 1) throw new Error("不支持的复盘数据版本，请使用兼容版本打开");
  list(state.entries, "复盘记录", MAX_ENTRIES);
  list(state.rules, "交易规则", MAX_RULES);
  list(state.strategies, "交易策略", MAX_STRATEGIES);
  const entries = state.entries.map((value) => parseEntry(value));
  const rules = state.rules.map(parseRule);
  const strategies = state.strategies.map(parseStrategy);
  uniqueIds(entries, "复盘记录");
  uniqueIds(rules, "交易规则");
  uniqueIds(strategies, "交易策略");
  const result: JournalState = { version: 1, entries, rules, strategies };
  if ("importBatches" in state) {
    list(state.importBatches, "导入批次", MAX_ENTRIES);
    result.importBatches = state.importBatches.map(parseImportBatch);
    uniqueIds(result.importBatches, "导入批次");
  }
  if (JSON.stringify(result).length > MAX_BACKUP_LENGTH) throw new Error("复盘数据超过 20 MB 上限，未删减任何记录");
  return result;
}

/** File import only. Never accept the archive wrapper as a stored journal or restore other keys. */
export function parseJournalBackup(value: unknown, userId: string): {
  incoming: JournalState;
  archiveRevision: number | null;
  metadata?: { sourceId: string | null; exportedAt: string; countsMatch: boolean };
} {
  if (value && typeof value === "object" && "metadata" in value && !("userId" in value)) {
    const { metadata, ...contents } = value;
    const incoming = parseJournal(contents);
    const info = object(metadata, ["sourceId", "exportedAt", "recordCount", "ruleCount", "strategyCount"], "复盘备份信息");
    timestamp(info.exportedAt, "导出时间");
    if (info.sourceId !== null && (typeof info.sourceId !== "string" || !/^[a-f0-9]{64}$/.test(info.sourceId))) {
      throw new Error("匿名来源标识无效。");
    }
    const { sourceId, exportedAt, recordCount, ruleCount, strategyCount } = info;
    for (const n of [recordCount, ruleCount, strategyCount]) {
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("备份记录数无效。");
    }
    const countsMatch = incoming.entries.length === recordCount && incoming.rules.length === ruleCount && incoming.strategies.length === strategyCount;
    return { incoming, archiveRevision: null, metadata: { sourceId, exportedAt: String(exportedAt), countsMatch } };
  }
  if (!value || typeof value !== "object" || !("userId" in value)) {
    return { incoming: parseJournal(value), archiveRevision: null };
  }
  const archive = object(value, ["userId", "entries"], "账户存档");
  if (!userId || archive.userId !== userId) throw new Error("账户存档与当前登录账户不符，请切换到导出时的账户。");
  if (!Array.isArray(archive.entries)) throw new Error("账户存档的记录列表格式无效。");
  const seen = new Set<string>();
  let journal: { value: string | null; revision: number } | undefined;
  for (const item of archive.entries) {
    // A pending-changes export has the same outer shape but no confirmed revision or receipt.
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("账户存档的记录格式无效。");
    if (!("revision" in item) || !("mutationId" in item)) {
      throw new Error("缺少服务器确认信息，请选择个人中心的已确认数据备份。");
    }
    const fields = ["key", "value", "revision", "mutationId"];
    if ("updatedAt" in item) fields.push("updatedAt");
    const { key, value: raw, revision, mutationId, updatedAt } = object(item, fields, "账户存档记录");
    if (!isAccountDataKey(key) || (raw !== null && typeof raw !== "string") ||
      typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 ||
      typeof mutationId !== "string" || !mutationId.trim() ||
      (updatedAt !== undefined && (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))))) {
      throw new Error("账户存档的记录或服务器版本无效。");
    }
    if (seen.has(key)) throw new Error("账户存档包含重复的数据项，无法确定应恢复的版本。");
    seen.add(key);
    if (key === JOURNAL_STORAGE_KEY) journal = { value: raw, revision };
  }
  if (!journal) throw new Error("账户存档中没有复盘、规则与策略。");
  if (journal.value === null) throw new Error(`存档中的复盘已删除（版本 ${journal.revision}），请选用删除前的备份。`);
  if (new TextEncoder().encode(journal.value).byteLength > accountDataMaxBytes) {
    throw new Error("存档中的复盘超过账户 2 MiB 保存上限。");
  }
  return { incoming: parseJournal(journal.value), archiveRevision: journal.revision };
}

export function readJournal(storage: Pick<JournalStorage, "getItem">): JournalState {
  const value = storage.getItem(JOURNAL_STORAGE_KEY);
  return value === null ? emptyJournal() : parseJournal(value);
}

export function saveJournal(storage: Pick<JournalStorage, "setItem">, state: JournalState): void {
  const serialized = JSON.stringify(parseJournal(state));
  // Surface quota/private-mode failures to the UI, without clearing existing storage.
  storage.setItem(JOURNAL_STORAGE_KEY, serialized);
}

function finite(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

// A recent HTTP response can still contain an old trade. Compare the source
// clock at adoption, without carrying a quote through lunch or overnight.
export function freshObservationClock(market: JournalMarket, date: string, time: string, now: Date) {
  if (!Number.isFinite(now.getTime()) || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)) return false;
  const clock = exchangeClock(market, now);
  if (date !== clock.date || time > clock.time) return false;
  const close = equitySessionClose(market, date);
  if (!close || time < "09:30:00" || clock.time > close) return false;
  if (market === "CN" && time < "13:00:00" && clock.time > "11:30:00") return false;
  return Date.parse(date + "T" + clock.time + "Z") - Date.parse(date + "T" + time + "Z") <= 120_000;
}

// Observation dates use Beijing time. A timed observation records the original
// exchange clock, which can still be on the preceding day in New York.
export function canCompareReviewQuote(entry: Pick<ReviewEntry, "date" | "market" | "quoteTime" | "quoteRecordedAt" | "createdAt" | "qualitativeReason">,
  quote: { asOfDate: string; asOfTime?: string; dailyClose?: boolean } | undefined, today: string) {
  if (entry.qualitativeReason !== undefined || !quote?.asOfDate || entry.date > today) return false;
  if (!entry.quoteTime) return quote.asOfDate >= entry.date;
  const source = entry.quoteTime.match(/^(\d{4}-\d{2}-\d{2}) ((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d))? (北京时间|美东时间)(?: · 延时报价)?$/);
  if (!source || !validDate(source[1]) || source[4] !== (entry.market === "US" ? "美东时间" : "北京时间")) return false;
  const [, day, minute, second = "00"] = source;
  if (day !== entry.date && !(entry.market === "US"
    && Date.parse(entry.date) - Date.parse(day) === 86_400_000)) return false;
  const print = minute + ":" + second;
  const adopted = new Date(entry.quoteRecordedAt ?? entry.createdAt);
  if (!Number.isFinite(adopted.getTime())) return false;
  const clock = exchangeClock(entry.market, adopted);
  // In older records createdAt is the form opening time, a lower bound only.
  // It can prove a price was already stale, but a later edit is not the action.
  if (entry.quoteRecordedAt || clock.date + clock.time >= day + print) {
    if (chinaDateFormatter.format(adopted) !== entry.date || !freshObservationClock(entry.market, day, print, adopted)) return false;
  }
  if (quote.asOfDate !== day) return quote.asOfDate > day;
  const time = quote.dailyClose ? equitySessionClose(entry.market, day) : quote.asOfTime;
  // The quote source has second precision. With an exact adoption timestamp
  // the same second cannot prove the comparison print followed the action.
  if (!time || time < print) return false;
  return entry.quoteRecordedAt ? time > clock.time : day > clock.date || time >= clock.time;
}

export function priceChange(operationPrice: number | null, latestPrice: number | null): { amount: number; percent: number } | null {
  if (!positive(operationPrice) || !positive(latestPrice)) return null;
  const amount = latestPrice - operationPrice;
  const percent = amount / operationPrice * 100;
  return Number.isFinite(percent) ? { amount, percent } : null;
}

// Align decimal inputs before subtraction or summation. Floating-point noise
// can turn a fee-adjusted break-even trade into a win. Some fills are sub-cent.
function decimal(value: number) {
  const [coefficient, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = coefficient.split(".");
  return { units: BigInt(whole + fraction), scale: fraction.length - Number(exponent) };
}

function decimalSum(terms: ReturnType<typeof decimal>[]) {
  const scale = terms.reduce((max, term) => Math.max(max, term.scale), 0);
  const total = terms.reduce((sum, term) =>
    sum + term.units * BigInt("1" + "0".repeat(scale - term.scale)), BigInt(0));
  return finite(Number(`${total}e-${scale}`));
}

function realizedPnl(entry: number, exit: number, quantity: number, fees: number, sign: number) {
  const shares = decimal(quantity);
  function amount(price: number) {
    const fill = decimal(price);
    return { units: fill.units * shares.units, scale: fill.scale + shares.scale };
  }
  return decimalSum([amount(exit * sign), amount(-entry * sign), decimal(-fees)]);
}

/** Keep a nonzero decimal visible even below the normal display precision. */
export function formatReviewMetric(value: number, precision = 2, signed = false, minimum = 0) {
  if (!Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  const sign = signed && value > 0 ? "+" : "";
  if (magnitude > 0 && magnitude < 1e-8) return sign + value.toExponential(4);
  const digits = magnitude && magnitude < 10 ** -precision ? Math.ceil(-Math.log10(magnitude)) + 3 : precision;
  return sign + (value || 0).toLocaleString("zh-CN", { minimumFractionDigits: minimum, maximumFractionDigits: digits });
}

export function tradeMetrics(entry: ReviewEntry): TradeMetrics {
  const result: TradeMetrics = { netPnl: null, returnPct: null, rMultiple: null, plannedRR: null };
  if (entry.kind !== "trade") return result;
  const sign = entry.direction === "long" ? 1 : -1;
  if (positive(entry.plannedEntry) && positive(entry.stopLoss) && positive(entry.targetPrice)) {
    const risk = (entry.plannedEntry - entry.stopLoss) * sign;
    const reward = (entry.targetPrice - entry.plannedEntry) * sign;
    if (risk > 0 && reward > 0) result.plannedRR = finite(reward / risk);
  }
  // Missing fees are unknown, not zero. Open positions and observations are not realized P/L.
  if (!positive(entry.entryPrice) || !positive(entry.exitPrice) || !positive(entry.quantity)
    || entry.fees === null || !Number.isFinite(entry.fees) || entry.fees < 0
    || !validDate(entry.entryDate) || !validDate(entry.exitDate) || entry.exitDate < entry.entryDate
    || entry.exitDate > todayInChina() || entry.priorSecurity || reviewTradeIssues(entry).length) return result;
  result.netPnl = realizedPnl(entry.entryPrice, entry.exitPrice, entry.quantity, entry.fees, sign);
  if (result.netPnl === null) return result;
  result.returnPct = finite(result.netPnl / (entry.entryPrice * entry.quantity) * 100);
  if (positive(entry.stopLoss)) {
    const risk = (entry.entryPrice - entry.stopLoss) * sign;
    if (risk > 0) result.rMultiple = finite(result.netPnl / (risk * entry.quantity));
  }
  return result;
}

export function journalStats(entries: ReviewEntry[], market?: JournalMarket): JournalStats {
  const selected = market ? entries.filter((entry) => entry.market === market) : entries;
  const completed = selected.filter(reviewComplete);
  const eligible = completed.filter(reviewInPerformance);
  const closed = eligible.map((entry) => ({ entry, metrics: tradeMetrics(entry) })).filter(({ metrics }) => metrics.netPnl !== null);
  const wins = closed.filter(({ metrics }) => metrics.netPnl! > 0).length;
  const checks = eligible.flatMap((entry) => entry.ruleChecks);
  const followedChecks = checks.filter((check) => check.result === "followed").length;
  const brokenChecks = checks.filter((check) => check.result === "broken").length;
  const sameCurrency = new Set(closed.map(({ entry }) => entry.market)).size <= 1;
  return {
    total: selected.length, drafts: selected.length - completed.length, completed: completed.length,
    closedTrades: closed.length, wins, winRate: closed.length ? wins / closed.length * 100 : null,
    netPnl: closed.length && sameCurrency ? decimalSum(closed.map(({ metrics }) => decimal(metrics.netPnl!))) : null,
    executionRate: followedChecks + brokenChecks ? followedChecks / (followedChecks + brokenChecks) * 100 : null,
    followedChecks, brokenChecks,
  };
}

export const tradeGroupLabels = {
  pending: "成交待核", simulation: "模拟记录", adjustment: "特殊调整",
  closed: "完整平仓", open: "未平仓", quantity: "缺数量", fees: "待补费用", draft: "待完成草稿", incomplete: "待补成交信息",
};
export type TradeGroup = keyof typeof tradeGroupLabels;

export function tradeGroup(entry: ReviewEntry): TradeGroup | null {
  if (entry.kind !== "trade") return null;
  if (!reviewInPerformance(entry)) return entry.tradeMode === "simulation" ? "simulation" : "adjustment";
  if (reviewTradeIssues(entry).length) return "pending";
  if (!positive(entry.quantity)) return "quantity";
  if (entry.exitPrice === null && !entry.exitDate) return "open";
  if (!entry.entryPrice || !entry.exitPrice || !entry.entryDate || !entry.exitDate) return "incomplete";
  if (entry.fees === null) return "fees";
  if (entry.status === "draft") return "draft";
  return tradeMetrics(entry).netPnl !== null ? "closed" : "incomplete";
}

export function evaluatedCheck(check: RuleCheck, ruleId?: string, version?: number, currentRule?: TradingRule): boolean {
  return (check.result === "followed" || check.result === "broken")
    && (ruleId === undefined || ruleId === check.ruleId)
    && (version === undefined || version === check.ruleVersion)
    && (!currentRule || version !== currentRule.version || sameRuleText(check, currentRule));
}

function sameRuleText(check: RuleCheck, rule: TradingRule) {
  return check.title === rule.title && check.condition === rule.condition && check.action === rule.action
    && check.invalidation === rule.invalidation;
}

export function ruleStats(ruleId: string, entries: ReviewEntry[], version?: number, currentRule?: TradingRule): { followed: number; broken: number; sampleCount: number; executionRate: number | null } {
  const checks = entries.filter(entry => reviewComplete(entry) && reviewInPerformance(entry)).flatMap((entry) => entry.ruleChecks).filter((check) => evaluatedCheck(check, ruleId, version, currentRule));
  const followed = checks.filter((check) => check.result === "followed").length;
  const broken = checks.filter((check) => check.result === "broken").length;
  const sampleCount = followed + broken;
  return { followed, broken, sampleCount, executionRate: sampleCount ? followed / sampleCount * 100 : null };
}

// Imports may reorder keys or omit v1's later strategyId field. Preserve the
// actual saved key order for optimistic editing and only normalize for equality.
function comparisonValue(item: unknown) {
  return JSON.stringify(item, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

/** Additive import: conflicts are reported and local copies retained, never overwritten. */
export function mergeJournal(current: JournalState, incoming: JournalState): {
  state: JournalState; addedEntries: number; addedRules: number; addedStrategies: number; conflicts: string[]; divergentChecks: number; overLimit: boolean;
} {
  const local = parseJournal(current);
  const imported = parseJournal(incoming);
  const conflicts: string[] = [];
  function merge<T extends { id: string; title?: string; name?: string }>(existing: T[], added: T[], label: string): T[] {
    const index = new Map(existing.map((item) => [item.id, item]));
    const result = [...existing];
    for (const item of added) {
      const match = index.get(item.id);
      if (!match) result.push(item);
      else if (comparisonValue(match) !== comparisonValue(item)) conflicts.push(`${label}「${item.title || item.name || item.id}」与当前账户版本不同，已保留当前账户版本`);
    }
    return result;
  }
  const entries = merge(local.entries, imported.entries, "复盘");
  const rules = merge(local.rules, imported.rules, "规则");
  const strategies = merge(local.strategies, imported.strategies, "策略");
  // Only this account's actual imports can authorize a withdrawal.
  const state = parseJournal({ ...local, entries, rules, strategies });
  const byId = new Map(rules.map(rule => [rule.id, rule]));
  let divergentChecks = 0;
  for (const entry of entries.slice(local.entries.length)) {
    for (const check of entry.ruleChecks) {
      const rule = byId.get(check.ruleId);
      if (rule?.version === check.ruleVersion && !sameRuleText(check, rule)) divergentChecks++;
    }
  }
  return {
    divergentChecks, overLimit: new TextEncoder().encode(JSON.stringify(state)).byteLength > accountDataMaxBytes,
    state, addedEntries: entries.length - local.entries.length, addedRules: rules.length - local.rules.length,
    addedStrategies: strategies.length - local.strategies.length, conflicts,
  };
}
