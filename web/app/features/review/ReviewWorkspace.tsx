"use client";

import { accountStorage, flushAccountStorageKey, getAccountStorageStatus, getConfirmedAccountEntry, isAccountStorageKeyPending, subscribeAccountStorageChanges } from "../../lib/accountStorage";

import { useEffect, useRef, useState } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import SiteBanner from "../../components/SiteBanner";
import { useAppearance } from "../../components/AppearanceProvider";
import { WorkspacePanel, WorkspaceTabs } from "../../components/WorkspaceTabs";
import { useWorkspaceView } from "../../hooks/useWorkspaceView";
import { parseStockRoute } from "../../lib/security";
import { isNetworkFailure } from "../../lib/networkRecovery";
import { appendTradeIntel } from "../../lib/tradeIntel";
import { backupFilename, journalBackup, journalCounts, journalSourceId } from "../../lib/backupFiles";
import {
  entryIdentity, latestImports, planJournalImport, planWithdrawal, previewWithdrawal,
  recordJournalImport, withdrawJournalImport, type Withdrawal,
} from "../../lib/journalImport";
import {
  nextReviewDate, followUpReview, JOURNAL_STORAGE_KEY, createReviewEntry, createTradingRule, emptyJournal, journalStats,
  canCompareReviewQuote, parseJournalBackup, parseEditingReviewEntry, priceChange, readJournal, saveJournal, snapshotTradingRule, tradeGroup, tradeGroupLabels, tradeMetrics,
  formatReviewMetric, reviewComplete, reviewInPerformance, reviewTradeIssues, validateReviewEntry, validateTradingRule, type JournalState, type ReviewEntry, type TradingRule, type TradingStrategy,
} from "../../lib/tradingJournal";
import { AccountConflicts, AccountDifference } from "../../components/AccountSync";
import { useJournalCheck } from "./useJournalCheck";
import { poolReviewContext } from "../screener/researchPoolEvidence";
import ReviewFollowUp from "./ReviewFollowUp";
import { MarketSamples, RuleScores, evaluationFilter, type SampleFilter } from "./ReviewInsights";
import ReviewEditor, { type ReviewEditorMode } from "./ReviewEditor";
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
type DeletedReview = { item: ReviewEntry; index: number; userId: string; expires: number };
const batchTime = (stamp: string) => new Date(stamp).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + " 北京时间";
type BackupFile = ReturnType<typeof parseJournalBackup> & { sourceMatch?: boolean };
type BackupPreview = BackupFile & ReturnType<typeof planJournalImport> & {
  name: string;
  userId: string;
  submitted?: JournalState;
  base: JournalState;
  keep: Set<string>;
};

function previewBackup(name: string, { incoming, archiveRevision, metadata, sourceMatch }: BackupFile, base: JournalState, userId: string, keep = new Set<string>()): BackupPreview {
  const plan = planJournalImport(base, incoming, keep);
  if (plan.overLimit) throw new Error("合并后的复盘超过账户 2 MiB 保存上限，请减少导入记录后重试。尚未提交更改。");
  return { name, userId, incoming, archiveRevision, metadata, sourceMatch, base, keep, ...plan };
}

function decodeDraft(raw: string) {
  const draft = JSON.parse(raw);
  const entry = parseEditingReviewEntry(draft.entry);
  const base = typeof draft.base === "string" && draft.base ? parseEditingReviewEntry(JSON.parse(draft.base)) : null;
  if (base && base.id !== entry.id) throw new Error("草稿与原记录不匹配");
  const oldQuickNote = draft.mode === undefined && entry.kind === "observation" && !entry.title && entry.thesis && !entry.lesson && !entry.nextAction;
  const mode: ReviewEditorMode = !base && (draft.mode === entry.kind || oldQuickNote) ? entry.kind : "full";
  const field = typeof draft.field === "string" && draft.field.length <= 240 ? draft.field : "";
  return { entry, base: base ? JSON.stringify(base) : "", mode, field, collapsed: draft.collapsed === true };
}

type DraftSnapshot = { raw: string | null; id?: string; userId?: string | null };

async function writeEditingDraft(
  snapshot: { current: DraftSnapshot }, userId: string | null,
  draft: ReturnType<typeof decodeDraft>, tags: typeof emptyTagInputs,
) {
  const prepared = prepareReviewTags(draft.entry, tags);
  const tagError = prepared.errors.tagInput || prepared.errors.mistakeInput;
  if (tagError) throw new Error(`本次更改未暂存。${tagError}`);
  try { parseEditingReviewEntry(prepared.entry); }
  catch (reason) { throw new Error(`本次更改未暂存。请修正后重试。${reason instanceof Error ? reason.message : ""}`); }
  if (!userId || userId !== getAccountStorageStatus().userId || (snapshot.current.userId && snapshot.current.userId !== userId)
    || snapshot.current.raw !== accountStorage.getItem(draftKey)) {
    throw new Error("账户或草稿已在其他窗口更新，本次更改未暂存。请核对后保存正文。");
  }
  const next = { ...draft, entry: prepared.entry };
  const raw = JSON.stringify(next);
  try {
    accountStorage.setItem(draftKey, raw);
    snapshot.current = { raw, id: draft.entry.id, userId };
    await flushAccountStorageKey(draftKey);
  } catch { throw new Error("编辑暂存尚未同步到个人数据库，内容仍保留，请重试账户同步。"); }
  if (userId !== getAccountStorageStatus().userId || snapshot.current.raw !== raw || accountStorage.getItem(draftKey) !== raw) {
    throw new Error("账户或草稿已变化，请核对后再继续。");
  }
  return next;
}

