"use client";

import { accountStorage, flushAccountStorageKey, getAccountStorageStatus, subscribeAccountStorage } from "../lib/accountStorage";
import { readCachedText, writeCachedText } from "../lib/browserCache";

import Link from "next/link";
import { useCandidateQuotes } from "../features/screener/useCandidateQuotes";
import { mainBoard, closeCandidate, scoringCoverage } from "../lib/scanRanking";
import { Fragment, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from "react";
import { AppSelect, SelectOption } from "../components/AppSelect";
import { useAppearance } from "../components/AppearanceProvider";
import SiteBanner from "../components/SiteBanner";
import { WorkspacePanel, WorkspaceTabs } from "../components/WorkspaceTabs";
import { useWorkspaceView } from "../hooks/useWorkspaceView";
import { workspaceAnchor, workspaceNavigationEvent } from "../lib/workspaceNavigation";
import ResearchPoolView, { type ResearchPoolEntry } from "../features/screener/ResearchPoolView";
import { capturePoolEvidence, poolEvidenceLabel } from "../features/screener/researchPoolEvidence";
import CandidateValidation from "../features/screener/CandidateValidation";
import FinalistQuotes from "../features/screener/FinalistQuotes";
import { roundStatus } from "../lib/candidateValidation";
import { candidateCondition, candidateDecision, candidateStage, filterImpact, hasTradingBarrier, isBeijingListing, isSpecialTreatment, isStarBoard, type CandidateRule, type CandidateStage } from "../lib/screenerAssessment";
import { readScanStream } from "../lib/screenerScan";
import ScanDetails from "../features/screener/ScanDetails";
import RoundScan from "../features/screener/RoundScan";
import {
  cachedEvidence, cachedScan, completedCache, evidenceCache, evidenceSnapshot, isValidScreenerFeed, partialCache, partialMaxAge,
  publicSnapshot, rememberLatest, usableCheckpoint, type EvidenceSnapshot,
} from "../features/screener/scanRecovery";
import RiskScenario from "../features/screener/RiskScenario";
import StrategyEvidenceView from "../features/screener/StrategyEvidenceView";
import { stockRouteKey, stockStorageKey } from "../lib/security";
import { createRequestDeadline } from "../lib/requestDeadline";
import type { ScanCheckpoint, ScanProgress, ScreenerFeed, ScreenerMarket, ScreenerOpportunity, ScreenerRecommendation, ScreenerSecurityType, ScreenerStrategyEvidence } from "../lib/screenerTypes";
import { parseWatchlist, prepareWatchlistAddition, type WatchlistStock } from "../lib/watchlist";
import styles from "./screener.module.css";

type SortKey = "score" | "change" | "confidence" | "volume" | "relativeStrength" | "rewardRisk" | "mainUptrend" | "accumulation";
const sortLabels: Record<SortKey, string> = {
  score: "机会评分", mainUptrend: "主升迹象", accumulation: "建仓迹象", confidence: "信号一致性",
  relativeStrength: "相对强弱", rewardRisk: "计划盈亏比", change: "涨幅", volume: "量比",
};
type MarketCapFilter = "all" | "small" | "mid" | "large";
type ScreenerRule = CandidateRule & { relax?: () => void };
type FilterSnapshot = {
  minimumScore: number;
  maximumRisk: number;
  minimumAmount: number;
  minimumRewardRisk: number;
  marketCapFilter: MarketCapFilter;
  securityType: "全部" | ScreenerSecurityType;
  qualityGate: boolean;
  excludeStar?: boolean;
  excludeSt?: boolean;
  excludeBlocked?: boolean;
  followUp?: "全部" | CandidateStage;
};
type SavedPreset = FilterSnapshot & {
  id: string; market: ScreenerMarket; name: string;
  scope?: "all" | "main" | "close"; strategy?: string; theme?: string; sort?: SortKey;
};
type Conditions = FilterSnapshot & {
  scope: "all" | "main" | "close"; strategy: string; sort: SortKey; theme: string;
  selectedPresetId: string; presetName: string;
};
type ScoredRound = { first: ScreenerFeed; result: ScreenerFeed; page: number };
type CoverageStage = "universe" | "scan" | "quality" | "prefilter" | "history";
type CandidateAnchor = { key: string; top: number; href: string; reviewPanels?: boolean[] };
type PausedScan = { stage: string; checkpoint?: ScanCheckpoint };
type Selection = Conditions & {
  lookup: string; pausedScan?: PausedScan;
  compareKeys: string[]; desktopRows: number; mobileRows: number; anchor?: CandidateAnchor;
};
type Selections = Partial<Record<ScreenerMarket, Selection>>;

const pauseHistoryKey = "trendSightScreenerPause";

// A deliberate stop survives a reload of this history entry. Only public
// controls may cross the reload, never a feed, account records or a scan token.
function writePausedView(view?: Record<string, unknown>) {
  try {
    const state = { ...window.history.state };
    if (view) state[pauseHistoryKey] = view;
    else if (state[pauseHistoryKey]) delete state[pauseHistoryKey];
    else return;
    window.history.replaceState(state, "");
  } catch { /* A restricted history API still permits in-memory navigation. */ }
}

function pausedView(owner: string): Selections {
  const item = window.history.state?.[pauseHistoryKey];
  if (!item) return {};
  const market: ScreenerMarket = new URL(window.location.href).searchParams.get("market") === "US" ? "US" : "CN";
  if (item.owner !== owner || item.market !== market) {
    writePausedView();
    return {};
  }
  const { scope, strategy, sort, theme, lookup, minimumScore, maximumRisk, minimumAmount, minimumRewardRisk,
    marketCapFilter, securityType, qualityGate, excludeStar, excludeSt, excludeBlocked, followUp } = item;
  if (!["main", "close", "all"].includes(scope) || !strategyTabs[market].includes(strategy)
    || !Object.hasOwn(sortLabels, sort) || typeof theme !== "string" || theme.length > 100
    || typeof lookup !== "string" || lookup.length > 80 || ![minimumScore, maximumRisk, minimumAmount, minimumRewardRisk].every(Number.isFinite)
    || !["all", "small", "mid", "large"].includes(marketCapFilter)
    || !["全部", "股票", "ETF", "信托", "杠杆ETF"].includes(securityType)
    || ![qualityGate, excludeStar, excludeSt, excludeBlocked].every(value => typeof value === "boolean")
    || !["全部", "待分时核验", "关注", "等待回踩", "待突破确认", "突破触发", "计划失效", "涨停不可追", "停牌或无成交"].includes(followUp)) {
    writePausedView();
    return {};
  }
  return { [market]: {
    scope, strategy, sort, theme, lookup, minimumScore, maximumRisk, minimumAmount, minimumRewardRisk,
    marketCapFilter, securityType, qualityGate, excludeStar, excludeSt, excludeBlocked, followUp,
    pausedScan: { stage: "上次已手动停止" }, compareKeys: [], desktopRows: 60, mobileRows: 4, selectedPresetId: "", presetName: "",
  } };
}

// Controls, security keys and paused request handles stay in this tab's memory.
// Logout on another route must discard all of them, including continuation tokens.
let activeSelections: { owner: string; markets: Selections } | undefined;
function sessionSelections(): Selections {
  const owner = getAccountStorageStatus?.()?.userId;
  if (!owner) return {};
  if (activeSelections?.owner === owner) return activeSelections.markets;
  const markets = pausedView(owner);
  activeSelections = { owner, markets };
  const unsubscribe = subscribeAccountStorage(() => {
    if (getAccountStorageStatus().userId === owner) return;
    if (activeSelections?.markets === markets) {
      activeSelections = undefined;
      writePausedView();
    }
    unsubscribe();
  });
  return markets;
}

function candidateAnchor(stock: ScreenerOpportunity): CandidateAnchor | undefined {
  const key = `${stock.market}:${stock.symbol}`;
  for (const row of document.querySelectorAll<HTMLElement>("[data-candidate-key]")) {
    if (row.dataset.candidateKey !== key) continue;
    const rect = row.getBoundingClientRect();
    if (rect.height && rect.bottom > 0 && rect.top < window.innerHeight) {
      return { key, top: rect.top, href: window.location.href };
    }
  }
}

const watchlistStorageKey = "ticklens.watchlist.v1";
const researchPoolStorageKey = "ticklens.screener-research-pool.v1";
const screenerPresetStorageKey = "ticklens.screener-professional-preset.v1";
const screenerModeStorageKey = "ticklens.screener-mode.v1";
const researchRetentionDays = 30;
const screenerViews = ["candidates", "pool", "evidence"] as const;
const screenerAnchors = { "research-pool": "pool", "research-pool-title": "pool", "evidence-title": "evidence", "stock-pool-title": "candidates", "featured-title": "candidates", "decision-deck-title": "candidates", "research-score-board-title": "candidates", "phase-scanner-title": "candidates" } as const;

const strategyTabs: Record<ScreenerMarket, string[]> = {
  CN: ["今日精选", "全部评分", "主升扫描", "建仓观察", "昨日涨停", "连板股", "趋势突破", "放量上涨"],
  US: ["今日精选", "全部评分", "主升扫描", "建仓观察", "强势股", "Gap Up", "突破新高", "放量上涨", "Momentum"],
};

function readMarketPresets(market: ScreenerMarket): SavedPreset[] | null {
  try {
    const rows = JSON.parse(accountStorage.getItem(`${screenerPresetStorageKey}.named.${market}`) ?? "[]");
    if (!Array.isArray(rows) || !rows.every(item => item?.market === market && typeof item.id === "string" && item.id
      && typeof item.name === "string" && typeof item.qualityGate === "boolean"
      && [item.minimumScore, item.maximumRisk, item.minimumAmount, item.minimumRewardRisk].every(Number.isFinite)
      && ["all", "small", "mid", "large"].includes(item.marketCapFilter)
      && ["全部", "股票", "ETF", "信托", "杠杆ETF"].includes(item.securityType)
      && (item.theme == null || typeof item.theme === "string")
      && (item.scope == null || ["all", "main", "close"].includes(item.scope))
      && (item.strategy == null || strategyTabs[market].includes(item.strategy))
      && (item.sort == null || ["score", "change", "confidence", "volume", "relativeStrength", "rewardRisk", "mainUptrend", "accumulation"].includes(item.sort)))
      || new Set(rows.map(item => item.id)).size !== rows.length) return null;
    return rows;
  } catch { return null; }
}

function matchesStrategy(stock: ScreenerOpportunity, strategy: string) {
  return strategy === "全部评分" || stock.strategies.includes(strategy);
}

function stockReturnFor(stock: ScreenerOpportunity) {
  const evaluationDate = stock.audit.evaluationDate || stock.audit.lastBarDate;
  const dates = stock.chart?.dates;
  const start = dates?.at(dates.at(-1) === evaluationDate ? -21 : -20);
  return start && start < evaluationDate && stock.quoteEvidence?.tradeDate === evaluationDate
    && Number.isFinite(stock.return20) ? stock.return20 : null;
}

// Older snapshots used zero when the benchmark was absent. Only a recorded,
// matching window can establish that zero was an observed return.
function benchmarkFor(stock: ScreenerOpportunity) {
  const period = stock.audit.benchmarkWindow;
  return period?.from && period.to && period.from === stock.chart?.dates?.at(-21)
    && period.to === stock.audit.lastBarDate && period.to === stock.chart?.dates?.at(-1)
    && Number.isFinite(stock.benchmarkReturn20) ? stock.benchmarkReturn20 : null;
}

function excessFor(stock: ScreenerOpportunity) {
  return stockReturnFor(stock) != null && benchmarkFor(stock) != null && stock.quoteEvidence?.tradeDate === stock.audit.lastBarDate
    && Number.isFinite(stock.relativeStrength20) ? stock.relativeStrength20 : null;
}

function excessLabel(value: number | null) {
  return value == null ? "未对齐" : `${value > 0 ? "+" : ""}${value.toFixed(2)} 个百分点`;
}

function rankValue(stock: ScreenerOpportunity, sort: SortKey) {
  switch (sort) {
    case "score": return stock.score;
    case "change": return stock.change;
    case "confidence": return stock.confidence;
    case "relativeStrength": return excessFor(stock);
    case "rewardRisk": return stock.plan.rewardRisk;
    case "mainUptrend": return stock.phaseAnalysis.mainUptrend.score;
    case "accumulation": return stock.phaseAnalysis.accumulation.score;
    case "volume": return stock.volumeRatio;
  }
}

// The tab bar is sticky below the banner. Labels can be taller than the
// focused checkbox or combobox, especially with mobile text scaling.
function revealControl(target: HTMLElement) {
  if (target !== document.activeElement || !target.matches("button, input, a, summary")) return;
  const tabs = document.getElementById("screener-tab-candidates")?.closest("nav");
  const sample = target.closest("#candidate-results")?.querySelector("header");
  const dock = document.querySelector("[data-compare-dock]:not([hidden])");
  const top = (tabs?.getBoundingClientRect().bottom ?? 0) + (sample && !sample.contains(target) ? sample.clientHeight : 0) + 10;
  const bottom = (dock?.getBoundingClientRect().top ?? window.innerHeight) - 10;
  const rect = (target.closest("label") ?? target).getBoundingClientRect();
  const distance = rect.top < top ? rect.top - top : rect.bottom > bottom ? rect.bottom - bottom : 0;
  if (distance) window.scrollBy({ top: distance, behavior: "instant" });
}

// The expanded news timeline can finish after the route and its market feed.
// Follow layout shifts only until the reader chooses another focus or position.
function followReviewLink(card: HTMLElement, trigger: HTMLAnchorElement) {
  const controller = new AbortController();
  const observer = new ResizeObserver(() => {
    if (!controller.signal.aborted) revealControl(trigger);
  });
  const stop = () => {
    controller.abort();
    observer.disconnect();
  };
  const options = { passive: true, signal: controller.signal };
  trigger.addEventListener("blur", stop, options);
  for (const event of ["wheel", "touchmove", "pointerdown", "keydown"]) window.addEventListener(event, stop, options);
  observer.observe(card);
  return stop;
}

export default function ScreenerPage() {
  const { appearance, toggleAppearance } = useAppearance();
  const [market, setMarket] = useState<ScreenerMarket>("CN");
  const [scope, setScope] = useState<"all" | "main" | "close">("all");
  const [strategy, setStrategy] = useState("今日精选");
  const [sort, setSort] = useState<SortKey>("score");
  const [lookup, setLookup] = useState("");
  const lookupInput = useRef<HTMLInputElement>(null);
  const [theme, setTheme] = useState("全部题材");
  const [minimumScore, setMinimumScore] = useState(60);
  const [maximumRisk, setMaximumRisk] = useState(100);
  const [minimumAmount, setMinimumAmount] = useState(0);
  const [minimumRewardRisk, setMinimumRewardRisk] = useState(0);
  const [marketCapFilter, setMarketCapFilter] = useState<MarketCapFilter>("all");
  const [securityType, setSecurityType] = useState<"全部" | ScreenerSecurityType>("全部");
  const [qualityGate, setQualityGate] = useState(true);
  const [excludeStar, setExcludeStar] = useState(false);
  const [excludeSt, setExcludeSt] = useState(false);
  const [excludeBlocked, setExcludeBlocked] = useState(false);
  const [followUp, setFollowUp] = useState<"全部" | CandidateStage>("全部");
  const [professionalMode, setProfessionalMode] = useState(true);
  const [showFeatured, setShowFeatured] = useState(false);
  const [showDetailedResults, setShowDetailedResults] = useState(false);
  const [evidenceRows, setEvidenceRows] = useState<string[]>([]);
  const [coverageStage, setCoverageStage] = useState<CoverageStage | null>(null);
  const [evidenceMethod, setEvidenceMethod] = useState<ScreenerStrategyEvidence | null>(null);
  const [compareKeys, setCompareKeys] = useState<string[]>([]);
  const [savedPresets, setSavedPresets] = useState<SavedPreset[]>([]);
  const [invalidPresets, setInvalidPresets] = useState<ScreenerMarket[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState("");
  const [presetName, setPresetName] = useState("");
  const [undoConditions, setUndoConditions] = useState<Conditions | null>(null);
  const [autoMain, setAutoMain] = useState(false);
  const [researchUndo, setResearchUndo] = useState<{ entries: ResearchPoolEntry[]; message: string } | null>(null);
  const [poolEditor, setPoolEditor] = useState<ResearchPoolEntry | null>(null);
  const [compareVisible, setCompareVisible] = useState(false);
  const [compareNotice, setCompareNotice] = useState("");
  const compareTrigger = useRef<HTMLButtonElement>(null);
  const [replacement, setReplacement] = useState<ScreenerOpportunity | null>(null);
  const [inspectScore, setInspectScore] = useState(false);
  const [selected, setSelected] = useState<ScreenerOpportunity | null>(null);
  const [watchlistKeys, setWatchlistKeys] = useState<string[]>([]);
  const [researchPool, setResearchPool] = useState<ResearchPoolEntry[]>([]);
  const [toast, setToast] = useState("");
  const [feeds, setFeeds] = useState<Partial<Record<ScreenerMarket, ScreenerFeed>>>({});
  const [lastSuccess, setLastSuccess] = useState<Partial<Record<ScreenerMarket, ScreenerFeed>>>({});
  const [lastPartial, setLastPartial] = useState<Partial<Record<ScreenerMarket, ScreenerFeed>>>({});
  const [lastEvidence, setLastEvidence] = useState<Partial<Record<ScreenerMarket, EvidenceSnapshot>>>({});
  const [checkpoints, setCheckpoints] = useState<Partial<Record<ScreenerMarket, ScanCheckpoint>>>({});
  const [previousMarket, setPreviousMarket] = useState<ScreenerMarket | null>(null);
  const [loadingMarket, setLoadingMarket] = useState<ScreenerMarket | null>("CN");
  const [scan, setScan] = useState<ScanProgress | null>(null);
  const [pausedScan, setPausedScan] = useState<PausedScan | undefined>(undefined);
  const activeScan = useRef<AbortController | null>(null);
  const [batches, setBatches] = useState<Partial<Record<ScreenerMarket, ScoredRound>>>({});
  const [errors, setErrors] = useState<Partial<Record<ScreenerMarket, string>>>({});
  const [pageRefreshAt, setPageRefreshAt] = useState<Partial<Record<ScreenerMarket, string>>>({});
  const [attemptedAt, setAttemptedAt] = useState<Partial<Record<ScreenerMarket, string>>>({});
  const [reloadNonce, setReloadNonce] = useState(0);
  const [screenerView, setScreenerView] = useWorkspaceView(screenerViews, "candidates", "view", screenerAnchors);
  const [mobileVisibleStockCount, setMobileVisibleStockCount] = useState(4);
  const [desktopRows, setDesktopRows] = useState(60);
  const shell = useRef<HTMLElement>(null);
  const monitorRequest = useRef<"finished" | "latest" | null>(null);
  const selections = useRef<Selections>({});
  const returnRow = useRef<CandidateAnchor | undefined>(undefined);
  const leavingRow = useRef<CandidateAnchor | undefined>(undefined);
  const releaseReviewLink = useRef<(() => void) | undefined>(undefined);
  const handledChapter = useRef("");
  const initialMarket = useRef(true);
  const refreshRequestedRef = useRef<ScreenerMarket | null>(null);
  const resumeRequestedRef = useRef<ScanCheckpoint | null>(null);

  useEffect(() => {
    document.title = "智能选股 · TrendSight";
    let storedWatchlistKeys: string[] = [];
    let storedResearchPool: ResearchPoolEntry[] = [];
    const storedPresets: SavedPreset[] = [];
    const invalid: ScreenerMarket[] = [];
    try {
      const parsed = parseWatchlist(JSON.parse(accountStorage.getItem(watchlistStorageKey) ?? "[]"));
      storedWatchlistKeys = parsed.map(stockStorageKey);
    } catch { /* Leave unreadable server records untouched during browsing. */ }
    try {
      const value = JSON.parse(accountStorage.getItem(researchPoolStorageKey) ?? "[]");
      storedResearchPool = Array.isArray(value) ? value.filter((item): item is ResearchPoolEntry => Boolean(item && typeof item === "object" && "symbol" in item && "market" in item && withinResearchWindow(String(item.renewedAt || item.addedAt || "")))).slice(0, 30) : [];
    } catch { /* Personal research can still be recovered from the account backup. */ }
    for (const market of ["CN", "US"] as const) {
      const rows = readMarketPresets(market);
      if (rows) storedPresets.push(...rows);
      else invalid.push(market);
    }
    const storedProfessionalMode = accountStorage.getItem(screenerModeStorageKey) !== "simple";
    let mounted = true;
    Promise.resolve().then(() => {
      if (!mounted) return;
      setWatchlistKeys(storedWatchlistKeys);
      setResearchPool(storedResearchPool);
      setSavedPresets(storedPresets);
      setInvalidPresets(invalid);
      setProfessionalMode(storedProfessionalMode);
      setShowFeatured(!storedProfessionalMode);
    });
    return () => { mounted = false; document.title = "TrendSight · 市场研究工作台"; };
  }, []);

  useEffect(() => {
    const paused = pausedScan ?? (!reloadNonce ? sessionSelections()[market]?.pausedScan : undefined);
    if (initialMarket.current) {
      if (market !== "US" && window?.location?.search && new URLSearchParams(window.location.search).get("market") === "US") {
        void Promise.resolve().then(() => setMarket("US"));
        return;
      }
      initialMarket.current = false;
    }
    const hadFeed = Boolean(feeds[market]);
    const source = monitorRequest.current;
    monitorRequest.current = null;
    const resume = refreshRequestedRef.current === market ? resumeRequestedRef.current : null;
    const forceRefresh = refreshRequestedRef.current === market && !resume && !source;
    if ((hadFeed || paused) && !forceRefresh && !resume && !source) return;
    refreshRequestedRef.current = null;
    resumeRequestedRef.current = null;
    const controller = new AbortController();
    activeScan.current = controller;
    const deadline = createRequestDeadline(controller.signal, 30_000);
    let mounted = true;
    let lastStage = source ? "读取后台榜单" : "连接选股服务";
    Promise.resolve().then(() => {
      if (!mounted || controller.signal.aborted) return;
      setLoadingMarket(market);
      setScan(null);
      setAttemptedAt((current) => ({ ...current, [market]: new Date().toISOString() }));
      if (forceRefresh) setCheckpoints((current) => ({ ...current, [market]: undefined }));
      setErrors((current) => ({ ...current, [market]: "" }));
    });
    deadline.run(async () => {
      const headers: Record<string, string> = source ? {} : { Accept: "application/x-ndjson", "X-TrendSight-Round": "new" };
      const account = getAccountStorageStatus?.()?.userId;
      if (account) headers["X-TrendSight-Account"] = account;
      if (resume) headers["X-TrendSight-Resume"] = resume.token;
      else if (!forceRefresh && !source) {
        headers["X-TrendSight-Recover"] = "1";
        headers["X-TrendSight-Prefer"] = "monitor";
      }
      const query = source ? "&source=monitor" + (source === "latest" ? "&snapshot=latest" : "") : forceRefresh ? "&refresh=1" : "";
      const response = await fetch(`/api/screener?market=${market}${query}`,
        { signal: deadline.signal, headers, cache: "no-store" });
      const payload = response.headers.get("Content-Type")?.includes("application/x-ndjson")
        ? await readScanStream(response, deadline.signal, (progress) => {
          if (!mounted || deadline.signal.aborted) return;
          lastStage = progress.total ? `${progress.stage} ${progress.completed ?? 0}/${progress.total}` : progress.stage;
          setScan(progress);
          const point = progress.checkpoint;
          if (usableCheckpoint(point)) setCheckpoints((current) => ({ ...current, [market]: point }));
        })
        : await response.json() as ScreenerFeed | { error?: string; code?: string };
      deadline.signal.throwIfAborted();
      if (account && account !== getAccountStorageStatus().userId) throw new Error("登录账号已变化，请重新加载");
      if (!response.ok || !isValidScreenerFeed(payload, market) || payload.diagnostics.sampling?.requested
        || (source && !payload.diagnostics.monitor)) {
        const failure = payload && typeof payload === "object" && "error" in payload ? payload : null;
        throw Object.assign(new Error(failure?.error || (response.ok ? "选股数据不完整或市场不匹配，请重新获取" : "行情服务暂不可用")),
          { code: failure?.code });
      }
      setLoadingMarket((current) => current === market ? null : current);
      if (payload.delivery !== "fallback") setPageRefreshAt((current) => ({ ...current, [market]: new Date().toISOString() }));
      // A user can open a cached row while the new scan is in flight.
      setSelected(null);
      setInspectScore(false);
      setReplacement(null);
      setBatches((current) => ({ ...current, [market]: undefined }));
      setFeeds((current) => ({ ...current, [market]: payload }));
      setDesktopRows(returnRow.current ? selections.current[market]?.desktopRows ?? 60 : 60);
      // Account-scoped results and version identifiers must never enter the
      // public Cache API, even when all symbols are public securities.
      if (payload.diagnostics.monitor) {
        setCheckpoints((current) => ({ ...current, [market]: undefined }));
        return;
      }
      if (payload.diagnostics && payload.delivery !== "fallback") {
        const point = payload.diagnostics.checkpoint;
        setCheckpoints((current) => ({ ...current, [market]: usableCheckpoint(point) ? point : undefined }));
        const snapshot = publicSnapshot(payload);
        if (!snapshot.diagnostics.incomplete) setLastSuccess(rememberLatest(snapshot));
        void writeCachedText(snapshot.diagnostics.incomplete ? partialCache : completedCache, { market }, JSON.stringify(snapshot));
        const evidence = evidenceSnapshot(snapshot);
        if (evidence) {
          setLastEvidence(rememberLatest(evidence));
          void writeCachedText(evidenceCache, { market }, JSON.stringify(evidence));
        }
      }
    })
      .catch((reason) => {
        if (!mounted || controller.signal.aborted) return;
        const detail = !(reason instanceof Error) ? "行情服务暂不可用"
          : reason.name === "TimeoutError" ? "选股数据加载超时，请重试"
          : /^(Failed to fetch|Load failed|NetworkError.*|offline)$/i.test(reason.message) ? "网络连接失败，请检查网络后重试"
          : reason.message;
        const message = `${lastStage} · ${detail}`;
        if (resume && reason?.code === "SCREENER_CHECKPOINT_EXPIRED") setCheckpoints((current) => ({ ...current, [market]: undefined }));
        setErrors((current) => ({ ...current, [market]: message }));
        if (source && hadFeed) setToast(message + "，保留当前榜单");
        else if (feeds[market]?.diagnostics?.incomplete) setToast(`${message}，请核对快照完整性`);
        else if (hadFeed) setToast(`${message}；已保留上次成功数据`);
      })
      .finally(() => {
        deadline.dispose();
        if (!mounted || activeScan.current !== controller) return;
        activeScan.current = null;
        setLoadingMarket((current) => current === market ? null : current);
      });
    return () => {
      mounted = false;
      if (activeScan.current === controller) activeScan.current = null;
      controller.abort();
      deadline.dispose();
      setLoadingMarket((current) => current === market ? null : current);
    };
  }, [feeds, market, reloadNonce, pausedScan]);

  useEffect(() => {
    let mounted = true;
    for (const partial of [false, true]) {
      void readCachedText(partial ? partialCache : completedCache, { market }, partial ? partialMaxAge : undefined).then((cached) => {
        if (!mounted || !cached) return;
        const snapshot = cachedScan(cached.text, market, partial);
        if (snapshot) (partial ? setLastPartial : setLastSuccess)(rememberLatest(snapshot));
      }).catch(() => {});
    }
    // Keep the last measured sample available even if a later scan returned no usable histories.
    void readCachedText(evidenceCache, { market }).then((cached) => {
      if (!mounted || !cached) return;
      const snapshot = cachedEvidence(cached.text, market);
      if (snapshot) setLastEvidence(rememberLatest(snapshot));
    }).catch(() => {});
    return () => { mounted = false; };
  }, [market]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => { setToast(""); setResearchUndo(null); }, 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const error = errors[market];
  const checkpoint = checkpoints[market];
  useEffect(() => {
    if (!checkpoint) return;
    const timer = window.setTimeout(() => setCheckpoints((current) => current[market] === checkpoint
      ? { ...current, [market]: undefined } : current), Math.max(0, Date.parse(checkpoint.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [checkpoint, market]);
  const previousFeed = lastSuccess[market];
  const partial = lastPartial[market];
  const attemptedFeed = feeds[market] ?? (partial && (!previousFeed || Date.parse(partial.fetchedAt) > Date.parse(previousFeed.fetchedAt)) ? partial : undefined);
  const viewPrevious = Boolean((!attemptedFeed || previousMarket === market) && previousFeed);
  const primaryFeed = viewPrevious ? previousFeed : attemptedFeed;
  const batch = batches[market];
  const activeBatch = primaryFeed && batch?.first === primaryFeed ? batch : null;
  const feed = activeBatch?.result ?? primaryFeed;
  const monitor = feed?.diagnostics?.monitor;
  const round = feed?.diagnostics?.round;
  const { stale, closed } = roundStatus(round);
  // Refresh the quote label and validation guard even while scoring is paused.
  const [, tickRound] = useState(0);
  useEffect(() => {
    if (!round) return;
    const tick = () => tickRound(value => value + 1);
    const deadlines = new Set([round.freshUntil ?? round.expiresAt, round.expiresAt]);
    const timers = [...deadlines].map(time => window.setTimeout(tick, Math.max(0, Date.parse(time) - Date.now()) + 1));
    document.addEventListener("visibilitychange", tick);
    return () => {
      timers.forEach(timer => window.clearTimeout(timer));
      document.removeEventListener("visibilitychange", tick);
    };
  }, [round]);
  const refreshFailed = Boolean(error || feed?.delivery === "fallback");
  const showingPrevious = Boolean(feed && (pausedScan || refreshFailed || viewPrevious || !feeds[market]));
  const stalePartial = Boolean(showingPrevious && feed?.diagnostics.incomplete);
  const legacyUS = market === "US" && !feed?.snapshot.indexEvidence;
  const primaryIndex = legacyUS ? "旧快照缺少现货及代理口径" : feed?.snapshot.primary;
  const partComplete = attemptedFeed?.diagnostics?.incomplete;
  const scoringFailed = Boolean(partComplete && attemptedFeed?.diagnostics.prefilterCount
    && attemptedFeed.diagnostics.analyzedCount === 0 && attemptedFeed.diagnostics.failedHistoryCount === attemptedFeed.diagnostics.prefilterCount);
  const localDate = new Intl.DateTimeFormat("en-CA", { timeZone: market === "CN" ? "Asia/Shanghai" : "America/New_York", dateStyle: "short" }).format(new Date());
  const mixedTimes = Boolean(feed?.diagnostics.resumedFrom);
  const isRefreshing = loadingMarket === market;
  const postClose = round?.snapshotKind === "post-close";
  const mainOnly = market === "CN" && scope !== "all";
  const allCoverage = useMemo(() => feed && scoringCoverage(feed, false), [feed]);
  const coverage = useMemo(() => mainOnly && feed ? scoringCoverage(feed, true) : allCoverage, [allCoverage, feed, mainOnly]);
  const queueLabel = monitor ? "后台待评" : closed ? "截止剩余" : !round || showingPrevious || isRefreshing ? "快照待评" : "待评";
  const diagnostics = feed?.diagnostics;
  const pageCount = diagnostics?.requestedPageCount ?? 0;
  const failedPages = diagnostics?.failedPageCount;
  const hasPageCount = Number.isInteger(pageCount) && pageCount > 0 && failedPages != null
    && Number.isInteger(failedPages) && failedPages >= 0 && failedPages <= pageCount;
  const hasSampleCount = diagnostics && diagnostics.prefilterCount > 0 && diagnostics.analyzedCount <= diagnostics.prefilterCount;
  const historicalQuotes = showingPrevious || mixedTimes || isRefreshing || stale || postClose || Boolean(feed?.diagnostics.roundUnavailable);
  const quoteScope = mixedTimes ? "断点续扫 · 报价跨时点，仅供回看" : isRefreshing ? "刷新中 · 保留上次快照"
    : stale ? "历史版本 · 报价已过期" : showingPrevious ? "历史快照"
    : feed?.diagnostics.roundUnavailable ? "本轮报价保存不完整，仅供回看" : undefined;
  const poolScope = quoteScope ?? (postClose ? "盘后快照，仅供回看" : undefined);
  const featuredLabel = historicalQuotes ? "快照精选" : activeBatch ? "本轮精选" : feed?.tradeDate !== localDate ? "快照精选" : "今日精选";
  const checks = useCandidateQuotes(feed, selected, historicalQuotes);
  const marketStocks = useMemo(() => feed?.opportunities.map(stock => checks?.[stock.symbol]
    ? { ...stock, check: checks[stock.symbol] } : stock) ?? [], [feed, checks]);
  const rules = useMemo<ScreenerRule[]>(() => [
    { label: "沪深主板", accepts: stock => market !== "CN" || scope === "all" || mainBoard(stock.symbol) },
    { label: "尾盘条件", accepts: stock => market !== "CN" || scope !== "close" || closeCandidate(stock) },
    { label: "标准质量", accepts: (stock) => market !== "US" || !qualityGate || stock.qualityTier === "standard" },
    { label: "排除科创板", accepts: (stock) => !excludeStar || !isStarBoard(stock) },
    { label: "排除 ST", accepts: (stock) => !excludeSt || !isSpecialTreatment(stock) },
    { label: "排除涨停、停牌或无成交", accepts: (stock) => !excludeBlocked || !hasTradingBarrier(stock) },
    { label: `跟踪状态 · ${followUp}`, accepts: (stock) => followUp === "全部" || candidateStage(stock) === followUp, relax: () => setFollowUp("全部") },
    { label: `板块/题材 · ${theme}`, accepts: (stock) => theme === "全部题材" || stock.themes.includes(theme) || stock.sector === theme, relax: () => setTheme("全部题材") },
    { label: `机会分 ≥${minimumScore}`, accepts: (stock) => stock.score >= minimumScore, relax: () => setMinimumScore(0) },
    { label: `风险 ≤${maximumRisk}`, accepts: (stock) => stock.risk <= maximumRisk, relax: () => setMaximumRisk(100) },
    { label: "最低成交额", accepts: (stock) => stock.amountValue >= minimumAmount, relax: () => setMinimumAmount(0) },
    { label: "最低盈亏比", accepts: (stock) => stock.plan.rewardRisk >= minimumRewardRisk, relax: () => setMinimumRewardRisk(0) },
    { label: `证券类型 · ${securityType}`, accepts: (stock) => securityType === "全部" || stock.securityType === securityType, relax: () => setSecurityType("全部") },
    { label: "市值范围", accepts: (stock) => matchesMarketCap(stock, marketCapFilter), relax: () => setMarketCapFilter("all") },
  ], [market, scope, qualityGate, excludeStar, excludeSt, excludeBlocked, followUp, theme, minimumScore, maximumRisk, minimumAmount, minimumRewardRisk, securityType, marketCapFilter]);
  const filteredStocks = useMemo(() => marketStocks.filter((stock) => rules.every((rule) => rule.accepts(stock))), [marketStocks, rules]);
  const beijingScored = market === "CN" ? marketStocks.filter(isBeijingListing).length : 0;
  const strategyStocks = marketStocks.filter((stock) => matchesStrategy(stock, strategy));
  const visibleStocks = useMemo(() => filteredStocks
    .filter((stock) => matchesStrategy(stock, strategy))
    .sort((left, right) => {
      const a = rankValue(left, sort);
      const b = rankValue(right, sort);
      if (a == null || b == null) return Number(a == null) - Number(b == null);
      return b - a;
    }),
  [filteredStocks, sort, strategy]);
  // A lookup only narrows the rows rendered below. Keep finalist checks,
  // comparison membership and next-day tracking on the full filtered list.
  const lookupTerm = lookup.normalize("NFKC").trim().toUpperCase();
  const matchedRows = useMemo(() => {
    const rows = visibleStocks.map((stock, index) => ({ stock, rank: index + 1 }));
    return lookupTerm ? rows.filter(({ stock }) => stock.symbol.toUpperCase().includes(lookupTerm)
      || stock.name.normalize("NFKC").toUpperCase().includes(lookupTerm)) : rows;
  }, [visibleStocks, lookupTerm]);
  const mobileVisibleStocks = matchedRows.slice(0, mobileVisibleStockCount);
  const resizeRanking = (button: HTMLButtonElement, layout: "desktop" | "mobile", more: boolean) => {
    const mobile = layout === "mobile";
    const count = mobile ? mobileVisibleStockCount : desktopRows;
    const size = mobile ? 4 : 60;
    const pager = button.closest("[data-ranking-pager]");
    const top = button.getBoundingClientRect().top;
    const setCount = mobile ? setMobileVisibleStockCount : setDesktopRows;
    setCount(more ? Math.min(count + size, matchedRows.length) : size);
    // The old button moves or unmounts. Continue at the first new stock, or
    // bring the shorter list's pager back to the exact spot the reader used.
    window.requestAnimationFrame(() => {
      if (!pager?.isConnected) return;
      const anchor = more ? pager.previousElementSibling?.querySelectorAll("[data-candidate-key]")[count] : pager;
      const next = anchor?.querySelector("button");
      if (!next?.getClientRects().length) return;
      const rect = next.getBoundingClientRect();
      if (!more) window.scrollBy({ top: rect.top - top, behavior: "instant" });
      else if (rect.bottom > window.innerHeight) next.scrollIntoView({ block: "center", behavior: "instant" });
      next.focus({ preventScroll: true });
    });
  };
  const featured = useMemo(() => visibleStocks.slice(0, 3), [visibleStocks]);
  const highResearchStocks = [...filteredStocks]
    .filter((stock) => stock.researchScore && stock.researchScore.coverage >= 50)
    .sort((left, right) => (right.researchScore?.score ?? 0) - (left.researchScore?.score ?? 0) || (right.researchScore?.coverage ?? 0) - (left.researchScore?.coverage ?? 0))
    .slice(0, 8);
  const mainUptrendStocks = filteredStocks.filter((stock) => stock.strategies.includes("主升扫描")).sort((left, right) => right.phaseAnalysis.mainUptrend.score - left.phaseAnalysis.mainUptrend.score);
  const accumulationStocks = filteredStocks.filter((stock) => stock.strategies.includes("建仓观察")).sort((left, right) => right.phaseAnalysis.accumulation.score - left.phaseAnalysis.accumulation.score);
  const availableThemes = feed?.themes.map((item) => item.name) ?? [];
  const marketResearchPool = researchPool.filter((item) => item.market === market);
  const compareStocks = compareKeys.flatMap((key) => marketStocks.find((stock) => `${stock.market}:${stock.symbol}` === key) ?? []);
  const missingComparisons = compareKeys.filter(key => !compareStocks.some(stock => `${stock.market}:${stock.symbol}` === key));
  const securityTypeThemes = market === "US" ? (["股票", "ETF", "信托", "杠杆ETF"] as ScreenerSecurityType[]).map((type) => ({
    name: type,
    count: marketStocks.filter((stock) => stock.securityType === type).length,
  })).filter((item) => item.count > 0) : [];
  const industryThemes = market === "US" ? (feed?.themes.filter((item) => !["股票", "ETF", "信托", "杠杆ETF"].includes(item.name)) ?? []) : (feed?.themes ?? []);
  const isLoading = loadingMarket === market && !feed;
  const currentEvidence = evidenceSnapshot(feed);
  const evidence = currentEvidence ?? (activeBatch || feed?.diagnostics.round ? null : lastEvidence[market]);
  const historicalEvidence = Boolean(evidence && (!currentEvidence || historicalQuotes));
  const evidenceSource = evidence ? [
    market === "CN" ? "A 股" : "美股", `交易日 ${evidence.tradeDate || "未知"}`, formatScreenerTime(evidence.fetchedAt, market),
    evidence.source, evidence.resumedFrom && "续扫跨时点报价", evidence.incomplete && "部分扫描",
    activeBatch && "同轮累计策略样本", `${evidence.analyzedCount} 只已评分`, evidence.modelVersion,
  ].filter(Boolean).join(" · ") : undefined;
  const detailedResults = professionalMode || showDetailedResults;

  const currentFilters = (): FilterSnapshot => ({ minimumScore, maximumRisk, minimumAmount, minimumRewardRisk, marketCapFilter, securityType, qualityGate, excludeStar, excludeSt, excludeBlocked, followUp });
  const conditions = (): Conditions => ({ ...currentFilters(), scope, strategy, sort, theme, selectedPresetId, presetName });
  const rememberConditions = () => setUndoConditions(conditions());

  const applyFilterSnapshot = (snapshot: FilterSnapshot) => {
    setMinimumScore(snapshot.minimumScore);
    setMaximumRisk(snapshot.maximumRisk);
    setMinimumAmount(snapshot.minimumAmount);
    setMinimumRewardRisk(snapshot.minimumRewardRisk);
    setMarketCapFilter(snapshot.marketCapFilter);
    setSecurityType(snapshot.securityType);
    setQualityGate(snapshot.qualityGate);
    setExcludeStar(snapshot.excludeStar ?? false);
    setExcludeSt(snapshot.excludeSt ?? false);
    setExcludeBlocked(snapshot.excludeBlocked ?? false);
    setFollowUp(snapshot.followUp ?? "全部");
    setMobileVisibleStockCount(4);
  };

  const clearFilters = () => {
    rememberConditions();
    setAutoMain(false);
    setLookup("");
    if (market === "CN") setScope("all");
    setStrategy("今日精选");
    setSort("score");
    setSelectedPresetId("");
    setPresetName("");
    setTheme("全部题材");
    setMinimumScore(60);
    setMaximumRisk(100);
    setMinimumAmount(0);
    setMinimumRewardRisk(0);
    setMarketCapFilter("all");
    setSecurityType("全部");
    setQualityGate(true);
    setExcludeStar(false);
    setExcludeSt(false);
    setExcludeBlocked(false);
    setFollowUp("全部");
    setMobileVisibleStockCount(4);
    setToast("已恢复默认策略、排序与筛选门槛");
  };

  const switchMode = (nextProfessionalMode: boolean) => {
    setProfessionalMode(nextProfessionalMode);
    setShowFeatured(!nextProfessionalMode);
    accountStorage.setItem(screenerModeStorageKey, nextProfessionalMode ? "professional" : "simple");
  };

  const rememberRow = (stock: ScreenerOpportunity) => {
    leavingRow.current = screenerView === "candidates" ? candidateAnchor(stock) : undefined;
  };

  const rememberReview = (entry: ResearchPoolEntry, trigger: HTMLAnchorElement) => {
    const card = trigger.closest("[data-pool-key]");
    if (!card) return;
    leavingRow.current = {
      key: `${entry.market}:${entry.symbol}`, href: window.location.href, top: trigger.getBoundingClientRect().top,
      reviewPanels: Array.from(card.querySelectorAll("details"), panel => panel.open),
    };
  };

  const rememberSelection = (anchor?: CandidateAnchor) => {
    selections.current[market] = {
      ...conditions(), lookup, compareKeys, desktopRows, mobileRows: mobileVisibleStockCount, anchor, pausedScan,
    };
  };

  const applySelection = (saved: Selection | undefined, savedMarket: ScreenerMarket) => {
    setPausedScan(saved?.pausedScan);
    if (saved?.pausedScan) {
      setLoadingMarket(null);
      const point = saved.pausedScan.checkpoint;
      setCheckpoints(current => ({ ...current, [savedMarket]: usableCheckpoint(point) ? point : undefined }));
    }
    setUndoConditions(null);
    setAutoMain(false);
    const presetId = saved?.selectedPresetId;
    setSelectedPresetId(presetId && readMarketPresets(savedMarket)?.some(item => item.id === presetId) ? presetId : "");
    setPresetName(saved?.presetName ?? "");
    applyFilterSnapshot(saved ?? { minimumScore: 60, maximumRisk: 100, minimumAmount: 0, minimumRewardRisk: 0, marketCapFilter: "all", securityType: "全部", qualityGate: true });
    setScope(saved?.scope ?? "all");
    setSort(saved?.sort ?? "score");
    setLookup(saved?.lookup ?? "");
    setStrategy(saved?.strategy ?? "今日精选");
    setTheme(saved?.theme ?? "全部题材");
    setCompareKeys(saved?.compareKeys ?? []);
    setDesktopRows(saved?.desktopRows ?? 60);
    setMobileVisibleStockCount(saved?.mobileRows ?? 4);
  };

  const switchMarket = (nextMarket: ScreenerMarket, push = true) => {
    if (nextMarket === market) return;
    if (push) {
      const url = new URL(window.location.href);
      url.searchParams.set("market", nextMarket);
      window.history.pushState(window.history.state, "", url);
      window.dispatchEvent(new Event(workspaceNavigationEvent));
    }
    monitorRequest.current = null;
    returnRow.current = undefined;
    leavingRow.current = undefined;
    refreshRequestedRef.current = null;
    resumeRequestedRef.current = null;
    rememberSelection();
    setMarket(nextMarket);
    setSelected(null);
    setInspectScore(false);
    setReplacement(null);
    setCompareVisible(false);
    setCompareNotice("");
    setToast("");
    setCoverageStage(null);
    setEvidenceMethod(null);
    applySelection(selections.current[nextMarket], nextMarket);
  };

  const syncLocation = useEffectEvent((initial: boolean) => {
    const url = new URL(window.location.href);
    if (url.pathname !== "/screener") return;
    const next = url.searchParams.get("market") === "US" ? "US" : "CN";
    if (!initial) return switchMarket(next, false);
    selections.current = sessionSelections();
    const saved = selections.current[next];
    if (!saved) return;
    applySelection(saved, next);
    if (saved.anchor?.href === url.href) returnRow.current = saved.anchor;
  });

  const saveBeforeLeaving = useEffectEvent(() => rememberSelection(leavingRow.current));
  useEffect(() => {
    let mounted = true;
    void Promise.resolve().then(() => { if (mounted) syncLocation(true); });
    const restore = () => syncLocation(false);
    window.addEventListener("popstate", restore);
    return () => {
      mounted = false;
      window.removeEventListener("popstate", restore);
      saveBeforeLeaving();
    };
  }, []);

  // A cached quote can render before the new response. Only position the row
  // once the current request settles, and never chase a later re-ranking.
  useEffect(() => {
    const anchor = returnRow.current;
    if (anchor?.reviewPanels) {
      if (screenerView !== "pool" || !researchPool.length) return;
      const frame = window.requestAnimationFrame(() => {
        returnRow.current = undefined;
        if (anchor.href !== window.location.href) return;
        const card = Array.from(document.querySelectorAll<HTMLElement>("[data-pool-key]"))
          .find(item => item.dataset.poolKey === anchor.key);
        const trigger = card?.querySelector<HTMLAnchorElement>("[data-pool-review]");
        if (!card || !trigger) return;
        card.querySelectorAll("details").forEach((panel, index) => { panel.open = Boolean(anchor.reviewPanels?.[index]); });
        const current = document.activeElement;
        if (current && current !== document.body && current !== document.documentElement) return;
        window.scrollBy({ top: trigger.getBoundingClientRect().top - anchor.top, behavior: "instant" });
        trigger.focus({ preventScroll: true });
        if (document.activeElement === trigger) {
          releaseReviewLink.current?.();
          releaseReviewLink.current = followReviewLink(card, trigger);
        }
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (!anchor || !feed || isRefreshing || screenerView !== "candidates") return;
    const frame = window.requestAnimationFrame(() => {
      returnRow.current = undefined;
      if (anchor.href !== window.location.href) return;
      const row = Array.from(document.querySelectorAll<HTMLElement>("[data-candidate-key]"))
        .find(item => item.dataset.candidateKey === anchor.key && item.getBoundingClientRect().height > 0);
      if (row) {
        window.scrollBy({ top: row.getBoundingClientRect().top - anchor.top, behavior: "instant" });
        row.querySelector("button")?.focus({ preventScroll: true });
      } else {
        document.getElementById("candidate-results")?.scrollIntoView({ block: "start" });
        setToast(`${anchor.key.split(":")[1]} 不在当前筛选结果中，已保留原筛选条件`);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [feed, isRefreshing, screenerView, researchPool]);

  // Candidate chapters mount after the scan. A link can also point inside
  // the initially closed research section, which native hash scrolling misses.
  const chaptersReady = Boolean(feed && !isRefreshing && (feeds[market] || error));
  useEffect(() => {
    let frame = 0;
    const reveal = () => {
      const href = window.location.href;
      const id = workspaceAnchor(window.location.hash);
      if (screenerAnchors[id as keyof typeof screenerAnchors] !== "candidates") {
        handledChapter.current = "";
        return;
      }
      if (!chaptersReady || screenerView !== "candidates" || handledChapter.current === href) return;
      const restoringRow = Boolean(returnRow.current);
      frame = window.requestAnimationFrame(() => {
        if (window.location.href !== href || handledChapter.current === href) return;
        const target = document.getElementById(id);
        if (!target) return;
        handledChapter.current = href;
        if (restoringRow) return;
        const parent = target.closest("details");
        if (parent) parent.open = true;
        if (id === "featured-title" || id === "decision-deck-title") setShowFeatured(true);
        const rect = target.getBoundingClientRect();
        const tabs = document.getElementById("screener-tab-candidates")?.closest("nav");
        const offset = (tabs?.getBoundingClientRect().bottom ?? 0) + 12;
        if (rect.top < offset || rect.bottom > window.innerHeight) {
          window.scrollBy({ top: rect.top - offset, behavior: "instant" });
        }
      });
    };
    const skip = () => { handledChapter.current = window.location.href; };
    const inputs = ["wheel", "pointerdown", "touchmove", "keydown"];
    reveal();
    window.addEventListener("hashchange", reveal);
    if (!chaptersReady) for (const name of inputs) window.addEventListener(name, skip, { passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", reveal);
      for (const name of inputs) window.removeEventListener(name, skip);
    };
  }, [chaptersReady, market, screenerView]);

  useEffect(() => () => {
    releaseReviewLink.current?.();
    releaseReviewLink.current = undefined;
  }, [market, screenerView]);

  const hasResultsPanel = Boolean(feed);
  useEffect(() => {
    const root = shell.current;
    const tabs = document.getElementById("screener-tab-candidates")?.closest("nav");
    if (!root || !tabs) return;
    const sample = root.querySelector("#candidate-results > header");
    const measure = () => {
      // Native scrollIntoView adds the root's scroll-padding to our margin.
      const padding = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
      root.style.setProperty("--screener-scroll-padding", padding + "px");
      root.style.setProperty("--screener-tabs-height", tabs.getBoundingClientRect().height + "px");
      root.style.setProperty("--screener-sample-height", (sample?.getBoundingClientRect().height ?? 0) + "px");
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(tabs);
    if (sample) observer.observe(sample);
    return () => observer.disconnect();
  }, [hasResultsPanel]);

  useEffect(() => {
    if (!pausedScan) return;
    const owner = getAccountStorageStatus().userId;
    if (!owner || owner !== activeSelections?.owner || window.location.pathname !== "/screener") return;
    writePausedView({
      owner, market, scope, strategy, sort, theme, lookup, minimumScore, maximumRisk, minimumAmount, minimumRewardRisk,
      marketCapFilter, securityType, qualityGate, excludeStar, excludeSt, excludeBlocked, followUp,
    });
  }, [pausedScan, market, scope, strategy, sort, theme, lookup, minimumScore, maximumRisk, minimumAmount, minimumRewardRisk,
    marketCapFilter, securityType, qualityGate, excludeStar, excludeSt, excludeBlocked, followUp]);

  const retry = () => {
    if (pausedScan) writePausedView();
    refreshRequestedRef.current = market;
    setPausedScan(undefined);
    setScan(null);
    setPreviousMarket(null);
    setSelected(null);
    setEvidenceMethod(null);
    setInspectScore(false);
    setLoadingMarket(market);
    setReloadNonce((value) => value + 1);
    setToast("");
  };

  const stopWaiting = () => {
    if (!activeScan.current) return;
    activeScan.current.abort();
    activeScan.current = null;
    const stage = scan?.total ? `${scan.stage} ${scan.completed ?? 0}/${scan.total}` : scan?.stage ?? "连接选股服务";
    setPausedScan({ stage, checkpoint: usableCheckpoint(checkpoint) ? checkpoint : undefined });
    setLoadingMarket(null);
  };

  const readRanking = (source: "finished" | "latest") => {
    monitorRequest.current = source;
    retry();
  };

  const addToWatchlist = (stock: ScreenerOpportunity) => {
    if (isBeijingListing(stock)) return setToast("北交所暂不支持加入自选，可加入研究观察池");
    const nextStock: WatchlistStock = { code: stock.symbol, name: stock.name, market: stock.market, currency: stock.currency, addedAt: new Date().toISOString() };
    try {
      const { updated, existed } = prepareWatchlistAddition(accountStorage.getItem(watchlistStorageKey), nextStock);
      accountStorage.setItem(watchlistStorageKey, JSON.stringify(updated));
      setWatchlistKeys(updated.map(stockStorageKey));
      window.dispatchEvent(new CustomEvent("ticklens:watchlist-change", { detail: nextStock }));
      setToast(existed ? `${stock.name} 已在自选中，并已置顶` : `${stock.name} 已加入自选`);
    } catch (reason) { setToast(reason instanceof Error ? reason.message : "自选保存失败，请重试。"); }
  };

  const isWatched = (stock: ScreenerOpportunity) => watchlistKeys.includes(stockStorageKey({ code: stock.symbol, market: stock.market }));

  const persistResearch = (next: ResearchPoolEntry[], message: string, undoable = true) => {
    try {
      accountStorage.setItem(researchPoolStorageKey, JSON.stringify(next));
      setResearchUndo(undoable ? { entries: researchPool, message } : null);
      setResearchPool(next);
      setPoolEditor(null);
      setToast(message);
      void flushAccountStorageKey(researchPoolStorageKey).catch(() => setToast("观察池未同步，请保留页面并重试保存"));
    } catch { setToast("观察池暂时无法保存，请重试"); }
  };

  const removeObservation = (entry: ResearchPoolEntry) =>
    persistResearch(researchPool.filter((item) => item !== entry), `${entry.name} 已移出研究观察池`);

  const saveObservation = (entry: ResearchPoolEntry) => {
    const index = researchPool.findIndex((item) => item.market === entry.market && item.symbol === entry.symbol);
    const next = index < 0 ? [{ ...entry, addedAt: new Date().toISOString() }, ...researchPool]
      : researchPool.map((item, i) => i === index ? entry : item);
    persistResearch(next, index < 0 ? `${entry.name} 已加入研究观察池` : `${entry.name} 已更新观察记录`);
  };

  const toggleResearchPool = (stock: ScreenerOpportunity) => {
    const existing = researchPool.find((item) => item.market === stock.market && item.symbol === stock.symbol);
    setSelected(null);
    setInspectScore(false);
    setCompareVisible(false);
    if (existing) return removeObservation(existing);
    if (researchPool.length >= 30) return setToast("观察池已满 30 只，请先移出一条记录");
    const { market, symbol, name, sector, risk, score } = stock;
    // Freeze the candidate that opened the editor, even if a refresh finishes before save.
    setPoolEditor({ market, symbol, name, sector, risk, score, addedAt: new Date().toISOString(),
      scoreEvidence: capturePoolEvidence(stock, feed, poolScope) });
  };

  const undoResearchChange = () => {
    if (researchUndo?.message === toast) persistResearch(researchUndo.entries, "已撤销观察池变更", false);
  };

  const isObserved = (stock: ScreenerOpportunity) => researchPool.some((item) => item.market === stock.market && item.symbol === stock.symbol);

  const toggleCompare = (stock: ScreenerOpportunity) => {
    const key = `${stock.market}:${stock.symbol}`;
    const current = compareStocks.map((item) => `${item.market}:${item.symbol}`);
    if (current.includes(key)) {
      setReplacement(null);
      setCompareNotice(`${stock.name} 已移出对比`);
      setCompareKeys(current.filter((item) => item !== key));
      if (current.length === 1) setCompareVisible(false);
      return;
    }
    if (current.length >= 3) {
      setReplacement(stock);
      return setCompareNotice("最多同时对比 3 只股票，请在底栏选择替换项");
    }
    setCompareKeys([...current, key]);
    setCompareNotice(`${stock.name} 已加入对比`);
  };

  const applyProfessionalPreset = () => {
    rememberConditions();
    setSelectedPresetId("");
    setPresetName("");
    setMobileVisibleStockCount(4);
    setMinimumScore(70);
    setMaximumRisk(70);
    setMinimumAmount(market === "CN" ? 100_000_000 : 20_000_000);
    setMinimumRewardRisk(1.5);
    setMarketCapFilter("all");
    setSecurityType(market === "US" ? "股票" : "全部");
    setQualityGate(true);
    setToast("已应用专业风控预设");
  };

  const marketPresets = savedPresets.filter((preset) => preset.market === market);
  const activePreset = marketPresets.find(item => item.id === selectedPresetId);
  const values = conditions();
  const presetChanged = activePreset && (activePreset.name !== presetName.trim() ||
    (Object.keys(values) as (keyof Conditions)[]).some(key =>
      key !== "selectedPresetId" && key !== "presetName" && activePreset[key] != null && activePreset[key] !== values[key]));
  const restoreConditions = () => {
    if (!undoConditions) return;
    applyFilterSnapshot(undoConditions);
    setAutoMain(false);
    setScope(undoConditions.scope);
    setSort(undoConditions.sort);
    setStrategy(undoConditions.strategy);
    setTheme(undoConditions.theme);
    setSelectedPresetId(undoConditions.selectedPresetId);
    setPresetName(undoConditions.presetName);
    setUndoConditions(null);
  };
  const presetsUnchanged = () => JSON.stringify(readMarketPresets(market)) === JSON.stringify(marketPresets);

  const saveNamedPreset = async () => {
    if (!presetsUnchanged()) {
      setToast("筛选方案已更改或格式异常，未写入。请刷新后核对");
      return;
    }
    const name = presetName.trim() || `我的方案 ${marketPresets.length + 1}`;
    const id = selectedPresetId || `${market}-${crypto.randomUUID()}`;
    const nextPreset: SavedPreset = { id, market, name, ...currentFilters(), theme, strategy, sort, scope: market === "CN" ? scope : undefined };
    const next = [...savedPresets.filter((preset) => preset.market !== market || preset.id !== id), nextPreset];
    const key = `${screenerPresetStorageKey}.named.${market}`;
    try {
      accountStorage.setItem(key, JSON.stringify(next.filter((preset) => preset.market === market)));
      setSavedPresets(next);
      setSelectedPresetId(id);
      setPresetName(name);
      setUndoConditions(null);
      await flushAccountStorageKey(key);
      setToast(selectedPresetId ? `已更新筛选方案“${name}”` : `已保存筛选方案“${name}”`);
    } catch { setToast("方案保存失败，请保留页面并重试"); }
  };

  const loadNamedPreset = (id: string) => {
    rememberConditions();
    setAutoMain(false);
    setSelectedPresetId(id);
    const preset = marketPresets.find((item) => item.id === id);
    if (!preset) return setPresetName("");
    setPresetName(preset.name);
    applyFilterSnapshot(preset);
    // Older presets only stored thresholds. Keep unsaved dimensions unchanged.
    if (market === "CN" && preset.scope) setScope(preset.scope);
    if (preset.theme) setTheme(preset.theme);
    if (preset.strategy) setStrategy(preset.strategy);
    if (preset.sort) setSort(preset.sort);
    setToast(`已应用筛选方案“${preset.name}”`);
  };

  const deleteNamedPreset = async () => {
    if (!selectedPresetId) return setToast("请先选择一个已保存方案");
    if (!presetsUnchanged()) return setToast("筛选方案已更改或格式异常，未删除。请刷新后核对");
    const preset = marketPresets.find((item) => item.id === selectedPresetId);
    const next = savedPresets.filter((item) => item.market !== market || item.id !== selectedPresetId);
    const key = `${screenerPresetStorageKey}.named.${market}`;
    try {
      accountStorage.setItem(key, JSON.stringify(next.filter((item) => item.market === market)));
      setSavedPresets(next);
      setSelectedPresetId("");
      setPresetName("");
      setUndoConditions(null);
      await flushAccountStorageKey(key);
      setToast(preset ? `已删除筛选方案“${preset.name}”` : "筛选方案已删除");
    } catch { setToast("方案删除未同步，请保留页面并重试"); }
  };

  const activeFilterChips = [
    market === "CN" && scope !== "all" ? { key: "scope", label: scope === "main" ? "仅沪深主板" : "尾盘主板", clear: () => { setAutoMain(false); setScope("all"); } } : null,
    excludeStar ? { key: "star", label: "排除科创板", clear: () => setExcludeStar(false) } : null,
    excludeSt ? { key: "st", label: "排除 ST", clear: () => setExcludeSt(false) } : null,
    excludeBlocked ? { key: "blocked", label: "排除涨停、停牌或无成交", clear: () => setExcludeBlocked(false) } : null,
    followUp !== "全部" ? { key: "followUp", label: followUp, clear: () => setFollowUp("全部") } : null,
    strategy !== "今日精选" ? { key: "strategy", label: `策略：${strategy}`, clear: () => setStrategy("今日精选") } : null,
    theme !== "全部题材" ? { key: "theme", label: `题材：${theme}`, clear: () => setTheme("全部题材") } : null,
    minimumScore !== 60 ? { key: "score", label: minimumScore ? `评分 ${minimumScore}+` : "评分不限", clear: () => setMinimumScore(60) } : null,
    maximumRisk !== 100 ? { key: "risk", label: `风险 ≤ ${maximumRisk}`, clear: () => setMaximumRisk(100) } : null,
    minimumAmount > 0 ? { key: "amount", label: `成交额 ≥ ${formatAmountFilter(minimumAmount, market)}`, clear: () => setMinimumAmount(0) } : null,
    marketCapFilter !== "all" ? { key: "cap", label: `市值：${marketCapFilter === "small" ? "中小盘" : marketCapFilter === "mid" ? "中盘" : "大盘"}`, clear: () => setMarketCapFilter("all") } : null,
    minimumRewardRisk > 0 ? { key: "rr", label: `盈亏比 ${minimumRewardRisk.toFixed(1)}R+`, clear: () => setMinimumRewardRisk(0) } : null,
    market === "US" && securityType !== "全部" ? { key: "security", label: `类型：${securityType}`, clear: () => setSecurityType("全部") } : null,
    market === "US" && !qualityGate ? { key: "quality", label: "扩展池：含高风险证券", clear: () => setQualityGate(true) } : null,
  ].filter((item): item is { key: string; label: string; clear: () => void } => Boolean(item));

  const openScore = (stock: ScreenerOpportunity) => { setInspectScore(true); setSelected(stock); };
  const comparing = screenerView === "candidates" && compareStocks.length > 0;
  // Cache and live snapshots can replace one another even for the same symbol.
  const drawerStock = selected && marketStocks.includes(selected) ? selected :
    selected && (market === "CN" || activeBatch || checks) ? marketStocks.find(item => item.plan === selected.plan && item.symbol === selected.symbol && item.price === selected.price) ?? null : null;
  const goToChapter = (chapter: (typeof screenerViews)[number], targetId: string) => {
    setScreenerView(chapter);
    window.requestAnimationFrame(() => {
      const target = document.getElementById(targetId);
      target?.scrollIntoView({ block: "start" });
      target?.focus({ preventScroll: true });
    });
  };

  const scanSource = screenerView !== "pool" && !isRefreshing && <div className={styles.batchScan} role="group" aria-label="选股数据来源">
    <div className={styles.roundStatus}>
      {monitor && feed ? <div>
        <div className={styles.roundCounts}>
          <strong>后台榜单 · {monitor.finished ? "本轮已结束" : "阶段结果"}</strong>
          <span>{mainOnly ? "沪深主板" : market === "US" ? "有效证券" : "全部板块"}已评分 {coverage?.scored}/{coverage?.total}（{coverage?.coverage}）</span>
          <span>· {monitor.batches} 批 · {feed.diagnostics.modelVersion} · 版本 {monitor.version.slice(0, 8)}</span>
        </div>
        <small>报价始于 {formatScreenerTime(monitor.startedAt, market)}
          {postClose || mixedTimes ? " · 盘后或跨时点报价" : " · 报价有效至 " + formatScreenerTime(monitor.freshUntil, market)}
          {historicalQuotes ? " · 仅供回看" : " · 交易条件需另行核验"}</small>
        <small>评分截止 {formatScreenerTime(monitor.expiresAt, market)} · 切换板块仅筛选本版</small>
      </div> : <span><strong>{feed ? "网页扫描" : "未取得榜单"}</strong> · 刷新重扫或读取同模型榜单</span>}
      <div className={styles.roundControls}>
        <button type="button" onClick={() => readRanking("finished")}>{monitor ? "重新读取后台榜单" : "读取后台榜单"}</button>
        {monitor && monitor.latestVersion !== monitor.version &&
          <button type="button" onClick={() => readRanking("latest")}>查看后台新轮进度</button>}
      </div>
    </div>
  </div>;

  const scanStatus = isRefreshing ? "正在刷新选股行情" : pausedScan ? "扫描已暂停"
    : refreshFailed ? "刷新失败" : stalePartial ? "旧快照 · 数据不完整" : showingPrevious ? "上次成功快照"
    : stale ? "历史版本 · 报价已过期" : feed?.quoteStatus || "正在连接真实市场行情";

  return (
    <div className={styles.page}>
      <SiteBanner activePage="screener" appearance={appearance} onToggleAppearance={toggleAppearance} statusText={scanStatus} />

      <main ref={shell} className={styles.shell} data-simple={!professionalMode}>
        <section className={styles.commandBar} aria-label="智能选股视图与行情操作">
          <div className={styles.commandContext}>
            <h1>智能选股</h1>
            {feed && screenerView === "candidates" ? (
              <button type="button" className={styles.resultJump} aria-controls="candidate-results" onClick={() => goToChapter("candidates", "candidate-results")}>
                {visibleStocks.length ? `查看 ${visibleStocks.length} 只候选` : "查看无结果原因"} <span aria-hidden="true">↓</span>
              </button>
            ) : <small>{feed ? `已评分 ${coverageCount(feed.diagnostics.analyzedCount)} 只` : scanStatus}</small>}
          </div>
          <div className={styles.heroControls}>
            <div className={styles.viewSwitch} role="group" aria-label="选择选股视图">
              <button className={!professionalMode ? styles.active : ""} aria-pressed={!professionalMode} title="突出前三条线索，减少专业字段" onClick={() => switchMode(false)} type="button">简洁模式</button>
              <button className={professionalMode ? styles.active : ""} aria-pressed={professionalMode} title="显示完整筛选、风险、计划与审计字段" onClick={() => switchMode(true)} type="button">专业模式</button>
            </div>
            <div className={styles.marketSwitch} role="group" aria-label="选择股票市场">
              <button className={market === "CN" ? styles.active : ""} aria-pressed={market === "CN"} onClick={() => switchMarket("CN")} type="button">A股</button>
              <button className={market === "US" ? styles.active : ""} aria-pressed={market === "US"} onClick={() => switchMarket("US")} type="button">美股</button>
            </div>
            <div className={styles.tradeDate} data-warning={Boolean(error || showingPrevious || stale || stalePartial)}>
              <span>快照交易日</span>
              <strong>{feed?.tradeDate || "未知"}</strong>
              <small role="status">{isRefreshing ? feed ? "刷新中，保留当前快照" : "加载中"
                : refreshFailed || pausedScan || showingPrevious ? <>
                  {scanStatus}
                  {feed && <> · {stalePartial ? "上次部分结果" : "上次快照"} · 覆盖 {allCoverage?.global}
                    <br />上次采集 {formatScreenerTime(feed.fetchedAt, market)}</>}
                  {attemptedAt[market] && <><br />本次尝试 {formatScreenerTime(attemptedAt[market], market)}</>}
                </> : feed ? `${relativeFreshness(feed.fetchedAt)} · ${scanStatus}` : scanStatus}</small>
              {isRefreshing ? <button type="button" onClick={stopWaiting}>停止本页等待</button>
                : <button type="button" onClick={retry} title="从头扫描当前市场，使用新报价">{pausedScan ? "重新扫描" : monitor ? "新扫描" : "↻ 刷新"}</button>}
            </div>
          </div>
        </section>

        <WorkspaceTabs id="screener" label="选股中心视图" value={screenerView} onChange={setScreenerView} tabs={[
          { id: "candidates", label: "候选发现" },
          { id: "pool", label: "研究观察池", count: marketResearchPool.length },
          { id: "evidence", label: "策略证据" },
        ]} />

        <WorkspacePanel id="screener" view="pool" active={screenerView}>
          <ResearchPoolView entries={marketResearchPool} latest={new Map(marketStocks.map((item) => [item.symbol, item]))}
            onDiscover={() => goToChapter("candidates", "stock-pool-title")} onReview={rememberReview}
            feed={feed} scope={poolScope} previous={historicalQuotes} onEdit={setPoolEditor} onRemove={removeObservation}
            onRenew={(entry) => saveObservation({ ...entry, renewedAt: new Date().toISOString() })} averageRisk={Math.round(averageNumber(marketResearchPool.map((item) => item.risk)))} sector={dominantSector(marketResearchPool)} dateLabel={researchDateLabel} onOpen={(item) => {
            const stock = marketStocks.find((candidate) => candidate.symbol === item.symbol);
            if (!stock) return false;
            setSelected(stock);
            return true;
          }} />
        </WorkspacePanel>

        {(!feed || screenerView !== "candidates") && scanSource}
        {isRefreshing && screenerView !== "pool" ? <div className={styles.scanProgress} role="status">
          <strong>{scan?.stage ?? "连接选股服务"}</strong>
          <progress aria-label="当前阶段进度" max={scan?.total || 1} value={scan?.total ? scan.completed : undefined} />
          <span>{scan?.total ? `已处理 ${scan.completed} / ${scan.total}${scan.stage === "行情分页" ? " 页" : " 只"}` : "等待数据"}</span>
        </div> : null}
        {pausedScan && <div className={styles.refreshError} role="status">
          <div>
            <strong>进度已暂停 · {pausedScan.stage}</strong>
            <span>已停止本页等待，筛选条件保留。{checkpoint ? "可在断点有效期内继续扫描。" : "暂无有效断点，可从头重新扫描。"}</span>
            <span>{previousFeed ? "上次完整快照 · " + screenerSnapshotStamp(previousFeed) : "暂无上次完整快照"}</span>
          </div>
        </div>}
        {pausedScan && !feed && screenerView === "candidates" && <div className={styles.candidateLookup}>
          <span>{market === "CN" ? scope === "main" ? "仅沪深主板 · " : scope === "close" ? "尾盘主板 · " : "全部板块 · " : ""}
            {strategy} · {sortLabels[sort]} · 等待重新扫描</span>
          <label className={styles.lookupField}>
            <input type="search" aria-label="搜索筛后候选代码或名称" placeholder="搜索代码或名称"
              maxLength={80} autoComplete="off" value={lookup} onChange={event => setLookup(event.target.value)} />
          </label>
        </div>}
        {!isRefreshing && checkpoint && screenerView !== "pool" ? <div className={styles.refreshError} role="status">
          <div>
            <strong>已保留 {checkpoint.completedPages} / {checkpoint.totalPages} 页报价</strong>
            {professionalMode && <span>始于 {formatScreenerTime(checkpoint.startedAt, market)} · 有效至 {formatScreenerTime(checkpoint.expiresAt, market)}
              {checkpoint.volatile && " · 临时缓存可能提前失效"}</span>}
            <CheckpointCountdown expiresAt={checkpoint.expiresAt} />
            <span>续扫只补缺页并重验日 K，报价可能跨时点。刷新将从头扫描。</span>
            {!feed && error && <span>{error}</span>}
          </div>
          <button type="button" onClick={() => { resumeRequestedRef.current = checkpoint; retry(); }}>继续扫描</button>
        </div> : null}
        {screenerView === "candidates" && isLoading ? <LoadingState market={market} /> : null}
        {screenerView === "candidates" && !isLoading && error && !feed && !checkpoint ? <ErrorState message={error} onRetry={retry} /> : null}
        {screenerView === "candidates" && !isLoading && error && !feed ? <CandidateValidation key={market} market={market} /> : null}

        {feed ? <>
          {showingPrevious && !stalePartial ? <div className={styles.refreshError} role="status"><div>
            <strong>{error || feed.delivery === "fallback" ? "本次刷新失败 · 显示上次成功结果" : "显示上次成功结果"}</strong>
            <span>{screenerSnapshotStamp(feed)}{error ? ` · ${error}` : feed.diagnostics.failedStage ? ` · 失败阶段 ${feed.diagnostics.failedStage}` : ""}</span>
          </div>{!partComplete && !checkpoint && <button type="button" onClick={retry} disabled={isRefreshing}>重试刷新</button>}</div> : null}
          {activeBatch && stalePartial && <div className={styles.refreshError} role="status">
            <strong>{refreshFailed ? "刷新失败" : "扫描已暂停"} · 保留上次部分评分</strong><span>{error} · {feed.diagnostics.warnings.join("，")}</span>
          </div>}
          {partComplete && attemptedFeed && !activeBatch ? <div className={styles.refreshError} role="status"><details open={professionalMode || stalePartial || scoringFailed}>
            <summary><strong>{monitor && !stalePartial ? monitor.finished ? "本版存在未评分或证据缺项" : "后台阶段结果" : stalePartial ? error ? "本次刷新失败 · 显示上次部分结果" : "显示上次部分结果" : scoringFailed ? attemptedFeed.diagnostics.sampling?.basisExcluded?.length ? "报价已读取 · 暂无可评分日 K" : "报价已读取 · 日 K 评分全部失败" : "本次扫描部分完成"}</strong></summary>
            <span>{screenerSnapshotStamp(attemptedFeed)}{stalePartial && error ? ` · ${error}` : ""}</span>
            <span>{attemptedFeed.diagnostics.warnings.join("。")}</span>
            {previousFeed ? <span>上次成功 {screenerSnapshotStamp(previousFeed)}</span> : null}
          </details>
            {previousFeed ? <button type="button" onClick={() => { setPreviousMarket(viewPrevious ? null : market); setEvidenceMethod(null); }}>{viewPrevious ? "看部分结果" : "看上次成功结果"}</button> : null}
            {!monitor && !checkpoint && <button type="button" onClick={retry} disabled={isRefreshing}>重试获取</button>}
          </div> : null}
          {stale && !monitor && !showingPrevious && !isRefreshing && <div className={styles.scanProgress} role="status">
            历史版本 · 报价已过期，{closed ? "本轮评分已截止" : "仍可按原报价继续评分"}。结果仅供回看，请刷新后再核验候选或留存排名。
          </div>}
          {mixedTimes && <div className={styles.scanProgress} role="status">断点续扫 · 首次采集 {formatScreenerTime(feed.diagnostics.resumedFrom, market)} · 报价跨时点，本批仅供回看。请从头刷新后再做交叉验证或留存排名。</div>}
          <WorkspacePanel id="screener" view="candidates" active={screenerView}>
          <details className={styles.scanOptions} open={professionalMode || Boolean(autoMain) || Boolean(market === "US" && round && !monitor && !showingPrevious)}>
            <summary>扫描详情、数据版本与补评{activeBatch ? ` · 已补评 ${activeBatch.page} 批` : ""}</summary>
            {screenerView === "candidates" && scanSource}
          <details className={styles.coverageSummary} aria-label="选股覆盖">
            <summary>
              {market === "CN" ? <span className={styles.scopeCounts}>
                {[allCoverage, ...(mainOnly ? [coverage] : [])].map((group, index) => {
                  const known = allCoverage?.balanced && group?.balanced;
                  return <span key={index}>
                    <b>{index ? "沪深主板" : "沪深京行情"} {coverageCount(index && !known ? undefined : group?.total)}</b>
                    <span> · 已评分 {coverageCount(group?.scored)}</span>
                    <span> · {index ? "主板" : ""}{queueLabel} {coverageCount(known ? group.pending.length : undefined)}</span>
                    {known && group.retries.length > 0 && <span> · 失败 {coverageCount(group.retries.length)}</span>}
                    {known && group.skipped > 0 && <span> · 样本或口径不足 {coverageCount(group.skipped)}</span>}
                  </span>;
                })}
              </span> : <span className={styles.scanCounts}>
                <span>美股涨幅榜 <b>{coverageCount(feed.diagnostics.scannedCount)}</b></span>
                <span>已评分 <b>{coverageCount(feed.diagnostics.analyzedCount)}</b></span>
                <span>{queueLabel} <b>{coverageCount(coverage?.balanced ? coverage.pending.length : undefined)}</b></span>
                <span>筛后候选 <b>{coverageCount(visibleStocks.length)}</b></span>
              </span>}
              {market === "CN" && <span>筛后候选 <b>{coverageCount(visibleStocks.length)}</b></span>}
              {hasPageCount && <span className={styles.scanRatio}>
                {failedPages === 0 ? "✓ " : ""}报价页 {pageCount - failedPages}/{pageCount}
              </span>}
              {hasSampleCount && <span className={styles.scanRatio}>
                {diagnostics.analyzedCount === diagnostics.prefilterCount ? "✓ " : ""}入样后评分 {diagnostics.analyzedCount}/{diagnostics.prefilterCount}
              </span>}
              {coverage?.balanced && market === "US" && <span>
                门槛排除 {coverageCount(feed.diagnostics.scannedCount - coverage.total)} · 有效证券 {coverage.scored}/{coverage.total}（{coverage.coverage}）
              </span>}
              <span className={styles.scanMore}>查询未入选原因</span>
            </summary>
            {coverage && <span>已读报价评分率 {coverage.global}，包含未通过预筛和超出样本限额的证券。</span>}
            {coverage?.balanced && <span>
              {market === "US" ? "美股有效证券" : mainOnly ? "沪深主板" : "全部板块"} {coverageCount(coverage.total)}
              {" · 已评分 "}{coverageCount(coverage.scored)} · {queueLabel} {coverageCount(coverage.pending.length)}
              {" · 失败 "}{coverageCount(coverage.retries.length)} · 样本或口径不足 {coverageCount(coverage.skipped)}
            </span>}
            <strong>读取报价 {coverageCount(feed.diagnostics.scannedCount)} → 实际日 K 评分 {coverageCount(feed.diagnostics.analyzedCount)} → 当前筛后候选 {visibleStocks.length}</strong>
            <span>{activeBatch || monitor ? "按本轮已评分证券统一排名。策略证据同轮累计，市场概览取首批。" : market === "CN" ? "涨停池、趋势与建仓观察预筛，仅在评分样本内排名。" : "新浪涨幅榜按质量档和预评分取样。仅用常规盘日 K，分钟信号未覆盖。"}</span>
            <span>{activeBatch || monitor ? "累计送评 " : "预筛入样 "}{coverageCount(feed.diagnostics.prefilterCount)}（受预筛条件和样本限额约束） · 日 K 不足、口径待核验或拉取失败 {coverageCount(feed.diagnostics.failedHistoryCount)}</span>
            {market === "CN" && <span>北交所 · 已读取 {coverageCount(feed.diagnostics.beijingCount)} 只 · 已评分 {coverageCount(beijingScored)} 只。可加入研究观察池，暂未覆盖实时核验、自选和完整个股分析。</span>}
            <ScanDetails key={market} feed={feed} visible={visibleStocks} pending={coverage?.balanced ? coverage.pending : undefined} queueLabel={queueLabel} />
            <span>来源 {feed.source || "未知"} · 快照采集 {formatScreenerTime(feed.fetchedAt, market)} · 采集时段 {feed.session || "未知"} · 页面刷新 {formatScreenerTime(pageRefreshAt[market], market)}</span>
          </details>
          {primaryFeed && !monitor && !isRefreshing && !showingPrevious ? <RoundScan key={`supplement:${market}:${primaryFeed.fetchedAt}:${scope}:${autoMain}`}
            mainOnly={mainOnly} autoMain={autoMain} closed={closed} first={primaryFeed} current={feed}
            page={activeBatch?.page ?? 0} onResult={(result, page) => {
              setBatches(current => ({ ...current, [market]: { first: primaryFeed, result, page } }));
              const evidence = evidenceSnapshot(result);
              if (evidence) {
                setLastEvidence(rememberLatest(evidence));
                void writeCachedText(evidenceCache, { market }, JSON.stringify(evidence));
              }
              setPageRefreshAt((current) => ({ ...current, [market]: new Date().toISOString() }));
            }} /> : null}
          </details>
              <section className={styles.stockPool} aria-labelledby="stock-pool-title"
                onFocusCapture={event => {
                  const target = event.target;
                  window.requestAnimationFrame(() => revealControl(target));
                }}>
                <header className={styles.poolHeader}>
                  <h2 id="stock-pool-title" tabIndex={-1}>策略股票池</h2>
                  <strong role="status">策略原始 {strategyStocks.length} 只 → 筛后 {visibleStocks.length} 只</strong>
                  {market === "CN" && <div className={styles.boardScope} role="group" aria-label="板块范围">
                    {(["all", "main", "close"] as const).map(value => <button type="button" key={value}
                      aria-pressed={scope === value} onClick={() => {
                        if (scope === value && !autoMain) return;
                        rememberConditions();
                        setAutoMain(false);
                        setScope(value);
                        setMobileVisibleStockCount(4);
                      }}>{value === "all" ? "全部板块" : value === "main" ? "仅沪深主板" : "尾盘主板"}</button>)}
                  </div>}
                </header>
                {market === "CN" && scope === "close" && <p className={styles.scopeNote}>
                  主板非 ST，排除涨停 · 涨幅 1%–5% · 量比 ≥1.2 · 距模型突破位 0–3% · 盈亏比 ≥1.5 · 仍须分时核验
                </p>}
                <div className={styles.strategyBar}>
                  <div className={styles.strategyTabs} role="group" aria-label="选股策略">
                    {strategyTabs[market].map((tab) => {
                      const count = filteredStocks.filter((stock) => matchesStrategy(stock, tab)).length;
                      const raw = marketStocks.filter((stock) => matchesStrategy(stock, tab)).length;
                      return <button key={tab} className={strategy === tab ? styles.activeTab : ""} type="button" aria-pressed={strategy === tab}
                        title={`策略原始 ${raw} 只，筛后 ${count} 只`} onClick={() => { if (strategy !== tab) rememberConditions(); setStrategy(tab); setMobileVisibleStockCount(4); }}>
                        {tab === "今日精选" ? featuredLabel : tab}
                        <small aria-label={`筛后 ${count} 只，原始 ${raw} 只`}>{count}{raw !== count && `/${raw}`}</small>
                      </button>;
                    })}
                  </div>
                </div>

                <details className={styles.secondaryControls} open={professionalMode}>
                  <summary>排序、跟踪与交易限制</summary>
                <div className={styles.executionFilters} role="group" aria-label="候选跟踪与交易限制">
                  <label>排序 <AppSelect value={sort} onChange={(event) => { rememberConditions(); setSort(event.target.value as SortKey); }}>
                    {Object.entries(sortLabels).map(([key, label]) => <SelectOption key={key} value={key}>{label}</SelectOption>)}
                  </AppSelect></label>
                  <label>跟踪状态 <AppSelect value={followUp} onChange={(event) => { rememberConditions(); setFollowUp(event.target.value as typeof followUp); }}>
                    <SelectOption value="全部">全部状态</SelectOption>
                    <SelectOption>待分时核验</SelectOption><SelectOption>关注</SelectOption><SelectOption>等待回踩</SelectOption><SelectOption>待突破确认</SelectOption><SelectOption>突破触发</SelectOption><SelectOption>计划失效</SelectOption>
                    {market === "CN" ? <SelectOption>涨停不可追</SelectOption> : null}<SelectOption>停牌或无成交</SelectOption>
                  </AppSelect></label>
                  {market === "CN" ? <>
                    <label><input type="checkbox" checked={excludeStar} onChange={(event) => { rememberConditions(); setExcludeStar(event.target.checked); }} />排除科创板</label>
                    <label><input type="checkbox" checked={excludeSt} onChange={(event) => { rememberConditions(); setExcludeSt(event.target.checked); }} />排除 ST</label>
                  </> : null}
                  <label><input type="checkbox" checked={excludeBlocked} onChange={(event) => { rememberConditions(); setExcludeBlocked(event.target.checked); }} />排除{market === "CN" ? "涨停、" : ""}停牌或无成交</label>
                  {!professionalMode && <button type="button" className={styles.resultDepthControl} aria-expanded={detailedResults}
                    onClick={() => setShowDetailedResults((value) => !value)}>{detailedResults ? "收起扩展指标" : "展开完整指标"}</button>}
                  {sort === "relativeStrength" && <small>报价日期或基准窗口未对齐的候选排在末尾。</small>}
                </div>
                </details>
                <details className={styles.advancedFilters}>
                  <summary>
                    <span><strong>更多筛选与方案</strong><small>{minimumScore ? `机会分 ≥${minimumScore}` : "评分不限"} · {maximumRisk < 100 ? `风险 ≤${maximumRisk}` : "风险不限"}</small></span>
                    <em>评分仅供排序，报价、盘口和交易权限仍需核实</em>
                  </summary>
                  <div className={styles.advancedFilterBody}>
                    <div className={styles.advancedFilterGrid}>
                      <label><span>板块/题材</span><AppSelect value={theme} onChange={(event) => { rememberConditions(); setTheme(event.target.value); }}><SelectOption>全部题材</SelectOption>{theme !== "全部题材" && !availableThemes.includes(theme) && <SelectOption value={theme}>{theme}（本批未列出）</SelectOption>}{availableThemes.map((item) => <SelectOption key={item} value={item}>{item}</SelectOption>)}</AppSelect></label>
                      <label><span>最低评分</span><AppSelect value={minimumScore} onChange={(event) => { rememberConditions(); setMinimumScore(Number(event.target.value)); }}><SelectOption value={0}>不限</SelectOption><SelectOption value={60}>60+</SelectOption><SelectOption value={70}>70+</SelectOption><SelectOption value={80}>80+</SelectOption><SelectOption value={90}>90+</SelectOption></AppSelect></label>
                      <label><span>最高风险</span><AppSelect value={maximumRisk} onChange={(event) => { rememberConditions(); setMaximumRisk(Number(event.target.value)); }}><SelectOption value={100}>不限</SelectOption><SelectOption value={70}>≤ 70</SelectOption><SelectOption value={55}>≤ 55</SelectOption><SelectOption value={40}>≤ 40</SelectOption></AppSelect></label>
                      <label><span>最低成交额</span><AppSelect value={minimumAmount} onChange={(event) => { rememberConditions(); setMinimumAmount(Number(event.target.value)); }}><SelectOption value={0}>不限</SelectOption><SelectOption value={market === "CN" ? 50_000_000 : 10_000_000}>{market === "CN" ? "0.5亿+" : "$10M+"}</SelectOption>{market === "US" ? <SelectOption value={20_000_000}>$20M+</SelectOption> : null}<SelectOption value={market === "CN" ? 100_000_000 : 50_000_000}>{market === "CN" ? "1亿+" : "$50M+"}</SelectOption><SelectOption value={market === "CN" ? 500_000_000 : 200_000_000}>{market === "CN" ? "5亿+" : "$200M+"}</SelectOption></AppSelect></label>
                      <label className={styles.capRange}><span>市值范围</span><AppSelect value={marketCapFilter} onChange={(event) => { rememberConditions(); setMarketCapFilter(event.target.value as MarketCapFilter); }}>
                        <SelectOption value="all">全部市值</SelectOption>
                        <SelectOption value="small">中小盘 · {market === "CN" ? "低于 100 亿元" : "低于 20 亿美元"}</SelectOption>
                        <SelectOption value="mid">中盘 · {market === "CN" ? "100 至不足 500 亿元" : "20 至不足 100 亿美元"}</SelectOption>
                        <SelectOption value="large">大盘 · {market === "CN" ? "500 亿元起" : "100 亿美元起"}</SelectOption>
                      </AppSelect></label>
                      <label><span>最低盈亏比</span><AppSelect value={minimumRewardRisk} onChange={(event) => { rememberConditions(); setMinimumRewardRisk(Number(event.target.value)); }}><SelectOption value={0}>不限</SelectOption><SelectOption value={1.2}>1.2R+</SelectOption><SelectOption value={1.5}>1.5R+</SelectOption><SelectOption value={2}>2.0R+</SelectOption></AppSelect></label>
                      {market === "US" ? <label><span>证券类型</span><AppSelect value={securityType} onChange={(event) => { rememberConditions(); setSecurityType(event.target.value as "全部" | ScreenerSecurityType); }}><SelectOption>全部</SelectOption><SelectOption>股票</SelectOption><SelectOption>ETF</SelectOption><SelectOption>信托</SelectOption><SelectOption>杠杆ETF</SelectOption></AppSelect></label> : null}
                      {market === "US" ? <button className={`${styles.qualityToggle} ${qualityGate ? styles.qualityToggleActive : styles.qualityToggleRisk}`} type="button" onClick={() => { rememberConditions(); setQualityGate((value) => !value); }} aria-pressed={qualityGate}><i />{qualityGate ? "标准质量门槛" : "扩展池 · 含高风险证券"}</button> : null}
                    </div>
                    <div className={styles.presetManager} role="group" aria-label="保存与应用筛选方案">
                      <label>已保存方案<AppSelect aria-label="已保存筛选方案" value={selectedPresetId} onChange={(event) => loadNamedPreset(event.target.value)}><SelectOption value="">选择方案</SelectOption>{marketPresets.map((preset) => <SelectOption key={preset.id} value={preset.id}>{preset.name}</SelectOption>)}</AppSelect></label>
                      <label>方案名称<input aria-label="筛选方案名称" value={presetName} onChange={(event) => setPresetName(event.target.value)} placeholder="输入方案名称" /></label>
                      <button type="button" onClick={saveNamedPreset} disabled={invalidPresets.includes(market)}>{selectedPresetId ? "更新/重命名" : "保存方案"}</button>
                      <button type="button" className={styles.destructive} onClick={deleteNamedPreset} disabled={!selectedPresetId}>删除</button>
                      <div className={styles.filterActions}>
                        {market === "CN" && <button type="button" onClick={() => {
                          rememberConditions();
                          setScope("main"); setStrategy("全部评分"); setMobileVisibleStockCount(4);
                          setAutoMain(true);
                        }}>组合预设 · 切换为主板＋全部评分{round && !monitor && !closed && !showingPrevious ? "（页齐自动补评）" : ""}</button>}
                        <button type="button" onClick={applyProfessionalPreset}>专业预设</button>
                        {!activeFilterChips.length && <button type="button" onClick={clearFilters}>恢复默认</button>}
                      </div>
                    </div>
                    {invalidPresets.includes(market) && <small role="alert">本市场筛选方案格式异常，已保护原数据。请核对账户备份。</small>}
                  </div>
                </details>
                {activeFilterChips.length > 0 && <div className={styles.filterStateBar} role="group" aria-label="当前筛选条件">
                  <div className={styles.activeFilters}>
                    <strong>当前条件 ({activeFilterChips.length})</strong>
                    {activeFilterChips.map((item) => <button key={item.key} type="button" aria-label={`移除条件：${item.label}`} onClick={() => { rememberConditions(); item.clear(); }}>{item.label}<span aria-hidden="true">×</span></button>)}
                  </div>
                  <button type="button" className={styles.resetFilters} onClick={clearFilters}>恢复默认</button>
                </div>}
                {market === "US" && !qualityGate ? <div className={styles.expandedPoolWarning} role="status"><strong>扩展池已开启</strong><span>可能包含低流动性、小市值证券、信托或杠杆 ETF，请核对风险层级。</span><button type="button" onClick={() => { rememberConditions(); setQualityGate(true); }}>恢复标准门槛</button></div> : null}


                <div className={styles.results} id="candidate-results" tabIndex={-1} role="group" aria-label="当前筛选结果">
                  <header className={styles.resultScope} aria-label="候选样本与排序">
                    <div className={styles.sampleScope}>
                      <strong data-partial={feed.diagnostics.incomplete}>{showingPrevious ? "上次" : ""}{feed.diagnostics.incomplete ? "部分结果" : "已评样本"}</strong>
                      <span> · {market === "US" ? "涨幅榜" : ""}报价 {feed.diagnostics.scannedCount}/{feed.diagnostics.universeCount || "未知"}</span>
                      <span> · 已评 {feed.diagnostics.analyzedCount}/{feed.diagnostics.scannedCount}</span>
                      <span> · 筛后候选 {visibleStocks.length}</span>
                      {hasPageCount && failedPages > 0 && <strong data-partial> · 缺 {failedPages} 页</strong>}
                      {allCoverage?.balanced && allCoverage.retries.length > 0 && <strong data-partial> · 失败 {allCoverage.retries.length}</strong>}
                      {allCoverage?.balanced && allCoverage.skipped > 0 && <span> · 样本或口径不足 {allCoverage.skipped}</span>}
                      {!allCoverage?.balanced && feed.diagnostics.failedHistoryCount > 0 && <span> · 日 K 缺口 {feed.diagnostics.failedHistoryCount}</span>}
                    </div>
                    <div className={styles.globalRatio}>
                      已读报价评分覆盖率 {allCoverage?.global}
                      {feed.diagnostics.scannedCount > 0 &&
                        <progress aria-label="已读报价评分覆盖率" max={feed.diagnostics.scannedCount} value={feed.diagnostics.analyzedCount} />}
                    </div>
                    <div className={styles.sortSummary}>
                      {activePreset && <span title={activePreset.name}>方案 {activePreset.name}</span>}
                      <span>排序 · {sortLabels[sort]}</span>
                      {presetChanged && <strong>未保存</strong>}
                    </div>
                    {undoConditions && <button type="button" onClick={restoreConditions}>撤销上次更改</button>}
                  </header>
                  {(visibleStocks.length > 0 || lookup) && <div className={styles.candidateLookup}>
                    <div className={styles.lookupField}>
                      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8">
                        <circle cx="8" cy="8" r="6" /><path d="m12.5 12.5 5 5" strokeLinecap="round" />
                      </svg>
                      <input ref={lookupInput} type="search" aria-label="搜索筛后候选代码或名称" placeholder="搜索代码或名称"
                        maxLength={80} autoComplete="off" spellCheck={false} enterKeyHint="search" value={lookup}
                        onChange={event => setLookup(event.target.value)}
                        onKeyDown={event => {
                          if (event.nativeEvent.isComposing) return;
                          if (event.key === "Escape") setLookup("");
                          if (event.key === "Enter") event.currentTarget.blur();
                        }} />
                      {lookup && <button type="button" aria-label="清空候选搜索" onClick={() => {
                        setLookup("");
                        lookupInput.current?.focus({ preventScroll: true });
                      }}>×</button>}
                    </div>
                    {lookupTerm && <output><b>匹配 {matchedRows.length} / {visibleStocks.length}</b>保留筛后排名和跟踪范围</output>}
                  </div>}
                  {!isRefreshing && missingComparisons.length > 0 && <div className={styles.refreshError} role="status">
                    <span>{missingComparisons.map(key => key.split(":")[1]).join("、")} 未在当前快照中评分，暂时无法对比。</span>
                    <button type="button" onClick={() => setCompareKeys(compareKeys.filter(key => !missingComparisons.includes(key)))}>移除缺失项</button>
                  </div>}
                  {market === "CN" && monitor && feed?.tradeDate === localDate && featured.length > 0
                    && (stale || postClose || scope === "close") && !mixedTimes && !showingPrevious && !isRefreshing && !feed.diagnostics.roundUnavailable &&
                    <FinalistQuotes key={monitor.version + featured.map(stock => stock.symbol).join(",")} stocks={featured} date={feed.tradeDate} />}
                  {visibleStocks.length > 0 && !matchedRows.length && <div className={styles.emptyState}>
                    <strong>筛后结果中没有匹配的候选</strong>
                    <span>可修改搜索词或调整上方筛选条件。</span>
                  </div>}
                  <div className={`${styles.tableWrap} ${!detailedResults ? styles.compactResults : ""}`} hidden={!matchedRows.length} tabIndex={0} role="region" aria-label="策略股票池，可横向滚动查看更多指标">
                    <table aria-label="策略股票池桌面表格">
                      <thead><tr><th className={styles.stockSticky}>股票</th><th>核心信号</th><th>评分价 / 涨跌</th>{detailedResults ? <><th>量能 / 市值</th><th>20 日相对强弱</th></> : null}<th>机会 · 研究 · 阶段</th><th className={styles.decisionSticky}>风险 · 计划 · 操作</th></tr></thead>
                      <tbody>{(monitor ? matchedRows.slice(0, desktopRows) : matchedRows).map(({ stock, rank }) => {
                        const rowId = `candidate-evidence-${stock.market}-${stock.symbol}`;
                        const expanded = evidenceRows.includes(rowId);
                        return <Fragment key={rowId}>
                        <tr data-candidate-key={`${stock.market}:${stock.symbol}`} className={stock.qualityTier === "expanded" ? styles.expandedRow : ""}>
                          <td className={styles.stockSticky}>
                            <div className={styles.stockCell}>
                              <div>
                                <span className={styles.rankTag}>已评样本第 {rank}</span>
                                <button type="button" className={styles.stockName} title={stock.name}
                                  aria-label={`打开 ${stock.name} ${stock.symbol} 详情`} onClick={() => setSelected(stock)}>{shortStockName(stock)}</button>
                                <small>{stock.symbol} · {stock.exchange} · {stock.securityType}</small>
                                {stock.qualityTier === "expanded" ? <em>扩展池</em> : null}
                              </div>
                            </div>
                            <strong className={styles.gate}><Gate stock={stock} previous={historicalQuotes} /></strong>
                          </td>
                          <td className={styles.signalCell}>
                            <strong className={styles.signalLabel}>{stock.signal} · {stock.sector}</strong>
                            {detailedResults && stock.limitDetail ? <small className={styles.limitMeta}>封 {stock.limitDetail.first} · 炸 {stock.limitDetail.burstCount} · {stock.limitDetail.shape}</small> : null}
                            <CandidateEvidence stock={stock} previous={historicalQuotes} row={{
                              id: rowId, expanded, toggle: () => setEvidenceRows(current => current.includes(rowId)
                                ? current.filter(id => id !== rowId) : [...current, rowId]),
                            }} />
                          </td>
                          <td><strong>{formatChartPrice(stock.price, stock)}</strong><small className={changeClass(stock.change, styles)}>{signedPercent(stock.change)}</small></td>
                          {detailedResults ? <><td className={styles.metricPair}>
                            <strong>{stock.volumeRatio.toFixed(2)}x<span> · </span><span>换手 {stock.turnover.toFixed(1)}%</span></strong>
                            <small>{stock.amount}<span> · </span><span>{formatMarketCap(stock.marketCap, stock.market)}</span></small>
                          </td>
                          <td className={styles.metricPair}>
                            <strong className={changeClass(excessFor(stock), styles)}>{excessLabel(excessFor(stock))}</strong>
                            <small>个股 {signedPercent(stockReturnFor(stock))}<span> / </span><span>基准 {signedPercent(benchmarkFor(stock))}</span></small>
                          </td></> : null}
                          <td><div className={styles.scoreStack}>
                            <button className={styles.scoreButton} type="button" onClick={() => openScore(stock)}>机会 {stock.score}/100
                              <span className={styles.scoreTrack} aria-hidden="true"><i style={{ width: `${stock.score}%` }} /></span>
                            </button>
                            <button className={styles.scoreButton} type="button" onClick={() => openScore(stock)}>研究 {stock.researchScore?.score ?? "—"}/100</button>
                            {detailedResults ? <button className={styles.scoreButton} type="button" onClick={() => openScore(stock)}>
                              主升 {stock.phaseAnalysis.mainUptrend.score}/100<br />
                              建仓 {stock.phaseAnalysis.accumulation.score}/100
                            </button> : null}
                          </div></td>
                          <td className={styles.decisionSticky}><div className={styles.decisionCell}><div><strong className={riskClass(stock.risk, styles)}>风险 {stock.risk}</strong><span>假设计划</span></div><strong>{recommendationIcon(stock.recommendation)} {stock.recommendation}<small>{stock.confidence}% 一致性</small></strong><div className={styles.rowTools}><button type="button" onClick={() => setSelected(stock)} aria-label={`查看${stock.name}机会详情`}>详情</button><button type="button" aria-pressed={compareKeys.includes(`${stock.market}:${stock.symbol}`)} onClick={() => toggleCompare(stock)}>{compareKeys.includes(`${stock.market}:${stock.symbol}`) ? "已对比" : "对比"}</button>{!isBeijingListing(stock) && <button type="button" onClick={() => addToWatchlist(stock)} aria-label={`${isWatched(stock) ? "置顶" : "加入"}${stock.name}自选`}>{isWatched(stock) ? "★" : "☆"}</button>}</div></div></td>
                        </tr>
                        {expanded && <tr id={rowId} className={styles.evidenceRow}>
                          <td colSpan={detailedResults ? 7 : 5}><PriceEvidence stock={stock} /></td>
                        </tr>}
                        </Fragment>;
                      })}</tbody>
                    </table>
                  </div>
                  {monitor && matchedRows.length > 60 && <div className={styles.desktopRankingPager} data-ranking-pager>
                    <span>表格已显示 {Math.min(desktopRows, matchedRows.length)}/{matchedRows.length} 只</span>
                    {desktopRows < matchedRows.length && <button type="button" onClick={event => resizeRanking(event.currentTarget, "desktop", true)}>再显示 {Math.min(60, matchedRows.length - desktopRows)} 只</button>}
                    {desktopRows > 60 && <button type="button" onClick={event => resizeRanking(event.currentTarget, "desktop", false)}>收起至 60 只</button>}
                  </div>}
                  <div className={styles.mobileOpportunityList} aria-label="策略股票池移动端卡片">
                    {mobileVisibleStocks.map(({ stock, rank }) => <MobileOpportunityCard key={`${stock.market}-${stock.symbol}`} stock={stock} rank={rank} detailed={detailedResults} showingPrevious={historicalQuotes} onScore={() => openScore(stock)} watched={isWatched(stock)} observed={isObserved(stock)} compared={compareKeys.includes(`${stock.market}:${stock.symbol}`)} onOpen={() => setSelected(stock)} onWatch={() => addToWatchlist(stock)} onObserve={() => toggleResearchPool(stock)} onCompare={() => toggleCompare(stock)} />)}
                  </div>
                  {matchedRows.length > 4 ? <div className={styles.mobilePoolPager} data-ranking-pager>
                    <span>已显示 {mobileVisibleStocks.length}/{matchedRows.length} 只</span>
                    <div>
                      {mobileVisibleStockCount > 4 ? <button type="button" onClick={event => resizeRanking(event.currentTarget, "mobile", false)}>收起</button> : null}
                      {mobileVisibleStocks.length < matchedRows.length ? <button type="button" onClick={event => resizeRanking(event.currentTarget, "mobile", true)}>再显示 {Math.min(4, matchedRows.length - mobileVisibleStocks.length)} 只</button> : null}
                    </div>
                  </div> : null}
                  {!visibleStocks.length ? <div className={styles.emptyState}>
                    <strong>{!feed.diagnostics.analyzedCount ? "缺少评分样本，无法判断候选" : feed.diagnostics.incomplete || feed.diagnostics.sampling?.excluded.some(group => group.count > 0) ? "已评分样本中暂无匹配候选，不能推断全市场" : "当前快照筛选无候选"}</strong>
                    <FilterExplanation market={market} strategy={strategy === "今日精选" ? featuredLabel : strategy} stocks={strategyStocks} total={marketStocks.length} rules={rules} beforeRelax={rememberConditions} />
                    {filteredStocks.length > 0 && <button type="button" onClick={() => { rememberConditions(); setStrategy("全部评分"); setMobileVisibleStockCount(4); }}>
                      保留筛选，查看全部评分中的 {filteredStocks.length} 只
                    </button>}
                    {(activeFilterChips.length > 0 || sort !== "score" || selectedPresetId) &&
                      <button type="button" onClick={clearFilters}>恢复默认筛选</button>}
                  </div> : null}
                </div>
              </section>
            <CandidateValidation key={`${market}:${feed.fetchedAt}:${monitor?.version ?? ""}`} feed={feed} stocks={visibleStocks}
              strategy={strategy === "今日精选" ? featuredLabel : strategy} previous={historicalQuotes} onOpen={setSelected} />
            <section className={`${styles.decisionDeck} ${!showFeatured ? styles.collapsedDecisionDeck : ""}`} id="featured-title" aria-labelledby="decision-deck-title">
            <header><div><h2 id="decision-deck-title">先看候选，再看证据</h2></div><button type="button" aria-expanded={showFeatured} onClick={() => setShowFeatured((value) => !value)}>{showFeatured ? "收起精选" : "展开精选"}</button></header>
            <div className={styles.decisionDeckGrid} hidden={!showFeatured}>
              {featured.map((stock, index) => <CompactCandidateCard key={`${stock.market}-${stock.symbol}`} stock={stock} rank={index + 1} showingPrevious={historicalQuotes} onScore={() => openScore(stock)} watched={isWatched(stock)} observed={isObserved(stock)} compared={compareKeys.includes(`${stock.market}:${stock.symbol}`)} onOpen={() => setSelected(stock)} onWatch={() => addToWatchlist(stock)} onObserve={() => toggleResearchPool(stock)} onCompare={() => toggleCompare(stock)} />)}
              {!featured.length ? <div className={styles.emptyState}><strong>{feed.diagnostics.analyzedCount ? "当前已评分样本未匹配候选" : "缺少评分样本，无法判断候选"}</strong><span>可进入策略池查看其他信号，或刷新获取最新快照。</span></div> : null}
            </div>
            <a hidden={!showFeatured} className={styles.jumpToPool} href="#stock-pool-title" onClick={(event) => { event.preventDefault(); goToChapter("candidates", "stock-pool-title"); }}>返回完整策略池 ↑</a>
          </section>
                <details className={styles.poolDisclosure}>
                  <summary><span><strong>更多研究视图</strong><small>八维研究榜 · 主升与建仓阶段扫描</small></span><em>{highResearchStocks.length} 只高覆盖 · {mainUptrendStocks.length + accumulationStocks.length} 条阶段线索</em></summary>
                  <div className={styles.poolInsightStack}>
                <section className={styles.researchScoreBoard} aria-labelledby="research-score-board-title">
                  <header>
                    <div><h3 id="research-score-board-title">八维高分股票榜</h3></div>
                    <p>1000 股样本校准 · 按候选池研究分排序</p>
                  </header>
                  <div className={styles.researchScoreGrid}>
                    {highResearchStocks.map((stock, index) => {
                      const score = stock.researchScore!;
                      const leaders = [...score.dimensions].filter((dimension) => dimension.coverage > 0).sort((left, right) => right.score - left.score).slice(0, 2);
                      return <article key={`${stock.market}-${stock.symbol}-research-score`}>
                        <div className={styles.researchScoreRank}><span>样本内 {index + 1}</span><button className={styles.scoreButton} type="button" onClick={() => openScore(stock)}>研究 {score.score}/100</button></div>
                        <div className={styles.researchScoreIdentity}><strong>{stock.name}</strong><span>{stock.symbol} · {stock.sector}</span></div>
                        <dl><div><dt>证据覆盖</dt><dd>{score.coverage}%</dd></div><div><dt>证据状态</dt><dd>{score.signal}</dd></div></dl>
                        <p>{leaders.map((dimension) => `${dimension.label} ${dimension.score}`).join(" · ") || "等待更多研究数据"}</p>
                        <div><button type="button" onClick={() => setSelected(stock)}>查看机会计划</button>{!isBeijingListing(stock) && <Link onClick={() => rememberRow(stock)} href={`/?stock=${encodeURIComponent(stockRouteKey({ code: stock.symbol, market: stock.market }))}`}>完整八维分析 <span>→</span></Link>}</div>
                      </article>;
                    })}
                    {!highResearchStocks.length ? <div className={styles.researchScoreEmpty}><strong>暂无高覆盖候选</strong><span>仅列出证据覆盖 ≥50% 的证券。</span></div> : null}
                  </div>
                  <p className={styles.researchScoreNote}>高分表示候选池内证据排序靠前，不是收益率或买入建议。<button type="button" data-help="估值、盈利与成长的权重高于原等权版本。趋势与动量同时过热时扣分。" aria-label="研究分权重说明" /></p>
                </section>

                <section className={styles.phaseScanner} aria-labelledby="phase-scanner-title">
                  <header><div><h3 id="phase-scanner-title">行情阶段扫描</h3></div><p>仅在本次有效样本内分阶段排名</p></header>
                  <div className={styles.phaseScannerGrid}>
                    <article className={styles.mainPhaseCard}>
                      <header><div><strong>主升行情</strong><span>主升池前 20% · 风险低于 68</span></div><b>{mainUptrendStocks.length}<small>只候选</small></b></header>
                      <details><summary>主升入选条件</summary>
                        <ul>
                          {market === "CN" && <li>沪深 300 近 20 日收益为正</li>}
                          <li>考察短中期均线多头等信号，主升分 ≥55</li>
                          <li>排除过热信号（5 日涨幅 &gt;12%、MA5 乖离 &gt;8% 或量比 &gt;3.2）</li>
                        </ul>
                      </details>
                      <div className={styles.phaseLeaders}>{mainUptrendStocks.slice(0, 3).map((stock) => <button type="button" key={`${stock.market}-${stock.symbol}-main`} onClick={() => openScore(stock)}><span><strong>{stock.name}</strong><small>{stock.symbol} · {stock.phaseAnalysis.mainUptrend.stage} · {stock.phaseAnalysis.mainUptrend.rankLabel}</small></span><b>阶段 {stock.phaseAnalysis.mainUptrend.score}/100</b></button>)}{!mainUptrendStocks.length ? <p>本次样本暂无主升候选。</p> : null}</div>
                      <button className={styles.phaseAction} type="button" onClick={() => { rememberConditions(); setStrategy("主升扫描"); setSort("mainUptrend"); setMobileVisibleStockCount(4); goToChapter("candidates", "stock-pool-title"); }}>查看主升候选</button>
                    </article>
                    <article className={styles.accumulationPhaseCard}>
                      <header><div><strong>建仓观察</strong><span>建仓池前 50% · 早期或确认阶段</span></div><b>{accumulationStocks.length}<small>只候选</small></b></header>
                      <details><summary>建仓入选条件</summary>
                        <ul>
                          {market === "CN" && <li>沪深 300 近 20 日收益 &gt;−5%，换手率 0.3%–10%</li>}
                          <li>考察平台振幅收窄、低点抬高与涨跌日量能</li>
                          <li>建仓分 50–71，突破准备仅提示状态</li>
                        </ul>
                      </details>
                      <div className={styles.phaseLeaders}>{accumulationStocks.slice(0, 3).map((stock) => <button type="button" key={`${stock.market}-${stock.symbol}-accumulation`} onClick={() => openScore(stock)}><span><strong>{stock.name}</strong><small>{stock.symbol} · {stock.phaseAnalysis.accumulation.stage} · {stock.phaseAnalysis.accumulation.rankLabel}</small></span><b>阶段 {stock.phaseAnalysis.accumulation.score}/100</b></button>)}{!accumulationStocks.length ? <p>本次样本暂无建仓候选。</p> : null}</div>
                      <button className={styles.phaseAction} type="button" onClick={() => { rememberConditions(); setStrategy("建仓观察"); setSort("accumulation"); setMobileVisibleStockCount(4); goToChapter("candidates", "stock-pool-title"); }}>查看建仓观察</button>
                    </article>
                  </div>
                  <p className={styles.phaseDisclaimer}>阶段分不代表上涨概率。“建仓观察”无法识别账户身份，也不能证明机构或所谓主力正在买入。</p>
                </section>
                  </div>
                </details>


          <details className={styles.poolDisclosure}>
            <summary><span><strong>市场结构与热门板块</strong><small>{(activeBatch || monitor) && "首批概览 · "}市场分层、行业热度与证券类型</small></span></summary>
            <div className={styles.marketStructureGrid}>
              <section className={styles.ladderCard}>
                <header><div><span>{market === "CN" ? "LIMIT-UP LADDER" : "US QUALITY GATE"}</span><h2>{feed.structure.title}</h2></div><strong>{feed.structure.badge}</strong></header>
                {market === "CN" ? <div className={styles.ladder}>{feed.structure.rows.map((row) => <div key={row.level}><strong>{row.level}</strong><span>{row.names.map((name) => <span className={styles.ladderName} key={name}>{name}</span>)}</span></div>)}</div>
                  : <div className={styles.qualityRules}>{feed.structure.rows.map((row) => <span key={row.level}><i />{row.level} {row.names.join(" · ")}</span>)}</div>}
                <dl className={styles.ladderStats}>{feed.structure.stats.map((item) => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>
                <p>{feed.structure.note}</p>
              </section>

              <section className={styles.themeCard}>
                <header><div><h2>{market === "CN" ? "涨停板块热度" : "行业热度"}</h2></div><small>真实样本聚合</small></header>
                {market === "US" ? <div className={styles.securityTypeHeat}><strong>证券类型热度</strong><div>{securityTypeThemes.map((item) => <button type="button" key={item.name} aria-pressed={securityType === item.name} onClick={() => { rememberConditions(); setSecurityType(item.name); goToChapter("candidates", "stock-pool-title"); }}><span>{item.name}</span><b>{item.count}</b></button>)}</div></div> : null}
                <ol>{industryThemes.map((item, index) => <li key={item.name}><button type="button" aria-pressed={theme === item.name} onClick={() => { rememberConditions(); setTheme(item.name); goToChapter("candidates", "stock-pool-title"); }}><b>{index + 1}</b><span><strong>{item.name}</strong><small>{"●".repeat(item.heat)}<i>{"●".repeat(5 - item.heat)}</i></small></span><em className={changeClass(item.change, styles)}>{signedPercent(item.change)}<small>{item.count} 个样本</small></em></button></li>)}</ol>
              </section>

            </div>
          </details>
          <details className={styles.marketContext}>
            <summary><strong>市场背景与策略建议</strong><span>{(activeBatch || monitor) && "首批概览 · "}{legacyUS ? "待核实" : feed.snapshot.mood} · {primaryIndex}</span></summary>
          <section className={styles.marketStrip} aria-label={`${market === "CN" ? "A股" : "美股"}市场概览`}>
            {!legacyUS ? <article className={styles.sentimentMetric} data-mood={feed.snapshot.mood}><span>市场情绪 · {feed.snapshot.moodScore}/100</span><strong><i />{feed.snapshot.mood}</strong><div className={styles.sentimentBar}><i style={{ width: `${feed.snapshot.moodScore}%` }} /></div></article> : null}
            <article><span>核心指数</span><strong>{primaryIndex}</strong><small>{legacyUS ? "请刷新后查看" : feed.snapshot.secondary}</small></article>
            <article><span>{feed.snapshot.breadthLabel}</span><strong>{feed.snapshot.breadthValue}</strong><small>{feed.snapshot.breadthCaption}</small></article>
            <article><span>强势信号</span><strong>{feed.snapshot.event}</strong><small>{feed.snapshot.liquidity}</small></article>
            {!legacyUS ? <article className={styles.riskBudget}><span>模型风险预算</span><strong>{feed.snapshot.riskBudget}</strong><small>{feed.snapshot.riskNote}</small></article> : null}
          </section>

          {feed.snapshot.indexEvidence ? <div className={styles.indexEvidence}>
            {feed.snapshot.indexEvidence.map((line) => <p key={line}>{line}</p>)}
            <p>{feed.snapshot.moodInputs}</p>
          </div> : null}
          {!legacyUS ? <section className={styles.strategyBrief} aria-label="今日选股建议">
            <div className={styles.briefMark} aria-hidden="true"><span /><i /></div>
            <div className={styles.briefLead}><span>规则模型策略</span><strong>{feed.brief.priority}</strong></div>
            <p>{feed.brief.summary}</p>
            <div className={styles.briefTags}><span>{feed.brief.positiveTag}</span><span>{feed.brief.warningTag}</span></div>
          </section> : null}

          </details>
          </WorkspacePanel>
        </> : null}
        <WorkspacePanel id="screener" view="evidence" active={screenerView}>
          {!feed && error && !checkpoint && <div className={styles.refreshError} role="status">
            <div><strong>最新行情未更新</strong><span>{error}</span></div>
            <button type="button" onClick={retry} disabled={isRefreshing}>重新获取</button>
          </div>}
          <StrategyEvidenceView market={market} items={evidence?.strategyEvidence ?? []} source={evidenceSource}
            historical={historicalEvidence} emptyMessage={feed?.diagnostics.round && market === "US" && !currentEvidence ? "本轮缺少可核验的历史样本或没有成熟事件，不沿用首批结果。" : !feed ? isRefreshing ? "正在获取候选日 K，尚无可用的历史证据快照。" : "本市场没有可用的证据快照。取得有效日 K 样本后再展示历史表现。" : undefined}
            onMethod={setEvidenceMethod} formatReturn={signedPercent} returnClass={(value) => changeClass(value, styles)} />
          {screenerView === "evidence" && <CandidateValidation key={market} market={market} />}
          {feed && <details className={styles.informationDisclosure}>
            <summary><span><strong>数据覆盖与模型审计</strong><small>{market === "CN" ? "A 股报价取样链路" : "涨幅榜采样链路"} · 规则版本 {feed.diagnostics.modelVersion}</small></span><em>{feed.diagnostics.analyzedCount} 只完成分析</em></summary>
            <section className={styles.coveragePanel} aria-label="数据覆盖与模型审计">
            <div className={styles.coverageIntro}>
              <span>DATA COVERAGE</span>
              <strong>{market === "CN" ? "全市场覆盖链路" : "涨幅榜采样链路"}</strong>
              <small>{market === "CN" ? "全市场行情扫描后，再用流动性和日K完整度筛选候选。" : "不是美股全市场广度：先从完整证券总数中采集涨幅榜，再执行质量门槛。"}</small>
            </div>
            <div className={styles.coverageFunnel} aria-label="可解释筛选链路">
              <button type="button" className={coverageStage === "universe" ? styles.coverageStageActive : ""} aria-pressed={coverageStage === "universe"} onClick={() => setCoverageStage((value) => value === "universe" ? null : "universe")}><small>证券总数</small><strong>{feed.diagnostics.universeCount.toLocaleString("zh-CN")}</strong></button>
              <i>→</i>
              <button type="button" className={coverageStage === "scan" ? styles.coverageStageActive : ""} aria-pressed={coverageStage === "scan"} onClick={() => setCoverageStage((value) => value === "scan" ? null : "scan")}><small>{market === "CN" ? "已读报价" : "涨幅榜采样"}</small><strong>{feed.diagnostics.scannedCount.toLocaleString("zh-CN")}</strong></button>
              <i>→</i>
              <button type="button" className={coverageStage === "quality" ? styles.coverageStageActive : ""} aria-pressed={coverageStage === "quality"} onClick={() => setCoverageStage((value) => value === "quality" ? null : "quality")}><small>{market === "CN" ? "标准质量" : "扩展质量"}</small><strong>{(market === "CN" ? feed.diagnostics.qualityCount : feed.diagnostics.expandedQualityCount).toLocaleString("zh-CN")}</strong></button>
              <i>→</i>
              <button type="button" className={coverageStage === "prefilter" ? styles.coverageStageActive : ""} aria-pressed={coverageStage === "prefilter"} onClick={() => setCoverageStage((value) => value === "prefilter" ? null : "prefilter")}><small>规则预筛</small><strong>{feed.diagnostics.prefilterCount.toLocaleString("zh-CN")}</strong></button>
              <i>→</i>
              <button type="button" className={coverageStage === "history" ? styles.coverageStageActive : ""} aria-pressed={coverageStage === "history"} onClick={() => setCoverageStage((value) => value === "history" ? null : "history")}><small>完成日K分析</small><strong>{feed.diagnostics.analyzedCount.toLocaleString("zh-CN")}</strong></button>
            </div>
            <div className={styles.auditStamp}>
              <span>规则版本 {feed.diagnostics.modelVersion}</span>
              <strong>{formatScreenerTime(feed.fetchedAt, market)}</strong>
              <small>{market === "US" ? `其中 ${feed.diagnostics.qualityCount} 只通过标准质量门槛` : feed.diagnostics.failedHistoryCount ? `${feed.diagnostics.failedHistoryCount} 只历史数据不完整，已排除` : "候选历史数据均已通过完整性检查"}</small>
            </div>
            {coverageStage ? <div className={styles.coverageExplanation} role="status"><strong>{coverageStageLabel(coverageStage)}</strong><span>{coverageStageDescription(coverageStage, market, feed)}</span></div> : null}
            </section>
          </details>}

          <details className={styles.informationDisclosure}>
            <summary><span><strong>机会评分说明</strong><small>评分与信号一致性均不代表上涨概率或公司长期价值</small></span><em>查看分档</em></summary>
              <div className={styles.scaleCard}>
                <div><i className={styles.scoreStrong}>86</i><span><strong>强烈关注</strong><small>趋势、量价与风险共同达标</small></span></div>
                <div><i className={styles.scoreGood}>76</i><span><strong>值得关注</strong><small>等待价格与量能确认</small></span></div>
                <div><i className={styles.scoreWatch}>65</i><span><strong>观察</strong><small>信号尚未完全闭环</small></span></div>
                <p>机会分看价格结构，信号一致性看各因子是否互相印证。风险、乖离和流动性可能使高分候选降档。</p>
              </div>
          </details>

        </WorkspacePanel>
        {feed && <footer className={styles.disclaimer}>
            <strong>数据说明</strong>
            <span>行情来自{feed.source}，采集时间 {formatScreenerTime(feed.fetchedAt, market)}。公开免费行情可能延时、缺失，休市时可能停留在最近交易日。规则评分与历史样本不代表上涨概率，也无法识别资金账户。仓位按示例预算 {defaultRiskPerTradeLabel()} 估算，不构成交易指令或投资建议。 {feed.sourceLinks.map((link, index) => <span key={link.url}>{index ? " · " : ""}<a href={link.url} target="_blank" rel="noreferrer">{link.label}</a></span>)}</span>
        </footer>}
      </main>

      {comparing ? <div className={styles.compareDock} data-compare-dock="" aria-label="已选对比" hidden={compareVisible || !!drawerStock || !!poolEditor}>
        <span className={styles.compareNotice} role="status" aria-atomic="true">{compareNotice} · 已选 {compareStocks.length}/3</span>
        <div>{compareStocks.map((item, index) => <button key={item.symbol} type="button"
          aria-label={replacement ? `用${replacement.symbol}替换${item.symbol}` : `移出${item.symbol}对比`}
          onClick={() => {
            if (!replacement) return toggleCompare(item);
            setCompareKeys(compareStocks.map((current, i) => i === index ? `${replacement.market}:${replacement.symbol}` : `${current.market}:${current.symbol}`));
            setReplacement(null);
            setCompareNotice(`${replacement.symbol} 已替换 ${item.symbol}`);
          }}>{item.symbol} {replacement ? "↔" : "×"}{!visibleStocks.includes(item) ? <small>筛选外</small> : null}</button>)}</div>
        {replacement ? <button type="button" onClick={() => { setReplacement(null); setCompareNotice("已取消替换"); }}>取消用 {replacement.symbol} 替换</button> :
          <button ref={compareTrigger} type="button" onClick={() => setCompareVisible(true)}>已选 {compareStocks.length}/3 · {compareStocks.length === 1 ? "预览已选" : "去对比"}</button>}
      </div> : null}
      {comparing && compareVisible && !drawerStock ? <ComparePanel stocks={compareStocks} visible={visibleStocks} quoteScope={quoteScope} onRemove={toggleCompare}
        trigger={compareTrigger} onOpen={setSelected} onClose={() => setCompareVisible(false)} /> : null}
      {poolEditor ? <PoolEditor entry={poolEditor} onCancel={() => setPoolEditor(null)} onSave={saveObservation} /> : null}
      {drawerStock ? <OpportunityDrawer stock={drawerStock} snapshot={feed} previous={historicalQuotes} quoteScope={quoteScope} inspectScore={inspectScore} watched={isWatched(drawerStock)} observed={isObserved(drawerStock)} onClose={() => { setSelected(null); setInspectScore(false); }} onAdd={() => addToWatchlist(drawerStock)} onObserve={() => toggleResearchPool(drawerStock)} onResearch={() => rememberRow(drawerStock)} /> : null}
      {evidenceMethod && evidence?.strategyEvidence.includes(evidenceMethod) ? <EvidenceMethodDialog item={evidenceMethod} market={market} source={evidenceSource} onClose={() => setEvidenceMethod(null)} /> : null}
      {toast ? <div className={styles.toast} data-docked={comparing} data-failed={/未同步|失败|无法保存/.test(toast)} role="status"><i />{toast}{researchUndo?.message === toast ? <button type="button" onClick={undoResearchChange}>撤销</button> : null}</div> : null}
    </div>
  );
}

function Gate({ stock, previous }: { stock: ScreenerOpportunity; previous: boolean }) {
  return candidateCondition(stock, previous);
}

function FilterExplanation({ market, strategy, stocks, total, rules, beforeRelax }: { market: ScreenerMarket; strategy: string; stocks: ScreenerOpportunity[]; total: number; rules: ScreenerRule[]; beforeRelax: () => void }) {
  if (!total) return <p>日 K 评分样本为空，请查看采集说明。</p>;
  if (!stocks.length) return <p>已评分 {total} 只，均未触发{strategy}。
    {strategy === "主升扫描" ? `需${market === "CN" ? "通过市场门槛、" : ""}趋势未过热、风险低于 68 且排在有效池前 20%。` :
      strategy === "建仓观察" ? `需${market === "CN" ? "通过市场与换手门槛、" : ""}处于早期平台或确认阶段且排在有效池前 50%。` : null}放宽筛选也不会增加信号。</p>;
  return <div className={styles.filterExplanation}>
    评分 {total} 只 → 策略入围 {stocks.length} 只
    {filterImpact(stocks, rules).map((step) => {
      const relax = rules.find(rule => rule.label === step.label)?.relax;
      return <p key={step.label}>
        <span>{step.label} · 依次排除 {step.eliminated} 只</span>
        {relax && step.restored > 0
          ? <button type="button" onClick={() => { beforeRelax(); relax(); }} aria-label={`仅撤销${step.label}，找回 ${step.restored} 只`}>仅撤此项找回 {step.restored} 只</button>
          : <span>仅撤此项找回 {step.restored} 只</span>}
      </p>;
    })}
  </div>;
}

function CheckpointCountdown({ expiresAt }: { expiresAt: string }) {
  const [time, setTime] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setTime(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>剩余 {Math.max(0, Math.ceil((Date.parse(expiresAt) - time) / 1000))} 秒</>;
}

function CandidateEvidence({ stock, previous, row, compact = Boolean(row) }: {
  stock: ScreenerOpportunity; previous: boolean; compact?: boolean; row?: { id: string; expanded: boolean; toggle: () => void };
}) {
  const label = `触发日 ${stock.audit.triggerDate || "待核验"} · 前高与评分依据`;
  const risk = stock.riskEvidence;
  const leadingRisk = risk?.factors[0];
  const states = { sealed: "已封涨停", "below-limit": "涨停池有记录 · 现价有差异", "not-listed": "未在涨停池", unknown: "涨停状态待核验" };
  return <div className={styles.candidateEvidence}>
    {!compact ? <strong className={styles.gate}>{candidateCondition(stock, previous)}</strong> : null}
    <span>报价日 {stock.quoteEvidence?.tradeDate || "待核实"} {stock.quoteEvidence?.time} · {stock.audit.priceBasis || "复权口径待核验"}</span>
    {!isBeijingListing(stock) && !previous && stock.check?.date && <span>另行核验 {stock.check.date} {stock.check.time} · {stock.check.price}</span>}
    {stock.market === "CN" ? <span className={styles.limitEvidence} data-sealed={stock.limitStatus?.state === "sealed"}>{states[stock.limitStatus?.state ?? "unknown"]}{stock.limitStatus?.date ? ` · 事件池 ${stock.limitStatus.date}` : ""}</span> : null}
    {!compact && stock.reasons[0] ? <span>入选 · {stock.reasons[0]}</span> : null}
    <span>{leadingRisk ? `主要风险 · ${leadingRisk.label} ${leadingRisk.value}（+${leadingRisk.points}）` : stock.risks[0] ? `风险 · ${stock.risks[0]}` : "风险明细待刷新"}</span>
    {row ? <button type="button" className={styles.evidenceToggle} aria-expanded={row.expanded}
      aria-controls={row.expanded ? row.id : undefined} onClick={row.toggle}>{label}</button>
      : <details className={styles.priceEvidence}><summary>{label}</summary><PriceEvidence stock={stock} /></details>}
  </div>;
}

function PriceEvidence({ stock }: { stock: ScreenerOpportunity }) {
  const risk = stock.riskEvidence;
  return <div className={styles.priceBreakdown}>
    <div>
      <strong>{stock.symbol} · 前高与报价</strong>
      <span>评估日 {stock.audit.evaluationDate || "未知"} · 末根日 K {stock.audit.lastBarDate || "未知"}</span>
      <span>评分报价 {formatChartPrice(stock.price, stock)} · 采集 {formatScreenerTime(stock.quoteEvidence?.capturedAt, stock.market)}</span>
      <span>{stock.audit.highs?.map(point =>
        `前${point.days}日高 ${point.high}（${point.date}）${point.comparison}`).join(" · ") || "前高样本不足"}</span>
      {stock.plan.reference && <span>模型突破位 {stock.plan.breakout} · 前 {stock.plan.reference.count} 根高点 {stock.plan.reference.high} 与报价高点 {stock.plan.reference.quoteHigh} 取大 × 1.003</span>}
    </div>
    {stock.reasons.length > 0 && <div>
      <strong>入选依据</strong>
      <ul aria-label="入选依据">{stock.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
    </div>}
    {risk && <div>
      <strong>风险贡献</strong>
      <span>风险原始分 {risk.raw.toFixed(1)}（基准 20）· {risk.penalty ? `机会分 −${risk.penalty.toFixed(1)}` : "未扣分"}</span>
      <ul aria-label="风险贡献">{risk.factors.map((factor) => <li key={factor.label}>{factor.label} {factor.value} · +{factor.points}</li>)}</ul>
    </div>}
  </div>;
}

function CompactCandidateCard({ stock, rank, watched, observed, compared, showingPrevious, onScore, onOpen, onWatch, onObserve, onCompare }: { stock: ScreenerOpportunity; rank: number; watched: boolean; observed: boolean; compared: boolean; showingPrevious: boolean; onScore: () => void; onOpen: () => void; onWatch: () => void; onObserve: () => void; onCompare: () => void }) {
  return <article data-candidate-key={`${stock.market}:${stock.symbol}`} className={styles.compactCandidate}>
    <div className={styles.compactCandidateLead}><span>样本内 {rank}</span><div><strong title={stock.name}>{stock.symbol} · {shortStockName(stock)}</strong><small>{stock.signal} · {stock.sector}</small></div><em className={changeClass(stock.change, styles)}>{signedPercent(stock.change)}</em></div>
    <CandidateEvidence stock={stock} previous={showingPrevious} />
    <div className={styles.compactDecisionMetrics}>
      <span><small>机会评分</small><button className={styles.scoreButton} type="button" onClick={onScore}>{stock.score}/100</button></span>
      <span><small>风险</small><strong className={riskClass(stock.risk, styles)}>{stock.risk}</strong></span>
      <span><small>20 日超额</small><strong className={changeClass(excessFor(stock), styles)}>{excessLabel(excessFor(stock))}</strong></span>
      <span><small>研究分</small><button className={styles.scoreButton} type="button" onClick={onScore}>{stock.researchScore?.score ?? "—"}/100</button></span>
    </div>
    <p>{recommendationIcon(stock.recommendation)} {stock.recommendation} · {stock.confidence}% 一致性；{recommendationReason(stock, showingPrevious)}</p>
    <div className={styles.compactCandidateActions}><button type="button" onClick={onOpen}>查看计划</button><button type="button" aria-pressed={compared} onClick={onCompare}>{compared ? "已对比" : "+ 对比"}</button><button type="button" aria-pressed={observed} onClick={onObserve}>{observed ? "✓ 已观察" : "+ 观察"}</button>{!isBeijingListing(stock) && <button type="button" onClick={onWatch} aria-label={`${watched ? "置顶" : "加入"}${stock.name}自选`}>{watched ? "★" : "☆"}</button>}</div>
  </article>;
}

function MobileOpportunityCard({ stock, rank, detailed, watched, observed, compared, showingPrevious, onScore, onOpen, onWatch, onObserve, onCompare }: { stock: ScreenerOpportunity; rank: number; detailed: boolean; watched: boolean; observed: boolean; compared: boolean; showingPrevious: boolean; onScore: () => void; onOpen: () => void; onWatch: () => void; onObserve: () => void; onCompare: () => void }) {
  return <article data-candidate-key={`${stock.market}:${stock.symbol}`} className={`${styles.mobileOpportunityCard} ${stock.qualityTier === "expanded" ? styles.expandedRow : ""}`}>
    <header><div><strong title={stock.name}><span className={styles.rankTag}>已评样本第 {rank}</span> {stock.symbol}</strong><span title={stock.name}>{shortStockName(stock)}</span></div><div><strong>{formatChartPrice(stock.price, stock)}</strong><em className={changeClass(stock.change, styles)}>{signedPercent(stock.change)}</em></div></header>
    <strong className={styles.gate}>{candidateCondition(stock, showingPrevious)}</strong>
    <footer><button type="button" onClick={onOpen}>查看详情</button><button type="button" aria-pressed={compared} onClick={onCompare}>{compared ? "移出对比" : "+ 对比"}</button><button type="button" aria-pressed={observed} onClick={onObserve}>{observed ? "✓ 已观察" : "+ 观察"}</button>{!isBeijingListing(stock) && <button type="button" onClick={onWatch}>{watched ? "★ 已自选" : "☆ 自选"}</button>}</footer>
    <div className={styles.mobileBadges}><span>{stock.signal}</span><span>{stock.securityType}</span>{stock.qualityTier === "expanded" ? <span className={styles.expandedBadge}>扩展池</span> : null}<span>{stock.sector}</span></div>
    <dl>
      <div><dt>机会评分</dt><dd><button type="button" className={styles.scoreButton} onClick={onScore}>{stock.score}/100</button></dd></div>
      <div><dt>风险</dt><dd className={riskClass(stock.risk, styles)}>{stock.risk}/100</dd></div>
      <div><dt>研究分</dt><dd><button type="button" className={styles.scoreButton} onClick={onScore}>{stock.researchScore?.score ?? "—"}/100</button></dd></div>
      {detailed ? <>
        <div><dt>主升阶段</dt><dd><button type="button" className={styles.scoreButton} onClick={onScore}>{stock.phaseAnalysis.mainUptrend.score}/100</button></dd></div>
        <div><dt>建仓阶段</dt><dd><button type="button" className={styles.scoreButton} onClick={onScore}>{stock.phaseAnalysis.accumulation.score}/100</button></dd></div>
        <div><dt>20 日相对强弱</dt><dd className={changeClass(excessFor(stock), styles)}>{excessLabel(excessFor(stock))}</dd></div>
        <div className={styles.tradeMetrics}><dt>成交额</dt><dd>{stock.amount}</dd><dt>量比</dt><dd>{stock.volumeRatio.toFixed(2)}x</dd></div>
      </> : null}
    </dl>
    <CandidateEvidence stock={stock} previous={showingPrevious} compact />
    <p><strong>{recommendationIcon(stock.recommendation)} {stock.recommendation}</strong><span>{stock.confidence}% 一致性 · {recommendationReason(stock, showingPrevious)}</span></p>
  </article>;
}

function ComparePanel({ stocks, visible, quoteScope, trigger, onRemove, onOpen, onClose }: {
  trigger: RefObject<HTMLButtonElement | null>;
  quoteScope?: string;
  stocks: ScreenerOpportunity[]; visible: ScreenerOpportunity[]; onRemove: (stock: ScreenerOpportunity) => void;
  onOpen: (stock: ScreenerOpportunity) => void; onClose: () => void;
}) {
  const dialogRef = useScreenerDialog(onClose, trigger);
  const first = stocks[0];
  const period = first.audit.benchmarkWindow;
  const sameDate = period && stocks.every((item) =>
    item.audit.benchmarkWindow?.from === period.from && item.audit.benchmarkWindow?.to === period.to &&
    excessFor(item) != null && item.benchmarkReturn20 === first.benchmarkReturn20);
  const rows: [string, (stock: ScreenerOpportunity) => string][] = [
    ["评分价", (item) => formatChartPrice(item.price, item)],
    ["涨跌幅", (item) => signedPercent(item.change)],
    ["评分日 K", (item) => item.audit.lastBarDate || "未知"],
    ["报价日", (item) => item.quoteEvidence?.tradeDate || "待核实"],
    ["机会 / 风险", (item) => `${item.score} / ${item.risk}`],
    ["研究分", (item) => String(item.researchScore?.score ?? "—")],
    ["20 日超额", (item) => sameDate ? excessLabel(excessFor(item)) : "未对齐"],
    ["假设盈亏比", (item) => `${item.plan.rewardRisk.toFixed(2)}R`],
    ["成交额", (item) => item.amount],
    ["量比", (item) => `${item.volumeRatio.toFixed(2)}x`],
  ];
  return <div className={styles.methodBackdrop}>
    <section ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} className={`${styles.methodDialog} ${styles.compareSheet}`} aria-labelledby="compare-title">
      <header><h2 id="compare-title">{stocks.length === 1 ? "已选候选预览" : "候选横向比较"} · {stocks.length}/3</h2><button type="button" onClick={onClose}>返回候选</button></header>
      {quoteScope && <p><strong>{quoteScope}</strong></p>}
      <p>基准 {first.market === "CN" ? "沪深 300" : "SPY"} · {sameDate ? `${period.from} 至 ${period.to}` : "报价或基准未对齐，不比较超额"} · 报价待核实，计划仅作假设。</p>
      <div className={styles.compareTable} role="region" aria-label="候选指标对比" tabIndex={0}>
        <table><thead><tr><th>指标</th>{stocks.map((item) => <th scope="col" key={item.symbol}>
          <button type="button" onClick={() => onOpen(item)}>{item.symbol}</button>
          <small title={item.name}>{shortStockName(item)}</small>
          {!visible.includes(item) ? <small>已选，当前筛选外</small> : null}
          <button type="button" onClick={() => onRemove(item)} aria-label={`移出${item.name}对比`}>移出</button>
        </th>)}</tr></thead><tbody>{rows.map(([label, render]) => <tr key={label}>
          <th scope="row">{label}</th>{stocks.map((item) => <td key={item.symbol}>{render(item)}</td>)}
        </tr>)}</tbody></table>
      </div>
    </section>
  </div>;
}

function PoolEditor({ entry, onSave, onCancel }: {
  entry: ResearchPoolEntry; onSave: (entry: ResearchPoolEntry) => void; onCancel: () => void;
}) {
  const dialogRef = useScreenerDialog(onCancel);
  return <div className={styles.methodBackdrop}>
    <section ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} aria-labelledby="observation-title" className={styles.methodDialog}>
      <header><h2 id="observation-title">{entry.name} · 研究观察池</h2><button type="button" aria-label="取消编辑观察" onClick={onCancel}>×</button></header>
      <form className={styles.poolForm} onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        onSave({ ...entry, ...Object.fromEntries(fields.entries()) });
      }}>
        <small>入池机会分 {Number.isFinite(entry.score) ? entry.score : "—"} · {poolEvidenceLabel(entry.scoreEvidence)}
          {entry.scoreEvidence?.quoteStatus && typeof entry.scoreEvidence.quoteStatus === "string" && ` · ${entry.scoreEvidence.quoteStatus}`}</small>
        <small>以下均为选填，每项文字最多 200 字。</small>
        <label>研究假设<textarea name="hypothesis" rows={2} maxLength={200} defaultValue={entry.hypothesis} placeholder="想验证什么变化？" /></label>
        <label>失效条件<textarea name="invalidation" rows={2} maxLength={200} defaultValue={entry.invalidation} placeholder="哪些情况会推翻假设？" /></label>
        <label>复核日<input type="date" name="reviewDate" defaultValue={entry.reviewDate} /></label>
        <label>回看结果<textarea name="outcome" rows={2} maxLength={200} defaultValue={entry.outcome} placeholder="记录复核时观察到的变化" /></label>
        <div>
          <button type="button" onClick={onCancel}>取消</button>
          <button type="submit">保存观察记录</button>
        </div>
      </form>
    </section>
  </div>;
}

function useScreenerDialog(onClose: () => void, trigger?: RefObject<HTMLButtonElement | null>) {
  const dialogRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = trigger?.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const previousOverflow = document.body.style.overflow;
    const backdrop = dialog.parentElement;
    const siblings = Array.from(backdrop?.parentElement?.children ?? [])
      .filter((element): element is HTMLElement => element instanceof HTMLElement && element !== backdrop);
    const previousInert = siblings.map((element) => element.inert);
    siblings.forEach((element) => { element.inert = true; });
    document.body.style.overflow = "hidden";
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]'))
      .filter((element) => element.getClientRects().length > 0);
    (focusable()[0] ?? dialog).focus({ preventScroll: true });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
      if (event.key === "Tab") {
        const elements = focusable();
        const first = elements[0];
        const last = elements.at(-1);
        if (!first || !last) { event.preventDefault(); dialog.focus(); return; }
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
          event.preventDefault(); last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
          event.preventDefault(); first.focus();
        }
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      document.body.style.overflow = previousOverflow;
      siblings.forEach((element, index) => { element.inert = previousInert[index]; });
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [trigger]);
  return dialogRef;
}

function EvidenceMethodDialog({ item, market, source, onClose }: { item: ScreenerStrategyEvidence; market: ScreenerMarket; source?: string; onClose: () => void }) {
  const dialogRef = useScreenerDialog(onClose);
  return <div className={styles.methodBackdrop} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={dialogRef} tabIndex={-1} className={styles.methodDialog} role="dialog" aria-modal="true" aria-labelledby="method-title">
      <header><div><span>METHOD DISCLOSURE</span><h2 id="method-title">{item.strategy} · 证据口径</h2></div><button type="button" onClick={onClose} aria-label="关闭证据口径">×</button></header>
      <p>{source}</p>
      <p>{item.methodology}</p>
      <dl><div><dt>观察窗口</dt><dd>{item.window}</dd></div><div><dt>事件样本</dt><dd>{item.sampleSize} 次信号触发</dd></div><div><dt>市场基准</dt><dd>{market === "CN" ? "沪深300" : "SPY"}（用于个股相对强弱，不参与本卡收益计算）</dd></div><div><dt>交易成本</dt><dd>未扣佣金、税费、滑点与冲击成本</dd></div></dl>
      <div className={styles.methodCautions}><strong>解读限制</strong><ul><li>事件次数不是独立证券数；同一证券可在多个交易日重复触发。</li><li>相邻信号可能重叠，统计结果不能直接视为可复制的独立交易。</li><li>这是当前候选池的滚动验证，不是全市场、跨周期回测，也不构成收益承诺。</li></ul></div>
      <button type="button" onClick={onClose}>我已了解</button>
    </section>
  </div>;
}

function LoadingState({ market }: { market: ScreenerMarket }) {
  return <section className={styles.dataState} role="status" aria-live="polite"><div className={styles.spinner} aria-hidden="true" /><strong>正在扫描{market === "CN" ? "沪深京全市场" : "美股涨幅榜与日K"}</strong><span>公开行情接口返回速度会随市场时段变化，首次加载通常需要数秒。</span></section>;
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <section className={`${styles.dataState} ${styles.errorState}`} role="alert"><strong>真实行情暂时没有返回</strong><span>{message}</span><button type="button" onClick={onRetry}>重新获取</button></section>;
}

function ScoreEvidence({ stock, count }: { stock: ScreenerOpportunity; count: number }) {
  const research = stock.researchScore;
  const leading = research?.dimensions.filter((item) => item.coverage > 0).sort((a, b) => b.score - a.score).slice(0, 3);
  const missing = research?.dimensions.filter((item) => item.coverage <= 0).map((item) => item.label);
  return <section className={styles.scoreEvidence} aria-label="评分口径">
    <h3>评分口径 · 均为 0–100 分</h3>
    <dl>
      <div><dt>机会 {stock.score}</dt><dd>形态强弱 · {count} 只评分样本 · 风险扣分 {stock.riskEvidence?.penalty ?? "未知"}</dd></div>
      <div><dt>研究 {research?.score ?? "—"}</dt><dd>{research ? `覆盖 ${research.coverage}% · 缺失维度 ${missing?.join("、") || "无"}` : "本次没有可用的八维证据，未参与排名。"}</dd></div>
      {Object.entries(stock.phaseAnalysis).map(([key, phase]) => <div key={key}>
        <dt>{key === "mainUptrend" ? "主升" : "建仓"} {phase.score}</dt><dd>{phase.stage} · {phase.rankLabel} · {phase.gateReason}</dd>
      </div>)}
    </dl>
    <details>
      <summary>分项贡献与排名方法</summary>
      <p>机会分按条件排序，分项已四舍五入。{stock.scoreContributions?.map((item) => `${item.label} +${item.points}`).join("、") || "贡献明细待更新"}</p>
      <p>研究榜取当前质量档且覆盖 ≥50% 的证券，按八维研究分列前 8。{research && `强项 ${leading?.map((item) => `${item.label} ${item.score}`).join("、") || "—"}`}</p>
      <p>阶段分表示规则匹配程度，仅在本次有效样本中分阶段排序。</p>
    </details>
  </section>;
}

function OpportunityDrawer({ stock: summary, snapshot, previous, quoteScope, inspectScore, watched, observed, onClose, onAdd, onObserve, onResearch }: { stock: ScreenerOpportunity; snapshot?: ScreenerFeed; previous: boolean; quoteScope?: string; inspectScore: boolean; watched: boolean; observed: boolean; onClose: () => void; onAdd: () => void; onObserve: () => void; onResearch: () => void }) {
  const [activeSection, setActiveSection] = useState<"structure" | "evidence" | "plan">(inspectScore ? "evidence" : "structure");
  const [detail, setDetail] = useState<{ key: string; stock?: ScreenerOpportunity }>();
  const { symbol, market } = summary;
  const version = snapshot?.diagnostics.monitor?.version;
  const fetchedAt = snapshot?.fetchedAt;
  const key = market + "/" + version + "/" + symbol;
  useEffect(() => {
    if (!version) return;
    const deadline = createRequestDeadline(undefined, 25_000);
    const account = getAccountStorageStatus().userId;
    void deadline.run(async () => {
      const response = await fetch(`/api/screener?market=${market}&source=monitor&version=${encodeURIComponent(version)}&symbol=${encodeURIComponent(symbol)}`,
        { signal: deadline.signal, cache: "no-store", headers: account ? { "X-TrendSight-Account": account } : {} });
      const data = await response.json();
      if (!response.ok || account !== getAccountStorageStatus().userId || data.version !== version
        || data.fetchedAt !== fetchedAt || data.stock?.market !== market || data.stock?.symbol !== symbol)
        throw new Error("原始评分批次不匹配");
      return data.stock as ScreenerOpportunity;
    }).then(stock => {
      if (!deadline.signal.aborted) setDetail({ key, stock });
    }).catch(() => {
      if (deadline.signal.reason?.name !== "AbortError") setDetail({ key });
    }).finally(deadline.dispose);
    return () => { deadline.cancel(); deadline.dispose(); };
  }, [key, symbol, market, version, fetchedAt]);
  const original = version && detail?.key === key ? detail.stock : undefined;
  const stock = original ? { ...original, check: summary.check } : summary;
  const dialogRef = useScreenerDialog(onClose);
  return (
    <div className={styles.drawerBackdrop} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <aside ref={dialogRef} tabIndex={-1} className={styles.drawer} role="dialog" aria-modal="true" aria-labelledby="drawer-title">
        <header className={styles.drawerHeader}>
          <div><span>{stock.exchange} · {stock.signal}</span><h2 id="drawer-title">{stock.name} <small>{stock.symbol}</small></h2></div>
          <button type="button" onClick={onClose} aria-label="关闭机会详情">×</button>
        </header>
        <div className={styles.drawerGate}>
          {version && !original && <span role="status">{detail?.key === key ? "本版原始明细不可用，仅展示榜单摘要和最近 21 根以内日 K" : "正在读取同版本原始评分明细"}</span>}
          {quoteScope && <strong>{quoteScope}</strong>}
          <strong className={styles.gate}>{candidateCondition(stock, previous)}</strong>
          <span>{stock.risks[0]} · 价格仅作假设，成交条件未确认。</span>
          {stock.limitStatus?.date ? <span>事件池 {stock.limitStatus.date} · 与报价日期独立核验</span> : null}
        </div>
        <div className={styles.drawerQuote}>
          <div><span>{stock.market === "US" ? "评分参考日 K 价" : "评分使用的公开报价"}</span><strong>{formatChartPrice(stock.price, stock)}</strong><em className={changeClass(stock.change, styles)}>{signedPercent(stock.change)}</em></div>
          <div className={styles.drawerScore}><span>模型机会评分</span><button type="button" className={styles.scoreButton} onClick={() => setActiveSection("evidence")}>机会 {stock.score}/100</button><small>{recommendationIcon(stock.recommendation)} {stock.recommendation}</small></div>
        </div>
        <details className={styles.quoteDetails}>
          <summary>报价日 {stock.quoteEvidence?.tradeDate || "待核实"} · {stock.quoteEvidence?.finality || "定稿待核验"} · 查看行情证据</summary>
          <dl className={styles.drawerFeedEvidence} aria-label="选股行情证据">
            <div><dt>原评分报价</dt><dd>{stock.quoteEvidence?.source || "来源未知"} · 数据时间 {stock.quoteEvidence?.time ? `${stock.quoteEvidence.time} ${stock.market === "CN" ? "北京时间" : "美东时间"}` : "未知"} · 交易日 {stock.quoteEvidence?.tradeDate || "未知"} · {stock.quoteEvidence?.session || "时段未知"} · {stock.quoteEvidence?.finality || "定稿待核验"}</dd></div>
            {isBeijingListing(stock) ? <div><dt>北交所</dt><dd>仅供选股研究。实时核验、分钟 K、自选和完整个股分析暂未覆盖。</dd></div>
              : <>
              <div><dt>独立核验报价</dt><dd>{previous ? "历史快照" : stock.check?.date && stock.check.price != null
                ? `${stock.check.source} · 交易日 ${stock.check.date} ${stock.check.time} ${stock.market === "US" ? "美东时间" : "北京时间"} · ${formatChartPrice(stock.check.price, stock)} · ${stock.check.session}`
                : stock.check?.reason || "核验中"}</dd></div>
              {stock.market === "CN" ? <div><dt>分钟 K</dt><dd>{stock.check?.count ? `${stock.check.minuteSource || "分时"} · ${stock.check.count} 根 · 截至 ${stock.check.last} · ` : ""}{stock.check?.ready ? "已核验" : stock.check?.reason || "待核验"}</dd></div>
                : <div><dt>分钟 K</dt><dd>本次选股未覆盖 · 来源、数据时间、交易日、时段及定稿状态未知</dd></div>}
            </>}
            {stock.plan.reference && <><div><dt>历史结构位</dt><dd>{stock.plan.reference.from} 至 {stock.plan.reference.through} · 前 {stock.plan.reference.count} 根日 K 最高 {formatChartPrice(stock.plan.reference.high, stock)}</dd></div>
              <div><dt>本轮参考高点</dt><dd>{formatChartPrice(stock.plan.reference.quoteHigh, stock)} · 取评分报价的日内高点</dd></div>
              <div><dt>模型假设突破位</dt><dd>{stock.plan.breakout} · 上述两者较高值 × 1.003</dd></div></>}
            <div><dt>日 K</dt><dd>{stock.audit.source || "来源未知"} · 数据日 {stock.audit.lastBarDate || "未知"} · 常规会话 · {stock.audit.finality || "定稿待核验"}</dd></div>
            {snapshot ? <div><dt>快照</dt><dd>{screenerSnapshotStamp(snapshot)}</dd></div> : null}
          </dl>
        </details>

        <nav className={styles.drawerTabs} aria-label="机会详情分区"><button type="button" aria-pressed={activeSection === "structure"} onClick={() => setActiveSection("structure")}>结构</button><button type="button" aria-pressed={activeSection === "evidence"} onClick={() => setActiveSection("evidence")}>证据与风险</button><button type="button" aria-pressed={activeSection === "plan"} onClick={() => setActiveSection("plan")}>交易计划</button></nav>

        {activeSection === "structure" ? <>
          <MiniOpportunityChart stock={stock} />
          {stock.risk >= 60 || stock.phaseAnalysis.mainUptrend.overheat ? <div className={styles.chaseWarning}><strong>⚠ 强势，但不建议当前位置追高</strong><span>{stock.phaseAnalysis.mainUptrend.overheat ? stock.phaseAnalysis.mainUptrend.gateReason : `风险评分 ${stock.risk}`}，等待价格回落或突破确认后再评估风险收益比。</span></div> : null}
          <section className={styles.drawerSection}><header><h3>因子拆解</h3><span>信号一致性 <strong>{stock.confidence}%</strong> · 风险 <strong className={riskClass(stock.risk, styles)}>{stock.risk}</strong></span></header><div className={styles.factorGrid}>{stock.factorScores.map((factor) => <div key={factor.label}><span>{factor.label}<strong>{factor.value}</strong></span><i><b style={{ width: `${factor.value}%` }} /></i></div>)}</div><p className={styles.recommendationExplanation}>{recommendationReason(stock, previous)}</p></section>
          <section className={styles.drawerSection}>
            <header><h3>相对强弱与交易参数</h3><span>基准 {stock.market === "CN" ? "沪深 300" : "SPY"}</span></header>
            <dl className={styles.professionalMetrics}>
              <div><dt>20 日个股</dt><dd className={changeClass(stockReturnFor(stock), styles)}>{signedPercent(stockReturnFor(stock))}</dd></div>
              <div><dt>20 日基准</dt><dd className={changeClass(benchmarkFor(stock), styles)}>{signedPercent(benchmarkFor(stock))}</dd></div>
              <div><dt>相对强弱</dt><dd className={changeClass(excessFor(stock), styles)}>{excessLabel(excessFor(stock))}</dd></div>
              <div><dt>价格位置</dt><dd>{stock.closePosition.toFixed(1)}%</dd></div>
              <div><dt>ATR / 波幅</dt><dd>{currencySymbol(stock)}{stock.plan.atr.toFixed(2)} / {stock.plan.atrPercent.toFixed(2)}%</dd></div>
            </dl>
            {excessFor(stock) == null && <p>报价日期、个股和基准窗口尚未核实，暂不比较相对强弱。</p>}
          </section>
        </> : null}

        {activeSection === "evidence" ? <>
          <ScoreEvidence stock={stock} count={snapshot?.opportunities.length ?? 0} />
          <section className={styles.drawerSection}><header><h3>主升与建仓迹象</h3><span>规则迹象评分 · 非统计概率</span></header><div className={styles.phaseAssessmentGrid}>
            <article><header><div><strong>主升行情 · {stock.phaseAnalysis.mainUptrend.stage}</strong><span>{stock.phaseAnalysis.mainUptrend.summary}</span></div><b>{stock.phaseAnalysis.mainUptrend.score}<small>原始 {stock.phaseAnalysis.mainUptrend.rawScore}</small></b></header><i><b style={{ width: `${stock.phaseAnalysis.mainUptrend.score}%` }} /></i><p>{stock.phaseAnalysis.mainUptrend.gateReason} · {stock.phaseAnalysis.mainUptrend.rankLabel}</p><ul>{stock.phaseAnalysis.mainUptrend.features.map((feature) => <li key={feature}>{feature}</li>)}</ul><p>{stock.phaseAnalysis.mainUptrend.warning}</p></article>
            <article><header><div><strong>建仓观察 · {stock.phaseAnalysis.accumulation.stage}</strong><span>{stock.phaseAnalysis.accumulation.summary}</span></div><b>{stock.phaseAnalysis.accumulation.score}<small>原始 {stock.phaseAnalysis.accumulation.rawScore}</small></b></header><i><b style={{ width: `${stock.phaseAnalysis.accumulation.score}%` }} /></i><p>{stock.phaseAnalysis.accumulation.gateReason} · {stock.phaseAnalysis.accumulation.rankLabel}</p><ul>{stock.phaseAnalysis.accumulation.features.map((feature) => <li key={feature}>{feature}</li>)}</ul><p>{stock.phaseAnalysis.accumulation.warning}</p></article>
          </div></section>
          {stock.limitDetail ? <section className={styles.drawerSection}><header><h3>涨停质量</h3><span>东方财富涨停池字段</span></header><dl className={styles.professionalMetrics}><div><dt>板型</dt><dd>{stock.limitDetail.shape}</dd></div><div><dt>首次 / 最终封板</dt><dd>{stock.limitDetail.first} / {stock.limitDetail.last}</dd></div><div><dt>炸板次数</dt><dd>{stock.limitDetail.burstCount}</dd></div><div><dt>封单 / 流通市值</dt><dd>{stock.limitDetail.sealFund} / {stock.limitDetail.sealFundRatio.toFixed(2)}%</dd></div><div><dt>封板强度</dt><dd>{stock.limitDetail.strength} / 100</dd></div></dl></section> : null}
          <section className={styles.drawerSection}><header><h3>为什么进入候选池</h3><span>{stock.themes.join(" · ")}</span></header><ul className={styles.reasonList}>{stock.reasons.map((reason) => <li key={reason}><i>✓</i>{reason}</li>)}</ul></section>
          <section className={styles.drawerSection}><header><h3>主要风险</h3><span>先看风险，再看空间</span></header><ul className={styles.riskList}>{stock.risks.map((risk) => <li key={risk}><i>!</i>{risk}</li>)}</ul></section>
        </> : null}

        {activeSection === "plan" ? <>
          <section className={`${styles.drawerSection} ${styles.tradePlan}`}><header><h3>假设计划 · 示例预算</h3><span>规则模型区间 · 非交易指令</span></header><dl><div><dt>建议关注</dt><dd>{stock.plan.watch}</dd></div><div><dt>突破确认</dt><dd>{stock.plan.breakout}</dd></div><div><dt>风险失效 / 初始风险位</dt><dd>{stock.plan.stop}</dd></div><div><dt>观察目标</dt><dd>{stock.plan.targets}</dd></div><div><dt>移动保护</dt><dd>{stock.plan.trailingStop}</dd></div><div><dt>退出纪律</dt><dd>{stock.plan.exitRule}</dd></div></dl><div className={styles.positionPlan}><span><small>计划止损距离</small><strong>{stock.plan.stopDistancePercent.toFixed(2)}%</strong></span><span><small>目标1盈亏比</small><strong>{stock.plan.rewardRisk.toFixed(2)}R</strong></span><span><small>示例单笔风险</small><strong>{stock.plan.riskPerTradePercent.toFixed(1)}%</strong></span><span><small>示例仓位上限</small><strong>≤ {stock.plan.suggestedPositionPercent.toFixed(1)}%</strong></span></div></section>
          <RiskScenario stock={stock} candidates={snapshot?.opportunities ?? []} />
          <div className={styles.drawerAudit}>日K截止 {stock.audit.lastBarDate} · {stock.audit.barCount} 条样本 · 完整度 {stock.audit.completeness}% · 规则版本 {stock.audit.modelVersion}</div>
        </> : null}

        <div className={styles.drawerActions}>
          {!isBeijingListing(stock) && <button type="button" onClick={onAdd}>{watched ? "★ 已在自选 · 置顶" : "☆ 加入自选"}</button>}
          <button type="button" aria-pressed={observed} onClick={onObserve}>{observed ? "✓ 移出研究观察池" : "+ 加入研究观察池"}</button>
          {!isBeijingListing(stock) && <Link onClick={onResearch} href={`/?stock=${encodeURIComponent(stockRouteKey({ code: stock.symbol, market: stock.market }))}`}>查看完整个股分析 <span>→</span></Link>}
        </div>
      </aside>
    </div>
  );
}

function MiniOpportunityChart({ stock }: { stock: ScreenerOpportunity }) {
  const width = 440;
  const height = 154;
  const top = 12;
  const priceBottom = 116;
  const prices = stock.chart.prices;
  const domain = [...prices, stock.plan.stopPrice, stock.plan.breakoutPrice, ...stock.plan.targetPrices];
  const minimum = Math.min(...domain);
  const maximum = Math.max(...domain);
  const span = Math.max(maximum - minimum, maximum * .01, 1);
  const x = (index: number) => prices.length <= 1 ? 0 : index / (prices.length - 1) * width;
  const y = (value: number) => top + (maximum - value) / span * (priceBottom - top);
  const points = prices.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`).join(" ");
  const maxVolume = Math.max(...stock.chart.volumes, 1);
  return <section className={styles.miniChart} aria-label={`${stock.name}最近${prices.length}个交易日日 K 走势`}>
    <header><div><h3>价格结构</h3><span>最近 {prices.length} 根日 K · 最新一根定稿待核验</span></div><div className={styles.chartLegend}><span><i className={styles.breakoutLine} />突破</span><span><i className={styles.stopLine} />失效</span></div></header>
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${stock.name}价格、成交量与交易计划示意`}>
      {[.25, .5, .75].map((ratio) => <line key={ratio} x1="0" x2={width} y1={top + (priceBottom - top) * ratio} y2={top + (priceBottom - top) * ratio} className={styles.chartGridLine} />)}
      <line x1="0" x2={width} y1={y(stock.plan.breakoutPrice)} y2={y(stock.plan.breakoutPrice)} className={styles.breakoutGuide} />
      <line x1="0" x2={width} y1={y(stock.plan.stopPrice)} y2={y(stock.plan.stopPrice)} className={styles.stopGuide} />
      {stock.chart.volumes.map((value, index) => <rect key={`${stock.chart.dates[index]}-${index}`} x={Math.max(0, x(index) - 2)} y={height - value / maxVolume * 25} width="4" height={value / maxVolume * 25} className={styles.volumeBar} />)}
      <polyline points={points} className={styles.priceLine} />
      {prices.length ? <circle cx={x(prices.length - 1)} cy={y(prices.at(-1)!)} r="3.5" className={styles.priceDot} /> : null}
    </svg>
    <div className={styles.chartLevels}><span>失效 {stock.plan.stop}</span><span>评分价 {formatChartPrice(stock.price, stock)}</span><span>突破 {stock.plan.breakout}</span></div>
  </section>;
}

function recommendationIcon(recommendation: ScreenerRecommendation) {
  if (recommendation === "强烈关注") return "◆";
  if (recommendation === "值得关注") return "★";
  if (recommendation === "观察") return "◉";
  return "△";
}

function riskClass(risk: number, classNames: Record<string, string>) {
  if (risk >= 60) return classNames.riskHigh;
  if (risk >= 40) return classNames.riskMedium;
  return classNames.riskLow;
}

function changeClass(change: number | null, classNames: Record<string, string>) {
  if (change == null || !Number.isFinite(change) || change === 0) return "";
  return change < 0 ? classNames.downText : classNames.upText;
}

function signedPercent(value: number | null) {
  return value == null || !Number.isFinite(value) ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}
function currencySymbol(stock: ScreenerOpportunity) { return stock.currency === "CNY" ? "¥" : "$"; }
function coverageCount(value: number | undefined) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value.toLocaleString("zh-CN") : "未知";
}
function formatScreenerTime(value: string | undefined, market: ScreenerMarket) {
  const time = new Date(value || "");
  if (!Number.isFinite(time.valueOf())) return "未知";
  return time.toLocaleString("zh-CN", { hour12: false, timeZone: market === "CN" ? "Asia/Shanghai" : "America/New_York" })
    + (market === "CN" ? " 北京时间" : " 美东时间");
}
function screenerSnapshotStamp(feed: ScreenerFeed) {
  return `交易日 ${feed.tradeDate || "未知"} · 采集时段 ${feed.session || "未知"} · 快照采集 ${formatScreenerTime(feed.fetchedAt, feed.market)}`;
}
function formatChartPrice(value: number, stock: ScreenerOpportunity) {
  if (!Number.isFinite(value)) return "—";
  const price = value.toFixed(stock.market === "US" ? 4 : 3).replace(/(\.\d\d\d*?)0+$/, "$1");
  return currencySymbol(stock) + price;
}
function defaultRiskPerTradeLabel() { return "0.5%"; }
function averageNumber(values: number[]) { return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0; }
function dominantSector(items: ResearchPoolEntry[]) {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.sector, (counts.get(item.sector) ?? 0) + 1);
  return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? "—";
}
function matchesMarketCap(stock: ScreenerOpportunity, filter: MarketCapFilter) {
  if (filter === "all") return true;
  if (!Number.isFinite(stock.marketCap) || stock.marketCap <= 0) return false;
  const middle = stock.market === "CN" ? 10_000_000_000 : 2_000_000_000;
  const large = stock.market === "CN" ? 50_000_000_000 : 10_000_000_000;
  if (filter === "small") return stock.marketCap < middle;
  if (filter === "mid") return stock.marketCap >= middle && stock.marketCap < large;
  return stock.marketCap >= large;
}
function formatMarketCap(value: number, market: ScreenerMarket) {
  if (!Number.isFinite(value) || value <= 0) return "市值—";
  if (market === "CN") return `市值 ${(value / 100_000_000).toFixed(value >= 10_000_000_000 ? 0 : 1)}亿`;
  return value >= 1_000_000_000 ? `市值 $${(value / 1_000_000_000).toFixed(1)}B` : `市值 $${(value / 1_000_000).toFixed(0)}M`;
}
function relativeFreshness(value: string) {
  const elapsed = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return "采集时间待核验";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "刚刚更新";
  if (minutes < 60) return `${minutes} 分钟前更新`;
  return `${Math.floor(minutes / 60)} 小时前更新`;
}

function formatAmountFilter(value: number, market: ScreenerMarket) {
  if (market === "CN") return `${(value / 100_000_000).toFixed(value % 100_000_000 ? 1 : 0)}亿`;
  return `$${Math.round(value / 1_000_000)}M`;
}

function shortStockName(stock: ScreenerOpportunity) {
  const maximum = stock.market === "US" ? 25 : 10;
  return stock.name.length > maximum ? `${stock.name.slice(0, maximum)}…` : stock.name;
}

function recommendationReason(stock: ScreenerOpportunity, previous: boolean) {
  return candidateDecision(stock, previous);
}

function coverageStageLabel(stage: CoverageStage) {
  return stage === "universe" ? "证券总数" : stage === "scan" ? "行情扫描" : stage === "quality" ? "质量门槛" : stage === "prefilter" ? "规则预筛" : "日K完整分析";
}

function coverageStageDescription(stage: CoverageStage, market: ScreenerMarket, feed: ScreenerFeed) {
  if (stage === "universe") return market === "CN" ? "沪深京公开证券清单总量，是本轮全市场扫描的起点。" : "公开美股证券总数，仅作为总体参照；当前数据源不是美股全市场逐只扫描。";
  if (stage === "scan") return market === "CN" ? `本轮已读取 ${feed.diagnostics.scannedCount.toLocaleString("zh-CN")} 只实时/延时行情。` : `当前先采集涨幅榜 ${feed.diagnostics.scannedCount.toLocaleString("zh-CN")} 只，因此不能把结果解读为全市场广度。`;
  if (stage === "quality") return market === "CN" ? "剔除缺价、成交不足及异常证券，保留满足基础流动性的标准质量池。" : `扩展质量池 ${feed.diagnostics.expandedQualityCount} 只，其中 ${feed.diagnostics.qualityCount} 只满足标准市值、价格与成交额门槛。`;
  if (stage === "prefilter") return `综合涨幅榜、涨停/昨日涨停、趋势和量能进行规则预筛，控制日K请求规模；本轮选中 ${feed.diagnostics.prefilterCount} 只。`;
  return `完成 ${feed.diagnostics.analyzedCount} 只日K评分，${feed.diagnostics.failedHistoryCount} 只因历史数据不足、价格口径待核验或请求失败被排除。`;
}

function withinResearchWindow(value: string) {
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) && Date.now() - timestamp <= researchRetentionDays * 24 * 60 * 60 * 1000;
}

function researchDateLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "日期未知";
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "今日观察";
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(date);
}
