"use client";

import { accountStorage, flushAccountStorageKey, getAccountStorageStatus, subscribeAccountStorageChanges } from "../../lib/accountStorage";

import { useEffect, useRef, useState } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import SiteBanner from "../../components/SiteBanner";
import { useAppearance } from "../../components/AppearanceProvider";
import { WorkspacePanel, WorkspaceTabs } from "../../components/WorkspaceTabs";
import { useWorkspaceView } from "../../hooks/useWorkspaceView";
import { parseStockRoute } from "../../lib/security";
import { appendTradeIntel } from "../../lib/tradeIntel";
import {
  nextReviewDate, followUpReview, JOURNAL_STORAGE_KEY, createReviewEntry, createTradingRule, emptyJournal, journalStats,
  canCompareReviewQuote, mergeJournal, parseJournalBackup, parseEditingReviewEntry, priceChange, readJournal, saveJournal, snapshotTradingRule, tradeGroup, tradeGroupLabels, tradeMetrics,
  validateReviewEntry, validateTradingRule, type JournalState, type ReviewEntry, type TradingRule, type TradingStrategy,
} from "../../lib/tradingJournal";
import { AccountConflicts, AccountDifference } from "../../components/AccountSync";
import { useJournalCheck } from "./useJournalCheck";
import { poolReviewContext } from "../screener/researchPoolEvidence";
import ReviewFollowUp from "./ReviewFollowUp";
import { MarketSamples, RuleScores, evaluationFilter, type SampleFilter } from "./ReviewInsights";
import ReviewEditor from "./ReviewEditor";
import { emptyTagInputs, prepareReviewTags } from "./reviewTags";
import ReviewDialog from "./ReviewDialog";
import { currentObservationQuote, useReviewQuotes } from "./useReviewQuotes";
import StrategyLibrary from "./StrategyLibrary";
import TradeIntelObservations from "./TradeIntelObservations";
import styles from "./ReviewWorkspace.module.css";

const views = ["journal", "strategies", "rules", "insights"] as const;
const draftKey = "trendsight.review-draft.v1";
const operationLabels = { buy: "买入", sell: "卖出", add: "加仓", reduce: "减仓", observe: "观察" };
const categoryLabels = { entry: "入场", exit: "离场", risk: "风险", discipline: "纪律" };
const ruleStatusLabels = { testing: "待验证", active: "使用中", retired: "已停用" };
const kindLabels = { all: "全部", trade: "交易", observation: "观察" } as const;
type BackupPreview = ReturnType<typeof parseJournalBackup> & {
  name: string;
  userId: string;
  submitted?: boolean;
  base: JournalState;
  addedEntries: number;
  addedRules: number;
  addedStrategies: number;
  conflicts: string[];
  divergentChecks: number;
  duplicates: number;
};

function previewBackup(name: string, { incoming, archiveRevision }: ReturnType<typeof parseJournalBackup>, base: JournalState, userId: string): BackupPreview {
  const { addedEntries, addedRules, addedStrategies, conflicts, divergentChecks, overLimit } = mergeJournal(base, incoming);
  if (overLimit) throw new Error("合并后的复盘超过账户 2 MiB 保存上限，请减少导入记录后重试。尚未提交更改。");
  const total = incoming.entries.length + incoming.rules.length + incoming.strategies.length;
  const duplicates = total - addedEntries - addedRules - addedStrategies - conflicts.length;
  return { name, userId, incoming, archiveRevision, base, addedEntries, addedRules, addedStrategies, conflicts, duplicates, divergentChecks };
}

function decodeDraft(raw: string) {
  const draft = JSON.parse(raw);
  const entry = parseEditingReviewEntry(draft.entry);
  const base = typeof draft.base === "string" && draft.base ? parseEditingReviewEntry(JSON.parse(draft.base)) : null;
  if (base && base.id !== entry.id) throw new Error("草稿与原记录不匹配");
  return { entry, base: base ? JSON.stringify(base) : "" };
}

type DraftSnapshot = { raw: string | null; id?: string };

function removeOwnDraft(snapshot: { current: DraftSnapshot }, id: string | undefined, onError: (message: string) => void) {
  try {
    const prior = snapshot.current;
    if (!prior.raw || prior.id !== id || accountStorage.getItem(draftKey) !== prior.raw) return;
    accountStorage.removeItem(draftKey);
    snapshot.current = { raw: null };
    void flushAccountStorageKey(draftKey).catch(() => onError("编辑草稿清理尚未同步，请重试账户同步。"));
  } catch { onError("编辑草稿清理失败，请重试账户同步。"); }
}

const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
const money = (value: number | null, market: string, precision = 4) => value == null ? "—" : `${market === "US" ? "$" : "¥"}${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: precision })}`;
const percent = (value: number | null) => value == null ? "—" : `${value.toFixed(1)}%`;
const signed = (value: number, precision = 2) => value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: precision, signDisplay: "exceptZero" });

function download(content: string, name: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a"); link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function prefillFromPool(entry: ReviewEntry): ReviewEntry {
  try {
    const rows = JSON.parse(accountStorage.getItem("ticklens.screener-research-pool.v1") ?? "[]");
    if (!Array.isArray(rows)) return entry;
    const row = rows.find((item) => item?.market === entry.market && item.symbol === entry.code);
    if (!row) return entry;
    const sector = typeof row.sector === "string" ? row.sector.trim() : "";
    const reviewDate = typeof row.reviewDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.reviewDate) ? row.reviewDate : "";
    return {
      ...entry,
      tags: sector && sector.length <= 97 && !["沪深A股", "其他行业", "股票", "ETF", "杠杆ETF", "信托"].includes(sector)
        ? [`行业·${sector}`] : entry.tags,
      thesis: typeof row.hypothesis === "string" ? row.hypothesis.slice(0, 20000) : "",
      nextAction: typeof row.invalidation === "string" && row.invalidation.trim() ? `失效条件 · ${row.invalidation}`.slice(0, 20000) : "",
      reviewDate: reviewDate >= entry.date ? reviewDate : "",
      marketContext: [reviewDate && reviewDate < entry.date ? `研究池原复核日 ${reviewDate} 已过，请重新安排复核。` : "",
        poolReviewContext(row)].filter(Boolean).join("\n"),
    };
  } catch { return entry; }
}