function removeOwnDraft(snapshot: { current: DraftSnapshot }, id: string | undefined, onError: (message: string) => void) {
  try {
    const prior = snapshot.current;
    if (!prior.raw || prior.id !== id || !prior.userId || prior.userId !== getAccountStorageStatus().userId || accountStorage.getItem(draftKey) !== prior.raw) return;
    accountStorage.removeItem(draftKey);
    snapshot.current = { raw: null };
    void flushAccountStorageKey(draftKey).catch(() => onError("编辑草稿清理尚未同步，请重试账户同步。"));
  } catch { onError("编辑草稿清理失败，请重试账户同步。"); }
}

const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
const money = (value: number | null, market: string, precision = 4) => value == null ? "—" : `${market === "US" ? "$" : "¥"}${formatReviewMetric(value, precision, false, 2)}`;
const percent = (value: number | null) => value == null ? "—" : `${value.toFixed(1)}%`;
const signed = (value: number, precision = 2) => formatReviewMetric(value, precision, true, 2);

function download(content: string, name: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name.startsWith("TrendSight-") ? name : backupFilename(name.replace(/\.json$/, ""));
  link.click();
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
  const [mode, setMode] = useState<ReviewEditorMode>("full");
  const [lastField, setLastField] = useState("");
  const [paused, setPaused] = useState<ReturnType<typeof decodeDraft> | null>(null);
  const [collapsing, setCollapsing] = useState(false);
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
  const [editsAfterReceipt, setEditsAfterReceipt] = useState(false);
  const [draftError, setDraftError] = useState("");
  const draftSnapshot = useRef<DraftSnapshot>({ raw: null });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const ownWrites = useRef(new Map<string, string>());
  const pendingEntry = useRef<{ userId: string; value: string; keepOpen: boolean; input: ReviewEntry; tags: typeof tagInputs } | null>(null);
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
  const [preparing, setPreparing] = useState(false);
  const [withdrawal, setWithdrawal] = useState<(Withdrawal & { userId: string; checked: Set<string> }) | null>(null);
  const [deleted, setDeleted] = useState<DeletedReview[]>([]);
  const [importError, setImportError] = useState("");
  const importSelection = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const journalResults = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!deleted.length) return;
    const timer = setTimeout(() => {
      const now = Date.now();
      setDeleted(items => items.filter(item => item.expires > now));
    }, Math.max(0, deleted[0].expires - Date.now()));
    return () => clearTimeout(timer);
  }, [deleted]);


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
          draftSnapshot.current = { raw: rawDraft, id: cached?.entry.id, userId: getAccountStorageStatus().userId };
          const recovered = cached?.entry;
          const requested = requestedId || url.searchParams.get("compose") === "1";
          const useRecovered = recovered && requested && (requestedId === recovered.id || !window.confirm("打开此记录会替换上次尚未提交的编辑草稿。是否继续？取消将恢复原草稿。"));
          if (useRecovered) {
            setEntry(recovered); setBaseEntry(cached?.base ?? "");
            setMode(cached?.mode ?? "full"); setLastField(cached?.field ?? ""); setDraftSaved(true);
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
              if (cached.collapsed) setPaused(cached);
              else {
                setEntry(recovered); setBaseEntry(cached.base);
                setMode(cached.mode); setLastField(cached.field); setDraftSaved(true);
                setNotice("已恢复上次未提交的编辑，请检查后保存。");
              }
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
      if ((key !== JOURNAL_STORAGE_KEY && key !== draftKey) || savingRef.current || isAccountStorageKeyPending(key)) return;
      try {
        const userId = getAccountStorageStatus().userId;
        const confirmed = getConfirmedAccountEntry(key);
        if (!userId || !confirmed || confirmed.value !== accountStorage.getItem(key)) return;
        if (key === draftKey) {
          const prior = draftSnapshot.current;
          if (!entry || prior.userId !== userId || prior.id !== entry.id || !prior.raw || prior.raw !== confirmed.value) return;
          const prepared = prepareReviewTags(entry, tagInputs);
          if (!Object.keys(prepared.errors).length && JSON.stringify(decodeDraft(prior.raw).entry) === JSON.stringify(prepared.entry)) {
            setDraftSaved(true); setDraftError("");
          }
          return;
        }
        const latest = readJournal(accountStorage);
        setState(latest);
        setBlocked(false);
        if (blocked) setError("");
        const saved = latest.entries.find((item) => item.id === editingId);
        const submission = pendingEntry.current;
        if (entry && saved && submission?.userId === userId && submission.value === JSON.stringify(saved)) {
          // Only this exact version was acknowledged. Retain subsequent edits
          // with the receipt as their new conflict baseline.
          pendingEntry.current = null;
          const prepared = prepareReviewTags(submission.input, submission.tags);
          const matches = !Object.keys(prepared.errors).length &&
            JSON.stringify({ ...prepared.entry, status: saved.status, updatedAt: saved.updatedAt }) === submission.value;
          setBaseEntry(submission.value);
          setError(""); setEntryErrors([]);
          if (matches) {
            if (draftTimer.current) clearTimeout(draftTimer.current);
            removeOwnDraft(draftSnapshot, saved.id, setError);
            setTagInputs(emptyTagInputs); setDraftError(""); setDraftSaved(false);
            setEntry(submission.keepOpen ? saved : null);
            setQuickStart(false);
            setNotice({ message: "同步已确认，复盘已保存。", entryId: saved.id });
          } else {
            setEditsAfterReceipt(true); setDraftError(""); setDraftSaved(false);
            setEntry({ ...submission.input, status: saved.status, updatedAt: saved.updatedAt });
            setNotice({ message: "上次提交已保存，仅后续修改尚未提交。", entryId: saved.id });
          }
          return;
        }
        if (reason !== "merged") {
          setNotice("账户记录已更新。正在编辑的内容仍保留，保存时会检查冲突。");
          return;
        }
        setError("");
        setNotice("独立修改已合并并保存。");
        // Acknowledging a merge must never erase typing that happened after the original save.
        if (saved && ownWrites.current.get(`entry:${saved.id}`) === JSON.stringify(saved)) {
          setBaseEntry(JSON.stringify(saved));
          setEntry((current) => current?.id === saved.id ? { ...current, status: saved.status, updatedAt: saved.updatedAt } : current);
        }
        const savedRule = latest.rules.find((item) => item.id === ruleId);
        if (savedRule && ownWrites.current.get(`rule:${savedRule.id}`) === JSON.stringify(savedRule)) setBaseRule(JSON.stringify(savedRule));
      } catch { setBlocked(true); setError("其他窗口的数据无法读取，已暂停写入。"); }
    };
    return subscribeAccountStorageChanges(storageChanged);
  }, [editingId, ruleId, blocked, entry, tagInputs]);

  const saveError = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) saveError.current?.scrollIntoView({ block: "start" });
  }, [error]);

  useEffect(() => {
    if (!ready || blocked || !entry || saving || quickStart || collapsing) return;
    if (!hasTagInput && JSON.stringify(entry) === baseEntry) {
      removeOwnDraft(draftSnapshot, entry.id, setError);
      return;
    }
    const userId = getAccountStorageStatus().userId;
    let current = true;
    draftTimer.current = setTimeout(async () => {
      try {
        await writeEditingDraft(draftSnapshot, userId, { entry, base: baseEntry, mode, field: lastField, collapsed: false }, tagInputs);
        if (current) { setDraftSaved(true); setDraftError(""); }
      } catch (reason) { if (current) setDraftError(reason instanceof Error ? reason.message : "编辑暂存失败，请重试。"); }
    }, 700);
    return () => { current = false; if (draftTimer.current) clearTimeout(draftTimer.current); };
  }, [entry, tagInputs, hasTagInput, baseEntry, ready, saving, quickStart, blocked, mode, lastField, collapsing]);

  useEffect(() => {
    if ((!entry || quickStart || (draftSaved && !draftError)) && !rule) return;
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [entry, rule, quickStart, draftSaved, draftError]);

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
    (status === "all" || (status === "complete" ? reviewComplete(item) : !reviewComplete(item))) && (market === "all" || item.market === market) &&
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
  const draftCount = totals.drafts;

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
    pendingEntry.current = null;
    setEditsAfterReceipt(false);
    if (draftTimer.current) clearTimeout(draftTimer.current);
    setTagInputs(emptyTagInputs);
    setDraftError("");
    removeOwnDraft(draftSnapshot, entry?.id, setError);
  }
  function closeEntry() {
    if (savingRef.current || collapsing) return;
    if (entry && !quickStart && (hasTagInput || JSON.stringify(entry) !== baseEntry) && !window.confirm(ownWrites.current.has(`entry:${entry.id}`) && error ? "关闭编辑卡片？保存请求可能仍待同步，关闭不会撤回已提交的保存；之后尚未提交的修改将被放弃。" : "放弃当前尚未提交的编辑？已保存的历史复盘会保留。")) return;
    if (!quickStart) clearDraft();
    clearEntryRoute(); setEntry(null); setQuickStart(false); setEntryErrors([]);
  }
  async function collapseDraft() {
    if (!entry || quickStart || savingRef.current || collapsing) return;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    setCollapsing(true);
    try {
      const stored = await writeEditingDraft(draftSnapshot, reviewOwner, { entry, base: baseEntry, mode, field: lastField, collapsed: true }, tagInputs);
      setPaused(stored); setEntry(null); setEntryErrors([]); setTagInputs(emptyTagInputs);
      setDraftError(""); setNotice(""); clearEntryRoute(); setView("journal");
    } catch (reason) {
      setDraftError(reason instanceof Error ? reason.message : "暂存失败，已保留输入。");
    } finally { setCollapsing(false); }
  }
  function resumeDraft() {
    const prior = draftSnapshot.current;
    if (!paused || !prior.userId || prior.userId !== getAccountStorageStatus().userId || prior.raw !== accountStorage.getItem(draftKey)) {
      setError("账户或暂存内容已变化，请刷新后核对。"); return;
    }
    setEntry(paused.entry); setBaseEntry(paused.base); setMode(paused.mode); setLastField(paused.field);
    setQuickStart(false); setPaused(null); setDraftSaved(true); setError(""); setView("journal");
  }
  function openEntry(item?: ReviewEntry) {
    if (savingRef.current) return;
    if (paused) {
      if (item?.id === paused.entry.id) return resumeDraft();
      if (!window.confirm("打开其他记录会替换已收起的暂存内容。是否继续？")) return;
      removeOwnDraft(draftSnapshot, paused.entry.id, setError);
      setPaused(null);
    }
    if (entry && (hasTagInput || JSON.stringify(entry) !== baseEntry) && !window.confirm("切换记录会放弃当前尚未提交的编辑，继续吗？")) return;
    if (entry) clearDraft();
    setMode("full"); setLastField(""); setEditsAfterReceipt(false);
    setQuickStart(!item);
    setBaseEntry(item ? JSON.stringify(item) : ""); setEntry(item ? structuredClone(item) : createReviewEntry(date || today(), stockFilter ? { market: stockFilter.market as "CN" | "US", code: stockFilter.code, name: state.entries.find((item) => item.code === stockFilter.code && item.market === stockFilter.market)?.name ?? "" } : undefined));
    setEntryErrors([]); setDraftSaved(false); setView("journal");
    setError("");
  }
  async function persistEntry(complete: boolean, keepOpen = false, source = entry) {
    if (!source) return null;
    const userId = getAccountStorageStatus().userId;
    if (!userId || userId !== reviewOwner) { setError("登录账户已变化，请在当前账户重新打开复盘。"); return null; }
    const prepared = prepareReviewTags(source, tagInputs);
    if (Object.keys(prepared.errors).length) { setEntryErrors(Object.values(prepared.errors)); return null; }
    const next = { ...prepared.entry, status: complete ? "complete" as const : "draft" as const, updatedAt: new Date().toISOString() };
    const errors = validateReviewEntry(next, complete); setEntryErrors(errors);
    if (errors.length) return null;
    const saved = await commit((latest) => {
      const existing = latest.entries.find((item) => item.id === next.id);
      assertUnchanged(`entry:${next.id}`, existing, baseEntry, next);
      pendingEntry.current = { userId, value: JSON.stringify(next), keepOpen, input: source, tags: tagInputs };
      return { ...latest, entries: [next, ...latest.entries.filter((item) => item.id !== next.id)] };
    });
    if (!saved) return null;
    pendingEntry.current = null;
    setQuickStart(false); clearDraft(); if (!keepOpen) clearEntryRoute(); setBaseEntry(JSON.stringify(next)); setEntry(keepOpen ? next : null);
    const message = complete && next.qualitativeReason !== undefined ? "定性复核已完成。已保留证券和缺价原因，不计算涨跌和盈亏。"
      : complete ? reviewInPerformance(next) ? "复盘已完成。下一次记录时，继续检查你的交易规则。" : "复盘已完成，仅供试算，不计入实盘。"
      : reviewTradeIssues(next).length ? "待核草稿已保存。核实成交信息前不计入实绩。"
      : next.kind === "observation" && next.code && next.operationPrice == null
        ? "观察草稿已保存，未带入价格。完成时可补填观察价，或选择「仅定性复核」并说明原因。"
        : "已加入待完成，可以随时继续。";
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
    if (!reviewOwner || getAccountStorageStatus().userId !== reviewOwner) { setError("登录账户已变化，请重新打开复盘。"); return; }
    if (state.rules.some((r) => r.sourceEntryId === item.id)) { setError("这条复盘是交易规则的来源，需保留以便追溯。"); return; }
    if (!window.confirm(`删除“${item.title || "未命名复盘"}”？\n${entryIdentity(item)}\n记录 ID · ${item.id}\n删除后可在本页 60 秒内撤销，刷新或离开页面后失效。`)) return;
    if (await commit((latest) => {
      if (getAccountStorageStatus().userId !== reviewOwner) throw new Error("登录账户已变化，请重新打开复盘。");
      if (latest.rules.some((r) => r.sourceEntryId === item.id)) throw new Error("该复盘已关联规则，不能删除。");
      const current = latest.entries.find((r) => r.id === item.id);
      if (!current || JSON.stringify(current) !== JSON.stringify(item)) throw new Error("该记录已在其他窗口更新，请刷新后重试。");
      return { ...latest, entries: latest.entries.filter((r) => r.id !== item.id) };
    })) {
      if (entry?.id === item.id) { clearDraft(); setEntry(null); }
      const undo = { item, index: state.entries.indexOf(item), userId: reviewOwner, expires: Date.now() + 60_000 };
      setDeleted(rows => [...rows.filter(row => row.item.id !== item.id), undo]);
      setNotice("");
    }
  }

  async function restoreEntry(undo: DeletedReview) {
    const saved = await commit(latest => {
      if (getAccountStorageStatus().userId !== undo.userId) throw new Error("登录账户已变化，不能撤销。");
      if (Date.now() >= undo.expires) throw new Error("已超过 60 秒，不能撤销。");
      if (latest.entries.some(item => item.id === undo.item.id)) throw new Error("已有相同 ID 的复盘，撤销不会覆盖它。");
      const entries = [...latest.entries];
      entries.splice(undo.index, 0, undo.item);
      return { ...latest, entries };
    });
    if (saved) {
      setDeleted(rows => rows.filter(row => row !== undo));
      setNotice(`已撤销删除，恢复「${undo.item.title || "未命名复盘"}」及相应统计。`);
    }
  }

  async function openWithdrawal(id: string) {
    if (!reviewOwner || saving || preparing) return;
    setPreparing(true);
    try {
      const preview = await previewWithdrawal(state, id);
      if (reviewOwner !== getAccountStorageStatus().userId) throw new Error("登录账户已变化，请重新预览。");
      setWithdrawal({ ...preview, userId: reviewOwner, checked: new Set() });
    } catch (reason) { setError(reason instanceof Error ? reason.message : "无法预览该批次。"); }
    finally { setPreparing(false); }
  }

  async function confirmWithdrawal() {
    if (!withdrawal || !removeSet?.size) return;
    const saved = await commit(latest => {
      if (withdrawal.userId !== getAccountStorageStatus().userId) throw new Error("登录账户已变化，请重新预览。");
      return withdrawJournalImport(latest, withdrawal, withdrawal.checked);
    });
    if (saved) {
      setNotice(`已撤回「${withdrawal.batch.name}」的 ${removeSet.size} 项新增内容，其他记录已保留。`);
      setWithdrawal(null);
    }
  }

  function closeRule() {
    if (savingRef.current || !window.confirm("放弃未保存的规则编辑？")) return;
    setRule(null); if (returnToEntry) setView("journal"); setReturnToEntry(false);
  }

  async function exportBackup() {
    if (!reviewOwner) return;
    try {
      const at = new Date();
      const file = await journalBackup(state, reviewOwner, at);
      if (reviewOwner !== getAccountStorageStatus().userId) throw new Error("登录账户已变化，请重新打开复盘。");
      const name = backupFilename(`复盘单项-${state.entries.length}篇`, at);
      download(JSON.stringify(file, null, 2), name);
      setNotice(`已发起下载「${name}」，含 ${journalCounts(state)}。${file.metadata.sourceId ? "" : "当前环境无法生成匿名来源标识。"}`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "导出失败，请重试。"); }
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
      const backup: BackupFile = parseJournalBackup(parsed, userId);
      if (backup.metadata?.sourceId) {
        const expected = await journalSourceId(userId, backup.metadata.exportedAt);
        if (selection !== importSelection.current) return;
        if (getAccountStorageStatus().userId !== userId) throw new Error("登录账户已变化，请重新选择文件。");
        if (expected) backup.sourceMatch = expected === backup.metadata.sourceId;
      }
      setImported(previewBackup(file.name, backup, readJournal(accountStorage), userId));
    } catch (reason) {
      if (selection === importSelection.current) setImportError(`导入失败：${reason instanceof Error ? reason.message : "无效的备份文件"}`);
    }
  }

  function selectDuplicate(id: string, checked: boolean) {
    if (!imported || imported.submitted) return;
    const keep = new Set(imported.keep);
    if (checked) keep.add(id); else keep.delete(id);
    try {
      setImported(previewBackup(imported.name, imported, imported.base, imported.userId, keep));
      setImportError("");
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : "无法保留此记录，请核对文件。");
    }
  }

  async function confirmBackup() {
    if (!imported || !hasAdditions || preparing) return;
    const selection = importSelection.current;
    let merged = imported.submitted;
    if (!merged) {
      setPreparing(true);
      try { merged = await recordJournalImport(imported.base, imported.state, imported.name); }
      catch (reason) { setImportError(reason instanceof Error ? reason.message : "无法生成导入批次，请重试。"); return; }
      finally { setPreparing(false); }
    }
    if (selection !== importSelection.current) return;
    if (getAccountStorageStatus().userId !== imported.userId) {
      setImported(null);
      setImportError("登录账户已变化，请重新选择文件。");
      return;
    }
    const saved = await commit((latest) => {
      const current = JSON.stringify(latest);
      // An unacknowledged write may already be queued. Only retry its exact content.
      if (imported.submitted && current === JSON.stringify(merged)) return latest;
      if (current !== JSON.stringify(imported.base)) {
        setImported(previewBackup(imported.name, imported, latest, imported.userId));
        throw new Error("复盘数据已更新，已重新计算差异。请核对后再合并。");
      }
      setImported({ ...imported, submitted: merged });
      return merged;
    });
    if (!saved) return;
    setNotice(`已导入 ${imported.addedEntries} 篇复盘、${imported.addedRules} 条规则、${imported.addedStrategies} 个策略。${imported.conflicts.length ? `${imported.conflicts.length} 项冲突保留当前账户版本，请保留原备份。` : ""}`);
    setImported(null);
  }
  const hasAdditions = imported && imported.addedEntries + imported.addedRules + imported.addedStrategies > 0;
  const questionable = imported?.incoming.entries.filter(item => tradeGroup(item) === "pending") ?? [];
  const sources = latestImports(state);
  const removeSet = withdrawal && planWithdrawal(withdrawal, withdrawal.checked);
  const readable = ready && !blocked;
  const firstVisit = !state.entries.length && !hasFilters;
  const savedEntry = readable && typeof notice !== "string" ? state.entries.find((item) => item.id === notice.entryId) : undefined;
  const editorTitle = entry && reviewComplete(entry) ? "编辑已完成复盘"
    : entry && reviewTradeIssues(entry).length ? "编辑待核草稿" : "记录复盘";
  const sync = getAccountStorageStatus();
  const syncPanel = sync.phase === "error" && !!sync.userId;
  // The account panel already describes failed writes and offers recovery.
  // Keep unrelated editor/validation errors visible, in the active dialog only.
  const localError = syncPanel && (sync.error === error || (isNetworkFailure(error) && isAccountStorageKeyPending(JOURNAL_STORAGE_KEY)))
    ? "" : isNetworkFailure(error) ? "网络连接中断，已保留当前编辑。联网后将自动重试同步。" : error;
  const localDraftError = syncPanel && isAccountStorageKeyPending(draftKey) && draftError.startsWith("编辑暂存尚未同步") ? "" : draftError;
  const canCollapse = entry && !quickStart && (hasTagInput || JSON.stringify(entry) !== baseEntry);
  const editingStatus = quickStart ? "选择后自动暂存到账户"
    : !canCollapse ? "本条记录已保存"
    : syncPanel && isAccountStorageKeyPending(draftKey) ? "本次编辑暂存待确认，输入仍保留在本页。"
    : editsAfterReceipt ? "上次提交已保存，仅后续修改尚未提交。"
    : !draftSaved ? "编辑内容将自动暂存到账户"
    : baseEntry ? "修改已暂存，尚未更新复盘列表" : "已暂存，尚未加入复盘列表";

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
      {readable && paused && <div className={styles.resume} role="status">
        <span>已暂存 · {paused.entry.title || paused.entry.thesis.slice(0, 56) || paused.entry.code || "未命名复盘"}</span>
        <button type="button" onClick={resumeDraft} disabled={saving}>继续编辑</button>
      </div>}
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
      {localError && !entry && !rule && <div className={styles.error} role="alert">{localError}{blocked && <button onClick={() => { try { download(accountStorage.getItem(JOURNAL_STORAGE_KEY) ?? "null", "复盘原始数据.json"); } catch { setError("账户数据暂不可读，无法导出。请稍后重试。"); } }}>备份原始数据</button>}</div>}
      <div className={styles.toolbar}>
        <WorkspaceTabs id="review" label="复盘工作区" sticky={false} tabs={[{ id: "journal", label: "复盘记录", count: readable ? state.entries.length : undefined }, { id: "strategies", label: "交易策略", count: readable ? state.strategies.length : undefined }, { id: "rules", label: "交易规则", count: readable ? state.rules.length : undefined }, { id: "insights", label: "复盘洞察" }]} value={view} onChange={setView} />
        <div className={styles.actions}><button disabled={!readable || saving} onClick={exportBackup}>导出备份</button><button disabled={!readable || saving || preparing} onClick={() => fileRef.current?.click()}>导入备份</button>
          <input ref={fileRef} className={styles.hidden} type="file" disabled={!readable || saving} accept=".json,application/json" aria-label="导入复盘备份文件" onChange={(event) => {
            const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
            return readBackup(file);
          }} />
        </div>
      </div>
      {readable && deleted.some(row => row.userId === reviewOwner) && <aside className={styles.undo} aria-label="撤销删除">
        {deleted.filter(row => row.userId === reviewOwner).map(row => <div role="status" key={row.item.id}>
          <span>已删除「{row.item.title || "未命名复盘"}」 · {entryIdentity(row.item)} · 本页 60 秒内可撤销</span>
          <button type="button" disabled={saving} onClick={() => restoreEntry(row)}>撤销删除</button>
        </div>)}
      </aside>}
      {readable && !!state.importBatches?.length && <details className={styles.batchHistory}>
        <summary>导入批次历史 · {state.importBatches.length} 批</summary>
        {state.importBatches.map(batch => <section className={styles.importBox} key={batch.id} aria-label={`导入批次 ${batch.name}`}>
          <div>
            <strong>{batch.name} · 新增 {batch.items.length} 项</strong>
            <p>{batchTime(batch.importedAt)}</p>
            {batch.withdrawal && <p>已撤回 {batch.withdrawal.removed.length} 项 · {batchTime(batch.withdrawal.at)}</p>}
            <ul tabIndex={0} aria-label="批次新增明细">{batch.items.map((item, i) => <li key={i}>
              {item.label} · ID {item.id}{batch.withdrawal && (batch.withdrawal.removed.includes(i) ? " · 已撤回" : " · 未撤回")}
            </li>)}</ul>
            {withdrawal?.batch.id === batch.id && withdrawal.userId === reviewOwner && <div className={styles.withdrawal}>
              <strong>撤回预览 · 将移除 {removeSet?.size} 项</strong>
              <p>只撤回本批新增。已编辑的项目默认保留，勾选后将连同修改一起移除。确认后本批不再支持撤回。</p>
              <ul tabIndex={0} aria-label="撤回预览明细">{withdrawal.rows.map(row => <li key={row.key}>
                {row.label} · {row.reason || (removeSet?.has(row.key) ? "将撤回" :
                  row.edited && !withdrawal.checked.has(row.key) ? "保留" : "仍被其他项目引用，保留")}
                {row.edited && <label className={styles.importChoice}>
                  <input type="checkbox" checked={withdrawal.checked.has(row.key)} disabled={saving}
                    onChange={event => {
                      const checked = new Set(withdrawal.checked);
                      if (event.target.checked) checked.add(row.key); else checked.delete(row.key);
                      setWithdrawal({ ...withdrawal, checked });
                    }} />
                  已编辑或无法核验，仍撤回「{row.current}」及其修改
                </label>}
              </li>)}</ul>
              <div className={styles.actions}>
                <button type="button" disabled={saving || !removeSet?.size} onClick={confirmWithdrawal}>确认撤回</button>
                <button type="button" disabled={saving} onClick={() => setWithdrawal(null)}>取消撤回</button>
              </div>
            </div>}
          </div>
          {!batch.withdrawal && withdrawal?.batch.id !== batch.id &&
            <button type="button" disabled={saving || preparing} onClick={() => openWithdrawal(batch.id)}>预览撤回此次合并</button>}
        </section>)}
      </details>}
      {importError && <p role="alert" className={styles.error}>{importError}</p>}
      {imported && readable && <section className={styles.importBox} aria-label="复盘备份预览">
        <div>
          <strong>合并预览 · {imported.name}</strong>
          <p>{imported.archiveRevision !== null
            ? `账户存档 · 账户标识匹配 · 复盘版本 ${imported.archiveRevision}。仅提取复盘、规则与策略，不改动持仓、独立编辑草稿或其他数据。`
            : imported.sourceMatch === true ? "复盘单项备份 · 来源账户匹配（匿名标识，仅供核对）。"
            : imported.sourceMatch === false ? "复盘单项备份 · 来源账户不匹配，请先核对文件归属。"
            : imported.metadata?.sourceId ? "复盘单项备份 · 当前环境无法核验来源账户。"
            : "复盘单项备份 · 来源未知，文件未标明来源账户，请核对后再合并。"}</p>
          {imported.metadata && <p>导出于 {batchTime(imported.metadata.exportedAt)} · 文件含 {journalCounts(imported.incoming)}
            {!imported.metadata.countsMatch && " · 与导出时记录数不符，请核对文件是否改动。"}</p>}
          <p role="status">{hasAdditions ? `新增 ${imported.addedEntries} 篇复盘、${imported.addedRules} 条规则、${imported.addedStrategies} 个策略` : "没有可新增的内容"} · {imported.duplicates} 项重复 · {imported.conflicts.length} 项冲突</p>
          {imported.suspects.length > 0 && <>
            <p role="status">疑似重复 {imported.suspects.length} 笔，默认跳过。已选保留 {imported.keep.size} 笔，跳过 {imported.skippedCount} 笔。</p>
            <ul tabIndex={0} aria-label="疑似重复成交">
              {imported.suspects.map(({ entry: candidate, match, inFile }) => <li key={candidate.id}>
                <div>{entryIdentity(candidate)} · {candidate.direction === "long" ? "多头" : "空头"} · 进出价 {candidate.entryPrice} / {candidate.exitPrice ?? "—"} · 费用 {candidate.fees ?? "未确认"}</div>
                <div>文件「{candidate.title}」与{inFile ? "同文件" : "账户"}「{match.title}」成交相同，ID 不同。</div>
                <label className={styles.importChoice}>
                  <input type="checkbox" disabled={saving || preparing || !!imported.submitted} checked={imported.keep.has(candidate.id)}
                    onChange={event => selectDuplicate(candidate.id, event.target.checked)} />
                  确认是独立交易，保留两笔（{candidate.id}）
                </label>
              </li>)}
            </ul>
            {imported.dependentSkips > 0 && <p>另跳过关联的规则或策略 {imported.dependentSkips} 项，避免丢失来源。</p>}
          </>}
          {questionable.length > 0 && <details>
            <summary>文件中有 {questionable.length} 篇成交待核，修正前不计入实盘统计</summary>
            <ul tabIndex={0} aria-label="待核成交">{questionable.map(item => <li key={item.id}>
              {entryIdentity(item)} · {reviewTradeIssues(item).map(issue => issue.message).join("、")}
            </li>)}</ul>
          </details>}
          {imported.divergentChecks > 0 && <p role="status">{imported.divergentChecks} 项检查的规则内容与当前同版本规则不同，保留原文，仅计入全部版本。</p>}
          {imported.submitted && <p role="status">合并已提交。同步中断时会重试，关闭预览不会撤回已提交的更改。</p>}
          {imported.conflicts.length > 0 && <details>
            <summary>查看冲突，保留当前账户版本</summary>
            <ul tabIndex={0} aria-label="备份冲突明细">{imported.conflicts.map((message, index) => <li key={index}>{message}</li>)}</ul>
          </details>}
        </div>
        <div className={styles.actions}>
          <button className={styles.primary} disabled={saving || preparing || !hasAdditions} onClick={confirmBackup}>确认合并</button>
          <button disabled={saving || preparing} onClick={() => setImported(null)}>{imported.submitted ? "关闭预览" : "取消"}</button>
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
                const issues = reviewTradeIssues(item);
                const complete = reviewComplete(item);
                const source = sources.get("entries:" + item.id);
                return <article key={item.id} className={styles.record}>
                  <header><div className={styles.recordDate}><time>{item.date}</time><span data-complete={complete}>{complete ? "已完成" : issues.length ? "待核草稿" : "草稿"}</span>{dueNow(item) && <span>待复核</span>}</div><div className={styles.rowActions}><button aria-label={`编辑${item.title || "未命名复盘"}`} onClick={() => openEntry(item)}>编辑</button><button aria-label={`删除${item.title || "未命名复盘"}`} onClick={() => removeEntry(item)}>删除</button></div></header>
                  <h3><button onClick={() => openEntry(item)}>{item.title || "未命名复盘"}</button></h3>
                  <div className={styles.identity}>
                    {item.code && <a href={`/?stock=${encodeURIComponent(item.market === "US" ? `US:${item.code}` : item.code)}`}>{item.name || item.code} <span>{item.name && `${item.code} · `}{item.market === "US" ? "美股" : "A 股"} ↗</span></a>}
                    {item.code ? <span>{operationLabels[item.operation]}</span> : <details className={styles.trackingGuide}>
                      <summary>{item.kind === "observation" ? "市场观察" : operationLabels[item.operation]}</summary>
                      <p>填写标的与操作时价格后可跟踪涨跌。</p>
                    </details>}
                    {item.setup && <span>{item.setup}</span>}
                    {item.kind === "trade" && <span>{item.market === "US" ? "美东时间" : "北京时间"} · {item.dateBasis === "decision" ? "决策日" : "操作日"}</span>}
                    {source && <span>导入自 {source.name} · {batchTime(source.importedAt)}</span>}
                  </div>
                  {issues.length > 0 && <p className={styles.lesson}>成交待核，不计入实绩。{issues.map(issue => issue.message).join("。")}</p>}
                  {!reviewInPerformance(item) && <p className={styles.lesson}>{item.tradeMode === "simulation" ? "模拟记录" : "特殊调整"}，不计入实绩。{item.adjustmentReason}</p>}
                  {item.qualitativeReason !== undefined
                    ? <p className={styles.lesson}>仅定性复核，不计算涨跌和盈亏。{item.qualitativeReason.trim() || "待补充缺价原因"}</p>
                    : (item.code || item.kind === "trade" || item.operationPrice != null) && <div className={styles.priceStrip}>
                    <div><span>{item.quoteTime ? "观察参考价" : "操作时价格"}</span><strong>{money(item.operationPrice, item.market)}</strong></div>
                    <div><span>{quote?.stale ? "上次行情价" : "最新行情价"}</span><strong>{money(quote?.price ?? null, item.market)}</strong></div>
                    <div><span>{item.quoteTime ? "观察报价后涨跌" : "操作后标的涨跌"}</span><strong data-direction={change && change.percent > 0 ? "up" : change && change.percent < 0 ? "down" : ""}>{change ? `${signed(change.percent)}%` : "—"}</strong>{change && <small>{signed(change.amount, 4)} {item.market === "US" ? "USD" : "CNY"}</small>}</div>
                    {group && <div>
                      <span>{!complete || !reviewInPerformance(item) ? "净盈亏试算" : "已实现净盈亏"}</span>
                      <strong data-direction={metrics.netPnl == null ? "" : metrics.netPnl > 0 ? "up" : metrics.netPnl < 0 ? "down" : ""}>{money(metrics.netPnl, item.market, 2)}</strong>
                      {metrics.netPnl !== null && Math.abs(metrics.netPnl) > 0 && Math.abs(metrics.netPnl) < 0.01 &&
                        <details><summary>精确值</summary>{metrics.netPnl} {item.market === "US" ? "USD" : "CNY"}</details>}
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
        {rule && !syncPanel && <AccountConflicts />}
        {rule && <form className={styles.ruleForm} onSubmit={(e) => { e.preventDefault(); void persistRule(); }}>
          {localError && <p ref={saveError} className={styles.error} role="alert">{localError}</p>}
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
      <ReviewDialog open={Boolean(entry) && !rule} title={entry?.code && !quickStart ? `${editorTitle} · ${entry.market === "US" ? "美股" : "A 股"} ${entry.code}` : editorTitle} onClose={canCollapse ? collapseDraft : closeEntry} busy={saving || collapsing}>
        {entry && <div className={styles.editor}>
          <div className={styles.draftBar}>
            <p className={localDraftError ? styles.error : styles.draftStatus} role="status">{collapsing ? "正在暂存…" : saving ? "正在保存到个人数据库…" : localDraftError || editingStatus}</p>
            {canCollapse && <div className={styles.actions}>
              <button type="button" onClick={collapseDraft} disabled={saving || collapsing}>暂存并收起</button>
              {mode !== "full" && <button type="button" onClick={closeEntry} disabled={saving || collapsing}>放弃编辑</button>}
            </div>}
          </div>
          {localError && <p ref={saveError} className={styles.error} role="alert">{localError}
            <button type="button" onClick={() => download(JSON.stringify({ version: 1, entries: [entry], rules: state.rules, strategies: state.strategies }, null, 2), "复盘编辑备份.json")}>导出当前编辑</button>
          </p>}
          {!syncPanel && <AccountConflicts />}
          {changedElsewhere && <details className={styles.followUp}>
            <summary>此记录已在其他窗口更新，请对照后再保存</summary>
            <AccountDifference local={entry} server={latestEntry} />
            <button type="button" onClick={() => download(JSON.stringify({ version: 1, entries: [entry], rules: state.rules, strategies: state.strategies }, null, 2), "复盘编辑备份.json")}>导出本机编辑</button>
            {latestEntry && <button type="button" onClick={() => openEntry(latestEntry)}>重新打开账户版本</button>}
          </details>}
          <ReviewEditor key={entry.id} quickStart={quickStart} observationDate={currentDate}
            initialMode={mode} resumeField={lastField} onModeChange={next => { setMode(next); setLastField(next === "observation" ? "thesis" : ""); }} onFieldFocus={setLastField}
            tagInputs={tagInputs} onTagInputsChange={(next) => {
              if (pendingEntry.current) pendingEntry.current.tags = next;
              setTagInputs(next); setDraftSaved(false); setDraftError("");
            }}
            quote={observationQuote} unavailableQuoteTime={!observationQuote ? entryQuote?.updatedAt : undefined}
            onQuickSave={(next) => void persistEntry(false, false, next)} entry={entry} strategies={state.strategies} rules={state.rules} saving={saving || collapsing} onCreateRule={createCustomRule} onChange={(next) => {
              if (pendingEntry.current) pendingEntry.current.input = next;
              setQuickStart(false); setEntry(next); setDraftSaved(false); setDraftError(""); setEntryErrors([]);
            }}
            onSave={persistEntry} onCancel={closeEntry} onDeriveRule={deriveRule} errors={entryErrors} />
        </div>}
      </ReviewDialog>
      <footer className={styles.footer}>
        <span>离开前请确认顶部保存状态。行情可能延迟。</span>
        <details className={styles.guide}><summary>同步与备份说明</summary>
          <p>复盘单项备份含已载入的全部复盘、已保存草稿、规则和策略，另附导出时间、数量和匿名来源标识。独立编辑草稿、批次历史和明文账户标识不会随单项导出。</p>
          <p>可导入旧版或新版单项备份，也可从同账户已确认整包提取复盘。匿名标识仅供核对。合并时保留账户中的同 ID 记录，默认跳过疑似重复成交。</p>
          <p>导入后可在批次历史中预览撤回新增项。删除单篇复盘后，本页 60 秒内可以撤销。</p>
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
