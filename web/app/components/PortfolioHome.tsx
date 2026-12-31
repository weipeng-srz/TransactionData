"use client";

import { AppSelect, SelectOption } from "./AppSelect";
import { pollMarket } from "../lib/marketCadence";
import { useWatchlistReceipt } from "../hooks/useWatchlistPosition";
import { accountStorage, getAccountStorageStatus, getConfirmedAccountEntry, refreshAccountStorageKey, subscribeAccountStorageChanges } from "../lib/accountStorage";
import { benchmarkSignalBars } from "../lib/dailyFinality";
import { dailyRefreshDue, reviewDailyClose, reviewedDailyBars } from "../lib/dailyCloseReview";
import { writeCachedText } from "../lib/browserCache";
import { portfolioReturnViews, reviewPortfolioPrices } from "../features/portfolio/reviewPrices";
import { updatePortfolioFeeds } from "../features/portfolio/portfolioClose";
import { rawDailyQuote } from "../lib/corporateActions";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  aggregateCandles,
  analyzeMarketIntent,
  calculateIndicators,
  formatNumber,
  parseMarketCsv,
  type Candle,
  type GuidePoint,
} from "../lib/market";
import { parseNewsCsv, type NewsItem } from "../lib/news";
import { buildNextDayPrediction } from "../lib/nextDayPrediction";
import { emptyFinancialDataset } from "../lib/financials";
import {
  exportHoldingsCsv,
  holdingCostText,
  parseHoldingInputs,
  parseHoldingsCsv,
  type HoldingImportStock,
  type HoldingsCsvImport,
  type StockHolding,
} from "../lib/holdings";
import { summarizeIndexBreadth, validSnapshot, type GlobalIndexFeed } from "../lib/globalIndexes";
import type { PortfolioRealtimeSnapshot } from "../lib/realtimeMarket";
import { createPortfolioRealtimePoller } from "../lib/portfolioRealtimePoller";
import { realtimeFeed } from "../lib/realtimeFeed";
import { backtestGuideSignals, calculateRiskMetrics } from "../lib/research";
import { buildStockScore } from "../lib/stockScore";
import {
  buildPortfolioStocks,
  type PortfolioTotals,
  convertPortfolioTotalsToCny,
  maxWatchlistSize,
  parseWatchlist,
  readWatchlistForEdit,
  upsertWatchlistStock,
  type WatchlistStock,
} from "../lib/watchlist";
import {
  buildPortfolioInsights,
  sortPortfolioWatchlist,
  type PortfolioInsightSummary,
  type PortfolioSortKey,
} from "../lib/portfolioPresentation";
import { buildPortfolioWorkbenchDigest } from "../lib/portfolioWorkbench";
import PortfolioStockList from "../features/portfolio/PortfolioStockList";
import HoldingSignals from "../features/portfolio/HoldingSignals";
import RiskCoverage from "../features/portfolio/RiskCoverage";
import ExecutionPreview from "../features/portfolio/ExecutionPreview";
import { earningsChecks } from "../features/portfolio/earningsChecks";
import HoldingImportPreview from "../features/portfolio/HoldingImportPreview";
import { confirmCsvCoverage, submitHoldingChanges, type HoldingChanges } from "../lib/holdingReconciliation";
import HoldingSyncReceipt from "../features/portfolio/HoldingSyncReceipt";
import { useHoldingsSync } from "../hooks/useHoldingsSync";
import { useUsdCny } from "../hooks/useUsdCny";
import { buildQuoteCoverage, buildSessionProfits, exchangeClock, preferIncomingQuote } from "../lib/quoteEvidence";
import { confirmedSignals, inspectDailySignals } from "../lib/signalEvidence";
import { applyPortfolioSnapshot, currentMinuteSignals } from "../features/portfolio/quoteSnapshot";
import { readCachedPortfolioDailyHistory } from "../features/portfolio/cachedDailyHistory";
import { summarizePortfolioFeeds, type PortfolioRetryTarget } from "../features/portfolio/portfolioFeedStatus";
import { requestPortfolioText, runPortfolioLoads } from "../features/portfolio/portfolioLoads";
import { createRequestDeadline } from "../lib/requestDeadline";
import PositionMonitor from "../features/portfolio/PositionMonitor";
import PortfolioRiskPanel from "../features/portfolio/PortfolioRiskPanel";
import { annotateMinuteObservation, buildHoldingRowEvidence, matchesHoldingFilter, filterHoldingLevels, type HoldingQuickFilter } from "../features/portfolio/holdingRowEvidence";
import { buildSignalObservation } from "../lib/holdingSignalTimeline";
import { useHoldingSignalTimeline } from "../features/portfolio/useHoldingSignalTimeline";
import { buildHoldingDailyLevels, dailyReviewSession, holdingLevelOptions, readHoldingDailyHistory,
  verifyHoldingDailyClose, type HoldingDailyHistory } from "../lib/holdingDailyLevels";
import type { PortfolioQuote } from "../features/portfolio/types";
import { formatCurrency, formatHoldingCost, formatUnitPrice, holdingReturnPercent, signedCurrency, signedPercent, currencyName } from "../features/portfolio/formatting";
import { useAppearance } from "./AppearanceProvider";
import { useAuth } from "./AuthProvider";
import SiteBanner, { lookupStock } from "./SiteBanner";
import PortfolioWorkbenchSummary from "./PortfolioWorkbenchSummary";
import PortfolioEarnings from "./PortfolioEarnings";
import { usePortfolioEarningsRecorder } from "../hooks/usePortfolioEarningsRecorder";
import { useWorkspaceView } from "../hooks/useWorkspaceView";
import { usePortfolioTabHistory } from "../hooks/usePortfolioTabHistory";
import { workspaceView as resolveWorkspaceView } from "../lib/workspaceNavigation";
import { WorkspaceTabs, WorkspacePanel } from "./WorkspaceTabs";
import styles from "./PortfolioHome.module.css";
import { currencyOf, marketLabel, marketOf, stockRouteKey, stockStorageKey, type StockMarket } from "../lib/security";

type PortfolioBenchmark = {
  candles: Candle[];
  name: string;
};

import PriceMonitors from "../features/portfolio/PriceMonitors";
import HoldingStockPicker from "../features/portfolio/HoldingStockPicker";
import TradeFields from "./TradeFields";
import { initialTrade, recordTrade, type TradeDraft } from "../lib/holdingTrades";

type PositionEditor = {
  trade: TradeDraft;
  originalTrade: TradeDraft;
  base?: StockHolding;
  stock: WatchlistStock;
  clearing?: StockHolding;
  shares: string;
  cost: string;
  initialCost?: string;
  error: string;
};

async function lookupHoldingName(stock: HoldingImportStock, signal: AbortSignal) {
  const { matches } = await lookupStock(stock.code, marketOf(stock), signal);
  const exact = matches.filter(item => stockStorageKey(item) === stockStorageKey(stock));
  return exact.length === 1 && exact[0].name !== stock.code ? exact[0].name : null;
}

type RemovedStock = {
  stock: WatchlistStock;
  index: number;
  revision: number;
  after: string[];
};

function pendingWatchlistRemoval(removed: RemovedStock | null, current: WatchlistStock[]) {
  if (!removed) return null;
  const key = stockStorageKey(removed.stock);
  return current.some(stock => stockStorageKey(stock) === key) ? null : removed;
}

type FxPreference = {
  enabled: boolean;
  usdCny: string;
  updatedAt: string;
};

function validUsdCny(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value))) return;
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 && rate < 20 ? rate : undefined;
}

type CoverageFilter = "unpriced" | "provisional";
type ListFilter = HoldingQuickFilter | CoverageFilter;

type GlobalFeedState = {
  status: "loading" | "ready" | "error";
  data: GlobalIndexFeed | null;
  error: string;
};

const watchlistStorageKey = "ticklens.watchlist.v1";
const fxPreferenceStorageKey = "ticklens.fx-preference.v1";
const portfolioBenchmarkRequests = new Map<StockMarket, { expiresAt: number; request: Promise<PortfolioBenchmark> }>();
const dialogFocusableSelector = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");
const searchExamples = [
  { code: "600519", name: "贵州茅台", market: "CN", currency: "CNY" },
  { code: "000001", name: "平安银行", market: "CN", currency: "CNY" },
  { code: "AAPL", name: "苹果", market: "US", currency: "USD" },
  { code: "NVDA", name: "英伟达", market: "US", currency: "USD" },
] as const;

function openWatchlistSearch() {
  window.dispatchEvent(new CustomEvent("trendsight:open-search", { detail: { watchlist: true } }));
}

const emptyQuote: PortfolioQuote = {
  status: "idle",
  partial: false,
  candles: [],
  price: null,
  previousClose: null,
  change: null,
  changePct: null,
  open: null,
  high: null,
  low: null,
  volume: null,
  amount: null,
  turnoverPct: null,
  date: "",
  time: "",
  marketStatus: "等待行情",
  source: "",
  error: "",
  score: null,
  intent: null,
  predictionStatus: "idle",
  prediction: null,
  newsItems: [],
  newsStatus: "idle",
  newsError: "",
  technicalSignal: null,
};

function loadPortfolioBenchmark(market: StockMarket): Promise<PortfolioBenchmark> {
  const cached = portfolioBenchmarkRequests.get(market);
  if (cached && cached.expiresAt > Date.now()) return cached.request;
  const code = market === "US" ? "SPY" : "000300";
  const name = market === "US" ? "标普 500 ETF" : "沪深300";
  const requestedAt = new Date();
  const request = requestPortfolioText(market === "US" ? "/api/us-stock-data" : "/api/local-stock-data",
    { code, days: 320, ...(market === "CN" ? { kind: "index" } : {}) }, undefined).then((body) => {
    const dataset = parseMarketCsv(body);
    if (dataset.codes.length !== 1 || dataset.codes[0] !== code) throw new Error("市场基准证券与请求不匹配");
    if (dataset.priceBasis?.includes("待核验")) throw new Error("市场基准价格口径待核验");
    const candles = aggregateCandles(dataset.rows, code, "1d");
    if (!candles.length) throw new Error("市场基准没有可用 K 线");
    return { candles: benchmarkSignalBars(candles, market, requestedAt), name };
  }).catch((reason) => {
    portfolioBenchmarkRequests.delete(market);
    throw reason;
  });
  portfolioBenchmarkRequests.set(market, { expiresAt: Date.now() + 5 * 60_000, request });
  return request;
}

const portfolioViews = ["watchlist", "holdings", "earnings", "review"] as const;
const portfolioAnchors = { watchlist: "watchlist", "portfolio-overview": "holdings", "holding-signals": "holdings", "portfolio-decisions": "review" } as const;
const pausedModels = { score: null, prediction: null, predictionStatus: "error" } as const;
// Only the history actually accepted by the reducer can refresh the public cache.
const pendingDailyWrites = new WeakMap<HoldingDailyHistory, () => void>();

function receiveRealtime(quote: PortfolioQuote, snapshot: PortfolioRealtimeSnapshot, market: StockMarket): PortfolioQuote {
  const next = applyPortfolioSnapshot(quote, snapshot, market);
  if (next === quote) return quote;
  const now = new Date();
  const history = next.dailyHistory;
  const reviewChanged = history && !history.unverifiedDates?.length && next.dailyFetch === "ready"
    && !next.dailyHistoryRetained && !next.quoteRefreshFailed
    && history.dataAt === next.date && history.dataAt === next.candles.at(-1)?.date
    && Boolean(next.dailySignals?.closed) !== verifyHoldingDailyClose(history, next, market, now);
  return {
    ...next,
    ...(reviewChanged ? dailySignalState(next, next.candles, calculateIndicators(next.candles).guidePoints, market, history, now) : {}),
    partial: !next.candles.length || next.minuteFetch?.status !== "ready" || next.realtimeFetch === "error",
  };
}

function dailySignalState(quote: PortfolioQuote, candles: Candle[], guides: readonly (GuidePoint | null)[],
  market: StockMarket, history: HoldingDailyHistory, now: Date) {
  if (history.unverifiedDates?.length) return { dailySignals: undefined, technicalSignal: null };
  const review = reviewDailyClose(history, quote, market, now);
  if (review.conflict || review.pendingUSClose) {
    return { ...pausedModels, dailySignals: undefined, technicalSignal: null };
  }
  const bars = reviewedDailyBars(candles, history, market, review);
  const dailySignals = inspectDailySignals(bars, guides, market, quote, history.source, quote.dailySignals, now, review.verified);
  const latest = confirmedSignals(dailySignals)[0];
  return {
    dailySignals,
    technicalSignal: latest && latest.price != null ? {
      side: latest.side === "S" ? "S" as const : "B" as const,
      date: latest.date, price: latest.price, score: latest.score, reasons: latest.reasons,
    } : null,
  };
}

function realtimeFailure(quote: PortfolioQuote, requestedAt: number, market: StockMarket): PortfolioQuote {
  if (quote.fetchedAt && Date.parse(quote.fetchedAt) >= requestedAt) return quote;
  const minuteFetch = (market === "CN" || quote.minuteFetch) && (!quote.minuteFetch || Date.parse(quote.minuteFetch.updatedAt) < requestedAt)
    ? { status: "error" as const, updatedAt: new Date().toISOString(), source: quote.minuteFetch?.source ?? "" }
    : quote.minuteFetch;
  return { ...quote, status: quote.price ? "ready" : "error", partial: Boolean(quote.price),
    realtimeFetch: "error", quoteRefreshFailed: true, minuteFetch, error: "实时行情暂不可用" };
}