export default function ReviewWorkspace() {
  const { appearance, toggleAppearance } = useAppearance();
  const { saveStatus, checkStatus, retryCheck } = useJournalCheck(true);
  const [quickStart, setQuickStart] = useState(false);
  const [sample, setSample] = useState<SampleFilter | null>(null);
  const [view, setView] = useWorkspaceView(views, "journal");
  const [state, setState] = useState<JournalState>(emptyJournal);
  const [ready, setReady] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [notice, setNotice] = useState<string | { message: string; entryId: string }>("");
  const [error, setError] = useState("");
  const [entry, setEntry] = useState<ReviewEntry | null>(null);
  const [tagInputs, setTagInputs] = useState(emptyTagInputs);
  const hasTagInput = Boolean(tagInputs.tagInput.trim() || tagInputs.mistakeInput.trim());
  const [baseEntry, setBaseEntry] = useState("");
  const [entryErrors, setEntryErrors] = useState<string[]>([]);
  const [draftSaved, setDraftSaved] = useState(false);
  const [draftError, setDraftError] = useState("");
  const draftSnapshot = useRef<DraftSnapshot>({ raw: null });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const ownWrites = useRef(new Map<string, string>());
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rule, setRule] = useState<TradingRule | null>(null);
  const [baseRule, setBaseRule] = useState("");
  const [returnToEntry, setReturnToEntry] = useState(false);
  const [ruleErrors, setRuleErrors] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [stockFilter, setStockFilter] = useState<{ market: string; code: string } | null>(null);
  const [status, setStatus] = useState("all");
  const [kind, setKind] = useState<keyof typeof kindLabels>("all");
  const [ruleQuery, setRuleQuery] = useState("");
  const [ruleFilter, setRuleFilter] = useState<TradingRule["status"] | "all">("all");
  const [market, setMarket] = useState<"all" | "CN" | "US">("all");
  const [month, setMonth] = useState("");
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [date, setDate] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [dueOnly, setDueOnly] = useState(false);
  const [visibleCount, setVisibleCount] = useState(20);
  const [imported, setImported] = useState<BackupPreview | null>(null);
  const [importError, setImportError] = useState("");
  const importSelection = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const journalResults = useRef<HTMLElement>(null);


  useEffect(() => {
    document.title = "交易复盘 · TrendSight";
    const frame = requestAnimationFrame(() => {
      setMonth(today().slice(0, 7));
      try {
        const stored = readJournal(accountStorage); setState(stored);
        try {
          const url = new URL(window.location.href);
          const requestedId = url.searchParams.get("entry");
          const requestedEntry = stored.entries.find((item) => item.id === requestedId);
          const stock = parseStockRoute(url.searchParams.get("stock"));
          const rawDraft = accountStorage.getItem(draftKey);
          let cached: ReturnType<typeof decodeDraft> | undefined;
          if (rawDraft) {
            try { cached = decodeDraft(rawDraft); }
            catch { setError("编辑草稿无法读取。已保存的复盘不受影响，新的暂存将替换损坏的草稿。"); }
          }
          draftSnapshot.current = { raw: rawDraft, id: cached?.entry.id };
          const recovered = cached?.entry;
          const requested = requestedId || url.searchParams.get("compose") === "1";
          const useRecovered = recovered && requested && (requestedId === recovered.id || !window.confirm("打开此记录会替换上次尚未提交的编辑草稿。是否继续？取消将恢复原草稿。"));
          if (useRecovered) {
            setEntry(recovered); setBaseEntry(cached?.base ?? "");
            setNotice("已恢复上次未提交的编辑，请检查后保存。");
          } else if (requestedEntry) {
            setEntry(structuredClone(requestedEntry)); setBaseEntry(JSON.stringify(requestedEntry));
          } else if (requestedId) {
            setError("这篇复盘不存在或不属于当前账户，请从历史记录中重新选择。");
          } else if (url.searchParams.get("compose") === "1") {
            const initial = createReviewEntry(today(), stock ? { ...stock, name: (url.searchParams.get("name") ?? "").slice(0, 80) } : undefined);
            setQuickStart(true);
            setEntry(stock && url.searchParams.get("from") === "pool" ? prefillFromPool(initial) : initial);
          } else if (cached) {
            const recovered = cached.entry;
            const saved = stored.entries.find((item) => item.id === recovered.id);
            // A completed write followed by failed draft cleanup must not reopen stale editing.
            if (!saved || JSON.stringify({ ...recovered, status: saved.status, updatedAt: saved.updatedAt }) !== JSON.stringify(saved)) {
              setEntry(recovered); setBaseEntry(cached.base);
              setNotice("已恢复上次未提交的编辑，请检查后保存。");
            }
          }
          if (stock) setStockFilter(stock);
          if (requested) clearEntryRoute();
        } catch { setError("编辑草稿无法读取。已保存的复盘不受影响，可重新打开历史记录。"); }
      } catch (reason) { setBlocked(true); setError(`无法读取复盘数据，已暂停写入以保护原记录。${reason instanceof Error ? reason.message : "请重试账户数据同步。"}`); }
      setReady(true);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const editingId = entry?.id;
  const ruleId = rule?.id;
  useEffect(() => {
    const storageChanged = (key: string, reason?: "merged") => {
      if (key !== JOURNAL_STORAGE_KEY || savingRef.current) return;
      try {
        const latest = readJournal(accountStorage);
        setState(latest);
        setBlocked(false);
        if (blocked) setError("");
        if (reason !== "merged") {
          setNotice("账户记录已更新。正在编辑的内容仍保留，保存时会检查冲突。");
          return;
        }
        setError("");
        setNotice("独立修改已合并并保存。");
        // Acknowledging a merge must never erase typing that happened after the original save.
        const saved = latest.entries.find((item) => item.id === editingId);
        if (saved && ownWrites.current.get(`entry:${saved.id}`) === JSON.stringify(saved)) {
          setBaseEntry(JSON.stringify(saved));
          setEntry((current) => current?.id === saved.id ? { ...current, status: saved.status, updatedAt: saved.updatedAt } : current);
        }
        const savedRule = latest.rules.find((item) => item.id === ruleId);
        if (savedRule && ownWrites.current.get(`rule:${savedRule.id}`) === JSON.stringify(savedRule)) setBaseRule(JSON.stringify(savedRule));
      } catch { setBlocked(true); setError("其他窗口的数据无法读取，已暂停写入。"); }
    };
    return subscribeAccountStorageChanges(storageChanged);
  }, [editingId, ruleId, blocked]);

  const saveError = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) saveError.current?.scrollIntoView({ block: "start" });
  }, [error]);

  useEffect(() => {
    if (!ready || blocked || !entry || saving || quickStart) return;
    if (!hasTagInput && JSON.stringify(entry) === baseEntry) {
      removeOwnDraft(draftSnapshot, entry.id, setError);
      return;
    }
    const userId = getAccountStorageStatus().userId;
    let current = true;
    draftTimer.current = setTimeout(async () => {
      const prepared = prepareReviewTags(entry, tagInputs);
      const tagError = prepared.errors.tagInput || prepared.errors.mistakeInput;
      if (tagError) {
        if (current) setDraftError(`本次更改未暂存。${tagError}`);
        return;
      }
      try {
        parseEditingReviewEntry(prepared.entry);
      } catch (reason) {
        if (current) setDraftError(`本次更改未暂存。请修正后重试。${reason instanceof Error ? reason.message : ""}`);
        return;
      }
      try {
        if (!userId || userId !== getAccountStorageStatus().userId || draftSnapshot.current.raw !== accountStorage.getItem(draftKey)) {
          if (current) setDraftError("账户或草稿已在其他窗口更新，本次更改未暂存。请核对后保存正文。");
          return;
        }
        const raw = JSON.stringify({ entry: prepared.entry, base: baseEntry });
        accountStorage.setItem(draftKey, raw);
        draftSnapshot.current = { raw, id: entry.id };
        await flushAccountStorageKey(draftKey);
        if (current) { setDraftSaved(true); setDraftError(""); }
      } catch { if (current) setDraftError("编辑草稿尚未同步到个人数据库，内容仍保留，请重试保存。"); }
    }, 700);
    return () => { current = false; if (draftTimer.current) clearTimeout(draftTimer.current); };
  }, [entry, tagInputs, hasTagInput, baseEntry, ready, saving, quickStart, blocked]);

  useEffect(() => {
    if ((!entry || quickStart) && !rule) return;
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [entry, rule, quickStart]);

  const currentDate = today();
  const reviewOwner = getAccountStorageStatus().userId;
  const dueNow = (item: ReviewEntry) => Boolean(nextReviewDate(item) && nextReviewDate(item) <= currentDate);
  const latestEntry = entry && baseEntry ? state.entries.find((item) => item.id === entry.id) : null;
  const changedElsewhere = entry && baseEntry && (latestEntry ? JSON.stringify(latestEntry) : "") !== baseEntry;
  const invalidDates = Boolean(fromDate && toDate && fromDate > toDate);
  const query = search.trim().toLowerCase();
  const hasFilters = Boolean(sample || stockFilter || search || date || fromDate || toDate || dueOnly || status !== "all" || market !== "all" || kind !== "all");
  const matching = state.entries.filter((item) =>
    (!sample || sample.matches(item)) &&
    (!stockFilter || (item.market === stockFilter.market && item.code === stockFilter.code)) &&
    (status === "all" || item.status === status) && (market === "all" || item.market === market) &&
    (!date || item.date === date) && (!fromDate || item.date >= fromDate) && (!toDate || item.date <= toDate) &&
    (!dueOnly || dueNow(item)) &&
    (!query || [item.title, item.code, item.name, item.setup, item.thesis, item.lesson, item.nextAction, ...item.tags, ...item.mistakes]
      .some((value) => value.toLowerCase().includes(query))
      || item.followUps?.some(({ result }) => result.toLowerCase().includes(query)))
  );
  const trades = matching.filter((item) => item.kind === "trade").length;
  const kindCounts = { all: matching.length, trade: trades, observation: matching.length - trades };
  const filtered = matching.filter((item) => kind === "all" || item.kind === kind)
    .sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt));
  const ruleSearch = ruleQuery.trim().toLowerCase();
  const visibleRules = view === "rules" ? state.rules.filter((item) =>
    (ruleFilter === "all" || item.status === ruleFilter) &&
    (!ruleSearch || [item.title, categoryLabels[item.category], item.condition, item.action, item.invalidation]
      .some((value) => value.toLowerCase().includes(ruleSearch)))
  ) : [];
  const visibleEntries = filtered.slice(0, visibleCount);
  const hasStockCodes = filtered.some((item) => item.code);
  const { quotes, loading: quotesLoading, error: quotesError, refresh } = useReviewQuotes(!baseEntry && entry ? [...visibleEntries, entry] : visibleEntries);
  const entryQuote = entry ? quotes[`${entry.market}:${entry.code.trim().toUpperCase()}`] : undefined;
  const observationQuote = entry && entryQuote ? currentObservationQuote(entryQuote, entry.market) : undefined;
  const totals = journalStats(state.entries);
  const due = state.entries.filter(dueNow).length;
  const evaluated = totals.followedChecks + totals.brokenChecks;
  function resetFilters() {
    setSample(null); setSearch(""); setStockFilter(null); setStatus("all"); setMarket("all"); setKind("all");
    setDate(""); setFromDate(""); setToDate(""); setDueOnly(false); setVisibleCount(20);
  }
  function revealJournal() {
    setView("journal");
    requestAnimationFrame(() => {
      const results = journalResults.current;
      results?.focus({ preventScroll: true });
      results?.scrollIntoView({ block: "nearest" });
    });
  }

  function showSample(filter: SampleFilter) {
    resetFilters(); setSample(filter); revealJournal();
  }
  function showPattern(field: "tags" | "mistakes", tag: string) {
    showSample({
      label: `${field === "tags" ? "复盘标签" : "失误标签"} · ${tag}`,
      matches: (item) => item[field].includes(tag),
    });
  }
  const draftCount = state.entries.filter((item) => item.status === "draft").length;

  async function commit(update: (latest: JournalState) => JournalState) {
    if (!ready || blocked || savingRef.current) return false;
    const userId = getAccountStorageStatus().userId;
    if (!userId) { setError("请先登录，再保存到个人数据库。"); return false; }
    savingRef.current = true; setSaving(true);
    try {
      const next = update(readJournal(accountStorage));
      saveJournal(accountStorage, next);
      await flushAccountStorageKey(JOURNAL_STORAGE_KEY);
      if (getAccountStorageStatus().userId !== userId) throw new Error("登录账户已变化，请在当前账户重新打开复盘。");
      setState(next); setError(""); return true;
    } catch (reason) { setError(reason instanceof Error ? reason.message : "保存失败，请保留当前编辑内容后重试。"); return false; }
    finally { savingRef.current = false; setSaving(false); }
  }
  function assertUnchanged(key: string, current: unknown, base: string, next: unknown) {
    const value = current ? JSON.stringify(current) : "";
    if (value !== base && value !== ownWrites.current.get(key)) throw new Error("这条记录已在其他窗口修改。请导出当前编辑内容，重新打开最新记录后合并，避免覆盖。");
    // A failed/ambiguous request may remain queued. Retrying our own exact write is safe;
    // server revisions still reject external changes before anything is overwritten.
    ownWrites.current.set(key, JSON.stringify(next));
  }
  function clearEntryRoute() {
    const url = new URL(window.location.href);
    url.searchParams.delete("compose"); url.searchParams.delete("entry");
    window.history.replaceState(window.history.state, "", url);
  }
  function clearDraft() {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    setTagInputs(emptyTagInputs);
    setDraftError("");
    removeOwnDraft(draftSnapshot, entry?.id, setError);
  }
  function closeEntry() {
    if (savingRef.current) return;
    if (entry && !quickStart && (hasTagInput || JSON.stringify(entry) !== baseEntry) && !window.confirm(ownWrites.current.has(`entry:${entry.id}`) && error ? "关闭编辑卡片？保存请求可能仍待同步，关闭不会撤回已提交的保存；之后尚未提交的修改将被放弃。" : "放弃当前尚未提交的编辑？已保存的历史复盘会保留。")) return;
    if (!quickStart) clearDraft();
    clearEntryRoute(); setEntry(null); setQuickStart(false); setEntryErrors([]);
  }
  function openEntry(item?: ReviewEntry) {
    if (savingRef.current) return;
    if (entry && (hasTagInput || JSON.stringify(entry) !== baseEntry) && !window.confirm("切换记录会放弃当前尚未提交的编辑，继续吗？")) return;
    if (entry) clearDraft();
    setQuickStart(!item);
    setBaseEntry(item ? JSON.stringify(item) : ""); setEntry(item ? structuredClone(item) : createReviewEntry(date || today(), stockFilter ? { market: stockFilter.market as "CN" | "US", code: stockFilter.code, name: state.entries.find((item) => item.code === stockFilter.code && item.market === stockFilter.market)?.name ?? "" } : undefined));
    setEntryErrors([]); setDraftSaved(false); setView("journal");
    setError("");
  }
  async function persistEntry(complete: boolean, keepOpen = false, source = entry) {
    if (!source) return null;
    const prepared = prepareReviewTags(source, tagInputs);
    if (Object.keys(prepared.errors).length) { setEntryErrors(Object.values(prepared.errors)); return null; }
    const next = { ...prepared.entry, status: complete ? "complete" as const : "draft" as const, updatedAt: new Date().toISOString() };
    const errors = validateReviewEntry(next, complete); setEntryErrors(errors);
    if (errors.length) return null;
    const saved = await commit((latest) => {
      const existing = latest.entries.find((item) => item.id === next.id);
      assertUnchanged(`entry:${next.id}`, existing, baseEntry, next);
      return { ...latest, entries: [next, ...latest.entries.filter((item) => item.id !== next.id)] };
    });
    if (!saved) return null;
    setQuickStart(false); clearDraft(); if (!keepOpen) clearEntryRoute(); setBaseEntry(JSON.stringify(next)); setEntry(keepOpen ? next : null);
    const message = complete && next.qualitativeReason !== undefined ? "定性复核已完成。已保留证券和缺价原因，不计算涨跌和盈亏。"
      : complete ? "复盘已完成。下一次记录时，继续检查你的交易规则。"
      : next.kind === "observation" && next.code && next.operationPrice == null
        ? "观察草稿已保存，未带入价格。完成时可补填观察价，或选择「仅定性复核」并说明原因。"
        : "草稿已保存到个人数据库，可以随时继续。";
    setNotice({ message, entryId: next.id });
    return next;
  }
  async function deriveRule() {
    if (rule && !window.confirm("放弃当前尚未保存的规则编辑，改为从这篇复盘提炼规则？")) return;
    const saved = await persistEntry(entry?.status === "complete", true);
    if (!saved) return;
    setRule(createTradingRule(saved)); setBaseRule(""); setRuleErrors([]); setReturnToEntry(true); setView("rules");
    setNotice("来源复盘已保存。把经验写成可检查的条件与动作，再保存为规则。");
  }
  async function createCustomRule() {
    if (rule && !window.confirm("放弃当前尚未保存的规则编辑，创建新的交易规则？")) return;
    const saved = await persistEntry(entry?.status === "complete", true);
    if (!saved) return;
    setRule({ ...createTradingRule(), sourceEntryId: saved.id }); setBaseRule(""); setRuleErrors([]); setReturnToEntry(true); setView("rules");
    setNotice("复盘草稿已保留。保存自定义规则后，会自动加入本次复盘的检查清单。");
  }
  async function persistRule() {
    if (!rule) return;
    const errors = validateTradingRule(rule); setRuleErrors(errors); if (errors.length) return;
    let updatedRule = rule;
    const saved = await commit((latest) => {
      const existing = latest.rules.find((item) => item.id === rule.id);
      if (rule.sourceEntryId && existing?.sourceEntryId !== rule.sourceEntryId
        && !latest.entries.some(item => item.id === rule.sourceEntryId)) {
        throw new Error("来源复盘已在其他窗口删除，请重新选择记录后创建规则。");
      }
      const next = { ...rule, version: baseRule ? (JSON.parse(baseRule) as TradingRule).version + 1 : 1, updatedAt: new Date().toISOString() };
      assertUnchanged(`rule:${rule.id}`, existing, baseRule, next);
      updatedRule = next;
      return { ...latest, rules: [next, ...latest.rules.filter((item) => item.id !== rule.id)] };
    });
    if (saved) {
      setRule(null);
      if (returnToEntry && entry && updatedRule.status !== "retired") {
        setEntry({ ...entry, ruleChecks: [...entry.ruleChecks.filter((check) => check.ruleId !== updatedRule.id), snapshotTradingRule(updatedRule)] });
        setDraftSaved(false); setView("journal"); setNotice("自定义规则已保存并加入本次检查。请选择执行结果，再保存复盘。");
      } else setNotice("规则已保存。历史复盘保留原版本，新记录可选择新版本进行检查。");
      setReturnToEntry(false);
    }
  }
  async function persistStrategy(strategy: TradingStrategy, base: string) {
    const saved = await commit((latest) => {
      const current = latest.strategies.find((item) => item.id === strategy.id);
      const next = { ...strategy, updatedAt: new Date().toISOString() };
      assertUnchanged(`strategy:${strategy.id}`, current, base, next);
      return { ...latest, strategies: [next, ...latest.strategies.filter((item) => item.id !== strategy.id)] };
    });
    if (saved) setNotice(strategy.status === "archived"
      ? "策略已停用。历史复盘与规则关联仍然保留。"
      : "策略已保存。下一篇复盘可直接载入策略与规则，历史名称与检查快照保持不变。");
    return saved;
  }
  async function removeEntry(item: ReviewEntry) {
    if (state.rules.some((r) => r.sourceEntryId === item.id)) { setError("这条复盘是交易规则的来源，需保留以便追溯。"); return; }
    if (!window.confirm(`删除“${item.title || "未命名复盘"}”？此操作无法撤销，建议先导出备份。`)) return;
    if (await commit((latest) => {
      if (latest.rules.some((r) => r.sourceEntryId === item.id)) throw new Error("该复盘已关联规则，不能删除。");
      const current = latest.entries.find((r) => r.id === item.id);
      if (current && JSON.stringify(current) !== JSON.stringify(item)) throw new Error("该记录已在其他窗口更新，请刷新后重试。");
      return { ...latest, entries: latest.entries.filter((r) => r.id !== item.id) };
    })) { if (entry?.id === item.id) { clearDraft(); setEntry(null); } setNotice("复盘记录已删除。"); }
  }

  function closeRule() {
    if (savingRef.current || !window.confirm("放弃未保存的规则编辑？")) return;
    setRule(null); if (returnToEntry) setView("journal"); setReturnToEntry(false);
  }

  async function readBackup(file: File) {
    const selection = ++importSelection.current;
    const userId = getAccountStorageStatus().userId;
    setImported(null);
    setImportError("");
    try {
      if (file.size > 8 * 1024 * 1024) throw new Error("备份文件不能超过 8 MiB。整包过大时，请在个人中心单独备份「复盘、规则与策略」。");
      const content = await file.text();
      if (selection !== importSelection.current) return;
      if (!userId || getAccountStorageStatus().userId !== userId) throw new Error("登录账户已变化，请重新选择文件。");
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch (reason) {
        if (reason instanceof SyntaxError) throw new Error("备份文件不是有效的 JSON，请重新选择从复盘页或个人中心导出的文件。");
        throw reason;
      }
      setImported(previewBackup(file.name, parseJournalBackup(parsed, userId), readJournal(accountStorage), userId));
    } catch (reason) {
      if (selection === importSelection.current) setImportError(`导入失败：${reason instanceof Error ? reason.message : "无效的备份文件"}`);
    }
  }

  async function confirmBackup() {
    if (!imported || !hasAdditions) return;
    if (getAccountStorageStatus().userId !== imported.userId) {
      setImported(null);
      setImportError("登录账户已变化，请重新选择文件。");
      return;
    }
    const saved = await commit((latest) => {
      const merged = mergeJournal(imported.base, imported.incoming).state;
      const current = JSON.stringify(latest);
      // An unacknowledged write may already be queued. Only retry its exact content.
      if (imported.submitted && current === JSON.stringify(merged)) return latest;
      if (current !== JSON.stringify(imported.base)) {
        setImported(previewBackup(imported.name, imported, latest, imported.userId));
        throw new Error("复盘数据已更新，已重新计算差异。请核对后再合并。");
      }
      setImported({ ...imported, submitted: true });
      return merged;
    });
    if (!saved) return;
    setNotice(`已导入 ${imported.addedEntries} 篇复盘、${imported.addedRules} 条规则、${imported.addedStrategies} 个策略。${imported.conflicts.length ? `${imported.conflicts.length} 项冲突保留当前账户版本，请保留原备份。` : ""}`);
    setImported(null);
  }
  const hasAdditions = imported && imported.addedEntries + imported.addedRules + imported.addedStrategies > 0;
  const readable = ready && !blocked;
  const firstVisit = !state.entries.length && !hasFilters;
  const savedEntry = readable && typeof notice !== "string" ? state.entries.find((item) => item.id === notice.entryId) : undefined;
  const editorTitle = entry?.status === "complete" ? "编辑已完成复盘" : "记录复盘";

  return <div className={styles.page}>
    <SiteBanner activePage="review" appearance={appearance} onToggleAppearance={toggleAppearance} statusText="复盘与规则 · 账户同步" />
    <main className={styles.main}>
      <header className={styles.hero}>
        <div>
          <h1>交易复盘</h1>
          <div className={styles.syncStatus}>
            <span role="status"><span>{saveStatus}</span><span>{checkStatus}</span></span>
            <button type="button" onClick={retryCheck}>核对版本</button>
          </div>
        </div>
        <button className={styles.primary} disabled={!ready || blocked || saving} onClick={() => openEntry()}>＋ 写一篇复盘</button>
      </header>
      {readable && <div className={styles.stats} role="group" aria-label="按统计筛选复盘">
        <button onClick={() => { resetFilters(); setStatus("complete"); revealJournal(); }}>
          <span>已完成复盘</span><strong>{totals.completed}<small> 篇</small></strong>
        </button>
        <button onClick={() => { resetFilters(); setStatus("draft"); revealJournal(); }}>
          <span>待完成草稿</span><strong>{draftCount}<small> 篇</small></strong>
        </button>
        <button disabled={!evaluated} onClick={() => showSample(evaluationFilter())}>
          <span>规则执行率</span>
          <strong>{percent(totals.executionRate)}<small>{evaluated ? `遵守 ${totals.followedChecks} / 已评价 ${evaluated} 次` : "暂无评价"}</small></strong>
        </button>
        <button data-due={due > 0} onClick={() => { resetFilters(); setDueOnly(true); revealJournal(); }}>
          <span>到期复核</span><strong>{due}<small> 篇</small></strong>
        </button>
      </div>}
      {notice && <p className={styles.notice} role="status">
        <span>{typeof notice === "string" ? notice : notice.message}
          {savedEntry && !visibleEntries.includes(savedEntry) && "当前列表未显示这篇复盘。"}
        </span>
        {savedEntry && <button type="button" disabled={saving} onClick={() => openEntry(savedEntry)}>查看刚保存的记录</button>}
        <button aria-label="关闭提示" onClick={() => setNotice("")}>×</button>
      </p>}
      {error && <div className={styles.error} role="alert">{error}{entry && <button onClick={() => download(JSON.stringify({ version: 1, entries: [entry], rules: state.rules, strategies: state.strategies }, null, 2), "复盘编辑备份.json")}>导出当前编辑</button>}{blocked && <button onClick={() => { try { download(accountStorage.getItem(JOURNAL_STORAGE_KEY) ?? "null", "复盘原始数据.json"); } catch { setError("账户数据暂不可读，无法导出。请稍后重试。"); } }}>备份原始数据</button>}</div>}
      <div className={styles.toolbar}>
        <WorkspaceTabs id="review" label="复盘工作区" sticky={false} tabs={[{ id: "journal", label: "复盘记录", count: readable ? state.entries.length : undefined }, { id: "strategies", label: "交易策略", count: readable ? state.strategies.length : undefined }, { id: "rules", label: "交易规则", count: readable ? state.rules.length : undefined }, { id: "insights", label: "复盘洞察" }]} value={view} onChange={setView} />
        <div className={styles.actions}><button disabled={!readable || saving} onClick={() => download(JSON.stringify(state, null, 2), `TrendSight-复盘-${today()}.json`)}>导出备份</button><button disabled={!readable || saving} onClick={() => fileRef.current?.click()}>导入备份</button>
          <input ref={fileRef} className={styles.hidden} type="file" disabled={!readable || saving} accept=".json,application/json" aria-label="导入复盘备份文件" onChange={(event) => {
            const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
            return readBackup(file);
          }} />
        </div>
      </div>
      {importError && <p role="alert" className={styles.error}>{importError}</p>}
      {imported && readable && <section className={styles.importBox} aria-label="复盘备份预览">
        <div>
          <strong>合并预览 · {imported.name}</strong>
          <p>{imported.archiveRevision === null
            ? "复盘单项备份 · 文件未标明来源账户，请核对后再合并。"
            : `账户存档 · 账户标识匹配 · 复盘版本 ${imported.archiveRevision}。仅提取复盘、规则与策略，不改动持仓、独立编辑草稿或其他数据。`}</p>
          <p role="status">{hasAdditions ? `新增 ${imported.addedEntries} 篇复盘、${imported.addedRules} 条规则、${imported.addedStrategies} 个策略` : "没有可新增的内容"} · {imported.duplicates} 项重复 · {imported.conflicts.length} 项冲突</p>
          {imported.divergentChecks > 0 && <p role="status">{imported.divergentChecks} 项检查的规则内容与当前同版本规则不同，保留原文，仅计入全部版本。</p>}
          {imported.submitted && <p role="status">合并已提交。同步中断时会重试，关闭预览不会撤回已提交的更改。</p>}
          {imported.conflicts.length > 0 && <details>
            <summary>查看冲突，保留当前账户版本</summary>
            <ul tabIndex={0} aria-label="备份冲突明细">{imported.conflicts.map((message, index) => <li key={index}>{message}</li>)}</ul>
          </details>}
        </div>
        <div className={styles.actions}>
          <button className={styles.primary} disabled={saving || !hasAdditions} onClick={confirmBackup}>确认合并</button>
          <button disabled={saving} onClick={() => setImported(null)}>{imported.submitted ? "关闭预览" : "取消"}</button>
        </div>
      </section>}
      <WorkspacePanel id="review" view="journal" active={view}>
        {!readable ? <p className={styles.empty} role="status">{blocked ? "复盘记录暂不可用，请先备份原始数据并核对账户版本。" : "正在读取你的复盘记录…"}</p> : <>
          {reviewOwner && <TradeIntelObservations key={reviewOwner} journal={state} userId={reviewOwner} saving={saving}
            onRelated={item => {
              resetFilters(); setStockFilter({ market: item.market, code: item.code }); revealJournal();
            }}
            onImport={async (preview, selected) => {
              const saved = await commit(latest => {
                const owner = getAccountStorageStatus().userId;
                if (owner === preview.userId && JSON.stringify(latest) !== JSON.stringify(preview.base)) setState(latest);
                return appendTradeIntel(preview, selected, latest, owner);
              });
              if (saved) {
                const ids = new Set(preview.rows.filter(row => selected.has(row.index)).map(row => row.entry.id));
                setNotice(`已新增 ${ids.size} 条 Trade Intel 观察草稿。未修改持仓和交易流水。`);
                showSample({ label: "本次导入的观察草稿", matches: item => ids.has(item.id) });
              }
              return saved;
            }} />}
          <div className={styles.journalGrid}>
            <aside className={styles.sidebar}>
              <button type="button" className={styles.calendarToggle} aria-expanded={calendarOpen}
                aria-controls="review-calendar" onClick={() => setCalendarOpen(open => !open)}>
                {date ? `已选日期 · ${date}` : "按日历筛选"}
                <span>{calendarOpen ? "收起日历 ▴" : "展开日历 ▾"}</span>
              </button>
              <div id="review-calendar">
                <ReviewCalendar month={month} onMonth={setMonth} entries={state.entries} date={date} onDate={(next) => {
                  setFromDate(""); setToDate(""); setDate(next === date ? "" : next);
                }} />
              </div>
              <details className={styles.guide}>
                <summary>复盘指南</summary>
                <ol><li>当时为什么操作？</li><li>遵守了哪些规则？</li><li>下次具体做什么？</li></ol>
                <p>设置复核日期后，可在「到期复核」回看原计划。</p>
              </details>
            </aside>
            <section ref={journalResults} className={styles.records} id="journal-results" tabIndex={-1} aria-label="历史复盘记录">
              {sample && <p className={styles.notice}>{sample.label}<button type="button" onClick={() => setSample(null)} aria-label="清除样本筛选">×</button></p>}
              {!firstVisit && <div className={styles.sectionHeading}>
                <div><h2>我的复盘</h2><p role="status">{hasFilters ? `筛选出 ${filtered.length} / ${state.entries.length} 篇` : `${filtered.length} 篇记录`}{stockFilter ? ` · ${stockFilter.code}` : ""}{date ? ` · ${date}` : ""}</p></div>
                {hasStockCodes && <button onClick={refresh} disabled={quotesLoading}>{quotesLoading ? "更新行情…" : "刷新最新价"}</button>}
              </div>}
              {!firstVisit && <div className={styles.filterPanel} role="group" aria-label="筛选复盘记录">
                <div className={styles.filters}>
                  <label className={styles.search}>搜索记录<input type="search" placeholder="股票、策略、标签或正文" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
                  <label>记录状态<AppSelect value={status} onChange={(e) => setStatus(e.target.value)}><SelectOption value="all">全部状态</SelectOption><SelectOption value="draft">草稿</SelectOption><SelectOption value="complete">已完成</SelectOption></AppSelect></label>
                  <label>市场<AppSelect value={market} onChange={(e) => setMarket(e.target.value as typeof market)}><SelectOption value="all">全部市场</SelectOption><SelectOption value="CN">A 股 / CNY</SelectOption><SelectOption value="US">美股 / USD</SelectOption></AppSelect></label>
                  <label>开始日期<input type="date" value={fromDate} aria-invalid={invalidDates} aria-describedby={invalidDates ? "review-date-error" : undefined} onChange={(e) => { setFromDate(e.target.value); setDate(""); }} /></label>
                  <label>结束日期<input type="date" value={toDate} aria-invalid={invalidDates} aria-describedby={invalidDates ? "review-date-error" : undefined} onChange={(e) => { setToDate(e.target.value); setDate(""); }} /></label>
                </div>
                <div className={styles.filterMeta}>
                  {state.entries.length > 0 && <div className={styles.kindSwitch} role="group" aria-label="记录类型筛选">
                    {(Object.keys(kindLabels) as (keyof typeof kindLabels)[]).map((key) => (
                      <button key={key} type="button" aria-pressed={kind === key} onClick={() => { setKind(key); setVisibleCount(20); }}>
                        {kindLabels[key]} <span>{kindCounts[key]}</span>
                      </button>
                    ))}
                  </div>}
                  <label><input type="checkbox" checked={dueOnly} onChange={(e) => setDueOnly(e.target.checked)} /> 只看待复核</label>
                  <button disabled={!hasFilters} onClick={resetFilters}>重置筛选</button>
                </div>
              </div>}
              {hasStockCodes && <details className={styles.guide}>
                <summary>涨跌与盈亏怎么算</summary>
                <p>操作后涨跌按标的原币种、未复权价格比较最新价和操作价。它不含分红或费用，拆股和除权会影响可比性。</p>
                <p>已实现净盈亏取自手填的成交和费用。草稿及未平仓交易暂不计入。</p>
              </details>}
              {quotesError && <p className={styles.error} role="status">{quotesError}</p>}
              {invalidDates ? <p id="review-date-error" role="alert" className={styles.error}>结束日期不能早于开始日期。请调整日期范围，或在日历中选择一天。</p>
                : !filtered.length ? <div className={styles.empty} data-welcome={firstVisit}>
                  {firstVisit && <svg aria-hidden="true" viewBox="0 0 108 80" width="108" height="80" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="19" y="14" width="54" height="59" rx="7" fill="var(--accent-soft)" transform="rotate(-10 46 43)" />
                    <g stroke="var(--apple-accent)">
                      <rect x="27" y="7" width="54" height="62" rx="6" fill="var(--apple-surface)" />
                      <path d="M37 20h22M37 27h13M37 54h23" />
                      <path d="m37 45 10-8 8 5 12-11m-6 0h6v6" stroke="var(--teal)" />
                      <path d="m66 59 2-9 20-20a4.6 4.6 0 0 1 7 7L75 57zM84 34l7 7" fill="var(--accent-soft)" />
                    </g>
                  </svg>}
                  <h3>{firstVisit ? "从第一篇复盘开始" : "没有符合条件的复盘"}</h3>
                  {!firstVisit && <p>调整筛选条件，或选择另一个日期。</p>}
                  {!firstVisit ? <button className={styles.primary} onClick={resetFilters}>查看全部复盘</button>
                    : <button disabled={blocked || saving} className={styles.primary} onClick={() => openEntry()}>记录一次交易或观察</button>}
                </div> : <div className={styles.recordList}>{visibleEntries.map((item) => {
                const quote = quotes[`${item.market}:${item.code.trim().toUpperCase()}`];
                const comparable = canCompareReviewQuote(item, quote, currentDate);
                const change = comparable ? priceChange(item.operationPrice, quote.price) : null;
                const metrics = tradeMetrics(item);
                const group = tradeGroup(item);
                return <article key={item.id} className={styles.record}>
                  <header><div className={styles.recordDate}><time>{item.date}</time><span data-complete={item.status === "complete"}>{item.status === "complete" ? "已完成" : "草稿"}</span>{dueNow(item) && <span>待复核</span>}</div><div className={styles.rowActions}><button aria-label={`编辑${item.title || "未命名复盘"}`} onClick={() => openEntry(item)}>编辑</button><button aria-label={`删除${item.title || "未命名复盘"}`} onClick={() => removeEntry(item)}>删除</button></div></header>
                  <h3><button onClick={() => openEntry(item)}>{item.title || "未命名复盘"}</button></h3>
                  <div className={styles.identity}>
                    {item.code && <a href={`/?stock=${encodeURIComponent(item.market === "US" ? `US:${item.code}` : item.code)}`}>{item.name || item.code} <span>{item.name && `${item.code} · `}{item.market === "US" ? "美股" : "A 股"} ↗</span></a>}
                    {item.code ? <span>{operationLabels[item.operation]}</span> : <details className={styles.trackingGuide}>
                      <summary>{item.kind === "observation" ? "市场观察" : operationLabels[item.operation]}</summary>
                      <p>填写标的与操作时价格后可跟踪涨跌。</p>
                    </details>}
                    {item.setup && <span>{item.setup}</span>}
                  </div>
                  {item.qualitativeReason !== undefined
                    ? <p className={styles.lesson}>仅定性复核，不计算涨跌和盈亏。{item.qualitativeReason.trim() || "待补充缺价原因"}</p>
                    : (item.code || item.kind === "trade" || item.operationPrice != null) && <div className={styles.priceStrip}>
                    <div><span>{item.quoteTime ? "观察参考价" : "操作时价格"}</span><strong>{money(item.operationPrice, item.market)}</strong></div>
                    <div><span>{quote?.stale ? "上次行情价" : "最新行情价"}</span><strong>{money(quote?.price ?? null, item.market)}</strong></div>
                    <div><span>{item.quoteTime ? "观察报价后涨跌" : "操作后标的涨跌"}</span><strong data-direction={change && change.percent > 0 ? "up" : change && change.percent < 0 ? "down" : ""}>{change ? `${signed(change.percent)}%` : "—"}</strong>{change && <small>{signed(change.amount, 4)} {item.market === "US" ? "USD" : "CNY"}</small>}</div>
                    {group && <div>
                      <span>{item.status === "draft" ? "净盈亏试算" : "已实现净盈亏"}</span>
                      <strong data-direction={metrics.netPnl == null ? "" : metrics.netPnl > 0 ? "up" : metrics.netPnl < 0 ? "down" : ""}>{money(metrics.netPnl, item.market, 2)}</strong>
                      <small>{group === "closed" ? "按手动录入成交计算" : group === "draft" ? "草稿 · 未计入统计" : tradeGroupLabels[group]}</small>
                    </div>}
                  </div>}
                  {item.qualitativeReason === undefined && (item.code || item.quoteTime || quote) && <p className={styles.quoteTime}>{item.quoteTime && <span>观察报价 · {item.quoteTime}</span>}{quote ? `${quote.stale ? "上次行情" : "行情时点"} · ${quote.updatedAt || "数据源未提供"}${!comparable ? " · 行情时点不足或原观察报价过期，暂不计算涨跌" : ""}` : item.code && (quotesLoading ? "正在获取最新行情…" : "暂无可用行情，可稍后刷新")}</p>}
                  {item.thesis && item.thesis !== item.title && <details className={styles.thesis}><summary>{item.kind === "observation" ? "观察依据" : "决策依据"}</summary><p>{item.thesis}</p></details>}
                  {item.lesson && (item.lesson.length > 120 || item.lesson.includes("\n")
                    ? <details className={styles.thesis}><summary>核心经验</summary><p>{item.lesson}</p></details>
                    : <p className={styles.lesson}>{item.lesson}</p>)}
                  {item.nextAction && <p className={styles.next}><span>下一步</span>{item.nextAction}</p>}
                  <ReviewFollowUp key={`${reviewOwner}:${item.id}:${item.updatedAt}`} entry={item} today={currentDate} disabled={saving || blocked}
                    onSubmit={async (action, result, nextDate, decision) => {
                      if (reviewOwner !== getAccountStorageStatus().userId) {
                        setError("登录账户已变化，请在当前账户重新打开复盘。");
                        return false;
                      }
                      const saved = await commit((latest) => {
                        const current = latest.entries.find((record) => record.id === item.id);
                        const next = followUpReview(item, action, result, nextDate, decision);
                        assertUnchanged(`entry:${item.id}`, current, JSON.stringify(item), next);
                        return { ...latest, entries: latest.entries.map((record) => record.id === item.id ? next : record) };
                      });
                      if (saved) setNotice(action === "done" ? "复核已完成，原计划和核对结果已保留。" : `已安排 ${nextDate} 再次复核。`);
                      return saved;
                    }} />
                  <div className={styles.tags}>{[...new Set(item.tags)].map((tag) => <button key={tag} onClick={() => setSearch(tag)}>#{tag}</button>)}{[...new Set(item.mistakes)].map((tag) => <button key={tag} data-mistake onClick={() => setSearch(tag)}>{tag}</button>)}{item.ruleChecks.length > 0 && <span>规则检查 {item.ruleChecks.filter((c) => c.result !== "pending").length}/{item.ruleChecks.length}</span>}</div>
                </article>;
              })}</div>}
              {filtered.length > visibleCount && <button className={styles.loadMore} onClick={() => setVisibleCount((count) => count + 20)}>加载更多记录 · 还有 {filtered.length - visibleCount} 篇</button>}
            </section>
          </div>
        </>}
      </WorkspacePanel>
      <WorkspacePanel id="review" view="strategies" active={view}><StrategyLibrary strategies={state.strategies} rules={state.rules} entries={state.entries} onSave={persistStrategy} disabled={!ready || blocked || saving} onOpenEntry={openEntry} /></WorkspacePanel>
      <WorkspacePanel id="review" view="rules" active={view}>
        <div className={styles.sectionHeading}><h2>交易规则</h2><button disabled={!ready || blocked || saving} className={styles.primary} onClick={() => { if (rule && !window.confirm("放弃当前规则编辑并新建？")) return; setRule(createTradingRule()); setBaseRule(""); setRuleErrors([]); setReturnToEntry(false); }}>＋ 新建规则</button></div>

        {!state.rules.length && !rule && <div className={styles.empty}><h3>还没有交易规则</h3><p>从复盘结论中提炼规则，可保留来源记录。</p></div>}
        {view === "rules" && state.rules.length > 0 && <div className={styles.ruleFilters}>
          <label>搜索规则<input type="search" placeholder="名称、类别、条件或动作" value={ruleQuery} onChange={(event) => setRuleQuery(event.target.value)} /></label>
          <label>规则状态<AppSelect value={ruleFilter} onChange={(event) => setRuleFilter(event.target.value as typeof ruleFilter)}>
            <SelectOption value="all">全部状态</SelectOption>
            {Object.entries(ruleStatusLabels).map(([value, label]) => <SelectOption key={value} value={value}>{label}</SelectOption>)}
          </AppSelect></label>
          <span role="status">{visibleRules.length} / {state.rules.length} 条规则</span>
          {(ruleQuery || ruleFilter !== "all") && <button onClick={() => { setRuleQuery(""); setRuleFilter("all"); }}>清除规则筛选</button>}
        </div>}
        {view === "rules" && state.rules.length > 0 && !visibleRules.length && <p className={styles.empty}>没有符合筛选条件的规则</p>}
        <div className={styles.rulesGrid}>{visibleRules.map((item) => {
          const source = state.entries.find((e) => e.id === item.sourceEntryId);
          return <article className={styles.ruleCard} key={item.id}><div className={styles.ruleMeta}><span>{categoryLabels[item.category]} · {ruleStatusLabels[item.status]}</span><span>v{item.version}</span></div><h3>{item.title}</h3><dl><dt>如果</dt><dd>{item.condition}</dd><dt>那么</dt><dd>{item.action}</dd><dt>失效条件</dt><dd>{item.invalidation}</dd></dl><RuleScores rule={item} entries={state.entries} onShow={showSample} /><div className={styles.actions}><button onClick={() => { if (rule && !window.confirm("放弃当前规则编辑？")) return; setRule(structuredClone(item)); setBaseRule(JSON.stringify(item)); setRuleErrors([]); setReturnToEntry(false); }}>编辑规则</button>{source && <button onClick={() => openEntry(source)}>查看来源复盘 ↗</button>}</div></article>;
        })}</div>
      </WorkspacePanel>
      <WorkspacePanel id="review" view="insights" active={view}>
        <div className={styles.sectionHeading}><div><h2>复盘洞察</h2><p>按原币统计所有已完成复盘中费用明确的完整平仓交易。</p></div></div>
        <div className={styles.rulesGrid}>{view === "insights" && (["CN", "US"] as const).map((market) =>
          <MarketSamples key={market} market={market} entries={state.entries} onShow={showSample} onEdit={openEntry} />)}</div>
        <div className={styles.rulesGrid}><PatternList title="反复出现的执行偏差" entries={state.entries} field="mistakes" onSelect={(tag) => showPattern("mistakes", tag)} /><PatternList title="我的策略与观察标签" entries={state.entries} field="tags" onSelect={(tag) => showPattern("tags", tag)} /></div>
        <div className={styles.insightLink}><span>规则执行率只衡量执行情况，不能预测收益。</span><button onClick={() => setView("rules")}>查看我的交易规则 →</button></div>
      </WorkspacePanel>
      <ReviewDialog open={Boolean(rule)} title={baseRule ? "编辑交易规则" : "新建交易规则"} onClose={closeRule} busy={saving}>
        {rule && <AccountConflicts />}
        {rule && <form className={styles.ruleForm} onSubmit={(e) => { e.preventDefault(); void persistRule(); }}>
          {error && <p ref={saveError} className={styles.error} role="alert">{error}</p>}
          {ruleErrors.length > 0 && <ul className={styles.error} role="alert">{ruleErrors.map((text) => <li key={text}>{text}</li>)}</ul>}
          <fieldset className={styles.formGrid} disabled={saving}>
            <label className={styles.wide}><span>规则名称 <small>必填</small></span><input required maxLength={120} value={rule.title} onChange={(e) => setRule({ ...rule, title: e.target.value })} placeholder="例如，等待回踩确认" /></label>
            <label>规则类别<AppSelect value={rule.category} onChange={(e) => setRule({ ...rule, category: e.target.value as TradingRule["category"] })}>{Object.entries(categoryLabels).map(([value, label]) => <SelectOption key={value} value={value}>{label}</SelectOption>)}</AppSelect></label>
            <label>使用状态<AppSelect value={rule.status} onChange={(e) => setRule({ ...rule, status: e.target.value as TradingRule["status"] })}>{Object.entries(ruleStatusLabels).map(([value, label]) => <SelectOption key={value} value={value}>{label}</SelectOption>)}</AppSelect></label>
            <label><span>适用 / 触发条件 <small>必填</small></span><textarea required maxLength={4000} value={rule.condition} onChange={(e) => setRule({ ...rule, condition: e.target.value })} placeholder="什么情况下执行？" /></label>
            <label><span>具体执行动作 <small>必填</small></span><textarea required maxLength={4000} value={rule.action} onChange={(e) => setRule({ ...rule, action: e.target.value })} placeholder="何时做什么？" /></label>
            <label className={styles.wide}><span>例外 / 失效条件 <small>必填</small></span><textarea required maxLength={4000} value={rule.invalidation} onChange={(e) => setRule({ ...rule, invalidation: e.target.value })} placeholder="什么情况下停止或重新评估？" /></label>
          </fieldset><div className={styles.actions}><button type="submit" disabled={saving} className={styles.primary}>{saving ? "保存中…" : "保存规则"}</button><button type="button" disabled={saving} onClick={closeRule}>取消</button></div>
        </form>}
      </ReviewDialog>
      <ReviewDialog open={Boolean(entry) && !rule} title={entry?.code && !quickStart ? `${editorTitle} · ${entry.market === "US" ? "美股" : "A 股"} ${entry.code}` : editorTitle} onClose={closeEntry} busy={saving}>
        {entry && <div className={styles.editor}>
          <p className={draftError ? styles.error : styles.draftStatus} role="status">{saving ? "正在保存到个人数据库…" : draftError || (quickStart ? "选择后自动暂存到账户" : !hasTagInput && JSON.stringify(entry) === baseEntry ? "本条记录已保存" : draftSaved ? "编辑草稿已保存 · 提交后进入历史记录" : "编辑内容将自动暂存到账户")}</p>
          {error && <p ref={saveError} className={styles.error} role="alert">{error}</p>}
          <AccountConflicts />
          {changedElsewhere && <details className={styles.followUp}>
            <summary>此记录已在其他窗口更新，请对照后再保存</summary>
            <AccountDifference local={entry} server={latestEntry} />
            <button type="button" onClick={() => download(JSON.stringify({ ...state, entries: [entry] }, null, 2), "复盘编辑备份.json")}>导出本机编辑</button>
            {latestEntry && <button type="button" onClick={() => openEntry(latestEntry)}>重新打开账户版本</button>}
          </details>}
          <ReviewEditor key={entry.id} quickStart={quickStart} observationDate={currentDate}
            tagInputs={tagInputs} onTagInputsChange={(next) => { setTagInputs(next); setDraftSaved(false); setDraftError(""); }}
            quote={observationQuote} unavailableQuoteTime={!observationQuote ? entryQuote?.updatedAt : undefined}
            onQuickSave={(next) => void persistEntry(false, false, next)} entry={entry} strategies={state.strategies} rules={state.rules} saving={saving} onCreateRule={createCustomRule} onChange={(next) => { setQuickStart(false); setEntry(next); setDraftSaved(false); setDraftError(""); }}
            onSave={persistEntry} onCancel={closeEntry} onDeriveRule={deriveRule} errors={entryErrors} />
        </div>}
      </ReviewDialog>
      <footer className={styles.footer}>
        <span>离开前请确认顶部保存状态。行情可能延迟。</span>
        <details className={styles.guide}><summary>同步与备份说明</summary>
          <p>本页导出复盘单项备份（v1），含已载入的全部复盘、已保存草稿、规则和策略，不含独立编辑草稿或来源账户标识。</p>
          <p>可导入单项备份或同一账户的已确认数据整包。只合并预览中的新增项，冲突保留账户版本，不会删除记录。</p>
        </details>
      </footer>
    </main>
  </div>;
}

function ReviewCalendar({ month, onMonth, entries, date, onDate }: { month: string; onMonth: (value: string) => void; entries: ReviewEntry[]; date: string; onDate: (value: string) => void }) {
  if (!month) return null;
  const [year, m] = month.split("-").map(Number);
  const offset = (new Date(year, m - 1, 1).getDay() + 6) % 7;
  const days = new Date(year, m, 0).getDate();
  const current = today();
  const counts = new Map<string, number>();
  let total = 0;
  for (const entry of entries) {
    if (entry.date.slice(0, 7) !== month) continue;
    counts.set(entry.date, (counts.get(entry.date) ?? 0) + 1);
    total++;
  }
  const move = (n: number) => { const next = new Date(year, m - 1 + n, 1); onMonth(`${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}`); };
  return <section className={styles.calendar} aria-label="复盘日历">
    <header>
      <button aria-label="上个月" onClick={() => move(-1)}>‹</button>
      <strong aria-live="polite">{year} 年 {m} 月</strong>
      <button aria-label="下个月" onClick={() => move(1)}>›</button>
    </header>
    <div className={styles.calendarGrid}>
      {["一", "二", "三", "四", "五", "六", "日"].map((d) => <span key={d}>{d}</span>)}
      {Array.from({ length: offset }, (_, i) => <span key={`blank-${i}`} />)}
      {Array.from({ length: days }, (_, i) => {
        const day = `${month}-${String(i + 1).padStart(2, "0")}`;
        const count = counts.get(day) ?? 0;
        const label = `${day}，${count} 篇复盘`;
        return <button key={day} aria-label={label} title={label} aria-pressed={date === day}
          aria-current={day === current ? "date" : undefined} data-today={day === current} data-recorded={count > 0} onClick={() => onDate(day)}>
          {i + 1}{count > 0 && <i aria-hidden="true" />}
        </button>;
      })}
    </div>
    <p>{m} 月共 {total} 篇 · {counts.size} 天有记录</p>
    <button className={styles.calendarReset} onClick={() => { onMonth(today().slice(0, 7)); onDate(""); }}>回到本月 · 清除日期筛选</button>
  </section>;
}

function PatternList({ title, entries, field, onSelect }: { title: string; entries: ReviewEntry[]; field: "mistakes" | "tags"; onSelect: (value: string) => void }) {
  const counts = new Map<string, number>();
  entries.forEach((entry) => [...new Set(entry[field])].forEach((tag) => counts.set(tag, (counts.get(tag) ?? 0) + 1)));
  const rows = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8);
  return <section className={styles.ruleCard}><h3>{title}</h3>{rows.length ? <div className={styles.patterns}>{rows.map(([tag, count]) => <button key={tag} onClick={() => onSelect(tag)}><span>{tag}</span><span>{count} 篇 ↗</span><i style={{ width: `${count / rows[0][1] * 100}%` }} /></button>)}</div> : <p className={styles.scope}>{field === "mistakes" ? "尚未记录失误标签" : "尚未记录复盘标签"}</p>}</section>;
}