export default function PortfolioHome({ onOpenStock, active = true, backgroundHref }: {
  onOpenStock: (code: string, view?: "models" | "market", order?: string[], minute?: boolean) => void;
  active?: boolean;
  backgroundHref?: string;
}) {
  const { appearance, toggleAppearance } = useAppearance();
  const { user } = useAuth();
  const [watchlist, setWatchlist] = useState<WatchlistStock[]>([]);
  const holdingsSync = useHoldingsSync(active);
  const { holdings, commit: commitHoldings } = holdingsSync;
  const portfolioStocks = useMemo(() => buildPortfolioStocks(watchlist, holdings), [watchlist, holdings]);
  const [feedQuotes, setQuotes] = useReducer(
    (current: Record<string, PortfolioQuote>, update: Parameters<typeof updatePortfolioFeeds>[1]) => updatePortfolioFeeds(current, update),
    {},
  );
  const quotes = useMemo(() => reviewPortfolioPrices(feedQuotes, holdings), [feedQuotes, holdings]);
  const { earnings: earningsQuotes, datedFeeds } = useMemo(() => portfolioReturnViews(quotes, feedQuotes), [quotes, feedQuotes]);
  const latestQuotes = useRef(quotes);
  const [hydrated, setHydrated] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [completedBatch, setCompletedBatch] = useState<{ stocks: typeof portfolioStocks; version: number; at: string }>();
  const pageRefreshAt = completedBatch?.at;
  const [editor, setEditor] = useState<PositionEditor | null>(null);
  const [choosingPosition, setChoosingPosition] = useState(false);
  const [csv, setCsv] = useState<{ data: HoldingsCsvImport; filename: string; id: string; userId: string } | null>(null);
  const [csvReceipt, setCsvReceipt] = useState<Awaited<ReturnType<typeof confirmCsvCoverage>> | null>(null);
  const importRequest = useRef(0);
  const [reconciling, setReconciling] = useState(false);
  const [removedStock, setRemovedStock] = useState<RemovedStock | null>(null);
  const [notice, setNotice] = useState<string | { stock: WatchlistStock; existed: boolean }>("");
  const receiptFor = useWatchlistReceipt();
  const [sortBy, setSortBy] = useState<PortfolioSortKey>("custom");
  const [holdingFilter, setHoldingFilter] = useState<ListFilter>("all");
  const [listQueries, setListQueries] = useState({ watchlist: "", holdings: "" });
  const [expandedHoldings, setExpandedHoldings] = useState<Record<string, boolean>>({});
  const [globalFeed, setGlobalFeed] = useState<GlobalFeedState>({ status: "loading", data: null, error: "" });
  const [automaticFx, setAutomaticFx] = useState(true);
  const fx = useUsdCny(active && hydrated && automaticFx);
  const [fxPreference, setFxPreference] = useState<FxPreference>({ enabled: true, usdCny: "", updatedAt: "" });
  const savedManualRate = useRef("");
  const [routeView, setWorkspaceView] = useWorkspaceView(portfolioViews, "watchlist", "view", portfolioAnchors);
  // The stock URL has no portfolio tab. Keep the original rows and disclosures mounted underneath it.
  const workspaceView = !active && backgroundHref
    ? resolveWorkspaceView(new URL(backgroundHref), portfolioViews, "watchlist", "view", portfolioAnchors) : routeView;
  const reviewActive = hydrated && active && workspaceView === "review";
  const selectPortfolioTab = usePortfolioTabHistory(active, workspaceView, setWorkspaceView);
  // A partial parse is useful for inspection, but cannot stand in for the complete account.
  const earningsRecorder = usePortfolioEarningsRecorder(holdings, earningsQuotes, hydrated && !holdingsSync.invalidBook, holdingsSync.closed);
  const [realtimePoller] = useState(() => createPortfolioRealtimePoller());
  const loadSession = useRef<AbortController | null>(null);
  const globalRequestRef = useRef<AbortController | null>(null);
  const holdingsFileRef = useRef<HTMLInputElement | null>(null);
  const stockListRef = useRef<HTMLElement>(null);
  const positionModalRef = useRef<HTMLFormElement | null>(null);
  const positionEditorInitialFocusRef = useRef<HTMLInputElement | null>(null);
  const editorRestoreFocusRef = useRef<HTMLElement | null>(null);
  const editorOpen = editor !== null;
  const inputs = editor && parseHoldingInputs(editor.shares, editor.cost);
  const editorDirty = !!editor && (editor.shares !== String(editor.base?.shares ?? "") ||
    editor.cost !== (editor.initialCost ?? String(editor.base?.cost ?? "")) || JSON.stringify(editor.trade) !== JSON.stringify(editor.originalTrade));
  const requestEditorClose = useCallback(() => {
    if (editorDirty && !window.confirm("持仓修改尚未保存，确定放弃修改？取消将继续编辑。")) return false;
    setEditor(null);
    return true;
  }, [editorDirty]);

  useEffect(() => {
    latestQuotes.current = feedQuotes;
    for (const row of Object.values(feedQuotes)) {
      const history = row.dailyHistory;
      if (!history || row.dailyFetch !== "ready" || row.dailyHistoryRetained) continue;
      const write = pendingDailyWrites.get(history);
      if (write) {
        pendingDailyWrites.delete(history);
        write();
      }
    }
  }, [feedQuotes]);

  useEffect(() => {
    let storedFxPreference: FxPreference = { enabled: true, usdCny: "", updatedAt: "" };
    const readWatchlist = (key: string) => {
      if (key !== watchlistStorageKey) return;
      try {
        const current = parseWatchlist(JSON.parse(accountStorage.getItem(key) ?? "[]"));
        setWatchlist(current);
        // Entries can be restored through the search banner or another workspace.
        setRemovedStock(previous => pendingWatchlistRemoval(previous, current));
      }
      catch { setNotice("自选记录暂时无法读取，已保留服务器版本。"); }
    };
    const unsubscribe = subscribeAccountStorageChanges(readWatchlist);
    try {
      const parsed = JSON.parse(accountStorage.getItem(fxPreferenceStorageKey) ?? "null") as Partial<FxPreference> | null;
      if (parsed && validUsdCny(parsed.usdCny) != null) {
        storedFxPreference = {
          enabled: true,
          usdCny: String(parsed.usdCny),
          updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
        };
      }
    } catch { /* A damaged manual preference must not affect the live quote. */ }
    const frame = window.requestAnimationFrame(() => {
      readWatchlist(watchlistStorageKey);
      savedManualRate.current = storedFxPreference.usdCny;
      setFxPreference(storedFxPreference);
      setHydrated(true);
    });
    return () => { window.cancelAnimationFrame(frame); unsubscribe(); };
  }, []);

  useEffect(() => {
    if (!active || !hydrated) return;
    const refresh = () => {
      if (!document.hidden) void refreshAccountStorageKey(watchlistStorageKey).catch(() => {
        // Retain the loaded version. Subsequent explicit edits still require its revision.
      });
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, hydrated]);

  function saveWatchlist(next: WatchlistStock[], base = watchlist) {
    try {
      const current = readWatchlistForEdit(accountStorage.getItem(watchlistStorageKey));
      if (JSON.stringify(current) !== JSON.stringify(base)) {
        setWatchlist(current);
        setNotice("自选已变化，请先核对最新列表再操作。");
        return false;
      }
      accountStorage.setItem(watchlistStorageKey, JSON.stringify(next));
      return true;
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : "自选保存失败，请重试。");
      return false;
    }
  }

  function changeFxPreference() {
    // Only commit a completed manual edit. Switching modes must never persist a public quote.
    if (automaticFx || savedManualRate.current === fxPreference.usdCny || validUsdCny(fxPreference.usdCny) == null) return;
    try {
      accountStorage.setItem(fxPreferenceStorageKey, JSON.stringify(fxPreference));
      savedManualRate.current = fxPreference.usdCny;
    }
    catch { setNotice("汇率暂时仅在本页生效，请稍后重试。"); }
  }

  const loadNews = useCallback(async (stock: WatchlistStock, signal: AbortSignal): Promise<NewsItem[]> => {
    const key = stockStorageKey(stock);
    const market = marketOf(stock);
    const newsRequest = {};
    setQuotes((current) => current[key] ? ({
      ...current,
      [key]: { ...current[key], newsRequest, newsStatus: "loading", newsError: "" },
    }) : current);
    try {
      const body = await requestPortfolioText(market === "US" ? "/api/us-stock-news" : "/api/local-stock-news",
        { code: stock.code, limit: 24 }, signal);
      const newsItems = parseNewsCsv(body, stock.code).items;
      if (!signal.aborted) {
        const newsReceivedAt = new Date().toISOString();
        setQuotes((current) => current[key]?.newsRequest === newsRequest ? ({
          ...current,
          [key]: { ...current[key], newsItems, newsReceivedAt, newsStatus: "ready", newsError: "" },
        }) : current);
      }
      return newsItems;
    } catch (reason) {
      if (!signal.aborted) {
        setQuotes((current) => current[key]?.newsRequest === newsRequest ? ({
          ...current,
          [key]: { ...current[key], newsStatus: "error", newsError: "消息面获取失败" },
        }) : current);
      }
      throw reason;
    }
  }, []);

  const loadQuote = useCallback(async (stock: WatchlistStock, signal: AbortSignal, scope: PortfolioRetryTarget | "all" = "all") => {
    const key = stockStorageKey(stock);
    const market = marketOf(stock);
    const requestedAt = Date.now();
    const loadRealtime = () => realtimeFeed.request(stock, signal).then((snapshot) => {
      if (!signal.aborted) setQuotes((current) => ({
        ...current, [key]: receiveRealtime(current[key] ?? emptyQuote, snapshot, market),
      }));
      return "quoteUnavailable" in snapshot ? null : snapshot;
    }).catch(() => {
      if (!signal.aborted) setQuotes((current) => ({
        ...current, [key]: realtimeFailure(current[key] ?? emptyQuote, requestedAt, market),
      }));
      return null;
    });
    if (scope === "realtime") {
      setQuotes((current) => ({ ...current, [key]: { ...(current[key] ?? emptyQuote), realtimeFetch: "loading" } }));
      await loadRealtime();
      // A later fetch can contain an earlier trade. Keep the better quote and
      // any new minute data, but release the retry unless a poll already did.
      if (!signal.aborted) setQuotes((current) => current[key]?.realtimeFetch === "loading" ? {
        ...current, [key]: {
          ...current[key], realtimeFetch: "error", quoteRefreshFailed: true, partial: true,
          error: current[key].price ? "未取得更新报价，保留旧值" : "实时行情暂不可用",
        },
      } : current);
      return;
    }
    const dailyOnly = scope === "daily";
    setQuotes((current) => ({
      ...current,
      [key]: {
        ...(current[key] ?? emptyQuote),
        dailyFetch: "loading",
        dailyError: "",
        dailyRequestedAt: requestedAt,
        ...(!dailyOnly ? {
          // Keep the last accepted quote eligible for the normal price review.
          // A shared response may have the same timestamp and leave it untouched.
          status: current[key]?.status === "ready" ? "ready" : "loading",
          realtimeFetch: current[key]?.fetchedAt ? current[key].realtimeFetch : "loading",
          error: "",
          score: null,
          predictionStatus: "loading",
          prediction: null,
          newsStatus: "loading",
          newsError: "",
        } as const : {}),
      },
    }));
    const marketEndpoint = market === "US" ? "/api/us-stock-data" : "/api/local-stock-data";
    const marketPayload = { code: stock.code, days: 180, ...(market === "CN" ? { kind: "stock" } : {}) };
    const marketRequest = requestPortfolioText(marketEndpoint, marketPayload, signal, { daily: true }).then((body) => {
      signal.throwIfAborted();
      const dataset = parseMarketCsv(body);
      const code = dataset.codes[0];
      if (dataset.codes.length !== 1 || code !== stock.code) throw new Error("历史行情股票代码不匹配");
      const candles = aggregateCandles(dataset.rows, code, "1d");
      const indicators = calculateIndicators(candles);
      const latest = candles.at(-1);
      const intent = latest ? analyzeMarketIntent(dataset, code, latest.date) : null;
      const source = `${market === "US" ? "新浪美股" : "新浪公开行情"} · ${dataset.dataLevel}`;
      const now = new Date();
      const history = readHoldingDailyHistory(dataset, code, market, source, now.toISOString(), body);
      if (dataset.skipped || candles.some(candle => !history.bars.has(candle.date))) {
        throw new Error("日 K 记录不完整");
      }
      if (history.bars.size && history.priceBasis === "不复权" && history.observedAt) {
        pendingDailyWrites.set(history, () => void writeCachedText(marketEndpoint, marketPayload, body));
      }
      const prior = candles.at(-2);
      const raw = rawDailyQuote(history, latest?.date ?? "", prior?.date);
      if (!signal.aborted) setQuotes((current) => {
        const previous = current[key] ?? emptyQuote;
        if (previous.dailyRequestedAt !== requestedAt) return current;
        if (previous.dailyHistory?.dataAt && history.dataAt < previous.dailyHistory.dataAt) {
          return { ...current, [key]: { ...previous, ...pausedModels, dailyFetch: "delayed", dailyHistoryRetained: true } };
        }
        const retained = previous.dailyHistory && previous.dailyHistory.dataAt === history.dataAt && (
          previous.dailyHistory.observedAt > history.observedAt
          || (!verifyHoldingDailyClose(history, previous, market, now)
            && buildHoldingDailyLevels(previous.dailyHistory, previous, market, now).historyCount
              > buildHoldingDailyLevels(history, previous, market, now).historyCount));
        if (retained && previous.candles.length && previous.candles.at(-1)?.date === previous.dailyHistory?.dataAt) {
          return { ...current, [key]: { ...previous, ...pausedModels, dailyFetch: "delayed", dailyHistoryRetained: true } };
        }
        if (!candles.length) return { ...current, [key]: {
          ...previous,
          dailyFetch: "error", dailyError: "日 K 数据为空",
          dailyHistory: previous.dailyHistory ?? history,
          dailyHistoryRetained: Boolean(previous.dailyHistory),
          predictionStatus: dailyOnly ? previous.predictionStatus : "error",
        } };
        const fallback: PortfolioQuote = {
          ...previous,
          status: "ready",
          partial: true,
          ...raw,
          volume: latest?.volume ?? null,
          amount: latest?.amount ?? null,
          time: "",
          fetchedAt: undefined,
          crossCheck: undefined,
          quoteKind: latest && latest.date < exchangeClock(market, now).date ? "daily-close" : "daily-bar",
          marketStatus: "日 K 回退",
          source,
        };
        const priced = preferIncomingQuote(previous, fallback) ? fallback : previous;
        return { ...current, [key]: {
          ...priced,
          ...dailySignalState(priced, candles, indicators.guidePoints, market, history, now),
          ...(retained || history.unverifiedDates?.length ? pausedModels : {}),
          dailyFetch: "ready",
          dailyHistory: retained ? previous.dailyHistory : history,
          dailyHistoryRetained: Boolean(retained),
          lastDailySuccess: retained || !history.dataAt ? previous.lastDailySuccess : now.toISOString(),
          candles,
          turnoverPct: latest?.turnoverPct ?? previous.turnoverPct,
          intent,
        } };
      });
      return { candles, indicators, intent, history, dataQuality: dataset.quality };
    }).catch((error) => {
      if (!signal.aborted) setQuotes((current) => current[key]?.dailyRequestedAt === requestedAt ? {
        ...current, [key]: {
          ...current[key], dailyFetch: "error", partial: true,
          dailyError: error?.name === "TimeoutError" ? "请求超时" : error?.message?.match(/HTTP \d{3}/)?.[0]
            ?? (error?.name === "TypeError" ? "网络连接失败" : "未取得可解析的日 K"),
          predictionStatus: dailyOnly ? current[key].predictionStatus : "error",
        },
      } : current);
      throw error;
    });
    if (dailyOnly) {
      await Promise.allSettled([marketRequest]);
      return;
    }
    const realtimeRequest = loadRealtime();
    const newsRequest = loadNews(stock, signal);
    const benchmarkRequest = loadPortfolioBenchmark(market);
    const contextRequest = Promise.allSettled([newsRequest, benchmarkRequest] as const);

    const [marketResult, realtimeResult] = await Promise.allSettled([marketRequest, realtimeRequest]);
    if (signal.aborted || marketResult.status === "rejected" || !marketResult.value.candles.length
        || marketResult.value.history.unverifiedDates?.length) return;
    const { candles, history } = marketResult.value;
    const realtime = realtimeResult.status === "fulfilled" ? realtimeResult.value : null;
    const [newsResult, benchmarkResult] = await contextRequest;
    if (signal.aborted) return;
    const newsItems: NewsItem[] = newsResult.status === "fulfilled" ? newsResult.value : [];
    const benchmark = benchmarkResult.status === "fulfilled" ? benchmarkResult.value : null;
    try {
      const now = new Date();
      const review = reviewDailyClose(marketResult.value.history, realtime, market, now);
      // Never store a model run based on a disputed price. A later daily-only
      // correction could otherwise make those results visible again.
      if (review.conflict || review.pendingUSClose) {
        setQuotes((current) => current[key]?.dailyRequestedAt === requestedAt
          ? { ...current, [key]: { ...current[key], ...pausedModels } } : current);
        return;
      }
      const signalBars = reviewedDailyBars(candles, marketResult.value.history, market, review);
      const score = buildStockScore({
        candles: signalBars,
        indicators: marketResult.value.indicators,
        currentPrice: signalBars.at(-1)?.close ?? null,
        intent: marketResult.value.intent,
        financials: emptyFinancialDataset(),
        newsItems,
        risk: calculateRiskMetrics(signalBars, benchmark?.candles ?? []),
        backtest: backtestGuideSignals(signalBars, marketResult.value.indicators, [5, 10, 20], {
          benchmark: benchmark?.candles ?? [],
          market,
          code: stock.code,
          name: stock.name,
          costModel: "liquidity",
          positionValue: 80_000,
        }),
        dataQuality: marketResult.value.dataQuality,
      });
      const prediction = buildNextDayPrediction(signalBars, {
        window: 126,
        neighbors: 15,
        mode: "tomorrow",
        market,
        realtimeSnapshot: realtime,
        benchmarkCandles: benchmark?.candles ?? [],
        benchmarkName: benchmark?.name,
        newsItems,
      });
      setQuotes((current) => current[key]?.dailyRequestedAt === requestedAt && current[key].dailyHistory === history
        && current[key].dailyFetch === "ready" && !current[key].dailyHistoryRetained ? ({
        ...current,
        [key]: {
          ...current[key],
          score,
          predictionStatus: prediction ? "ready" : "error",
          prediction,
        },
      }) : current);
    } catch {
      setQuotes((current) => current[key]?.dailyRequestedAt === requestedAt ? ({
        ...current,
        [key]: { ...current[key], predictionStatus: "error", prediction: null },
      }) : current);
    }
  }, [loadNews]);

  const retryFeed = (stock: WatchlistStock, target: PortfolioRetryTarget) => {
    const signal = loadSession.current?.signal;
    const previous = latestQuotes.current[stockStorageKey(stock)];
    if (!signal || signal.aborted || (target === "daily" ? previous?.dailyFetch : previous?.realtimeFetch) === "loading") return;
    void loadQuote(stock, signal, target);
  };

  const refreshRealtimeQuotes = useCallback(async (only?: StockMarket) => {
    if (!portfolioStocks.length || document.hidden) return;
    const requestedAt = Date.now();
    await realtimePoller.refresh(only ? portfolioStocks.filter(stock => marketOf(stock) === only) : portfolioStocks, {
      onQuote: (stock, realtime) => {
        const key = stockStorageKey(stock);
        setQuotes((current) => {
          const previous = current[key] ?? emptyQuote;
          const market = marketOf(stock);
          const next = receiveRealtime(previous, realtime, market);
          if (next === previous) return current;
          return { ...current, [key]: next };
        });
      },
      onError: (stock) => {
        const key = stockStorageKey(stock);
        setQuotes((current) => ({ ...current, [key]: realtimeFailure(current[key] ?? emptyQuote, requestedAt, marketOf(stock)) }));
      },
    });
  }, [realtimePoller, portfolioStocks]);

  const loadGlobalFeed = useCallback(async (silent = false) => {
    if (document.hidden || (silent && globalRequestRef.current && !globalRequestRef.current.signal.aborted)) return;
    globalRequestRef.current?.abort();
    const controller = new AbortController();
    globalRequestRef.current = controller;
    const deadline = createRequestDeadline(controller.signal, 18_000);
    if (!silent) setGlobalFeed((current) => ({ ...current, status: "loading" }));
    try {
      const data = await deadline.run(async () => {
        const response = await fetch("/api/global-indexes", {
          headers: { "X-TrendSight-Snapshot": "quotes" }, cache: "no-store", signal: deadline.signal,
        });
        const body = await response.json() as GlobalIndexFeed & { error?: string };
        if (!response.ok) throw new Error(body?.error || "全球市场行情获取失败");
        if (!validSnapshot(body)) throw new Error("未取得有效的指数快照或采集时间");
        return body;
      });
      if (controller.signal.aborted || globalRequestRef.current !== controller) return;
      setGlobalFeed({ status: "ready", data, error: "" });
    } catch (reason) {
      if (controller.signal.aborted || globalRequestRef.current !== controller) return;
      const message = reason instanceof Error ? reason.message : "全球市场行情获取失败";
      setGlobalFeed((current) => ({ ...current, status: current.data ? "ready" : "error", error: message }));
    } finally {
      deadline.dispose();
      if (globalRequestRef.current === controller) globalRequestRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!hydrated || portfolioStocks.length === 0) return;
    const controller = new AbortController();
    loadSession.current = controller;
    void Promise.allSettled(portfolioStocks.map(async (stock) => {
      const key = stockStorageKey(stock);
      const history = await readCachedPortfolioDailyHistory(stock.code, marketOf(stock));
      if (!history || controller.signal.aborted) return;
      setQuotes((current) => {
        const previous = current[key] ?? emptyQuote;
        const market = marketOf(stock);
        if (previous.dailyHistory && (previous.dailyHistory.dataAt > history.dataAt
          || buildHoldingDailyLevels(previous.dailyHistory, previous, market).historyCount
            >= buildHoldingDailyLevels(history, previous, market).historyCount)) return current;
        return { ...current, [key]: { ...previous, dailyHistory: history, dailyHistoryRetained: true } };
      });
    }));
    const loadInBatches = async () => {
      await runPortfolioLoads(portfolioStocks, controller.signal, (stock) => loadQuote(stock, controller.signal));
      if (!controller.signal.aborted) {
        setCompletedBatch({ stocks: portfolioStocks, version: refreshVersion, at: new Date().toISOString() });
      }
    };
    void loadInBatches();
    return () => {
      controller.abort();
      loadSession.current = null;
    };
  }, [hydrated, loadQuote, refreshVersion, portfolioStocks]);

  useEffect(() => {
    if (!hydrated || portfolioStocks.length === 0) return;
    const stops = [...new Set(portfolioStocks.map(stock => marketOf(stock)))].map(market =>
      pollMarket(window, [market], 15_000, () => void refreshRealtimeQuotes(market)));
    const refreshWhenVisible = () => { if (!document.hidden) void refreshRealtimeQuotes(); };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      stops.forEach(stop => stop());
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      realtimePoller.abort();
    };
  }, [hydrated, realtimePoller, refreshRealtimeQuotes, portfolioStocks]);

  // The hidden portfolio stays mounted during stock research. Follow the inspected symbol's faster updates too.
  useEffect(() => {
    if (!hydrated || active) return;
    const stop = portfolioStocks.map((stock) => realtimeFeed.subscribe(stock, (_, incoming, startedAt) => {
      const key = stockStorageKey(stock);
      const market = marketOf(stock);
      setQuotes((current) => {
        const previous = current[key] ?? emptyQuote;
        const next = incoming ? receiveRealtime(previous, incoming, market) : realtimeFailure(previous, startedAt, market);
        return next === previous ? current : { ...current, [key]: next };
      });
    }));
    return () => stop.forEach((unsubscribe) => unsubscribe());
  }, [active, hydrated, portfolioStocks]);

  useEffect(() => {
    if (!hydrated) return;
    const controller = new AbortController();
    let running = false;
    const refreshDaily = async () => {
      if (document.hidden || running) return;
      const now = new Date();
      const due = portfolioStocks.filter((stock) => {
        const market = marketOf(stock);
        const quote = latestQuotes.current[stockStorageKey(stock)];
        if (!quote?.dailyRequestedAt || (quote.dailyFetch === "loading" && now.getTime() - quote.dailyRequestedAt < 30_000)) return false;
        if (market === "US") {
          const review = reviewDailyClose(quote.dailyHistory, quote, market, now);
          if (review.conflict && review.evidence?.date === review.date && (review.evidence.official || review.evidence.secondary)) return false;
        }
        if (quote.dailyFetch === "error" || quote.dailyFetch === "delayed" || (quote.dailyFetch === "ready" && !quote.candles.length)) {
          const session = dailyReviewSession(market, now);
          if (session && session.localDate === session.date && session.localTime < session.closeTime
            && now.getTime() - quote.dailyRequestedAt >= 60_000) return true;
        }
        const verified = quote.dailyFetch === "ready" && !quote.dailyHistoryRetained
          && verifyHoldingDailyClose(quote.dailyHistory, quote, market, now);
        return dailyRefreshDue(market, quote.dailyRequestedAt, verified ? quote.date : "", now, Boolean(holdings[stockStorageKey(stock)]));
      });
      running = true;
      try {
        await runPortfolioLoads(due, controller.signal, async (stock) => {
          // A manual retry or a full refresh may have run while this symbol was queued.
          const latest = latestQuotes.current[stockStorageKey(stock)];
          if (latest?.dailyRequestedAt && latest.dailyRequestedAt < now.getTime()) {
            await loadQuote(stock, controller.signal, "daily");
          }
        });
      } finally {
        running = false;
      }
    };
    const stop = pollMarket(window, portfolioStocks.map(stock => marketOf(stock)), 15_000, refreshDaily);
    document.addEventListener("visibilitychange", refreshDaily);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", refreshDaily);
      controller.abort();
    };
  }, [hydrated, holdings, loadQuote, portfolioStocks]);

  useEffect(() => {
    if (!reviewActive) return;
    const initial = window.setTimeout(() => void loadGlobalFeed(), 0);
    const stop = pollMarket(window, ["CN", "US"], 15_000, () => void loadGlobalFeed(true));
    const refreshWhenVisible = () => { if (!document.hidden) void loadGlobalFeed(true); };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearTimeout(initial);
      stop();
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      globalRequestRef.current?.abort();
    };
  }, [reviewActive, loadGlobalFeed]);

  useEffect(() => {
    if (!editorOpen) return;
    const origin = window.location.href;
    const state = window.history.state;
    const navigation = (window as Window & { navigation?: { currentEntry?: { index: number } } }).navigation;
    const entry = navigation?.currentEntry?.index;
    let restoring = false;
    let field: HTMLElement | null = null;
    let frame = 0;
    const restoreField = () => {
      frame = window.requestAnimationFrame(() => {
        if (field?.isConnected && positionModalRef.current?.contains(field)) field.focus({ preventScroll: true });
        else positionEditorInitialFocusRef.current?.focus({ preventScroll: true });
      });
    };
    const leave = (event: PopStateEvent) => {
      // A cancelled traversal must not unmount the original row or dismiss
      // the editor. Revisit the same history entry without storing the draft.
      if (restoring && window.location.href === origin) {
        restoring = false;
        event.stopImmediatePropagation();
        restoreField();
        return;
      }
      field = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (requestEditorClose()) return;
      event.stopImmediatePropagation();
      const current = navigation?.currentEntry?.index;
      if (entry != null && current != null && entry !== current) {
        restoring = true;
        window.history.go(entry - current);
      } else {
        window.history.pushState(state, "", origin);
        restoreField();
      }
    };
    const guardHash = (event: HashChangeEvent) => {
      if (restoring) event.stopImmediatePropagation();
    };
    const unload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    const handleShortcut = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) requestEditorClose();
    };
    window.addEventListener("popstate", leave, true);
    window.addEventListener("hashchange", guardHash, true);
    if (editorDirty) window.addEventListener("beforeunload", unload);
    window.addEventListener("keydown", handleShortcut);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("popstate", leave, true);
      window.removeEventListener("hashchange", guardHash, true);
      window.removeEventListener("beforeunload", unload);
      window.removeEventListener("keydown", handleShortcut);
    };
  }, [editorOpen, editorDirty, requestEditorClose]);

  useEffect(() => {
    if (!editorOpen) return;
    editorRestoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = window.requestAnimationFrame(() => {
      // A fast click or keyboard action can already have selected another field.
      if (positionModalRef.current?.contains(document.activeElement)) return;
      positionEditorInitialFocusRef.current?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(frame);
      const restoreTarget = editorRestoreFocusRef.current;
      editorRestoreFocusRef.current = null;
      if (restoreTarget?.isConnected && restoreTarget.getClientRects().length) restoreTarget.focus({ preventScroll: true });
      else document.querySelector<HTMLElement>('[id^="portfolio-tab-"][aria-selected="true"]')?.focus({ preventScroll: true });
    };
  }, [editorOpen]);

  useEffect(() => {
    if (!notice || removedStock) return;
    const timeout = window.setTimeout(() => {
      setNotice("");
      setRemovedStock(null);
    }, 5000);
    return () => window.clearTimeout(timeout);
  }, [notice, removedStock]);

  const addResolvedStock = (stock: WatchlistStock, existed = watchlist.some((item) => stockStorageKey(item) === stockStorageKey(stock))) => {
    if (!existed && watchlist.length >= maxWatchlistSize) {
      setNotice(`自选已满 ${maxWatchlistSize} 只，请先移除一只后再添加。`);
      return;
    }
    const next = upsertWatchlistStock(watchlist, stock);
    if (next === watchlist) {
      setNotice("证券记录无效，未加入自选。");
      return;
    }
    if (!saveWatchlist(next)) return;
    setNotice({ stock, existed });
  };

  const removeStock = (stock: WatchlistStock) => {
    const key = stockStorageKey(stock);
    const index = watchlist.findIndex((item) => stockStorageKey(item) === key);
    if (!saveWatchlist(watchlist.filter((item) => stockStorageKey(item) !== key))) return;
    if (!holdings[key]) {
      setQuotes((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
    setRemovedStock({
      stock, index: Math.max(0, index),
      revision: (getConfirmedAccountEntry(watchlistStorageKey)?.revision ?? 0) + 1,
      after: watchlist.filter((item) => stockStorageKey(item) !== key).map(stockStorageKey),
    });
    setNotice(`已从自选股移除 ${stock.name}。${holdings[key] ? "持仓仍保留在组合中。" : ""}`);
  };

  const undoRemove = async () => {
    if (!removedStock) return;
    try {
      if (!await refreshAccountStorageKey(watchlistStorageKey)) {
        setNotice("请等待自选同步完成后再撤销。");
        return;
      }
      const latest = getConfirmedAccountEntry(watchlistStorageKey);
      const next = parseWatchlist(JSON.parse(latest?.value ?? "[]"));
      const keys = next.map(stockStorageKey);
      const revision = latest?.revision ?? 0;
      setWatchlist(next);
      if (keys.includes(stockStorageKey(removedStock.stock))) {
        setNotice(`${removedStock.stock.name} 已在当前自选中，保留最新记录。`);
        setRemovedStock(null);
      } else if (next.length >= maxWatchlistSize) {
        setNotice("最新自选列表已满，未替换任何股票。");
      } else if (revision !== removedStock.revision || keys.join() !== removedStock.after.join()) {
        const added = keys.filter((key) => !removedStock.after.includes(key));
        const deleted = removedStock.after.filter((key) => !keys.includes(key));
        setNotice(`自选版本 ${removedStock.revision} → ${revision} · 新增 ${added.join("、") || "无"} · 移除 ${deleted.join("、") || "无"}。再次撤销只恢复 ${removedStock.stock.name}。`);
        setRemovedStock({ ...removedStock, revision, after: keys });
      } else {
        const restored = [...next];
        restored.splice(Math.min(removedStock.index, restored.length), 0, removedStock.stock);
        if (!saveWatchlist(restored, next)) return;
        setNotice(`${removedStock.stock.name} 已恢复。`);
        setRemovedStock(null);
      }
    } catch {
      setNotice("无法核对最新自选，未执行撤销。请稍后再试。");
    }
  };

  const openEditor = (stock: WatchlistStock) => {
    if (holdingsSync.invalidBook) {
      setNotice("持仓记录不完整，请先核对账户记录。");
      return;
    }
    const holding = holdings[stockStorageKey(stock)];
    const trade = initialTrade(marketOf(stock), !!holding);
    setEditor({
      stock: holding?.name ? { ...stock, name: holding.name } : stock,
      trade, originalTrade: trade, base: holding,
      shares: holding ? String(holding.shares) : "",
      cost: holdingCostText(holding?.cost),
      initialCost: holdingCostText(holding?.cost),
      error: "",
    });
  };

  const savePosition = () => {
    if (!editor || reconciling || holdingsSync.invalidBook || holdingsSync.pending || holdingsSync.undoPending) return;
    const { shares, cost, error } = parseHoldingInputs(editor.shares, editor.cost);
    if (error) {
      setEditor({ ...editor, error });
      return;
    }
    if (JSON.stringify(editor.base) !== JSON.stringify(holdings[stockStorageKey(editor.stock)])) {
      setEditor({ ...editor, error: "持仓已发生变化，请重新打开核对" });
      return;
    }
    let position;
    try { position = recordTrade(editor.base, editor.trade, shares, cost, marketOf(editor.stock)); }
    catch (error) { setEditor({ ...editor, error: (error as Error).message }); return; }
    const holding: StockHolding = {
      code: editor.stock.code,
      name: editor.stock.name,
      ...(marketOf(editor.stock) === "US" ? { market: "US" as const, currency: "USD" as const } : {}),
      ...position,
      updatedAt: new Date().toISOString(),
    };
    if (!commitHoldings({ [stockStorageKey(holding)]: holding }).length) return;
    setListQueries(current => ({ ...current, holdings: "" }));
    setHoldingFilter("all");
    setWorkspaceView("holdings");
    setEditor(null);
  };

  const clearPosition = () => {
    if (!editor) return;
    const key = stockStorageKey(editor.stock);
    const current = holdings[key];
    if (!current || holdingsSync.invalidBook || holdingsSync.pending || holdingsSync.undoPending) return;
    if (!editor.clearing || JSON.stringify(current) !== JSON.stringify(editor.clearing)) {
      setEditor({ ...editor, clearing: current, error: editor.clearing ? "持仓已变化，请核对最新数量和成本。" : "" });
      return;
    }
    if (!commitHoldings({ [key]: null }).length) return;
    if (!watchlist.some((stock) => stockStorageKey(stock) === key)) {
      setQuotes((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
    setWorkspaceView("holdings");
    setEditor(null);
  };

  const exportPositions = () => {
    const csv = exportHoldingsCsv(holdings, watchlist);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    link.download = `TrendSight-持仓-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(link.href);
    setNotice(Object.keys(holdings).length ? "持仓已导出为可编辑 CSV。" : "已导出空白持仓模板，可编辑后重新导入。");
  };

  const importPositions = async (file: File) => {
    if (!user || reconciling) return;
    const request = ++importRequest.current;
    const current = () => request === importRequest.current && getAccountStorageStatus().userId === user.id;
    setCsv(null);
    setCsvReceipt(null);
    try {
      const imported = parseHoldingsCsv(await file.text(), new Date().toISOString(), true);
      if (current()) setCsv({ data: imported, filename: file.name, id: crypto.randomUUID(), userId: user.id });
    } catch (reason) {
      if (current()) commitHoldings({}, [reason instanceof Error ? reason.message : "持仓 CSV 导入失败"]);
    } finally {
      if (request === importRequest.current && holdingsFileRef.current) holdingsFileRef.current.value = "";
    }
  };

  async function confirmImport(changes: HoldingChanges, reviewed: HoldingsCsvImport) {
    if (!csv || csv.userId !== user?.id || reconciling || holdingsSync.invalidBook) throw new Error("导入状态已变化，请重新预览。");
    setReconciling(true);
    try {
      await submitHoldingChanges(changes, { userId: csv.userId, revision: holdingsSync.revision, holdings, watchlist }, setWatchlist, commitHoldings);
      if (changes.watch.length) setNotice(`自选已确认新增 ${changes.watch.length} 只。持仓以服务端回执为准。`);
      setCsvReceipt(await confirmCsvCoverage(reviewed, csv.userId));
      setCsv(null);
      setListQueries(current => ({ ...current, holdings: "" }));
      setHoldingFilter("all");
    } finally {
      setReconciling(false);
    }
  }

  async function confirmTransfer() {
    if (!editor?.clearing || reconciling || holdingsSync.invalidBook || holdingsSync.pending || holdingsSync.undoPending) return;
    const key = stockStorageKey(editor.stock);
    if (JSON.stringify(holdings[key]) !== JSON.stringify(editor.clearing)) {
      setEditor({ ...editor, clearing: holdings[key], error: "持仓已变化，请核对最新数量和成本。" });
      return;
    }
    setReconciling(true);
    try {
      await submitHoldingChanges({ updates: {}, transfers: [key], watch: [editor.stock], rejected: [] },
        { userId: user?.id, revision: holdingsSync.revision, watchlist }, setWatchlist, commitHoldings);
      setEditor((current) => current === editor ? null : current);
      setNotice(`${key} 已加入自选，清仓结果请核对持仓回执。`);
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : "无法确认自选，持仓已保留。";
      setEditor((current) => current === editor ? { ...editor, error } : current);
      setNotice(error);
    } finally {
      setReconciling(false);
    }
  }

  const sortedWatchlist = useMemo(
    () => sortPortfolioWatchlist(workspaceView === "holdings" ? portfolioStocks.filter((stock) => holdings[stockStorageKey(stock)]) : watchlist, holdings, quotes, sortBy),
    [holdings, quotes, sortBy, portfolioStocks, watchlist, workspaceView],
  );

  const portfolioInsights = useMemo(
    () => buildPortfolioInsights(portfolioStocks, holdings, quotes, feedQuotes),
    [holdings, quotes, portfolioStocks, feedQuotes],
  );

  const usdCny = automaticFx
    ? fx.stale || fx.quote?.freshness === "stale" || fx.quote?.pair !== "USD/CNY" ? undefined : validUsdCny(fx.quote.rate)
    : validUsdCny(fxPreference.usdCny);
  const digest = useMemo(
    () => buildPortfolioWorkbenchDigest(portfolioStocks, holdings, quotes, usdCny, feedQuotes),
    [portfolioStocks, holdings, quotes, usdCny, feedQuotes],
  );
  const reviews = useMemo(() => new Map(digest.holdings.map((position) => [position.key, position])), [digest]);
  const loadingCount = portfolioStocks.filter((stock) => {
    const quote = quotes[stockStorageKey(stock)];
    return quote?.status === "loading" || quote?.dailyFetch === "loading";
  }).length;
  // A retained, reviewed close can look ready throughout a refresh. Only the
  // current stock list and batch can release the button, including on failure.
  const refreshing = portfolioStocks.length > 0 && (completedBatch?.stocks !== portfolioStocks
    || completedBatch.version !== refreshVersion || loadingCount > 0);
  const holdingStocks = useMemo(() => portfolioStocks.filter((stock) => Object.hasOwn(holdings, stockStorageKey(stock))), [portfolioStocks, holdings]);
  const observations = useMemo(() => portfolioStocks.flatMap((stock) => {
    const key = stockStorageKey(stock);
    const quote = quotes[key];
    if (!quote || quote.retainedClose || quote.quoteRefreshFailed || quote.priceReview?.issue) return [];
    const minute = buildSignalObservation(key, "1m", currentMinuteSignals(quote));
    if (minute) {
      annotateMinuteObservation(minute, quote, marketOf(stock));
      if (quote.book?.date === quote.date) minute.book = quote.book;
    }
    const daily = quote.dailyFetch === "ready" && !quote.dailyHistoryRetained ? buildSignalObservation(key, "1d", quote.dailySignals) : undefined;
    return [minute, daily].filter((entry) => entry !== undefined);
  }), [portfolioStocks, quotes]);
  const timeline = useHoldingSignalTimeline(user?.id, observations);
  const now = new Date();
  const evidenceByKey = workspaceView === "holdings" ? Object.fromEntries(holdingStocks.map((stock) => {
    const key = stockStorageKey(stock);
    return [key, buildHoldingRowEvidence(quotes[key] ?? emptyQuote, marketOf(stock), timeline.overview?.highlights[key], now)];
  })) : {};
  const levelFilter = workspaceView === "holdings" && holdingLevelOptions.find(({ key }) => key === holdingFilter);
  const levelResults = levelFilter ? filterHoldingLevels(sortedWatchlist, evidenceByKey, levelFilter.key) : null;
  const quoteCoverage = useMemo(() => buildQuoteCoverage(portfolioStocks, feedQuotes), [portfolioStocks, feedQuotes]);
  const holdingCoverage = useMemo(() => buildQuoteCoverage(holdingStocks, datedFeeds), [holdingStocks, datedFeeds]);
  const sessionProfits = useMemo(() => buildSessionProfits(holdings, earningsQuotes, holdingCoverage.dates), [holdings, earningsQuotes, holdingCoverage.dates]);
  const listView = workspaceView === "holdings" ? "holdings" : "watchlist";
  const listQuery = listQueries[listView];
  const setListQuery = (value: string) => setListQueries((current) => ({ ...current, [listView]: value }));
  const filteredStocks = levelResults?.visible ?? (listView === "holdings" ? sortedWatchlist.filter((stock) => {
    if (holdingFilter === "unpriced") return digest.totals.byCurrency[currencyOf(stock)].missing.includes(stock.code);
    if (holdingFilter === "provisional") return sessionProfits[marketOf(stock)].provisional?.some(({ code }) => code === stock.code);
    return matchesHoldingFilter(evidenceByKey[stockStorageKey(stock)], holdingFilter);
  }) : sortedWatchlist);
  const query = listQuery.trim().toUpperCase();
  const visibleStocks = query ? filteredStocks.filter((stock) =>
    stock.name.toUpperCase().includes(query) || stock.code.toUpperCase().includes(query)
    || (query.startsWith("US:") && stockStorageKey(stock).startsWith(query))) : filteredStocks;
  const showStockList = () => {
    stockListRef.current?.focus({ preventScroll: true });
    stockListRef.current?.scrollIntoView({ block: "start" });
  };
  const pricedCount = quoteCoverage.rows.filter((row) => row.kind !== "missing" && row.kind !== "pending").length;
  const quotePending = quoteCoverage.rows.filter((row) => row.kind === "pending").length;
  const quoteFailures = quoteCoverage.rows.filter(({ key }) => feedQuotes[key]?.realtimeFetch === "error").length;
  const brief = <PortfolioDecisionBrief summary={portfolioInsights} newsFailed={digest.newsCoverage.failed} />;

  return (
    <main className={styles.page}>
      <SiteBanner
        activePage="portfolio"
        appearance={appearance}
        onToggleAppearance={toggleAppearance}
        onOpenStock={onOpenStock}
        onAddStock={(stock, existed) => setNotice({ stock, existed })}
        statusText={portfolioStocks.length ? `有价 ${pricedCount}/${portfolioStocks.length}${quotePending ? ` · 等待 ${quotePending}` : ""}${quoteFailures ? ` · 拉取失败 ${quoteFailures}` : ""}` : "等待行情"}
      />

      <div className={styles.content} id="portfolio-top">
        <header className={styles.workspaceHeading}>
          <h1>我的工作台</h1>
          {hydrated && workspaceView === "watchlist" && watchlist.length > 0 &&
            <button type="button" className={styles.addStock} onClick={openWatchlistSearch}>
              <span aria-hidden="true">＋</span> 搜索并添加
            </button>}
          {hydrated && workspaceView === "holdings" && holdingStocks.length > 0 &&
            <nav className={styles.holdingJumps} aria-label="持仓快捷导航">
              <button type="button" onClick={showStockList}>查看持仓明细 ↓</button>
              <a href="#holding-signals" onClick={(event) => {
                // Revisiting the same fragment doesn't fire hashchange.
                if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
                  const timeline = document.querySelector<HTMLDetailsElement>("#holding-signals > details");
                  if (timeline) timeline.open = true;
                }
              }}>持仓信号与时间线 ↓</a>
            </nav>}
          {hydrated && user && !holdingsSync.invalidBook && workspaceView === "holdings" && !holdingStocks.length &&
            <nav className={styles.holdingJumps} aria-label="开始记录持仓">
              <button type="button" className={styles.addStock}
                onClick={() => watchlist.length === 1 ? openEditor(watchlist[0]) : setChoosingPosition(true)}>记第一笔</button>
              <button type="button" disabled={reconciling} onClick={() => holdingsFileRef.current?.click()}>批量导入</button>
            </nav>}
        </header>
        {active && hydrated && user && !holdingsSync.invalidBook && holdingStocks.length > 0 &&
          <RiskCoverage holdings={holdings} quotes={quotes} feeds={feedQuotes} paused={holdingsSync.pending || holdingsSync.undoPending}
            retry={(key, target) => {
              const stock = holdingStocks.find(stock => stockStorageKey(stock) === key);
              if (stock) retryFeed(stock, target);
            }} />}
        <WorkspaceTabs id="portfolio" label="工作台视图" value={workspaceView} onChange={selectPortfolioTab} tabs={[
          { id: "watchlist", label: "自选", panel: "positions", count: watchlist.length },
          { id: "holdings", label: "持仓", panel: "positions", count: Object.keys(holdings).length },
          { id: "earnings", label: "收益记录" },
          { id: "review", label: "研究复核" },
        ]} />

        {holdingsSync.invalidBook && <div className={styles.bookWarning} role="alert">
          <span>账户持仓记录异常。仅显示可读取的记录，已暂停组合汇总和新增收益记录。</span>
          <Link href="/account#data-heading">导出原件与逐项修复</Link>
          <button type="button" onClick={() => void holdingsSync.verify(true)}>重新核对服务器</button>
          {holdingsSync.verifyMessage && <span>{holdingsSync.verifyMessage}</span>}
        </div>}

        <WorkspacePanel id="portfolio" view="earnings" active={workspaceView}>
          <PortfolioEarnings holdings={holdings} recorder={earningsRecorder}
            review={hydrated && active && user && workspaceView === "earnings" && !holdingsSync.invalidBook ? {
              checksFor: day => earningsChecks(day, earningsRecorder.current[day.currency], holdings, earningsQuotes, holdingsSync.closed),
              openHolding: key => {
                const stock = holdingStocks.find(item => stockStorageKey(item) === key);
                if (stock) openEditor(stock);
              },
              openPrice: key => onOpenStock(key, "market"),
              executions: day => <ExecutionPreview key={`${user.id}-${day.date}-${day.currency}`} selectedDay={day}
                userId={user.id} sync={holdingsSync} busy={reconciling || !!csv} />,
            } : undefined} />
        </WorkspacePanel>
        <WorkspacePanel id="portfolio" view="review" active={workspaceView}>
          <div id="portfolio-decisions" tabIndex={-1}>
            {!holdingsSync.invalidBook && <>
              {!portfolioInsights.positioned && brief}
              <PortfolioWorkbenchSummary active={reviewActive} digest={digest} insights={portfolioInsights} usdCny={usdCny} watchlist={portfolioStocks} onOpenStock={onOpenStock} onAddStock={addResolvedStock} onRetryNews={async (stock) => { await loadNews(stock, new AbortController().signal); }} />
              {!!portfolioInsights.positioned && brief}
            </>}
            <GlobalMarketPulse feed={globalFeed} onRetry={() => void loadGlobalFeed()} />
          </div>
        </WorkspacePanel>
        <WorkspacePanel id="portfolio" panel="positions" view={workspaceView === "holdings" ? "holdings" : "watchlist"} active={workspaceView}>
          <div id="portfolio-overview" className={styles.holdingsOverview} data-empty={!holdingStocks.length} hidden={workspaceView !== "holdings"} tabIndex={-1}>
            {!holdingsSync.invalidBook && <FxConversionPanel totals={digest.totals} preference={fxPreference} sessionProfits={sessionProfits}
              fx={fx} rate={usdCny} automatic={automaticFx} onModeChange={setAutomaticFx} onChange={setFxPreference} onCommit={changeFxPreference}
              onInspect={(filter) => {
                setHoldingFilter(filter);
                setListQuery("");
                showStockList();
              }} />}
          </div>
          {hydrated && active && user && workspaceView === "holdings" && !holdingsSync.invalidBook &&
            <ExecutionPreview key={user.id} userId={user.id} sync={holdingsSync} busy={reconciling || !!csv} />}
          <div className={styles.monitorBar}>
          {hydrated && user && workspaceView === "holdings" && holdingStocks.length > 0 && !holdingsSync.invalidBook &&
            <PortfolioRiskPanel key={`risk:${user.id}`} holdings={holdings} quotes={quotes} feedQuotes={feedQuotes}
              paused={holdingsSync.pending || holdingsSync.undoPending}
              open={key => onOpenStock(key, undefined, holdingStocks.map(stockRouteKey))} />}
          {hydrated && user && (workspaceView === "holdings" || portfolioStocks.length > 0 || holdingsSync.closed.length > 0 ||
            holdingsSync.pending || holdingsSync.invalidBook) && <PositionMonitor sync={holdingsSync} stocks={holdingStocks} watchlist={watchlist}
            quotes={quotes} evidence={evidenceByKey} monitoring={workspaceView === "holdings"}
            open={key => onOpenStock(key, undefined, holdingStocks.map(stockRouteKey))} />}
          {hydrated && user && <PriceMonitors key={user.id} stocks={portfolioStocks} holdings={holdings} quotes={quotes}
            paused={holdingsSync.invalidBook || holdingsSync.pending || holdingsSync.undoPending}
            positions={workspaceView === "holdings"} userId={user.id} />}
          </div>
        <section ref={stockListRef} className={`${styles.watchlistCard} ${styles.chapterAnchor}`} id="watchlist" tabIndex={-1}
          data-view={workspaceView} data-empty={!sortedWatchlist.length}>
          <header className={styles.listHeader}>
            <div>
              <h2>{workspaceView === "holdings" ? "我的持仓" : "我的自选股"}</h2>
              {sortedWatchlist.length > 0 && <span>{sortedWatchlist.length} 只 · 按交易时段刷新</span>}
              {pageRefreshAt && sortedWatchlist.length > 0 ? <span>页面刷新 <time dateTime={pageRefreshAt}>{new Date(pageRefreshAt).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" })}</time> 北京时间</span> : null}
            </div>
            <div className={styles.listActions} role="group" aria-label={listView === "holdings" ? "持仓操作" : "自选操作"}>
              <label>排序
                <AppSelect aria-label={workspaceView === "holdings" ? "持仓排序" : "自选股排序"} value={sortBy} onChange={(event) => setSortBy(event.target.value as typeof sortBy)}>
                  <SelectOption value="custom">默认顺序</SelectOption>
                  <SelectOption value="signal">证据状态</SelectOption>
                  <SelectOption value="capital">资金强度（百分比）</SelectOption>
                  <SelectOption value="change">涨跌幅</SelectOption>
                  <SelectOption value="profit">持仓收益率</SelectOption>
                </AppSelect>
              </label>
              <input ref={holdingsFileRef} className={styles.srOnly} type="file" accept=".csv,text/csv" aria-label="导入持仓 CSV" disabled={holdingsSync.invalidBook || workspaceView !== "holdings"} onChange={(event) => { const file = event.target.files?.[0]; if (file) void importPositions(file); }} />
              {workspaceView === "holdings" ? <><button type="button" disabled={reconciling || holdingsSync.invalidBook} onClick={() => holdingsFileRef.current?.click()} title="导入持仓 CSV"><ImportIcon />导入持仓</button>
              <button type="button" onClick={exportPositions} disabled={holdingsSync.invalidBook} title={holdingStocks.length ? "导出可编辑的持仓 CSV" : "下载空白持仓 CSV 模板"}><ExportIcon />{holdingStocks.length ? "导出持仓" : "下载模板"}</button></> : null}
              <button type="button" className={styles.refreshQuotes} data-portfolio-refresh="" aria-busy={refreshing}
                onClick={() => setRefreshVersion(refreshVersion + 1)} disabled={!portfolioStocks.length || refreshing}>
                <RefreshIcon />{refreshing ? "更新中" : "刷新行情"}
              </button>
            </div>
          </header>

          {!holdingsSync.invalidBook && csv && csv.userId === user?.id ? (
            <div hidden={workspaceView !== "holdings"}>
              <HoldingImportPreview key={csv.id} csv={csv.data} filename={csv.filename} holdings={holdings} watchlist={watchlist}
                active={active && workspaceView === "holdings"}
                revision={holdingsSync.revision} pending={holdingsSync.pending || holdingsSync.undoPending} busy={reconciling}
                lookupName={lookupHoldingName} onCancel={() => setCsv(null)} onCommit={confirmImport} />
            </div>
          ) : null}
          {workspaceView === "holdings" && !holdingsSync.invalidBook && !csv &&
            <p className={styles.csvGuide}>平均成本按原币填写。市场与币种可选填 CN / CNY 或 US / USD，旧四列模板仍可用。</p>}
          {workspaceView === "holdings" ? <HoldingSyncReceipt sync={holdingsSync} /> : null}
          {workspaceView === "holdings" && !csv && csvReceipt && csvReceipt.userId === user?.id
            && !holdingsSync.invalidBook && !holdingsSync.pending && csvReceipt.revision === holdingsSync.revision ? <p role="status">
              服务器持仓 v{csvReceipt.revision} · {csvReceipt.complete ? "与核对后的导入值一致" : "本次 CSV 仅部分匹配"} ·
              {" "}有效记录匹配 {csvReceipt.matched}/{csvReceipt.total} 只 · 账户额外保留 {csvReceipt.extra} 只 · 文件错误 {csvReceipt.rejected} 行
            </p> : null}
          {sortedWatchlist.length > 0 && <div className={styles.listTools} role="group" aria-label={listView === "holdings" ? "持仓查找与行情覆盖" : "自选查找与行情覆盖"}>
            <label className={styles.listSearch}>
              <span>查找</span>
              <input type="search" aria-label={listView === "holdings" ? "查找持仓" : "查找自选股"} placeholder="输入名称或代码"
                value={listQuery} onChange={(event) => setListQuery(event.target.value)} />
            </label>
            {query && <span role="status">匹配 {visibleStocks.length}/{filteredStocks.length} 只</span>}
            {listView === "holdings" && <label>快速筛选 <AppSelect value={holdingFilter} onChange={(event) => setHoldingFilter(event.target.value as ListFilter)}>
              <SelectOption value="all">全部持仓</SelectOption>
              <SelectOption value="unpriced">未估值</SelectOption>
              <SelectOption value="provisional">暂估未计入</SelectOption>
              <SelectOption value="recent">刚反转 · 30 个交易分钟内</SelectOption>
              {holdingLevelOptions.map(({ key, label }) => <SelectOption key={key} value={key}>距{label} ±2%</SelectOption>)}
              <SelectOption value="data">数据异常</SelectOption>
            </AppSelect></label>}
            {listView === "holdings" && holdingFilter !== "all" && <span role="status">
              参与 {holdingStocks.length} · {levelResults && `可判 ${levelResults.evaluated} · `}命中 {filteredStocks.length} · 排除 {holdingStocks.length - filteredStocks.length}
            </span>}
            {(query || (listView === "holdings" && holdingFilter !== "all")) &&
              <button type="button" className={styles.resetFilter} onClick={() => {
                setListQuery("");
                if (listView === "holdings") setHoldingFilter("all");
              }}>{listView === "holdings" ? "显示全部持仓" : "显示全部自选"}</button>}
            <QuoteCoverageSummary stocks={sortedWatchlist} quotes={feedQuotes} onRetry={retryFeed} />
          </div>}
          {levelResults && <div className={styles.holdingFilter}>
              <div className={styles.filterBreakdown}>
                <span>超出 ±2% 范围 {levelResults.outside.length} 只 · 暂不可判 {levelResults.undecided.length} 只</span>
                {Array.from(levelResults.reasons, ([label, count]) => <span key={label}>{label} {count}</span>)}
              </div>
              {levelResults.undecided.length || levelResults.outside.length ? <details className={styles.filterDetails}>
                <summary>逐只查看排除原因</summary>
                {levelResults.undecided.map(({ stock, reason }) => <p key={stockStorageKey(stock)}>{stock.name} {stock.code} · 暂不可判 · {reason}</p>)}
                {levelResults.outside.map(({ stock, distancePct }) => <p key={stockStorageKey(stock)}>{stock.name} {stock.code} · 超出范围 · 距关键位 {signedPercent(distancePct)}</p>)}
              </details> : null}
              <span>距离 =（已核验现价 ÷ 关键位 − 1）× 100%，按未舍入值判断</span>
          </div>}
          {sortedWatchlist.length ? (
            <>
              {visibleStocks.length ? <PortfolioStockList reviews={holdingsSync.invalidBook ? undefined : reviews} view={workspaceView === "holdings" ? "holdings" : "watchlist"} stocks={visibleStocks} quotes={quotes} holdings={holdings} emptyQuote={emptyQuote}
                receiptFor={receiptFor}
                feedQuotes={feedQuotes}
                referenceDates={(workspaceView === "holdings" ? holdingCoverage : quoteCoverage).dates}
                evidenceByKey={evidenceByKey} expandedHoldings={expandedHoldings}
                onToggleHolding={(key, open) => setExpandedHoldings((current) => !!current[key] === open ? current : { ...current, [key]: open })}
                onOpen={(stock) => onOpenStock(stockRouteKey(stock), undefined, visibleStocks.map(stockRouteKey))}
                onOpenPrediction={(stock) => onOpenStock(stockRouteKey(stock), "models", visibleStocks.map(stockRouteKey))}
                onEdit={openEditor} onRemove={removeStock} onRetry={retryFeed} />
                : <p className={styles.filterEmpty}>{query && filteredStocks.length
                  ? "名称或代码未匹配当前列表。"
                  : levelResults?.undecided.length
                  ? levelResults.evaluated
                    ? `可判的 ${levelResults.evaluated} 只均超出 ±2%，另有 ${levelResults.undecided.length} 只待核验。`
                    : "所有持仓均待核验，暂时无法判断是否接近关键位。"
                  : "没有持仓符合当前筛选。"}</p>}
            </>
          ) : (
            <div className={styles.emptyState}>
              <svg className={styles.emptyArtwork} aria-hidden="true" viewBox="0 0 132 88" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 55a36 36 0 0 1 36-36h40a29 29 0 0 1 0 58H30A22 22 0 0 1 8 55Z" fill="var(--accent-soft)" stroke="none" />
                <rect x="23" y="10" width="80" height="56" rx="8" fill="var(--portfolio-surface-solid)" />
                <path d="M23 23h80M32 16.5h2m5 0h2M33 53l14-14 13 8 20-16" />
                <path d="M73 31h7v7" />
                <g stroke="var(--teal)">
                  <circle cx="96" cy="58" r="16" fill="var(--portfolio-surface-solid)" />
                  <path d="M108 70l9 9" strokeWidth="5" />
                  <path d="M89 58h14m-7-7v14M113 19h8m-4-4v8" />
                </g>
              </svg>
              <h3>{workspaceView === "holdings" ? holdingsSync.invalidBook ? "暂无可读取的持仓" : "尚未记录持仓" : "从一只关注的股票开始"}</h3>
              <p>{workspaceView === "holdings" ? holdingsSync.invalidBook ? "请先核对账户持仓记录。" : "点击上方「记第一笔」选择证券，或下载模板填写股数和原币平均成本后导入。" : "搜索沪深 A 股或美股，也可以点击下方股票直接加入自选。"}</p>
              {hydrated && workspaceView === "watchlist" && (
                <button type="button" className={styles.addStock} onClick={openWatchlistSearch}>
                  <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round"><circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" /></svg>
                  搜索第一只股票
                </button>
              )}
              {workspaceView === "holdings" ? <a className={styles.goToWatchlist} href="#watchlist">前往自选</a> : null}
              {workspaceView === "watchlist" ? <div className={styles.exampleStocks}>
                {searchExamples.map((item) => <button key={item.code} type="button" aria-label={`将${item.name} ${item.code} 加入自选`}
                  onClick={() => addResolvedStock({ ...item, addedAt: new Date().toISOString() })}>
                  <strong>{item.name}</strong><span>{item.market === "US" ? "美股" : "A 股"} · {item.code}</span><em>＋ 自选</em>
                </button>)}
              </div> : null}
            </div>
          )}
        </section>
        <div hidden={workspaceView !== "holdings"}><HoldingSignals userId={user?.id} stocks={portfolioStocks} quotes={quotes} sync={timeline}
          active={active && workspaceView === "holdings"}
          onOpen={(code, order, minute) => onOpenStock(code, "market", order, minute)} /></div>
        </WorkspacePanel>

        <footer className={styles.footer}>
          <span>持仓同步到账户。行情与模型预测可能延迟。</span>
          <span>仅供研究参考，不构成投资建议。</span>
        </footer>
      </div>

      {choosingPosition && active && workspaceView === "holdings" && <HoldingStockPicker watchlist={watchlist}
        onClose={() => setChoosingPosition(false)}
        onPick={stock => {
          if (editorDirty && !window.confirm("换股将放弃当前未保存的持仓修改，确定换股？")) return;
          setChoosingPosition(false);
          openEditor(stock);
          if (editor) window.requestAnimationFrame(() => {
            if (!positionModalRef.current?.contains(document.activeElement)) positionEditorInitialFocusRef.current?.focus({ preventScroll: true });
          });
        }} />}
      {editor ? (
        <div className={styles.modalBackdrop} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) requestEditorClose(); }}>
          <form
            ref={positionModalRef}
            className={styles.positionModal}
            role="dialog"
            aria-modal="true"
            aria-labelledby="position-title"
            onSubmit={(event) => { event.preventDefault(); if (!editor.clearing) savePosition(); }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                requestEditorClose();
              } else if (event.key === "Tab") {
                const focusableElements = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(dialogFocusableSelector));
                const currentIndex = focusableElements.findIndex((element) => element === document.activeElement);
                const nextIndex = event.shiftKey
                  ? (currentIndex <= 0 ? focusableElements.length - 1 : currentIndex - 1)
                  : (currentIndex < 0 || currentIndex === focusableElements.length - 1 ? 0 : currentIndex + 1);
                event.preventDefault();
                focusableElements[nextIndex]?.focus();
              } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
                event.preventDefault();
                savePosition();
              }
            }}
          >
            <header>
              <div className={styles.modalIdentity}>
                <span className={styles.stockAvatar} aria-hidden="true">{editor.stock.name.slice(0, 1)}</span>
                <div><p>编辑持仓</p><h2 id="position-title">{editor.stock.name}</h2><small>{editor.stock.code} · {marketLabel(marketOf(editor.stock))}</small></div>
              </div>
              {!editor.base && workspaceView === "holdings" && <button className={styles.switchStock} type="button"
                onClick={() => setChoosingPosition(true)}>换股</button>}
              <button className={styles.modalClose} type="button" onClick={requestEditorClose} aria-label="关闭编辑持仓">×</button>
            </header>
            {editor.clearing ? <div className={styles.positionPreview} role="alert">
              <span>确认清空 {stockStorageKey(editor.clearing)}？</span>
              <strong>{editor.clearing.shares} 股 × {editor.clearing.cost} {currencyOf(editor.clearing)}</strong>
              <small>成本合计 {formatCurrency(editor.clearing.shares * editor.clearing.cost, currencyOf(editor.clearing))}。清仓后归档持仓和关联流水，保留已有自选，可在本页撤销最近一次清空。</small>
              {!watchlist.some((stock) => stockStorageKey(stock) === stockStorageKey(editor.stock)) ?
                <button type="button" className={styles.cancelButton} disabled={reconciling || holdingsSync.invalidBook || holdingsSync.pending || holdingsSync.undoPending || watchlist.length >= maxWatchlistSize}
                  onClick={() => void confirmTransfer()}>{watchlist.length >= maxWatchlistSize ? "自选已满，无法转入" : reconciling ? "正在核对…" : "确认清仓并转自选"}</button> : null}
            </div> : <><TradeFields value={editor.trade} holding={editor.base} onChange={trade => {
              const fill = trade.mode === "buy" || trade.mode === "sell" || trade.mode === "included";
              setEditor({ ...editor, trade, error: "", ...(trade.mode === editor.trade.mode ? {} : {
                shares: fill ? "" : String(editor.base?.shares ?? ""), cost: fill ? "" : holdingCostText(editor.base?.cost),
              }) });
            }} /><div className={styles.positionFields} role="group" aria-label={editor.trade.mode === "balance" ? "持仓数量与成本" : "成交数量与价格"}>
              <label><span>{editor.trade.mode === "balance" ? "持股数量" : "成交股数"}</span><div><input ref={positionEditorInitialFocusRef} inputMode="numeric" value={editor.shares} onChange={(event) => setEditor({ ...editor, shares: event.target.value, error: "" })} placeholder="例如 1000" /><em>股</em></div></label>
              <label><span>{editor.trade.mode === "balance" ? "平均成本价" : "成交单价"}</span><div><b>{currencyOf(editor.stock) === "USD" ? "$" : "¥"}</b><input inputMode="decimal" value={editor.cost} onChange={(event) => setEditor({ ...editor, cost: event.target.value, error: "" })} placeholder="例如 12.50" /><em>{currencyOf(editor.stock) === "USD" ? "美元" : "元"}</em></div></label>
            </div>
            <div className={styles.positionPreview}>
              <span>{editor.trade.mode === "balance" ? "预计持仓成本" : "本笔成交额"}</span>
              <strong>{inputs && !inputs.error ? formatCurrency(inputs.shares * inputs.cost, currencyOf(editor.stock)) : "—"}</strong>
              <small role="status">{(editor.shares && inputs?.sharesError) || (editor.cost && inputs?.costError) || "仅为试算，保存后再核对行情。"}</small>
            </div></>}
            {holdingsSync.invalidBook || editor.error ? <p className={styles.modalError} role="alert">{holdingsSync.invalidBook ? "持仓记录不完整，已暂停写入。" : editor.error}</p> : null}
            <footer>
              {holdings[stockStorageKey(editor.stock)] ? <button className={styles.clearButton} type="button" onClick={clearPosition} disabled={reconciling || holdingsSync.invalidBook || holdingsSync.pending || holdingsSync.undoPending}>{editor.clearing ? "确认清空" : "清空持仓"}</button> : <span />}
              {editor.clearing ? <button type="button" className={styles.cancelButton} onClick={() => setEditor({ ...editor, clearing: undefined, error: "" })}>返回编辑</button>
                : <div><button className={styles.cancelButton} type="button" onClick={requestEditorClose}>取消</button><button className={styles.saveButton} type="submit" disabled={reconciling || holdingsSync.invalidBook || holdingsSync.pending || holdingsSync.undoPending}>保存持仓</button></div>}
            </footer>
          </form>
        </div>
      ) : null}

      {notice ? (
        <div className={styles.toast} role="status">
          <span>{typeof notice === "string" ? notice : `${notice.stock.name} ${stockStorageKey(notice.stock)} · ${notice.existed ? "自选已置顶" : "自选股"} · ${receiptFor(notice.stock) || "等待确认"}`}</span>
          {removedStock ? <button type="button" onClick={() => void undoRemove()}>撤销移除自选</button> : null}
          <button type="button" aria-label="关闭通知" onClick={() => { setNotice(""); setRemovedStock(null); }}>×</button>
        </div>
      ) : null}
    </main>
  );
}

function QuoteCoverageSummary({ stocks, quotes, onRetry }: {
  stocks: WatchlistStock[]; quotes: Record<string, PortfolioQuote>;
  onRetry: (stock: WatchlistStock, target: PortfolioRetryTarget) => void;
}) {
  const { items, dates, direct, daily, verified, retained, minute, dailyFailed, dailyLoading } = summarizePortfolioFeeds(stocks, quotes);
  const older = items.filter(row => row.kind === "stale" || row.kind === "previous");
  const waiting = items.filter(item => item.daily && item.feeds.waitingForClose).length;
  const issues = items.filter(item => item.feeds.retained || !item.direct || !item.daily || !item.minute || item.kind === "unverified"
    || item.kind === "stale" || item.kind === "previous" || (item.feeds.daily.state === "pending" && !item.feeds.waitingForClose));
  return <details className={styles.quoteCoverage}>
    <summary>
      <span className={styles.coverageCounts}>
        <span className={styles.coverageScope}>本次取得</span>
        <span>报价 <b data-partial={direct < items.length}>{direct}/{items.length}</b></span>
        <span>日 K <b data-partial={daily < items.length}>{daily}/{items.length}</b></span>
        <span>分钟 K <b data-partial={minute < items.length}>{minute}/{items.length}</b></span>
      </span>
      {waiting > 0 && <span className={styles.coverageWait}>待收盘 {waiting} 只</span>}
      {dailyFailed > 0 && <span className={styles.feedFailure}>日 K 失败 {dailyFailed} 只</span>}
      {dailyLoading > 0 && <span className={styles.coverageWait}>日 K 加载中 {dailyLoading} 只</span>}
      {older.length > 0 && <span className={styles.coverageOld}>旧价或此前交易日 {older.length} 只</span>}
      <span className={styles.coverageAction}>{issues.length ? `核对 ${issues.length} 只` : "查看说明"}</span>
    </summary>
    <p>{[dates.CN ? `A 股最近报价日 ${dates.CN}` : "", dates.US ? `美股最近报价日 ${dates.US}` : ""].filter(Boolean).join(" · ") || "等待各市场有效报价"}</p>
    <p>日 K 已定稿 <b>{verified}/{items.length}</b>{retained > 0 && `（含同交易日沿用核验 ${retained} 只）`} · 估值和收益另行核验</p>
    <p>按筛选前的全部证券统计。沿用旧值不计入本次独立报价、日 K 和连续分钟 K 的成功数。</p>
    {waiting > 0 && <p>{waiting} 只已取得历史日 K，等待交易所收盘后核验当日数据，无需手动重试。</p>}
    {issues.length > 0 && <div className={styles.feedIssues} role="region" aria-label="逐只行情核对" tabIndex={0}>
      {issues.map(({ key, stock, feeds, retryDaily, retryRealtime }) => {
        const quote = quotes[key];
        return <div className={styles.feedIssue} key={key}>
          <strong>{stock.name} {stock.code}</strong>
          <span>{feeds.quote.label}{feeds.quote.dataTime && ` · ${feeds.quote.dataTime}`} · {quote?.dailyFetch === "loading" ? "日 K 加载中" : feeds.daily.label}
            {quote?.dailyError && `（${quote.dailyError}）`} · {feeds.minute.label}
            {feeds.daily.state === "pending" && feeds.daily.finality && <small>{feeds.daily.finality}</small>}</span>
          {(retryDaily || retryRealtime) && <div className={styles.feedActions}>
            {retryDaily && <button type="button" onClick={() => onRetry(stock, "daily")} aria-label={`重试 ${stock.code} 日 K`}>重试日 K</button>}
            {retryRealtime && <button type="button" onClick={() => onRetry(stock, "realtime")} aria-label={`重试 ${stock.code} 报价和分钟 K`}>重试报价与分钟</button>}
          </div>}
        </div>;
      })}
    </div>}
  </details>;
}

const fxClock = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  hourCycle: "h23", timeZone: "Asia/Shanghai",
});

function fxTime(value: string) {
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? fxClock.format(instant) : "时间未知";
}

function FxConversionPanel({
  totals,
  preference,
  sessionProfits,
  fx,
  rate,
  automatic,
  onModeChange,
  onChange,
  onCommit,
  onInspect,
}: {
  totals: PortfolioTotals;
  preference: FxPreference;
  sessionProfits: ReturnType<typeof buildSessionProfits>;
  fx: ReturnType<typeof useUsdCny>;
  rate: number | undefined;
  automatic: boolean;
  onModeChange: (automatic: boolean) => void;
  onChange: (value: FxPreference) => void;
  onCommit: () => void;
  onInspect: (filter: CoverageFilter) => void;
}) {
  const [returnMarket, setReturnMarket] = useState("MARKETS");
  const validRate = rate != null;
  const selectedMarket = validRate ? returnMarket : "MARKETS";
  const converted = validRate ? convertPortfolioTotalsToCny(totals.byCurrency, rate) : null;
  const cny = totals.byCurrency.CNY;
  const usd = totals.byCurrency.USD;
  const cnyReady = cny.costValue > 0 || cny.marketValue > 0;
  const usdReady = usd.costValue > 0 || usd.marketValue > 0;
  const missing = [...cny.missing, ...usd.missing];
  const priced = cny.priced + usd.priced;
  const aggregateReady = converted != null && priced > 0;
  const quote = fx.quote?.pair === "USD/CNY" ? fx.quote : null;
  const delayed = quote?.freshness === "delayed";
  const activeSessions = [sessionProfits.CN, sessionProfits.US].filter((market) => market.positioned);
  const counted = sessionProfits.CN.priced + sessionProfits.US.priced;
  const byTrade = (sessionProfits.CN.byTrade ?? 0) + (sessionProfits.US.byTrade ?? 0);
  const provisionalCount = activeSessions.reduce((sum, session) => sum + (session.provisional?.length ?? 0), 0);
  const crossDate = new Set(activeSessions.map(({ date }) => date).filter(Boolean)).size > 1;
  const combinedDayProfit = !crossDate && activeSessions.length && activeSessions.every((market) => market.date && market.priced === market.positioned) && validRate
    ? (sessionProfits.CN.profit ?? 0) + (sessionProfits.US.profit ?? 0) * rate
    : null;
  const marketCards = [
    { key: "CNY", title: "A 股", subtitle: "人民币资产", badge: "A", totals: cny, ready: cnyReady, currency: "CNY" as const, session: sessionProfits.CN },
    { key: "USD", title: "美股", subtitle: "美元资产", badge: "US", totals: usd, ready: usdReady, currency: "USD" as const, session: sessionProfits.US },
  ];

  return (
    <section className={styles.returnsSummary} aria-labelledby="portfolio-returns-title">
      <header className={styles.returnsHeader}>
        <div>
          <h2 id="portfolio-returns-title">收益汇总</h2>
          <small>{totals.positioned} 只持仓 · 共跟踪 {totals.tracked} 只证券</small>
        </div>
        <div className={styles.returnsHeaderMeta}>
          <span data-partial={priced < totals.positioned}>价格估值 {priced}/{totals.positioned}
            <progress value={priced} max={totals.positioned || 1} aria-hidden="true" />
          </span>
          <span data-partial={counted < totals.positioned}>交易日盈亏已计入 {counted}/{totals.positioned}
            <progress value={counted} max={totals.positioned || 1} aria-hidden="true" />
          </span>
          {provisionalCount > 0 && <details className={styles.missingQuotes}>
            <summary>暂估 {provisionalCount} 只 · 未计入</summary>
            <button type="button" className={styles.resetFilter} onClick={() => onInspect("provisional")}>只看暂估持仓 ↓</button>
            {marketCards.map(({ title, currency, session }) => session.provisional?.map(({ code, profit, reason }) =>
              <p key={currency + code}>{title} {code} · {session.date} · 暂估 {signedCurrency(profit, currency)} · {reason}</p>))}
          </details>}
          {missing.length > 0 && <details className={styles.missingQuotes}>
            <summary>未估值 {missing.length} 只</summary>
            <button type="button" className={styles.resetFilter} onClick={() => onInspect("unpriced")}>只看未估值持仓 ↓</button>
            {marketCards.filter(({ totals }) => totals.missing.length).map(({ key, title, totals }) =>
              <p key={key}>{title} · {totals.missing.join("、")}</p>)}
          </details>}
        </div>
        <div className={styles.fxRateField} role="group" aria-label="美元兑人民币汇率" aria-describedby="portfolio-rate-source">
          <div className={styles.fxValue}>
            <b>USD/CNY</b>
            {automatic
              ? <strong>{validRate ? rate : "—"}</strong>
              : <input inputMode="decimal" aria-label="手动美元兑人民币汇率" aria-describedby="portfolio-rate-source" aria-invalid={!validRate}
                  placeholder="输入汇率" value={preference.usdCny}
                  onChange={(event) => onChange({ enabled: true, usdCny: event.target.value.trim(), updatedAt: new Date().toISOString() })}
                  onBlur={onCommit} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />}
          </div>
          <div className={styles.fxActions}>
            <button type="button" aria-pressed={automatic} onClick={() => onModeChange(true)}>自动</button>
            <button type="button" aria-pressed={!automatic} onClick={() => onModeChange(false)}>手动</button>
            {automatic && <button type="button" aria-label="刷新汇率" disabled={fx.loading} onClick={fx.refresh}>
              {fx.loading ? "更新中" : "刷新"}
            </button>}
          </div>
          <div className={styles.fxStatus} id="portfolio-rate-source" data-warning={automatic ? !validRate || delayed || !!fx.error : !validRate}>
            {automatic ? <>
              {quote ? <details>
                <summary>
                  <span>{!validRate ? `旧报价 ${quote.rate} 仅供参考，未折算` : delayed ? "延迟报价 · 参考折算" : "实时报价"} {fxTime(quote.quotedAt)} 北京时间</span>
                  <span>来源</span>
                </summary>
                <span>{quote.source} · 采集 {fxTime(quote.fetchedAt)} 北京时间</span>
              </details> : !fx.error && <span>正在获取汇率，暂按原币展示</span>}
              {fx.error && <span role="status">{fx.error}{!validRate && " · 仅显示原币"}</span>}
            </> : validRate
              ? <span>手动参考汇率 · 录入于 {fxTime(preference.updatedAt)} 北京时间</span>
              : <span>请输入大于 0 且小于 20 的汇率，暂按原币展示</span>}
          </div>
        </div>
      </header>

      <nav className={styles.returnMarketSwitch} aria-label="收益汇总币种">
        {[["MARKETS", "分市场"], ["TOTAL", "人民币折算"]].map(([key, label]) => (
          <button key={key} type="button" aria-pressed={selectedMarket === key} disabled={key === "TOTAL" && !validRate}
            aria-describedby={key === "TOTAL" ? "portfolio-rate-source" : undefined} onClick={() => setReturnMarket(key)}>{label}</button>
        ))}
      </nav>
      <div className={styles.returnsMarkets} data-converted={selectedMarket === "TOTAL"} data-single={activeSessions.length === 1}>
        {selectedMarket === "MARKETS" && marketCards.filter((market) => market.session.positioned).map((market) => (
          <article className={styles.marketReturnCard} key={market.key} data-active="true">
            <header>
              <span className={`${styles.marketBadge} ${market.currency === "USD" ? styles.marketBadgeUsd : styles.marketBadgeCny}`}>{market.badge}</span>
              <div><h3>{market.title}</h3><small>{market.subtitle} · {market.session.positioned} 只</small></div>
              <em>{market.key}</em>
            </header>
            <div className={styles.returnPrimary}>
              <small>{market.totals.missing.length ? `市值小计 · 已估值 ${market.totals.priced}/${market.session.positioned}` : "持仓市值"}</small>
              <strong>{market.totals.priced ? formatCurrency(market.totals.marketValue, market.currency) : "—"}</strong>
              <span>本币全仓成本 {market.ready ? formatCurrency(market.totals.costValue, market.currency) : "—"}</span>
            </div>
            <dl className={styles.returnDetails}>
              <div><dt>{market.totals.missing.length ? "已估值持仓浮动盈亏" : "累计浮动盈亏"}</dt>
                <dd className={toneClass(market.totals.profit)}>{market.totals.priced ? signedCurrency(market.totals.profit, market.currency) : "—"}
                  {market.totals.priced ? <small title={holdingReturnPercent(market.totals.profitPct, true)}>{holdingReturnPercent(market.totals.profitPct)}</small> : null}
                </dd>
                {market.totals.missing.length ? <dd className={styles.returnNote}>未估值 {market.totals.missing.length} 只 · 已估值成本 {market.totals.priced ? formatCurrency(market.totals.pricedCost, market.currency) : "—"}</dd> : null}
              </div>
              <div>
                <dt>{market.session.priced < market.session.positioned ? "交易日浮动盈亏小计" : "交易日浮动盈亏"}</dt>
                <dd className={toneClass(market.session.profit)}>{market.session.profit == null ? "—" : signedCurrency(market.session.profit, market.currency)}</dd>
                <dd className={styles.returnNote}>{market.session.date || "交易日待核验"} · 已计入 {market.session.priced}/{market.session.positioned} 只</dd>
                {market.session.provisional?.length ? <dd className={styles.returnNote}>另有 {market.session.provisional.length} 只暂估，未计入</dd> : null}
                {market.session.profit != null && <dd className={styles.returnNote}>
                  按流水 {market.session.byTrade ?? 0} 只 · 估算 {market.session.priced - (market.session.byTrade ?? 0)} 只
                  {market.session.tradeProfit != null && <> · 当日成交贡献 {signedCurrency(market.session.tradeProfit, market.currency)}</>}
                </dd>}
              </div>
            </dl>
          </article>
        ))}

        {selectedMarket === "TOTAL" && validRate && <article className={`${styles.marketReturnCard} ${styles.totalReturnCard}`} data-active="true">
          <header>
            <span className={`${styles.marketBadge} ${styles.totalBadge}`}>¥</span>
            <div><h3>{missing.length ? "人民币估值小计" : "人民币总计"}</h3><small>{marketCards.filter(({ session }) => session.positioned).map(({ title }) => title).join(" + ")}折算</small></div>
            <em>CNY</em>
          </header>
          <div className={styles.returnPrimary}>
            <small>{missing.length ? `市值小计 · 已估值 ${priced}/${totals.positioned}` : "组合总市值"}</small>
            <strong>{aggregateReady ? formatCurrency(converted.marketValue, "CNY") : "—"}</strong>
            <span>全仓折算成本 {converted && totals.positioned ? formatCurrency(converted.costValue, "CNY") : "—"}</span>
          </div>
          <dl className={styles.returnDetails}>
            <div><dt>{missing.length ? "已估值持仓浮动盈亏" : "累计浮动盈亏折算"}</dt><dd className={aggregateReady ? toneClass(converted.profit) : styles.neutral}>{aggregateReady ? signedCurrency(converted.profit, "CNY") : "—"}{aggregateReady ? <small title={holdingReturnPercent(converted.profitPct, true)}>{holdingReturnPercent(converted.profitPct)}</small> : null}</dd>
              {missing.length ? <dd className={styles.returnNote}>已估值成本 {aggregateReady ? formatCurrency(cny.pricedCost + usd.pricedCost * rate, "CNY") : "—"} · 全仓收益率待估值完整</dd> : null}
            </div>
            <div><dt>{crossDate ? "分交易日盈亏" : combinedDayProfit == null ? "交易日浮动盈亏" : "当日合计 · 估算"}</dt>
              <dd className={toneClass(combinedDayProfit)}>{crossDate ? "日期不同，分别列示" : combinedDayProfit == null ? "待盈亏完整核验与有效汇率" : signedCurrency(combinedDayProfit, "CNY")}</dd>
              {marketCards.filter(({ session }) => session.positioned).map(({ title, currency, session }) =>
                <dd className={styles.returnNote} key={currency}>{title} {session.date || "日期待核验"} · {session.profit == null ? "—" : signedCurrency(session.profit, currency)} · {session.priced}/{session.positioned} 只</dd>)}
              {combinedDayProfit != null ? <dd className={styles.returnNote}>按流水 {byTrade} 只 · 估算 {counted - byTrade} 只</dd> : null}
            </div>
          </dl>
        </article>}
      </div>

      <details className={styles.returnsFormula}>
        <summary>折算与盈亏口径</summary>
        <p>A 股人民币金额 + 美股美元金额 × {rate ?? "有效汇率"}。汇率仅用于展示，原币成本保持不变。</p>
        <p>各市场同日、全部持仓均计入且汇率有效时，才合计交易日盈亏。</p>
        <p>已计入的持仓按证券计数。当日有流水时按成交归因，无当日流水时按隔夜持有估算。暂估、缺报价及未核实的余额不计入。</p>
        {marketCards.filter(({ totals }) => totals.priced).map(({ title, totals, key }) =>
          <p key={key}>{title} 已估值持仓浮动收益率 {holdingReturnPercent(totals.profitPct, true)}</p>)}
      </details>
    </section>
  );
}

function PortfolioDecisionBrief({ summary, newsFailed = 0 }: { summary: PortfolioInsightSummary; newsFailed?: number }) {
  const dataHeadline = summary.tracked ? `本次核验 ${summary.validation.verified}/${summary.tracked}${summary.retained ? ` · 沿用 ${summary.retained} 只` : ""}` : "等待建立自选";
  const dataDetail = summary.tracked
    ? `行情请求成功 ${summary.ready}/${summary.tracked}${summary.failed ? ` · ${summary.failed} 只失败` : ""} · 可估值 ${summary.priced}/${summary.tracked}${summary.retained ? "（含旧报价）" : ""}`
    : "添加股票后会显示来源、时效与完整度";
  const performanceHeadline = summary.bestHolding
    ? `${summary.bestHolding.stockName} · 持仓累计 ${holdingReturnPercent(summary.bestHolding.valuePct)}`
    : summary.strongestMove
      ? `${summary.strongestMove.stockName} · ${summary.strongestMove.retained ? "旧报价波动" : "当日波动"} ${signedPercent(summary.strongestMove.valuePct)}`
      : "等待收益与波动数据";
  const riskDetails = [
    summary.highestConcentration
      ? `集中度：${summary.highestConcentration.topStockName} 占${currencyName(summary.highestConcentration.currency)}子组合 ${formatNumber(summary.highestConcentration.topWeightPct, 1)}%`
      : "尚无可计算的持仓集中度",
    summary.weakestHolding
      ? `最弱持仓：${summary.weakestHolding.stockName} ${holdingReturnPercent(summary.weakestHolding.valuePct)}`
      : "",
  ].filter(Boolean).join(" · ");
  const lead = summary.bestHolding;
  const displayed = lead ?? summary.strongestMove;
  const leadQuoteTime = displayed?.quoteDate
    ? `${displayed.quoteDate} ${displayed.quoteTime || "时间未提供"} · ${displayed.currency === "USD" ? "美东" : "北京"}`
    : "时点待确认";
  const verificationLabel = lead?.verification.status === "verified"
    ? `${lead.verification.passedChecks}/${lead.verification.totalChecks} 项一致性校验通过`
    : lead
      ? `${lead.verification.passedChecks}/${lead.verification.totalChecks} 项通过 · 仍需复核`
      : "";
  const verificationIssue = lead?.verification.status === "verified" ? "" : lead?.verification.issues[0] ?? "";

  return (
    <section className={styles.decisionBrief} data-watch-only={!summary.positioned} aria-labelledby="decision-brief-title">
      <header>
        <div><h2 id="decision-brief-title">今日三件事</h2></div>
      </header>
      <div className={styles.decisionGrid}>
        <article>
          <span>1 · 数据状态</span>
          <strong>{dataHeadline}</strong>
          <small>{dataDetail}</small>
        </article>
        <article className={styles.performanceDecision}>
          <span>2 · {summary.positioned ? "收益与风险线索" : "自选波动"}</span>
          <strong>{performanceHeadline}</strong>
          {lead ? (
            <>
              <div className={styles.performanceMetrics}>
                <span><small>当日涨跌</small><b className={toneClass(lead.dayChangePct)}>{lead.dayChangePct == null ? "—" : signedPercent(lead.dayChangePct)}</b></span>
                <span><small>现价 / 成本</small><b>{formatUnitPrice(lead.price, lead.currency)} / {formatHoldingCost(lead.cost, lead.currency)}</b></span>
                <span><small>持仓盈亏</small><b className={toneClass(lead.profit)}>{signedCurrency(lead.profit, lead.currency)}</b></span>
              </div>
              <p className={styles.verificationLine}>
                <b className={lead.verification.status === "verified" ? styles.verified : styles.needsReview}>{verificationLabel}</b>
                <span>{lead.retained ? "沿用旧报价" : "行情"} {leadQuoteTime} · {lead.quoteSource || "来源待确认"}{verificationIssue ? ` · 提示：${verificationIssue}` : ""}</span>
              </p>
              <details className={styles.performanceNote}>
                <summary>持仓收益率口径 · 成本录入 {lead.holdingUpdatedAt.slice(0, 10)}</summary>
                <small>（现价 − 平均成本）÷ 平均成本。未计手续费、税费、分红及公司行动。</small>
              </details>
            </>
          ) : displayed && <small>{displayed.retained ? "沿用旧报价，仅供参考" : "报价"} · {leadQuoteTime}</small>}
          {!!summary.positioned && <small>{riskDetails} · 按原币评估风险</small>}
        </article>
        <article>
          <span>3 · 下一步核验</span>
          <strong>{summary.nextAction}</strong>
          {newsFailed > 0 && <small>另有 {newsFailed} 只新闻待重试</small>}
        </article>
      </div>
      {!!summary.positioned && <footer className={styles.exposureStrip}>
        <span>币种敞口</span>
        {summary.exposures.length ? summary.exposures.map((exposure) => (
          <div key={exposure.currency}>
            <strong>{currencyName(exposure.currency)}</strong>
            <b>{exposure.priced ? formatCurrency(exposure.marketValue, exposure.currency) : "等待行情"}</b>
            <small>{exposure.positioned} 只持仓{exposure.priced < exposure.positioned ? ` · ${exposure.positioned - exposure.priced} 只待定价` : ""}{exposure.topWeightPct != null ? ` · ${currencyName(exposure.currency)}仓内最大权重 ${formatNumber(exposure.topWeightPct, 1)}%` : ""}</small>
          </div>
        )) : <p>尚未记录持仓；币种敞口会按人民币与美元分别展示。</p>}
        <em>风险敞口不采用隐含汇率</em>
      </footer>}
    </section>
  );
}

function GlobalMarketPulse({ feed, onRetry }: { feed: GlobalFeedState; onRetry: () => void }) {
  const [checkedAt, setCheckedAt] = useState(() => Date.now());
  const { pressure, nextCheckAt, statuses, staleOpenIds } = useMemo(
    () => summarizeIndexBreadth(feed.data?.quotes ?? [], [], feed.data ? new Date(feed.data.fetchedAt) : null, new Date(checkedAt)),
    [feed.data, checkedAt],
  );
  useEffect(() => {
    if (nextCheckAt == null) return;
    const check = () => { if (!document.hidden) setCheckedAt(Date.now()); };
    const timer = window.setTimeout(check, Math.max(0, nextCheckAt - Date.now()));
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [nextCheckAt, checkedAt]);
  const shanghai = feed.data?.quotes.find((quote) => quote.id === "shanghai");
  const chinext = feed.data?.quotes.find((quote) => quote.id === "chinext");
  const nasdaq = feed.data?.usQuotes.find((quote) => quote.id === "nasdaq");
  const nasdaqIssue = nasdaq?.phaseIssue === "休市" ? undefined : nasdaq?.phaseIssue;
  const proxyValue = nasdaq?.phaseIsProxy && !nasdaqIssue && nasdaq.phaseValue != null
    ? ` ${formatMarketValue(nasdaq.phaseValue)}${nasdaq.phaseChangePct == null ? "" : ` · ${signedPercent(nasdaq.phaseChangePct)}`}` : "";
  const quoteTime = (quote: typeof shanghai) => quote
    ? `北京${quote.timestampKind === "quote" ? "报价" : "采集 · 源时间未知"} ${quote.date} ${quote.time}` : "";
  const aShareFear = pressure?.gauge;
  const usFear = feed.data?.fearGauges?.find((quote) => quote.id === "us-vix");
  const cards = [
    {
      id: "shanghai",
      name: "上证指数",
      code: shanghai?.code ?? "000001",
      value: shanghai?.price ?? null,
      changePct: shanghai?.changePct ?? null,
      meta: shanghai ? staleOpenIds.has("shanghai") ? "报价待核验" : statuses.get("shanghai") : "A股核心指数",
      stamp: quoteTime(shanghai),
      proxy: null as string | null,
      kind: "index" as const,
    },
    {
      id: "chinext",
      name: "创业板指",
      code: chinext?.code ?? "399006",
      value: chinext?.price ?? null,
      changePct: chinext?.changePct ?? null,
      meta: chinext ? staleOpenIds.has("chinext") ? "报价待核验" : statuses.get("chinext") : "成长风格指数",
      stamp: quoteTime(chinext),
      proxy: null as string | null,
      kind: "index" as const,
    },
    {
      id: "nasdaq",
      name: "纳斯达克综指",
      code: nasdaq?.code ?? "IXIC",
      value: nasdaq?.cashPrice ?? null,
      changePct: nasdaq?.cashChangePct ?? null,
      meta: nasdaq ? `IXIC ${nasdaq.phase === "盘中" && !nasdaq.phaseIssue && !nasdaq.phaseIsProxy ? "现货盘中" : "最近现货"}` : "美股科技风向",
      stamp: nasdaq?.cashUpdatedAt,
      issue: nasdaqIssue,
      proxy: nasdaq?.phaseIsProxy ? `${nasdaq.phaseInstrument}${proxyValue}` : null,
      proxyStamp: nasdaq?.phaseIsProxy && nasdaq.phaseUpdatedAt ? `${nasdaq.phaseUpdatedAt}${nasdaq.phase === "夜盘" ? " 北京时间" : ""}` : "",
      kind: "index" as const,
    },
    {
      id: "a-share-fear",
      name: "A股市场压力温度",
      code: aShareFear?.code ?? "CN-PRESSURE",
      value: aShareFear?.value ?? null,
      changePct: aShareFear?.changePct ?? null,
      meta: pressure?.status ?? "市场压力代理",
      stamp: pressure?.stamp,
      proxy: null as string | null,
      kind: "fear" as const,
    },
    {
      id: "us-vix",
      name: "美股恐慌指数",
      code: usFear?.code ?? "VIX",
      value: usFear?.value ?? null,
      changePct: usFear?.changePct ?? null,
      meta: usFear?.level ?? "CBOE VIX",
      stamp: usFear?.updatedAt ? `美东 ${usFear.updatedAt}` : "",
      proxy: null as string | null,
      kind: "fear" as const,
    },
  ];

  return (
    <section className={styles.globalMarketCard} aria-labelledby="global-market-title">
      <header className={styles.globalMarketHeader}>
        <div>
          <p>GLOBAL PULSE</p>
          <h2 id="global-market-title">全球市场脉动</h2>
          <span>核心指数与风险温度 · 按交易时段刷新</span>
        </div>
        <div>
          <span className={styles.globalUpdated}>{feed.data ? `采集 ${formatClock(feed.data.fetchedAt)} 本地时间` : feed.status === "loading" ? "正在连接全球行情" : "行情连接异常"}</span>
          <Link href="/global-markets">查看全球市场 <b aria-hidden="true">›</b></Link>
        </div>
      </header>
      {feed.status === "error" && !feed.data ? (
        <div className={styles.globalError} role="alert"><span>{feed.error}</span><button type="button" onClick={onRetry}>重新加载</button></div>
      ) : (
        <div className={styles.globalMarketGrid} aria-busy={feed.status === "loading"}>
          {cards.map((card) => (
            <article className={styles.globalMetric} key={card.id}>
              <header><span>{card.name}</span><em>{card.code}</em></header>
              {card.value == null && !feed.data ? <div className={styles.globalSkeleton} />
                : <strong>{card.id === "a-share-fear" ? card.value?.toFixed(1) ?? "—" : card.value == null ? "未取得" : formatMarketValue(card.value)}</strong>}
              <footer>
                <span className={card.kind === "fear" ? fearToneClass(card.value) : toneClass(card.changePct)}>
                  {card.kind === "fear" && card.changePct == null ? card.meta : card.changePct == null ? "—" : signedPercent(card.changePct)}
                </span>
                <small>{card.id === "a-share-fear" ? pressure?.coverage : card.kind === "fear" && card.changePct == null ? "压力水平" : card.meta}</small>
              </footer>
              {card.stamp && <small className={styles.globalTime}>{card.stamp}</small>}
              {card.proxy && <p className={styles.globalProxyNote}>
                <span>{card.proxy}</span>
                {card.proxyStamp && <small>{card.proxyStamp}</small>}
                {!card.issue && <small>方向参考，非 IXIC 指数点位</small>}
              </p>}
              {card.issue && <small className={styles.globalIssue}>{card.issue} · 待核验</small>}
            </article>
          ))}
        </div>
      )}
      {feed.error && feed.data ? <p className={styles.globalStale} role="status">{feed.error}，继续展示上次采集的行情。</p> : null}
    </section>
  );
}

function formatMarketValue(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatClock(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}





function toneClass(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return styles.neutral;
  return value > 0 ? styles.positive : styles.negative;
}

function fearToneClass(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return styles.neutral;
  if (value >= 30) return styles.positive;
  if (value <= 18) return styles.negative;
  return styles.neutral;
}

function RefreshIcon() {
  return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M15.7 6.5A6.2 6.2 0 1 0 16.2 12M15.7 6.5V2.8m0 3.7H12" /></svg>;
}

function ImportIcon() {
  return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3v9m0 0 3.2-3.2M10 12 6.8 8.8M4 14.2v2h12v-2" /></svg>;
}

function ExportIcon() {
  return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 13V4m0 0 3.2 3.2M10 4 6.8 7.2M4 14.2v2h12v-2" /></svg>;
}
