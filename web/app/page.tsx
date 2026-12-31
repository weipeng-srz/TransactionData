"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { AppSelect, SelectOption } from "./components/AppSelect";
import { useAuth } from "./components/AuthProvider";
import GuestHome from "./components/GuestHome";
import { accountStorage } from "./lib/accountStorage";
import { isNetworkFailure, sourceFailure, stockRecoveryPlan } from "./lib/networkRecovery";
import { mergeRecentStocks, recentStocksStorageKey } from "./lib/recentStocks";
import { readWatchlistForEdit } from "./lib/watchlist";
import StockReviewEntry from "./features/review/StockReviewEntry";
import SignalBacktestCard from "./components/SignalBacktestCard";
import TrendStudy from "./components/TrendStudy";
import ResearchVersions from "./components/ResearchVersions";
import { dailyStudyExecution, dailyStudyPeriods, saveStudy, studyMarkdown, type BenchmarkDataset, type DailyStudy } from "./lib/researchVersions";
import AdvancedResearchPanel from "./components/AdvancedResearchPanel";
import HoldingProfitCard from "./components/HoldingProfitCard";
import PriceReviewNote from "./components/PriceReviewNote";
import { currentExtendedQuote } from "./lib/usMinuteSession";
import { fundObjectives, fundTarget, isUSFund } from "./lib/usFundProfiles";
import USFundPanel from "./components/USFundPanel";
import { rawDailyQuote, reviewPrice } from "./lib/corporateActions";
import HoldingSyncReceipt from "./features/portfolio/HoldingSyncReceipt";
import HistoricalNews from "./features/portfolio/HistoricalNews";
import AnnouncementAlignment from "./features/portfolio/AnnouncementAlignment";
import SignalInspection from "./components/SignalInspection";
import ResearchEvidenceCard from "./components/ResearchEvidenceCard";
import { formatUnitPrice } from "./features/portfolio/formatting";
import { buildResearchEvidence, dailyProvider } from "./lib/researchEvidence";
import { volumeAuditFields } from "./lib/volumeAudit";
import { chartExportPlan, chartIndicatorColumns } from "./lib/chartExport";
import { candleTones, oscillatorReadings } from "./lib/chartPresentation";
import VolumeAudit from "./components/VolumeAudit";
import "./components/research-tools.css";
import { guideSample, sampleChange, studyUrl, locateStudyRange, readStudyPrediction, writeStudyPrediction, type StudyLibrary, type StudyView, type LayerPreset } from "./lib/studyView";
import { StudyShare } from "./components/StudyShare";
import { publicStudyImage, type StudyImage } from "./lib/studyImage";
import { isCurrentRiskQuote, newsAgeDays } from "./lib/researchWindows";
import { dailySignalBars } from "./lib/dailyFinality";
import { benchmarkObservationNote, watchBenchmark, type BenchmarkReading } from "./lib/benchmarkRecovery";
import { equitySessionClose, equitySessionLabel, isObservedRegularClose } from "./lib/equitySessions";
import { useHoldingsSync } from "./hooks/useHoldingsSync";
import { csvObservedAt, readHoldingDailyHistory, type HoldingDailyHistory } from "./lib/holdingDailyLevels";
import { dailyRefreshDue, refreshStockDailyHistory, reviewDailyClose, reviewedDailyBars } from "./lib/dailyCloseReview";
import { describeQuote, exchangeClock } from "./lib/quoteEvidence";
import { realtimeFeed, type RealtimeView } from "./lib/realtimeFeed";
import { selectCloseProof, type CloseProof } from "./lib/closeContinuity";
import { pollMarket } from "./lib/marketCadence";
import { realtimePollDelay } from "./lib/minuteQuality";
import { inspectDailySignals, inspectMinuteSignals, type MinuteSignalSeries } from "./lib/signalEvidence";
import { dailySignalSamples, summarizeSignalPerformance } from "./lib/signalPerformance";
import HoldingRiskSummary from "./components/HoldingRiskSummary";
import StockScoreCard from "./components/StockScoreCard";
import ScoreComparison from "./components/ScoreComparison";
import BeginnerGuideCard from "./components/BeginnerGuideCard";
import { useAppearance } from "./components/AppearanceProvider";
import PortfolioHome from "./components/PortfolioHome";
import SiteBanner from "./components/SiteBanner";
import StockWorkspaceHeader from "./components/StockWorkspaceHeader";
import StockModelContent from "./features/stock/StockModelContent";
import { WorkspaceTabs, WorkspacePanel } from "./components/WorkspaceTabs";
import { useWorkspaceView } from "./hooks/useWorkspaceView";
import { useResearchPrint } from "./hooks/useResearchPrint";
import { financialWorkspaceView } from "./lib/financialNavigation";
import { capturePortfolioReturn, portfolioReturnTop, workspaceAnchor, workspaceNavigationEvent, type PortfolioReturn } from "./lib/workspaceNavigation";
import workspaceStyles from "./components/StockWorkspace.module.css";
import initialStyles from "./components/StockInitialLoading.module.css";
import {
  aggregateCandles,
  analyzeKlineConclusion,
  analyzeMarketIntent,
  calculateIndicators,
  compactNumber,
  createDemoDataset,
  formatGuide,
  formatNumber,
  parseMarketCsv,
  type LowerIndicator,
  type ParsedDataset,
  type Timeframe,
} from "./lib/market";
import {
  emptyNewsDataset,
  parseNewsCsv,
  type NewsSentiment,
  type ParsedNewsDataset,
} from "./lib/news";
import { displayNewsCounts, displayNewsEvents, newsCoverage, newsWindowRange, priceReportBasis, recentNewsLimit, type NewsEvent } from "./lib/newsEvents";
import {
  emptyFinancialDataset,
  type FinancialDataset,
  type FinancialReport,
  type HolderStructure,
} from "./lib/financials";
import {
  backtestGuideSignals,
  buildChartEvents,
  buildResearchReport,
  calculateRiskMetrics,
  dailyChartEvidence,
  dailyStudyStatus,
  type ChartAnnotation,
} from "./lib/research";
import { buildEventStudies, buildFactorProfile } from "./lib/advancedResearch";
import { readCachedText, writeCachedText } from "./lib/browserCache";
import { parseCnStockCode } from "./lib/cnMarketValidation";
import { createRequestDeadline } from "./lib/requestDeadline";
import { reportTelemetry } from "./lib/telemetry";
import { mergeClosedCnRealtimeDay } from "./lib/closedMarketDay";
import { mergeCnRealtimeDailyCandle } from "./lib/realtimeDailyCandle";
import { buildHoldingRiskPlan, holdingRiskChartPlan } from "./lib/holdingRisk";
import { buildStockScore, stockScoreModelVersion } from "./lib/stockScore";
import { publicStockLookupError } from "./lib/stockLookupError";
import { resolveStoredViewMode, type ViewMode } from "./lib/viewMode";
import {
  cnStockCodePattern,
  currencySymbol,
  isUSStockSymbol,
  marketLabel,
  normalizeUSSymbol,
  parseStockRoute,
  stockRouteKey,
  stockStorageKey,
  type StockCurrency,
  type StockIdentity,
  type StockMarket,
} from "./lib/security";

const loadMarketChart = () => import("./components/MarketChart");
const loadRealtimeTradingPanel = () => import("./components/RealtimeTradingPanel");
const loadFinancialDashboard = () => import("./components/FinancialDashboard");
const loadNextDayPredictionCard = () => import("./components/NextDayPredictionCard");

const MarketChart = dynamic(loadMarketChart);
const ExpandedMarketChart = dynamic(async () => (await loadMarketChart()).ExpandedMarketChart);
const RealtimeTradingPanel = dynamic(loadRealtimeTradingPanel);
const USSessionPanel = dynamic(() => import("./components/USSessionPanel"));
const FinancialDashboard = dynamic(loadFinancialDashboard);
const NextDayPredictionCard = dynamic(loadNextDayPredictionCard);

function preloadStockPanels() {
  return Promise.all([
    loadMarketChart(),
    loadRealtimeTradingPanel(),
    loadFinancialDashboard(),
    loadNextDayPredictionCard(),
  ]);
}

const timeframes: Array<{ key: Timeframe; label: string }> = [
  { key: "1d", label: "日K" },
  { key: "60m", label: "60分" },
  { key: "30m", label: "30分" },
  { key: "15m", label: "15分" },
  { key: "5m", label: "5分" },
  { key: "1m", label: "1分" },
];

const lowerIndicators: LowerIndicator[] = ["VOL", "MACD", "KDJ", "RSI"];

type LoadPhase = "idle" | "loading" | "success" | "error";

type LoadState = {
  phase: LoadPhase;
  detail: string;
  cachedAt?: string;
  network?: boolean;
};

function scoreReadiness(sources: LoadState[], names: string[]) {
  const notes = sources.flatMap(({ phase, cachedAt }, index) => {
    if (cachedAt) return [names[index] + "为只读缓存"];
    if (phase === "success") return [];
    return [phase === "error" ? names[index] + "未取得" : "等待" + names[index]];
  });
  return notes.length ? "暂评 · " + notes.join("、") : "";
}

const stockCodePattern = /^(?:(?:sh|sz)\d{6}|\d{6}(?:\.(?:sh|sz))?)$/i;
const workspaceStorageKey = "ticklens.saved-workspace.v1";
const annotationsStorageKey = "ticklens.annotations.v1";
const viewModeStorageKey = "ticklens.view-mode.v1";
const requestTimeoutMs = 15_000;
const stockViews = ["overview", "market", "financials", "news", "models", "notes"] as const;
type StockView = typeof stockViews[number];
const stockAnchors = {
  "stock-score": "overview", "stock-market": "market", "realtime-trading": "market", "kline-analysis": "market",
  "stock-fundamentals": "financials", "stock-financial-reports": "financials", "stock-financials": "financials", "finance-*": "financials", "stock-news": "news",
  "next-day-prediction": "models", "signal-backtest": "models", "advanced-research": "models", "research-tools": "notes",
} as const;

function defaultRange(length: number, timeframe: Timeframe) {
  const width = typeof window === "undefined" ? 1200 : window.innerWidth;
  const visibleCount = timeframe === "1d" ? Math.min(length, width <= 480 ? 32 : width <= 820 ? 60 : 120) : Math.min(length, 140);
  return { from: Math.max(0, length - visibleCount), to: Math.max(0, length - 1) };
}

async function resolveStockQuery(value: string, signal?: AbortSignal): Promise<StockIdentity> {
  if (stockCodePattern.test(value)) {
    const code = parseCnStockCode(value);
    if (!code) throw new Error("请核对沪深证券代码及所属市场。");
    return { code, name: "", market: "CN", currency: "CNY" };
  }
  const routeIdentity = parseStockRoute(value);
  const queryLooksUS = Boolean(routeIdentity?.market === "US" || /^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(value.trim()));
  const lookup = async (endpoint: string) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: routeIdentity?.code ?? value }),
      signal,
    });
    const body = await response.text();
    let payload: { code?: unknown; name?: unknown; market?: unknown; currency?: unknown; error?: unknown } = {};
    try {
      payload = JSON.parse(body) as typeof payload;
    } catch {
      if (body.trim()) payload.error = body.trim();
    }
    if (!response.ok) throw new Error(String(payload.error || "没有找到匹配的股票"));
    const code = String(payload.code ?? "").trim();
    const name = String(payload.name ?? "").trim();
    const market: StockMarket = endpoint.includes("us-stock") ? "US" : "CN";
    if (!(market === "US" ? isUSStockSymbol(code) : cnStockCodePattern.test(code)) || !name) throw new Error("股票名称查询返回了无效结果");
    const currency: StockCurrency = market === "US" ? "USD" : "CNY";
    if ((payload.market != null && payload.market !== market) || (payload.currency != null && payload.currency !== currency)
        || (routeIdentity && (market !== routeIdentity.market || normalizeUSSymbol(code) !== routeIdentity.code))) {
      throw new Error("股票查询服务暂不可用，返回证券与请求不匹配");
    }
    return { code: market === "US" ? normalizeUSSymbol(code) : code, name, market, currency };
  };
  if (queryLooksUS) {
    try { return await lookup("/api/us-stock-lookup"); } catch (reason) { signal?.throwIfAborted(); throw publicStockLookupError([reason]); }
  }
  try {
    return await lookup("/api/local-stock-lookup");
  } catch (cnReason) {
    signal?.throwIfAborted();
    try { return await lookup("/api/us-stock-lookup"); } catch (usReason) { signal?.throwIfAborted(); throw publicStockLookupError([cnReason, usReason]); }
  }
}

function benchmarkMatchesMarket(code: string, market: StockMarket): boolean {
  return market === "US" ? isUSStockSymbol(code) : cnStockCodePattern.test(code);
}

function layersFor(preset: LayerPreset) {
  const custom = preset === "custom";
  return { ma5: custom, ma10: custom, ma20: custom, ema: false, boll: false,
    vwap: custom, nineTurn: custom, guides: custom || preset === "signal" };
}

async function requestBenchmark(code: string, market: StockMarket, signal: AbortSignal): Promise<BenchmarkDataset> {
  if (!benchmarkMatchesMarket(code, market)) throw new Error("基准市场不匹配");
  const requestedAt = new Date();
  const deadline = createRequestDeadline(signal, requestTimeoutMs);
  try {
    const csv = await deadline.run(async () => {
      const response = await fetch(market === "US" ? "/api/us-stock-data" : "/api/local-stock-data", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: deadline.signal,
        body: JSON.stringify({ code, days: 1250, ...(market === "CN" ? { kind: "index" } : {}) }),
      });
      if (!response.ok) throw new Error("基准请求失败");
      return response.text();
    });
    const parsed = parseMarketCsv(csv);
    if (parsed.codes.length !== 1 || parsed.codes[0] !== code || !parsed.dataLevel.includes("日K聚合")) {
      throw new Error("基准日线与请求不匹配");
    }
    return { ...parsed, requestedAt, receivedAt: new Date().toISOString(),
      observedAt: csvObservedAt(csv, market), provider: dailyProvider(csv, parsed.priceBasis) };
  } finally {
    deadline.dispose();
  }
}

export default function Home() {
  const [layers, setLayers] = useState<{ preset: LayerPreset; values: ReturnType<typeof layersFor> } | null>(null);
  const { user } = useAuth();
  const portfolioUserId = user?.id ?? null;
  const [analysisCode, setAnalysisCode] = useState<string | null>(null);
  const [portfolioContext, setPortfolioContext] = useState<PortfolioReturn | null>(null);
  const restorePortfolioScroll = useRef(false);
  const portfolioSectionRef = useRef<HTMLDivElement>(null);
  const portfolioTrigger = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const syncRoute = () => {
      const stock = new URLSearchParams(window.location.search).get("stock") ?? "";
      const inStock = Boolean(parseStockRoute(stock));
      setAnalysisCode(inStock ? stock : null);
      if (!inStock && portfolioSectionRef.current?.hidden) restorePortfolioScroll.current = true;
    };
    syncRoute();
    window.addEventListener("popstate", syncRoute);
    window.addEventListener(workspaceNavigationEvent, syncRoute);
    return () => { window.removeEventListener("popstate", syncRoute); window.removeEventListener(workspaceNavigationEvent, syncRoute); };
  }, []);

  useLayoutEffect(() => {
    if (analysisCode || !restorePortfolioScroll.current) return;
    restorePortfolioScroll.current = false;
    let settle = 0;
    const frame = window.requestAnimationFrame(() => {
      settle = window.requestAnimationFrame(() => {
        if (!portfolioSectionRef.current) return;
        const top = portfolioReturnTop(portfolioSectionRef.current, portfolioContext, portfolioUserId);
        if (top !== null || !portfolioContext) window.scrollTo({ top: top ?? 0, behavior: "instant" });
        // A quote update may have reordered or removed the row while the stock was open.
        const trigger = portfolioTrigger.current;
        if (top !== null && document.activeElement === document.body && trigger &&
          portfolioSectionRef.current.contains(trigger) && trigger.getClientRects().length &&
          trigger.closest<HTMLElement>("[data-portfolio-key]")?.dataset.portfolioKey === portfolioContext?.anchor?.key) {
          trigger.focus({ preventScroll: true });
        }
      });
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.cancelAnimationFrame(settle);
    };
  }, [analysisCode, portfolioContext, portfolioUserId]);

  const navigateToStock = useCallback((code: string, view?: StockView, order?: string[], minute?: boolean, period?: Timeframe) => {
    const url = new URL(window.location.href);
    if (!parseStockRoute(url.searchParams.get("stock") ?? "") && portfolioSectionRef.current && portfolioUserId) {
      const context = capturePortfolioReturn(portfolioSectionRef.current, portfolioUserId, code, order);
      const trigger = document.activeElement;
      portfolioTrigger.current = context.anchor && trigger instanceof HTMLElement && portfolioSectionRef.current.contains(trigger)
        ? trigger : null;
      setPortfolioContext(context);
    }
    url.search = "";
    url.hash = minute ? "realtime-trading" : "";
    url.searchParams.set("stock", code);
    if (view) url.searchParams.set("tab", view);
    if (period) url.searchParams.set("tf", period);
    window.history.pushState({ stock: code }, "", url);
    window.dispatchEvent(new Event(workspaceNavigationEvent));
    setAnalysisCode(code);
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [portfolioUserId]);

  const samePortfolio = Boolean(user && portfolioContext?.userId === user.id);
  const navigateHome = useCallback(() => {
    const url = new URL(samePortfolio && portfolioContext ? portfolioContext.href : "/", window.location.origin);
    window.history.pushState({ portfolio: true }, "", url);
    restorePortfolioScroll.current = true;
    window.dispatchEvent(new Event(workspaceNavigationEvent));
    setAnalysisCode(null);
  }, [portfolioContext, samePortfolio]);

  return <>
    {user && (!analysisCode || samePortfolio) ? <div hidden={Boolean(analysisCode)} ref={portfolioSectionRef} key={user.id}>
      <PortfolioHome active={!analysisCode} backgroundHref={samePortfolio ? portfolioContext?.href : undefined} onOpenStock={navigateToStock} />
    </div> : null}
    {analysisCode ? <StockAnalysisPage key={analysisCode} initialStockCode={analysisCode} layers={layers} setLayers={setLayers}
      order={samePortfolio ? portfolioContext?.order : undefined} onBackHome={navigateHome} onOpenStock={navigateToStock} />
      : user ? null : <GuestHome onOpenStock={navigateToStock} />}
  </>;
}

function StockAnalysisPage({ initialStockCode, order, onBackHome, onOpenStock, layers, setLayers }: {
  layers: { preset: LayerPreset; values: ReturnType<typeof layersFor> } | null;
  setLayers: (value: NonNullable<typeof layers>) => void;
  initialStockCode: string;
  order?: string[];
  onBackHome: () => void;
  onOpenStock: (code: string, view?: StockView, order?: string[], minute?: boolean, period?: Timeframe) => void;
}) {
  const { user } = useAuth();
  const { appearance, toggleAppearance } = useAppearance();
  const initialIdentity = parseStockRoute(initialStockCode) ?? { code: initialStockCode, market: "CN" as const, currency: "CNY" as const };
  const [initialRouteState, setInitialRouteState] = useState<"loading" | "ready" | "error">("loading");
  const [initialRouteError, setInitialRouteError] = useState("");
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && !navigator.onLine);
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  const [resolvedStock, setResolvedStock] = useState<StockIdentity | null>(null);
  const [dataset, setDataset] = useState<ParsedDataset & { dailyHistory?: HoldingDailyHistory }>(createDemoDataset);
  const [reviewFailed, setReviewFailed] = useState(false);
  const [benchmarkDataset, setBenchmarkDataset] = useState<BenchmarkReading | null>(null);
  const [benchmarkRevision, setBenchmarkRevision] = useState(0);
  const [newsDataset, setNewsDataset] = useState<ParsedNewsDataset>(() => emptyNewsDataset());
  const [financialDataset, setFinancialDataset] = useState<FinancialDataset>(() => emptyFinancialDataset());
  const [identifiedFundCode, setIdentifiedFundCode] = useState("");
  const [marketSourceLabel, setMarketSourceLabel] = useState("演示行情");
  const [newsSourceLabel, setNewsSourceLabel] = useState("等待查询");
  const [financialSourceLabel, setFinancialSourceLabel] = useState("等待查询");
  const [marketLoad, setMarketLoad] = useState<LoadState>({ phase: "idle", detail: "等待证券识别" });
  const [newsLoad, setNewsLoad] = useState<LoadState>({
    phase: "idle",
    detail: "输入股票代码或名称后自动获取最新新闻",
  });
  const [financialLoad, setFinancialLoad] = useState<LoadState>({
    phase: "idle",
    detail: "输入股票后自动获取估值、分红与历史财报诊断",
  });
  const [realtimeLoad, setRealtimeLoad] = useState<LoadState>({ phase: "idle", detail: "输入股票后自动获取当前交易日分钟 K 线与五档盘口" });
  const [realtimeEvidence, setRealtimeEvidence] = useState<{
    key: string; view: RealtimeView; minutes: MinuteSignalSeries | null;
  } | null>(null);
  const [isDemo, setIsDemo] = useState(false);
  const [selectedCode, setSelectedCode] = useState(initialIdentity.code);
  const [selectedMarket, setSelectedMarket] = useState<StockMarket>(initialIdentity.market);
  const activeRealtime = !isDemo && realtimeEvidence?.key === stockStorageKey({ code: selectedCode, market: selectedMarket })
    ? realtimeEvidence : null;
  const receivedQuote = activeRealtime?.view.quote ?? null;
  const [previousCloseProof, setPreviousCloseProof] = useState<CloseProof<NonNullable<RealtimeView["quote"]>>>();
  const closeProof = selectCloseProof(previousCloseProof, selectedCode, selectedMarket,
    dataset.dailyHistory, receivedQuote, !activeRealtime?.view.quoteStale && !isDemo && marketLoad.phase === "success");
  if (previousCloseProof !== closeProof) setPreviousCloseProof(closeProof);
  const retainedClose = closeProof && (activeRealtime?.view.quoteStale || closeProof.quote !== receivedQuote
    || closeProof.history !== dataset.dailyHistory) ? closeProof : undefined;
  const displaySnapshot = retainedClose?.quote ?? receivedQuote;
  const realtimeSnapshot = activeRealtime?.view.quoteStale || retainedClose ? null : receivedQuote;
  const [timeframe, setTimeframe] = useState<Timeframe>("1d");
  const [bsVersion, setBsVersion] = useState<"stable" | "v2" | "v3">("stable");
  const [lowerIndicator, setLowerIndicator] = useState<LowerIndicator>("MACD");
  const [preset, setPreset] = useState<LayerPreset>(() => layers?.preset ??
    (typeof window !== "undefined" && window.innerWidth <= 480 ? "signal" : "custom"));
  const [overlays, setOverlays] = useState(() => layers?.values ?? layersFor(preset));
  useEffect(() => { setLayers({ preset, values: overlays }); }, [preset, overlays, setLayers]);
  const [includeProvisional, setIncludeProvisional] = useState(false);
  const [exportWindow, setExportWindow] = useState(true);
  const [exportIndicators, setExportIndicators] = useState(false);
  const [chartMode, setChartMode] = useState<"focus" | "full" | null>(null);
  const ChartView = chartMode ? ExpandedMarketChart : MarketChart;
  const openChartFullscreen = async () => {
    try {
      await document.getElementById("stock-market")?.requestFullscreen?.();
    } catch {
      // Embedded pages and some mobile browsers only support the viewport dialog.
    }
    setChartMode("full");
  };
  const closeChart = useCallback(() => {
    setChartMode(null);
    if (document.fullscreenElement?.id === "stock-market") void document.exitFullscreen();
  }, []);
  const [overlayCode, setOverlayCode] = useState("");
  const [overlayData, setOverlayData] = useState<typeof benchmarkDataset>(null);
  const [previousSample, setPreviousSample] = useState<{ code: string; rule: string; samples: string[] } | null>(null);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [range, setRange] = useState(() =>
    defaultRange(aggregateCandles(dataset.rows, dataset.codes[0], "1d").length, "1d"),
  );
  const [error, setError] = useState("");
  const [queryText, setQueryText] = useState(initialStockCode);
  const recentRequest = useRef<number | null>(null);
  const [fetchingStock, setFetchingStock] = useState(false);
  const [newsFilter, setNewsFilter] = useState<"全部" | NewsSentiment>("全部");
  const [hidePriceNews, setHidePriceNews] = useState(false);
  const [pendingQuery, setPendingQuery] = useState("");
  const [newsExpanded, setNewsExpanded] = useState(false);
  const [newsQuery, setNewsQuery] = useState("");
  const [preview, setPreview] = useState<StudyView | null>(null);
  const [shareImage, setShareImage] = useState<StudyImage>();
  const [initialPrediction] = useState(() => {
    if (typeof window === "undefined") return undefined;
    const params = new URLSearchParams(window.location.search);
    return params.get("tab") === "models" ? readStudyPrediction(params) : undefined;
  });
  const activePrediction = useRef(initialPrediction);
  const capturePrediction = useCallback((value: StudyView["prediction"]) => {
    activePrediction.current = value;
  }, []);
  const [shareNotice, setShareNotice] = useState<{ tab: string; text: string } | null>(null);
  const [viewIndex, setViewIndex] = useState(0);
  const [workspaceNotice, setWorkspaceNotice] = useState("");
  const [freshness, setFreshness] = useState({ market: "", financial: "", news: "" });
  const [viewMode, setViewMode] = useState<ViewMode>("basic");
  const [stockView, setStockView] = useWorkspaceView(stockViews, "overview", "tab", stockAnchors);
  const [printing, printResearch] = useResearchPrint(preloadStockPanels);
  const [roundTripCostPct, setRoundTripCostPct] = useState(0.25);
  const [benchmarkCode, setBenchmarkCode] = useState(initialIdentity.market === "US" ? "SPY" : "000300");
  const [annotations, setAnnotations] = useState<ChartAnnotation[]>([]);
  const [savedWorkspace, setSavedWorkspace] = useState<StudyLibrary | null>(null);
  const holdingsSync = useHoldingsSync(Boolean(user));
  const { holdings, commit: commitHoldings } = holdingsSync;
  const [storageHydrated, setStorageHydrated] = useState(false);
  const requestControllerRef = useRef<AbortController | null>(null);
  const realtimeControllerRef = useRef<AbortController | null>(null);
  const candleSeriesRef = useRef({ key: "", length: 0 });
  const requestVersionRef = useRef(0);
  // A financial/news retry must not invalidate the running daily close review.
  const marketVersionRef = useRef(0);

  useEffect(() => {
    if (initialRouteState !== "ready") return;
    let frame = 0;
    const reveal = () => {
      const anchor = workspaceAnchor(window.location.hash);
      if (!anchor) return true;
      const target = document.getElementById(anchor);
      if (!target) return false;
      for (let parent = target.parentElement; parent; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      }
      frame = requestAnimationFrame(() => {
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      });
      return true;
    };
    window.addEventListener("hashchange", reveal);
    if (reveal()) return () => { window.removeEventListener("hashchange", reveal); cancelAnimationFrame(frame); };
    // Dynamic panels may finish loading after the route becomes ready.
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    observer.observe(document.body, { childList: true, subtree: true });
    const timeout = window.setTimeout(() => observer.disconnect(), 10_000);
    return () => { window.removeEventListener("hashchange", reveal); observer.disconnect(); window.clearTimeout(timeout); cancelAnimationFrame(frame); };
  }, [initialRouteState, stockView]);

  useEffect(() => {
    // Speculative loading is optional. Explicit print preparation still reports errors.
    void preloadStockPanels().catch(() => {});
  }, []);

  useEffect(() => {
    let storedAnnotations: ChartAnnotation[] = [];
    let storedWorkspace: StudyLibrary | null = null;
    let storedViewMode: ViewMode = "basic";
    try {
      storedWorkspace = JSON.parse(accountStorage.getItem(workspaceStorageKey) ?? "null") as StudyLibrary | null;
    } catch { /* A failed read must never delete the server copy. */ }
    try {
      storedAnnotations = parseAnnotations(JSON.parse(accountStorage.getItem(annotationsStorageKey) ?? "[]"));
    } catch { /* Keep unreadable annotations available for recovery. */ }
    storedViewMode = resolveStoredViewMode(accountStorage.getItem(viewModeStorageKey));
    let storedBenchmark = "";
    try {
      const benchmarks = JSON.parse(accountStorage.getItem("ticklens.benchmark-code.v1") ?? "{}");
      if (typeof benchmarks?.[selectedMarket] === "string" && benchmarkMatchesMarket(benchmarks[selectedMarket], selectedMarket)) storedBenchmark = benchmarks[selectedMarket];
    } catch { /* Use the market default when the preference is absent. */ }
    const frame = window.requestAnimationFrame(() => {
      setSavedWorkspace(storedWorkspace);
      setAnnotations(storedAnnotations);
      setViewMode(storedViewMode);
      if (storedBenchmark) setBenchmarkCode(storedBenchmark);
      setStorageHydrated(true);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedMarket]);

  const closeDate = realtimeSnapshot?.code === selectedCode && isObservedRegularClose(realtimeSnapshot, selectedMarket)
    ? realtimeSnapshot.date : "";
  const benchmarkScope = `${selectedMarket}:${selectedCode}:${exchangeClock(selectedMarket).date}:`;
  const benchmarkKey = benchmarkScope + benchmarkCode + ":" + benchmarkRevision;
  useEffect(() => {
    if (isDemo || !benchmarkMatchesMarket(benchmarkCode, selectedMarket)) return;
    return watchBenchmark(benchmarkKey, selectedMarket, window,
      signal => requestBenchmark(benchmarkCode, selectedMarket, signal), setBenchmarkDataset);
  }, [benchmarkCode, benchmarkKey, isDemo, selectedMarket]);

  const refreshRealtime = useCallback(async (code: string, silent = false) => {
    if (!(selectedMarket === "US" ? isUSStockSymbol(code) : cnStockCodePattern.test(code))) return;
    if (realtimeControllerRef.current) {
      if (silent) return;
      realtimeControllerRef.current.abort();
    }
    const controller = new AbortController();
    realtimeControllerRef.current = controller;
    if (!silent) setRealtimeLoad((current) => current.phase === "error" ? current
      : { phase: "loading", detail: selectedMarket === "US" ? "正在获取美股最新报价…" : "正在获取当前交易日分钟 K 线与五档买卖盘…" });
    try {
      await realtimeFeed.request({ code, market: selectedMarket }, controller.signal);
    } catch {
      // The feed publishes both errors and fresh observations to every mounted consumer.
    } finally {
      if (realtimeControllerRef.current === controller) realtimeControllerRef.current = null;
    }
  }, [selectedMarket]);

  useEffect(() => {
    if (isDemo || !(selectedMarket === "US" ? isUSStockSymbol(selectedCode) : cnStockCodePattern.test(selectedCode))) return;
    const stock = { code: selectedCode, market: selectedMarket };
    const key = stockStorageKey(stock);
    let received = false;
    const receive = (view: RealtimeView) => {
      received = true;
      setRealtimeEvidence((previous) => {
        const prior = previous?.key === key ? previous : null;
        const bars = view.minutes;
        const minutes = !bars ? null : prior?.view.minutes === bars && view.minutesStale ? prior.minutes : inspectMinuteSignals({
          ...bars, source: "quoteUnavailable" in bars ? bars.minuteSource : bars.minuteSource || bars.source,
        }, selectedMarket, prior?.minutes ?? undefined, view.minutesStale);
        // The feed already retains a stale curve. A fresh correction must
        // requalify for finality even when an earlier response was closed.
        return { key, view, minutes };
      });
      setRealtimeLoad(view.quoteStale
        ? { phase: "error", detail: `${isNetworkFailure(view.issue) ? "报价暂缺" : view.issue} · 自动重试中` }
        : { phase: "success", detail: "行情已更新" });
    };
    const stop = realtimeFeed.subscribe(stock, receive);
    const initial = window.setTimeout(() => {
      if (received) return;
      const cached = realtimeFeed.read(stock);
      if (cached) receive(cached);
      void refreshRealtime(selectedCode, Boolean(cached));
    }, 0);
    return () => {
      stop();
      window.clearTimeout(initial);
      realtimeControllerRef.current?.abort();
      realtimeControllerRef.current = null;
    };
  }, [isDemo, refreshRealtime, selectedCode, selectedMarket]);

  const pollDelay = realtimePollDelay(selectedMarket, realtimeSnapshot?.marketStatus,
    activeRealtime?.view.quoteStale, activeRealtime?.view.minutesStale);
  useEffect(() => {
    if (isDemo) return;
    const stop = pollMarket(window, [selectedMarket], pollDelay, () => { if (!document.hidden) void refreshRealtime(selectedCode, true); });
    const refreshWhenVisible = () => { if (!document.hidden) void refreshRealtime(selectedCode, true); };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [isDemo, pollDelay, refreshRealtime, selectedCode, selectedMarket]);

  // Shared links and restored defaults affect this view only.
  function changeViewMode(next: ViewMode) {
    setViewMode(next);
    if (!user) return;
    try { accountStorage.setItem(viewModeStorageKey, next); }
    catch { setWorkspaceNotice("视图偏好暂时仅在本页生效。"); }
  }

  function changeBenchmark(next: string) {
    setBenchmarkCode(next);
    if (!user) return;
    try {
      const key = "ticklens.benchmark-code.v1";
      const benchmarks = JSON.parse(accountStorage.getItem(key) ?? "{}");
      if (!benchmarks || typeof benchmarks !== "object" || Array.isArray(benchmarks)) throw new Error();
      accountStorage.setItem(key, JSON.stringify({ ...benchmarks, [selectedMarket]: next }));
    } catch { setWorkspaceNotice("基准偏好暂时仅在本页生效。"); }
  }

  useEffect(() => () => {
    requestVersionRef.current += 1;
    marketVersionRef.current += 1;
    requestControllerRef.current?.abort();
  }, []);
  useEffect(() => { reportTelemetry("app_loaded", performance.now()); }, []);

  const liveQuote = realtimeSnapshot?.code === selectedCode ? realtimeSnapshot : null;
  const closeReview = useMemo(() => reviewDailyClose(retainedClose?.history ?? dataset.dailyHistory,
    retainedClose?.quote ?? liveQuote ?? (displaySnapshot ? { ...displaySnapshot, quoteRefreshFailed: true } : null), selectedMarket),
    [dataset.dailyHistory, retainedClose, liveQuote, displaySnapshot, selectedMarket]);
  const verifiedDate = closeReview.verified ? closeReview.date : "";
  const isolated = closeReview.conflict && !closeReview.evidence?.valuationOnly;
  const stopReviewDate = closeReview.conflict && (closeReview.evidence?.official || closeReview.evidence?.secondary)
    ? closeReview.evidence.date : verifiedDate;
  useEffect(() => {
    const history = dataset.dailyHistory;
    if (!history?.covered || isDemo || marketLoad.phase !== "success") return;
    const controller = new AbortController();
    const version = marketVersionRef.current;
    let lastRequest = Date.parse(history.updatedAt);
    let running = false;
    const refresh = async () => {
      if (document.hidden || running || !dailyRefreshDue(selectedMarket, lastRequest, stopReviewDate)) return;
      running = true;
      lastRequest = Date.now();
      try {
        const result = await refreshStockDailyHistory(selectedCode, selectedMarket, history, controller.signal, fetch);
        if (controller.signal.aborted || version !== marketVersionRef.current) return;
        // Keep the user's viewport and the independent news/financial requests intact.
        setDataset({ ...result.dataset, dailyHistory: result.history });
        setMarketLoad({ phase: "success", detail: "日 K 已从行情源重新获取" });
        setFreshness((current) => ({ ...current, market: result.history.observedAt }));
        setReviewFailed(false);
        void writeCachedText(result.endpoint, result.payload, result.csv);
      } catch {
        if (!controller.signal.aborted && version === marketVersionRef.current) setReviewFailed(true);
      } finally {
        running = false;
      }
    };
    const stop = pollMarket(window, [selectedMarket], 15_000, refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", refresh);
      controller.abort();
    };
  }, [dataset.dailyHistory, isDemo, marketLoad.phase, selectedCode, selectedMarket, stopReviewDate]);

  const analyticalDataset = useMemo(
    () => selectedMarket === "CN" && realtimeSnapshot?.code === selectedCode && closeDate && !verifiedDate
      ? mergeClosedCnRealtimeDay(dataset, realtimeSnapshot)
      : dataset,
    [dataset, realtimeSnapshot, selectedCode, selectedMarket, closeDate, verifiedDate],
  );
  const historicalDailyCandles = useMemo(
    () => aggregateCandles(analyticalDataset.rows, selectedCode, "1d"),
    [analyticalDataset.rows, selectedCode],
  );
  const realtimeDailySeries = useMemo(
    () => selectedMarket === "CN" && realtimeSnapshot?.code === selectedCode && !verifiedDate
      ? mergeCnRealtimeDailyCandle(historicalDailyCandles, analyticalDataset, realtimeSnapshot)
      : { candles: historicalDailyCandles, included: Boolean(verifiedDate && verifiedDate === exchangeClock(selectedMarket).date),
        provisional: false, date: verifiedDate, time: verifiedDate ? equitySessionClose(selectedMarket, verifiedDate) ?? "" : realtimeSnapshot?.time ?? "" },
    [analyticalDataset, historicalDailyCandles, realtimeSnapshot, selectedCode, selectedMarket, verifiedDate],
  );
  const dailyCandles = useMemo(() => dataset.dailyHistory?.covered
    ? reviewedDailyBars(realtimeDailySeries.candles, dataset.dailyHistory, selectedMarket, closeReview)
    : dailySignalBars(realtimeDailySeries.candles, selectedMarket, liveQuote),
  [dataset.dailyHistory, realtimeDailySeries.candles, selectedMarket, liveQuote, closeReview]);
  // A verified historical bar still uses the provider's turnover basis. Only
  // a bar actually replaced by the current quote can inherit its amount.
  const liveBarDate = selectedMarket === "CN" && realtimeDailySeries.included && !verifiedDate ? realtimeDailySeries.date : "";
  const chartDailyContexts = useMemo(() => {
    if (selectedMarket !== "CN") return dataset.dailyContexts;
    const contexts = { ...dataset.dailyContexts };
    if (/代理|估算/.test(dataset.amountBasis)) {
      for (const { date } of historicalDailyCandles) {
        contexts[date] = { ...contexts[date], date, amountEstimated: true };
      }
    }
    if (liveBarDate && realtimeSnapshot) {
      contexts[liveBarDate] = { ...contexts[liveBarDate], date: liveBarDate,
        amountEstimated: Boolean(realtimeSnapshot.amountEstimated || !realtimeSnapshot.amount) };
    }
    return contexts;
  }, [dataset.dailyContexts, dataset.amountBasis, historicalDailyCandles, liveBarDate, realtimeSnapshot, selectedMarket]);
  const candles = useMemo(
    () => timeframe === "1d" ? dailyCandles : aggregateCandles(analyticalDataset.rows, selectedCode, timeframe),
    [analyticalDataset.rows, dailyCandles, selectedCode, timeframe],
  );
  useEffect(() => {
    const key = `${selectedCode}:${timeframe}`;
    const previous = candleSeriesRef.current;
    if (previous.key === key && candles.length !== previous.length && candles.length > 0) {
      setRange((current) => {
        if (current.to < previous.length - 1 && current.to < candles.length) return current;
        const span = Math.max(0, current.to - current.from);
        const to = candles.length - 1;
        return { from: Math.max(0, to - span), to };
      });
    }
    candleSeriesRef.current = { key, length: candles.length };
  }, [candles.length, selectedCode, timeframe]);
  const benchmarkName = selectedMarket === "US" ? benchmarkCode : ({ "000300": "沪深300", "000001": "上证指数", "399001": "深证成指", "399006": "创业板指" } as Record<string, string>)[benchmarkCode] ?? benchmarkCode;
  const benchmark = !isDemo && benchmarkDataset?.key === benchmarkKey ? benchmarkDataset : null;
  const benchmarkPending = benchmark?.dataset?.priceBasis?.includes("待核验");
  const benchmarkCandles = useMemo(() => benchmark?.candles ?? [], [benchmark]);
  const separateOverlay = overlayCode !== benchmarkCode && benchmarkMatchesMarket(overlayCode, selectedMarket) ? overlayCode : "";
  const overlayKey = benchmarkScope + separateOverlay;
  useEffect(() => {
    if (!separateOverlay || isDemo) return;
    return watchBenchmark(overlayKey, selectedMarket, window,
      signal => requestBenchmark(separateOverlay, selectedMarket, signal), setOverlayData);
  }, [separateOverlay, overlayKey, selectedMarket, isDemo]);
  const lineBars = useMemo(() => !separateOverlay ? benchmarkCandles
    : !isDemo && overlayData?.key === overlayKey ? overlayData.candles
      : [], [separateOverlay, overlayData, benchmarkCandles, overlayKey, isDemo]);
  const chartVersion = timeframe !== "1d" && bsVersion === "v3" ? "stable" : bsVersion;
  const latestDaily = dailyCandles.at(-1);
  const selectedIdentity = useMemo(() => ({ code: selectedCode, market: selectedMarket, currency: selectedMarket === "US" ? "USD" as const : "CNY" as const }), [selectedCode, selectedMarket]);
  const selectedHoldingKey = useMemo(() => stockStorageKey(selectedIdentity), [selectedIdentity]);
  const currentHolding = holdings[selectedHoldingKey] ?? null;
  const priorDaily = dailyCandles.at(-2);
  const dailyQuote = dataset.dailyHistory?.covered
    ? rawDailyQuote(dataset.dailyHistory, latestDaily?.date ?? "", priorDaily?.date)
    : { ...latestDaily, price: latestDaily?.close ?? null, date: latestDaily?.date ?? "", previousClose: priorDaily?.close ?? null };
  const priceReview = isDemo ? undefined : reviewPrice(selectedCode, selectedMarket, displaySnapshot ?? dailyQuote, dataset.dailyHistory, currentHolding ?? undefined);
  const pricePending = Boolean(closeReview.conflict || closeReview.pendingUSClose || dataset.priceBasis?.includes("待核验") || priceReview?.issue
    || (priceReview?.action && !dataset.dailyHistory?.bars.has(priceReview.action.date)));
  const dailyIndicators = useMemo(() => {
    const study = calculateIndicators(dailyCandles, { version: bsVersion, benchmark: benchmarkCandles });
    return pricePending ? { ...study, guidePoints: study.guidePoints.map(() => null) } : study;
  }, [dailyCandles, bsVersion, benchmarkCandles, pricePending]);
  const indicators = useMemo(() => {
    if (timeframe === "1d") return dailyIndicators;
    const study = calculateIndicators(candles, { version: chartVersion });
    return pricePending ? { ...study, guidePoints: study.guidePoints.map(() => null) } : study;
  }, [timeframe, dailyIndicators, candles, chartVersion, pricePending]);
  const samples = useMemo(() => guideSample(candles, indicators.guidePoints), [candles, indicators]);
  const changes = previousSample && previousSample.rule === chartVersion + timeframe && benchmarkCandles.length
    ? sampleChange(previousSample.samples, samples) : null;
  const todayGuide = realtimeDailySeries.included ? dailyIndicators.guidePoints.at(-1) ?? null : null;
  // Intraday chart rows include synthetic OHLC points. Only the separate
  // account timeline replay has timestamped signal changes and a quote book.
  const signalBacktest = useMemo(() => backtestGuideSignals(pricePending ? [] : dailyCandles, dailyIndicators, dailyStudyPeriods, {
    ruleVersion: bsVersion,
    benchmark: benchmarkCandles,
    roundTripCostPct,
    market: selectedMarket,
    code: selectedCode,
    name: dataset.stockNames[selectedCode] ?? "",
    ...dailyStudyExecution,
  }), [benchmarkCandles, dailyCandles, dailyIndicators, dataset.stockNames, roundTripCostPct, selectedCode, selectedMarket, pricePending, bsVersion]);
  const riskMetrics = useMemo(() => calculateRiskMetrics(dailyCandles, benchmarkCandles), [benchmarkCandles, dailyCandles]);

  const selectedIndex = hoverIndex != null && hoverIndex >= range.from && hoverIndex <= range.to
    ? hoverIndex : Math.max(0, Math.min(range.to, candles.length - 1));
  const selectedCandle = candles[selectedIndex];
  const selectedTone = candleTones(selectedCandle);
  const amountPrefix = selectedCandle && !selectedCandle.time && chartDailyContexts[selectedCandle.date]?.amountEstimated ? "约 " : "";
  const klineConclusion = useMemo(
    () => pricePending ? null : analyzeKlineConclusion(candles, indicators, selectedIndex),
    [candles, indicators, selectedIndex, pricePending],
  );
  const { firstRow, lastRow } = useMemo(() => {
    let first: ParsedDataset["rows"][number] | undefined;
    let last: ParsedDataset["rows"][number] | undefined;
    for (const row of analyticalDataset.rows) {
      if (row.code !== selectedCode) continue;
      if (!first) first = row;
      last = row;
    }
    return { firstRow: first, lastRow: last };
  }, [analyticalDataset.rows, selectedCode]);
  const intent = useMemo(
    () => lastRow ? analyzeMarketIntent(analyticalDataset, selectedCode, lastRow.date) : null,
    [analyticalDataset, selectedCode, lastRow],
  );
  const selectedName = (dataset.dailyHistory || isDemo ? dataset.stockNames[selectedCode] : resolvedStock?.name) ?? "";
  const watchlistName = useMemo(() => {
    if (!user?.id || isDemo) return;
    try {
      return readWatchlistForEdit(accountStorage.getItem("ticklens.watchlist.v1"))
        .find(stock => stockStorageKey(stock) === selectedHoldingKey)?.name;
    } catch {
      // An invalid personal list cannot confirm a name. Public data can still resolve it.
      return undefined;
    }
  }, [user?.id, selectedHoldingKey, isDemo]);
  const sameIdentity = resolvedStock && stockStorageKey(resolvedStock) === selectedHoldingKey;
  const valuation = financialDataset.valuationEvidence;
  const selectedNameForHeading = (isDemo ? [selectedName] : [
    dataset.dailyHistory?.code === selectedCode && dataset.dailyHistory.market === selectedMarket && selectedName,
    sameIdentity && resolvedStock.name,
    displaySnapshot?.code === selectedCode && displaySnapshot.name,
    sameIdentity && financialDataset.code === selectedCode &&
      (!valuation || (valuation.market === selectedMarket && valuation.code === selectedCode)) && financialDataset.name,
    sameIdentity && newsDataset.stockNames[selectedCode],
    currentHolding?.name,
    watchlistName,
  ]).find((name): name is string => typeof name === "string" && Boolean(name.trim()) &&
    ![selectedCode, selectedHoldingKey].includes(name.trim().toUpperCase()))?.trim() ?? "";
  const dailyStudy = useMemo<DailyStudy>(() => ({
    market: selectedMarket, code: selectedCode, name: selectedName, rule: bsVersion, fee: roundTripCostPct,
    daily: dailyCandles, benchmark: benchmarkCandles, benchmarkCode, benchmarkDataset: benchmark?.dataset ?? null, dataset,
    ready: !isDemo && !pricePending && marketLoad.phase === "success", cachedAt: marketLoad.cachedAt,
    result: signalBacktest,
    closeProof: closeReview.verified && closeProof?.quote.fetchedAt ? {
      source: closeProof.quote.source, fetchedAt: closeProof.quote.fetchedAt, retainedAt: retainedClose?.at ?? "",
      observedAt: closeProof.quote.date + " " + closeProof.quote.time.padEnd(8, ":00"),
      ...(closeReview.evidence?.independentClose ? { independentClose: true as const } : {}),
    } : undefined,
  }), [selectedMarket, selectedCode, selectedName, bsVersion, roundTripCostPct, dailyCandles, benchmarkCandles,
    benchmarkCode, benchmark, dataset, isDemo, pricePending, marketLoad, signalBacktest, closeReview.verified,
    closeReview.evidence?.independentClose, closeProof, retainedClose]);
  const benchmarkDetail = isDemo ? "演示行情不请求基准" : benchmark?.status ?? "加载中";
  const observations = useMemo(() => marketLoad.phase === "success" && !pricePending && bsVersion === "v3"
    ? benchmarkObservationNote(dailyCandles, dailyIndicators.guidePoints) : "",
  [marketLoad.phase, pricePending, bsVersion, dailyCandles, dailyIndicators]);
  const { stockStatus, benchmarkStatus } = useMemo(() => dailyStudyStatus(dailyStudy, {
    benchmarkDetail, phase: marketLoad.phase, pricePending, verifiedAt: closeProof?.at, observations,
  }), [dailyStudy, benchmarkDetail, marketLoad.phase, pricePending, closeProof, observations]);
  useEffect(() => {
    document.title = `${selectedNameForHeading ? `${selectedNameForHeading} · ` : ""}${selectedCode} · TrendSight`;
    return () => { document.title = "TrendSight · 市场研究工作台"; };
  }, [selectedCode, selectedNameForHeading]);
  const currentPrice = liveQuote?.price ?? dailyQuote.price;
  const holdingRiskPlan = useMemo(() => (
    !isDemo && !pricePending && !priceReview?.issue && marketLoad.phase === "success"
      ? buildHoldingRiskPlan({
        holding: currentHolding,
        code: selectedCode,
        market: selectedMarket,
        candles: dailyCandles,
        priceBasis: dataset.priceBasis,
        chartAdjustmentFactor: lastRow?.adjustmentFactor,
        provisionalDate: realtimeDailySeries.provisional ? realtimeDailySeries.date : undefined,
      })
      : null
  ), [currentHolding, dailyCandles, dataset.priceBasis, isDemo, lastRow?.adjustmentFactor, marketLoad.phase, realtimeDailySeries.date, realtimeDailySeries.provisional, selectedCode, selectedMarket, pricePending, priceReview?.issue]);
  const riskQuotePrice = liveQuote && realtimeLoad.phase === "success" && isCurrentRiskQuote(liveQuote, selectedMarket, new Date(), verifiedDate) ? liveQuote.price : null;
  const chartRiskPlan = useMemo(() => holdingRiskChartPlan(holdingRiskPlan, riskQuotePrice), [holdingRiskPlan, riskQuotePrice]);
  const displayPrice = displaySnapshot?.price ?? currentPrice;
  const displayChange = priceReview?.result?.change ?? (displaySnapshot ? displaySnapshot.change : dailyQuote.change);
  const directionClass = pricePending || !displayChange ? "" : displayChange > 0 ? "is-up" : "is-down";
  const busy = fetchingStock;
  const selectedNews = useMemo(() => newsDataset.items.filter((item) => item.code === selectedCode), [newsDataset.items, selectedCode]);
  const newsWindow = useMemo(() => {
    const cutoff = latestDaily?.date ?? "";
    const eligible = selectedNews.filter((item) => newsAgeDays(item.publishedAt, cutoff) != null);
    const coverage = newsCoverage(selectedNews);
    const zone = selectedMarket === "US" ? "美东时间" : "北京时间";
    const windowLabel = cutoff ? `日线评分窗口内 ${eligible.length} 个事件` : "日线评分窗口待核验";
    const summary = `检索 ${coverage.articles} 篇，归并 ${selectedNews.length} 个事件，${windowLabel}`;
    return { ...coverage, cutoff, count: eligible.length, summary, windowLabel, zone };
  }, [latestDaily?.date, selectedNews, selectedMarket]);
  const displayedNewsCounts = useMemo(() => displayNewsCounts(selectedNews), [selectedNews]);
  const visibleNews = useMemo(() => {
    const events = displayNewsEvents(selectedNews, newsFilter, hidePriceNews);
    const term = newsQuery.trim().toLowerCase();
    if (!term) return events;
    return events.filter(({ item, sources }) => [item, ...sources].some((article) =>
      [article.title, article.media, article.portal].some((field) => field?.toLowerCase().includes(term))));
  }, [hidePriceNews, newsFilter, newsQuery, selectedNews]);
  const chartEvents = useMemo(
    () => buildChartEvents(selectedNews, financialDataset, selectedCode),
    [financialDataset, selectedCode, selectedNews],
  );
  const factorProfile = useMemo(() => buildFactorProfile(dailyCandles, financialDataset, riskMetrics), [dailyCandles, financialDataset, riskMetrics]);
  const eventStudies = useMemo(() => buildEventStudies(chartEvents, dailyCandles), [chartEvents, dailyCandles]);
  const inspectPredictionDate = useCallback((date: string) => {
    const index = dailyCandles.findIndex((candle) => candle.date === date);
    if (index < 0) return;
    setStockView("market");
    setTimeframe("1d");
    setHoverIndex(index);
    setRange({ from: Math.max(0, index - 30), to: Math.min(dailyCandles.length - 1, index + 30) });
    window.requestAnimationFrame(() => document.getElementById("stock-market")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }, [dailyCandles, setStockView]);
  const stockScore = useMemo(() => buildStockScore({
    candles: dailyCandles,
    indicators: dailyIndicators,
    currentPrice: dailyCandles.at(-1)?.close ?? null,
    intent,
    financials: financialDataset,
    newsItems: selectedNews,
    risk: riskMetrics,
    backtest: signalBacktest,
    dataQuality: dataset.quality,
  }), [dailyCandles, dailyIndicators, dataset.quality, financialDataset, intent, riskMetrics, signalBacktest, selectedNews]);
  const dailySignalSeries = useMemo(() => inspectDailySignals(dailyCandles, dailyIndicators.guidePoints, selectedMarket,
    liveQuote, marketSourceLabel, undefined, new Date(), dataset.dailyHistory?.covered ? closeReview.verified : undefined),
    [dailyCandles, dailyIndicators.guidePoints, selectedMarket, liveQuote, marketSourceLabel, dataset.dailyHistory, closeReview.verified]);
  const staleQuote = activeRealtime?.view.quoteStale ? displaySnapshot : null;
  const quoteEvidence = describeQuote(staleQuote ? { ...staleQuote, quoteRefreshFailed: true } : liveQuote ?? (latestDaily ? {
    date: latestDaily.date, time: "", price: latestDaily.close, previousClose: dailyCandles.at(-2)?.close ?? null,
    source: marketSourceLabel, quoteKind: dailySignalSeries.closed ? "daily-close" : "daily-bar",
  } : undefined), selectedMarket);
  const quoteConflict = displaySnapshot?.crossCheck?.status === "conflict";
  const closeQuoteLabel = quoteConflict ? "多源报价冲突 · 仅供核对"
    : closeReview.evidence?.valuationOnly ? "收盘交叉核对 · 仅估值" : closeReview.conflict ? "收盘价冲突 · 仅供核对"
    : retainedClose && verifiedDate ? "沿用已核验收盘" : closeReview.evidence?.independentClose ? "独立收盘已核对"
    : closeDate && closeDate === closeReview.date && !staleQuote
    ? selectedMarket === "US" ? "常规收盘报价已到（延时源）" : "收盘报价已到"
    : quoteEvidence.kind === "close" && !closeDate && liveQuote && !liveQuote.quoteKind ? "收盘时刻待核验" : quoteEvidence.label;
  const sidebarChangePct = priceReview?.result?.totalPct ?? (displaySnapshot ? displaySnapshot.changePct : dailyQuote.changePct);
  const backupQuote = displaySnapshot?.quoteKind === "daily-close" || displaySnapshot?.quoteKind === "daily-bar";
  const sidebarMarketStatus = staleQuote ? "过期快照 · 自动重试" : backupQuote ? "日 K 备用价" : selectedMarket === "US" && liveQuote ? `常规盘报价 · 采集时为${liveQuote.marketStatus}` : liveQuote?.marketStatus
    ?? (latestDaily?.provisional ? "日 K 暂态" : latestDaily ? "最近收盘" : "等待行情");
  // A missing intraday field cannot be filled from a previous session's bar.
  const priceDigits = (price: number) => selectedMarket === "US" && Math.abs(price) < 1 ? 4 : 3;
  const priceText = (price: number | null | undefined) => formatUnitPrice(price);
  const sidebarPrices = displaySnapshot ?? dailyQuote;
  const sidebarVolume = displaySnapshot ? displaySnapshot.volume : latestDaily?.volume;
  const sidebarAmount = displaySnapshot ? displaySnapshot.amount : latestDaily?.amount;
  const amountEstimated = displaySnapshot ? displaySnapshot.amountEstimated : latestDaily && chartDailyContexts[latestDaily.date]?.amountEstimated;
  const liveFloat = liveQuote && dataset.dailyContexts[liveQuote.date]?.listedAShares;
  const sidebarTurnoverPct = liveFloat && liveQuote && liveQuote.volume > 0
    ? liveQuote.volume / liveFloat * 100
    : !displaySnapshot || displaySnapshot.date === latestDaily?.date ? latestDaily?.turnoverPct ?? null : null;
  const sidebarVolumeText = sidebarVolume == null ? "—" : sidebarVolume >= 10_000_000 ? `${formatNumber(sidebarVolume / 100_000_000, 2)}亿` : compactNumber(sidebarVolume);
  const sidebarAmountText = sidebarAmount == null ? "—" : (amountEstimated ? "约 " : "") + compactNumber(sidebarAmount);
  const sidebarVolumeTitle = sidebarVolume == null ? undefined : `${formatNumber(sidebarVolume, 0)} 股`;
  const sidebarAmountTitle = sidebarAmount == null ? undefined : `${currencySymbol(selectedIdentity.currency)}${formatNumber(sidebarAmount, 0)}`;
  const dailyOnly = dataset.dataLevel.includes("日K聚合");

  const rememberRecentStock = useCallback((code: string, name: string, market: StockMarket) => {
    if (!user || recentRequest.current === requestVersionRef.current) return;
    const normalizedCode = code.trim();
    const normalizedName = name.trim();
    if (!(market === "US" ? isUSStockSymbol(normalizedCode) : cnStockCodePattern.test(normalizedCode)) || !normalizedName) return;
    recentRequest.current = requestVersionRef.current;
    try {
      const row = { code: normalizedCode, name: normalizedName, market, queriedAt: Date.now() };
      const merged = mergeRecentStocks(accountStorage.getItem(recentStocksStorageKey) ?? "[]", JSON.stringify([row]));
      accountStorage.setItem(recentStocksStorageKey, merged, mergeRecentStocks);
    } catch { /* Keep the last valid history if a record cannot be read. */ }
  }, [user]);

  const saveHolding = useCallback((shares: number, cost: number, trades?: import("./lib/holdingTrades").HoldingTrade[],
    balanceChanges?: import("./lib/holdingTrades").BalanceChange[]) => {
    if (isDemo || !(selectedMarket === "US" ? isUSStockSymbol(selectedCode) : cnStockCodePattern.test(selectedCode))) return;
    commitHoldings({ [selectedHoldingKey]: {
      code: selectedCode,
      name: currentHolding?.name || (dataset.stockNames[selectedCode] || selectedCode).slice(0, 40),
      ...(selectedMarket === "US" ? { market: "US", currency: "USD" } as const : {}),
      shares,
      cost,
      trades,
      balanceChanges,
      updatedAt: new Date().toISOString(),
    } });
  }, [commitHoldings, currentHolding?.name, dataset.stockNames, isDemo, selectedCode, selectedHoldingKey, selectedMarket]);

  const clearHolding = useCallback(() => {
    commitHoldings({ [selectedHoldingKey]: null });
  }, [commitHoldings, selectedHoldingKey]);

  const applyDataset = useCallback((parsed: ParsedDataset & { dailyHistory?: HoldingDailyHistory }, name: string) => {
    const code = parsed.codes[0];
    const requested = new URLSearchParams(window.location.search).get("tf");
    const period = parsed.dataLevel.includes("日K聚合") ? "1d" : timeframes.find(({ key }) => key === requested)?.key ?? "1d";
    setDataset(parsed);
    setSelectedCode(code);
    setRange(defaultRange(aggregateCandles(parsed.rows, code, period).length, period));
    setHoverIndex(null);
    setMarketSourceLabel(name);
    setIsDemo(false);
    setTimeframe(period);
  }, []);

  const applyNewsDataset = useCallback((parsed: ParsedNewsDataset, name: string) => {
    setNewsDataset(parsed);
    setNewsSourceLabel(name);
    setNewsFilter("全部");
    setHidePriceNews(false);
    setNewsQuery("");
    setNewsExpanded(false);
  }, []);

  const fetchStockData = useCallback(async (queryValue = queryText, mode: "initial" | "refresh" | "retry" | "recover" = "refresh") => {
    const query = queryValue.trim();
    if (!query) {
      setError("请输入股票代码或名称，例如 平安银行、002747 或 sh600000");
      return;
    }
    requestControllerRef.current?.abort();
    const requestController = new AbortController();
    requestControllerRef.current = requestController;
    const deadline = createRequestDeadline(requestController.signal, requestTimeoutMs);
    const requestVersion = requestVersionRef.current + 1;
    requestVersionRef.current = requestVersion;
    setFetchingStock(true);
    setError("");
    setPendingQuery(query);
    // Identity is established before any source returns, even when the first daily history fails.
    const inPlace = (mode === "retry" || mode === "recover") && !isDemo && resolvedStock
      && query === stockRouteKey(resolvedStock) && query === stockRouteKey(selectedIdentity);
    if (!inPlace) setResolvedStock(null);
    const needMarket = !inPlace || marketLoad.phase === "error" || (mode === "recover" && !!marketLoad.cachedAt);
    const needNews = !inPlace || newsLoad.phase === "error" || (mode === "recover" && !!newsLoad.cachedAt);
    const needFinancial = !inPlace || financialLoad.phase === "error";
    if (needMarket) {
      marketVersionRef.current += 1;
      setMarketLoad({ phase: "loading", detail: `正在加载 ${query}` });
    }
    if (needNews) {
      setNewsSourceLabel(`${query} · 新闻`);
      setNewsLoad({ phase: "loading", detail: "正在获取新闻…" });
      setNewsDataset(emptyNewsDataset());
      setNewsFilter("全部");
      setNewsQuery("");
      setNewsExpanded(false);
    }
    if (needFinancial) {
      setFinancialSourceLabel(`${query} · 基本面`);
      setFinancialLoad({ phase: "loading", detail: "正在获取基本面…" });
      setFinancialDataset(emptyFinancialDataset());
    }

    const post = (endpoint: string, payload: unknown) => deadline.run(async () => {
        for (let attempt = 0; ; attempt++) {
          deadline.signal.throwIfAborted();
          try {
            const response = await fetch(endpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json",
                ...(mode === "initial" && endpoint === "/api/local-stock-financials" && { "X-TrendSight-Snapshot": "shared" }) },
              body: JSON.stringify(payload),
              signal: deadline.signal,
            });
            if (attempt || ![502, 503, 504, 408].includes(response.status) || response.headers?.has("Retry-After")) {
              // Preserve HTTP errors even when the error response stream breaks.
              const body = response.ok ? await response.text() : await response.text().catch(() => "");
              return { response, body };
            }
            void response.body?.cancel().catch(() => {});
          } catch (error) {
            if (attempt || !(error instanceof TypeError)) throw error;
          }
          await new Promise(resolve => setTimeout(resolve, 500));
        }
    });

    const requestCsv = async (endpoint: string, payload: unknown, fallback: string) => {
      let response: Response;
      let body: string;
      try {
        ({ response, body } = await post(endpoint, payload));
      } catch (reason) {
        // Cancellation must not start a fallback or allow a late cache result to update another stock.
        deadline.signal.throwIfAborted();
        const cached = await deadline.run(() => readCachedText(endpoint, payload));
        if (cached) return { csv: cached.text, cachedAt: cached.cachedAt };
        throw reason;
      }
      if (response.ok) return { csv: body, cachedAt: undefined };
      let message = fallback;
      try {
        message = String((JSON.parse(body) as { error?: unknown }).error || message);
      } catch {
        if (body.trim()) message = body.trim();
      }
      throw new Error(message);
    };

    const requestJson = async <T,>(endpoint: string, payload: unknown, fallback: string): Promise<T> => {
      const { response, body } = await post(endpoint, payload);
      let parsed: { error?: unknown } | T;
      try {
        parsed = JSON.parse(body) as { error?: unknown } | T;
      } catch {
        throw new Error(response.ok ? "基本面服务返回了无效数据" : body.trim() || fallback);
      }
      if (!response.ok) throw new Error(String((parsed as { error?: unknown }).error || fallback));
      return parsed as T;
    };

    try {
      const resolved = inPlace ? resolvedStock
        : await deadline.run(() => resolveStockQuery(query, deadline.signal));
      if (requestVersion !== requestVersionRef.current) return;
      setResolvedStock(resolved);
      const normalizedCode = resolved.code;
      const market = resolved.market;
      const endpoints = market === "US" ? {
        market: "/api/us-stock-data",
        news: "/api/us-stock-news",
        financials: "/api/us-stock-financials",
      } : {
        market: "/api/local-stock-data",
        news: "/api/local-stock-news",
        financials: "/api/local-stock-financials",
      };
      const resolvedLabel = `${resolved.name ? `${resolved.name} · ` : ""}${normalizedCode}`;
      setQueryText(resolved.name || normalizedCode);
      setPendingQuery(resolvedLabel);
      if (needNews) setNewsSourceLabel(`${resolvedLabel} · 最新新闻`);
      const objective = market === "US" ? fundObjectives.get(normalizedCode) : undefined;
      const isFund = market === "US" && isUSFund(normalizedCode, resolved.name);
      if (needFinancial) setFinancialSourceLabel(`${resolvedLabel} · ${isFund ? "基金资料" : "基本面"}`);
      if (needMarket) setMarketLoad({ phase: "loading", detail: `正在获取 ${resolvedLabel} 最多约 5 年的${market === "US" ? "美股" : "前复权"}日 K` });
      if (needFinancial) setFinancialLoad(isFund ? { phase: "idle", detail: objective
        ? `${objective.underlying} · ${fundTarget(objective)} · 公司财报不适用` : "ETF 资料待核验 · 公司财报不适用" }
        : { phase: "loading", detail: market === "US" ? "正在从 SEC 获取 Company Facts…" : "正在获取估值、分红与三张财务报表…" });
      const sourceStartedAt = performance.now();

      // The three data sources run concurrently. Each branch updates its section
      // as soon as its own response arrives, without waiting for the other one.
      const marketPayload = { code: normalizedCode, days: 1250, ...(market === "CN" ? { kind: "stock" } : {}) };
      const marketTask = !needMarket ? Promise.resolve() : requestCsv(endpoints.market, marketPayload, "获取行情数据失败")
        .then(({ csv, cachedAt }) => {
          if (requestVersion !== requestVersionRef.current) return;
          const parsed = parseMarketCsv(csv);
          const resultCode = parsed.codes[0];
          if (parsed.codes.length !== 1 || resultCode !== normalizedCode) throw new Error("日 K 证券与请求不匹配");
          const resultName = parsed.stockNames[resultCode] ?? resolved.name;
          const resultCandles = aggregateCandles(parsed.rows, resultCode, "1d");
          const source = `${resultName ? `${resultName} · ` : ""}${resultCode} · ${market === "US" ? "美股日 K" : "最多5年前复权日K"}`;
          const receivedAt = cachedAt ?? new Date().toISOString();
          const dailyHistory = readHoldingDailyHistory(parsed, resultCode, market, dailyProvider(csv, parsed.priceBasis), receivedAt, csv);
          const previous = dataset.dailyHistory;
          const clock = exchangeClock(market, new Date(receivedAt));
          if (dailyHistory.dataAt > clock.date || dailyHistory.observedAt > clock.date + " " + clock.time) {
            throw new Error("日 K 时间晚于接收时间");
          }
          if (previous && previous.code === resultCode && (dailyHistory.dataAt < previous.dataAt ||
              (dailyHistory.dataAt === previous.dataAt && previous.observedAt && dailyHistory.observedAt < previous.observedAt))) {
            throw new Error("日 K 数据时间倒退");
          }
          if (!cachedAt && !parsed.skipped) void writeCachedText(endpoints.market, marketPayload, csv);
          setSelectedMarket(market);
          setBenchmarkCode((current) => benchmarkMatchesMarket(current, market) ? current : market === "US" ? "SPY" : "000300");
          applyDataset({ ...parsed, dailyHistory }, source);
          setIdentifiedFundCode(isFund ? normalizedCode : "");
          setReviewFailed(false);
          rememberRecentStock(resultCode, resultName, market);
          setMarketLoad({
            phase: "success",
            cachedAt,
            detail: resultCandles.length.toLocaleString("zh-CN") + " 个交易日" + (parsed.skipped ? " · 已跳过 " + parsed.skipped + " 条异常记录" : " · 日 K 已加载"),
          });
          setInitialRouteState((current) => current === "loading" ? "ready" : current);
          setInitialRouteError("");
          setFreshness((current) => ({ ...current, market: dailyHistory.observedAt }));
          reportTelemetry("market_success", performance.now() - sourceStartedAt);
        })
        .catch((reason) => {
          if (requestController.signal.aborted || requestVersion !== requestVersionRef.current) throw reason;
          const message = deadline.signal.aborted ? "请求超时（15 秒），请重试" : reason instanceof Error ? reason.message : "获取失败";
          const failure = sourceFailure(message);
          setMarketLoad({ ...failure, detail: dataset.dailyHistory
            ? `${failure.detail}；仍显示 ${selectedName || selectedCode} 的上一份成功行情` : failure.detail });
          setInitialRouteState((current) => current === "loading" ? "error" : current);
          setInitialRouteError(message);
          reportTelemetry("market_error", performance.now() - sourceStartedAt);
          throw new Error(`行情：${message}`);
        });

      const newsPayload = { code: normalizedCode, limit: recentNewsLimit };
      const newsTask = !needNews ? Promise.resolve() : requestCsv(endpoints.news, newsPayload, "获取新闻数据失败")
        .then(({ csv, cachedAt }) => {
          if (requestVersion !== requestVersionRef.current) return;
          const parsed = parseNewsCsv(csv, normalizedCode);
          const resultCode = normalizedCode;
          if (!cachedAt && !parsed.skipped) void writeCachedText(endpoints.news, newsPayload, csv);
          const resultName = parsed.stockNames[resultCode] ?? resolved.name;
          applyNewsDataset(parsed, `${resultName ? `${resultName} · ` : ""}${resultCode} · 新闻`);
          rememberRecentStock(resultCode, resultName, market);
          setNewsLoad({
            phase: "success", cachedAt,
            detail: `已加载 ${parsed.items.length.toLocaleString("zh-CN")} 个新闻事件，舆情已更新`,
          });
          setFreshness((current) => ({ ...current, news: cachedAt ?? new Date().toISOString() }));
          reportTelemetry("news_success", performance.now() - sourceStartedAt);
        })
        .catch((reason) => {
          if (requestController.signal.aborted || requestVersion !== requestVersionRef.current) throw reason;
          const message = deadline.signal.aborted ? "请求超时（15 秒），请重试" : reason instanceof Error ? reason.message : "获取失败";
          setNewsLoad(sourceFailure(message));
          reportTelemetry("news_error", performance.now() - sourceStartedAt);
          throw new Error(`新闻：${message}`);
        });

      const financialTask = isFund || !needFinancial ? Promise.resolve() : requestJson<FinancialDataset>(
        endpoints.financials,
        { code: normalizedCode },
        "获取基本面数据失败",
      )
        .then((parsed) => {
          if (requestVersion !== requestVersionRef.current) return;
          if (parsed?.code !== normalizedCode) throw new Error("基本面证券与请求不匹配");
          if (!Array.isArray(parsed.reports) || !parsed.reports.length || !parsed.reports.every(report => report?.reportDate)
              || typeof parsed.snapshot?.latestDividendDate !== "string" || !parsed.holderStructure || !Array.isArray(parsed.analysis?.periods)
              || !parsed.analysis.periods.every(period => period?.reportDate)) {
            throw new Error("基本面服务未返回可用数据");
          }
          setFinancialDataset(parsed);
          const resultName = parsed.name || resolved.name;
          setFinancialSourceLabel(`${resultName ? `${resultName} · ` : ""}${parsed.code} · 基本面`);
          rememberRecentStock(parsed.code, resultName, market);
          setFinancialLoad({
            phase: "success",
            detail: `估值、股息与 ${parsed.analysis?.periods?.length || parsed.reports.length} 个报告期已加载`,
          });
          setFreshness((current) => ({ ...current, financial: parsed.fetchedAt || new Date().toISOString() }));
          reportTelemetry("financial_success", performance.now() - sourceStartedAt);
        })
        .catch((reason) => {
          if (requestController.signal.aborted || requestVersion !== requestVersionRef.current) throw reason;
          const message = deadline.signal.aborted ? "请求超时（15 秒），请重试" : reason instanceof Error ? reason.message : "获取失败";
          setFinancialLoad(sourceFailure(message));
          reportTelemetry("financial_error", performance.now() - sourceStartedAt);
          throw new Error(`基本面：${message}`);
        });

      const results = await Promise.allSettled([marketTask, newsTask, financialTask]);
      if (requestVersion !== requestVersionRef.current) return;
      const failures = results.flatMap((result) =>
        result.status === "rejected"
          ? [result.reason instanceof Error ? result.reason.message : "数据获取失败"]
          : [],
      );
      setError(failures.filter(message => !isNetworkFailure(message)).join("；"));
    } catch (reason) {
      if (requestController.signal.aborted || requestVersion !== requestVersionRef.current) return;
      const message = deadline.signal.aborted ? "请求超时（15 秒），请重试" : reason instanceof Error ? reason.message : "获取股票数据失败";
      setMarketLoad(sourceFailure(message));
      setNewsLoad({ phase: "error", detail: "未能识别股票，新闻查询未启动" });
      setFinancialLoad({ phase: "error", detail: "未能识别股票，财报查询未启动" });
      setError(message);
      setInitialRouteState((current) => current === "loading" ? "error" : current);
      setInitialRouteError(message);
    } finally {
      deadline.dispose();
      if (requestVersion === requestVersionRef.current) {
        requestControllerRef.current = null;
        setFetchingStock(false);
        setPendingQuery("");
      }
    }
  }, [applyDataset, applyNewsDataset, dataset.dailyHistory, financialLoad.phase, resolvedStock, isDemo,
    marketLoad.phase, marketLoad.cachedAt, newsLoad.phase, newsLoad.cachedAt, queryText, rememberRecentStock, selectedCode, selectedIdentity, selectedName]);

  const resetDemo = () => {
    requestControllerRef.current?.abort();
    requestVersionRef.current += 1;
    marketVersionRef.current += 1;
    const demo = createDemoDataset();
    setDataset(demo);
    setSelectedMarket("CN");
    setBenchmarkCode("000300");
    setSelectedCode(demo.codes[0]);
    setRange(defaultRange(aggregateCandles(demo.rows, demo.codes[0], "1d").length, "1d"));
    setHoverIndex(null);
    setMarketSourceLabel("演示行情");
    setMarketLoad({
      phase: "success",
      detail: `${demo.rows.length.toLocaleString("zh-CN")} 条演示分笔已就绪`,
    });
    setNewsDataset(emptyNewsDataset());
    setFinancialDataset(emptyFinancialDataset());
    setRealtimeEvidence(null);
    setRealtimeLoad({ phase: "idle", detail: "输入股票后自动获取当前交易日分钟 K 线与五档盘口" });
    setNewsSourceLabel("等待查询");
    setFinancialSourceLabel("等待查询");
    setNewsLoad({ phase: "idle", detail: "输入股票代码或名称后自动获取最新新闻" });
    setFinancialLoad({ phase: "idle", detail: "输入股票后自动获取估值、分红与历史财报诊断" });
    setNewsFilter("全部");
    setNewsQuery("");
    setNewsExpanded(false);
    setIsDemo(true);
    setError("");
    setPendingQuery("");
    setQueryText("");
    setBenchmarkDataset(null);
    setTimeframe("1d");
    setFreshness({ market: "", financial: "", news: "" });
  };

  const exportPlan = useMemo(() => chartExportPlan(candles, exportWindow ? range : null, includeProvisional),
    [candles, exportWindow, range, includeProvisional]);
  const exportCandles = () => {
    if (!candles.length) return;
    const liveDate = liveQuote?.fetchedAt ? new Date(liveQuote.fetchedAt) : null;
    const liveClock = liveDate && Number.isFinite(liveDate.getTime()) ? exchangeClock(selectedMarket, liveDate) : null;
    const liveStamp = liveClock ? `${liveClock.date} ${liveClock.time}` : "";
    const columns = exportIndicators ? chartIndicatorColumns(indicators, overlays, lowerIndicator) : [];
    const rows = [
      ["时间", "开盘", "最高", "最低", "收盘", selectedMarket === "US" ? "VWAP(USD)" : "VWAP(前复权)", "涨跌", "涨跌幅(%)", "成交量(股)", selectedMarket === "US" ? "成交额(USD)" : "成交额(元)", "换手率(%)", "市场", "币种", "行情口径", selectedMarket === "US" ? "采集时间(美东)" : "采集时间(北京)", "状态",
        "证券代码", "成交量来源", "成交量单位", "统计时段", "成交场所范围", ...columns.map(column => column.name), "成交额口径"],
    ];
    exportPlan.indices.forEach((index) => {
      const candle = candles[index];
      const hasPrevious = index > 0 && !candles[index - 1].provisional;
      const liveBar = timeframe === "1d" && candle.date === liveBarDate;
      const estimated = !candle.time && chartDailyContexts[candle.date]?.amountEstimated;
      rows.push([
        candle.key,
        candle.open.toFixed(selectedMarket === "US" ? 4 : 3),
        candle.high.toFixed(selectedMarket === "US" ? 4 : 3),
        candle.low.toFixed(selectedMarket === "US" ? 4 : 3),
        candle.close.toFixed(selectedMarket === "US" ? 4 : 3),
        candle.volume > 0 ? candle.vwap.toFixed(selectedMarket === "US" ? 4 : 3) : "",
        hasPrevious ? candle.change.toFixed(selectedMarket === "US" ? 4 : 3) : "",
        hasPrevious ? candle.changePct.toFixed(3) : "",
        String(Math.round(candle.volume)),
        candle.amount.toFixed(selectedMarket === "US" ? 4 : 3),
        candle.turnoverPct == null ? "" : candle.turnoverPct.toFixed(4),
        selectedMarket, selectedIdentity.currency, dataset.priceBasis || "待核验",
        liveBar ? liveStamp : freshness.market,
        timeframe !== "1d" ? "分钟源" : candle.provisional ? "未定稿" : "已定稿",
        ...volumeAuditFields(selectedCode, timeframe, dataset.dailyHistory?.source, liveBar ? liveQuote?.source || "实时快照" : undefined, isDemo),
        ...columns.map(column => column.value(index)),
        estimated ? "估算" : liveBar ? "实时快照" : "来源提供",
      ]);
    });
    if (rows.length === 1) {
      setWorkspaceNotice("当前范围暂无可导出的 K 线，请调整日期范围或定稿状态。");
      return;
    }
    const blob = new Blob(["\uFEFF", rows.map((row) => row.map((cell) => /[",\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell).join(",")).join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${selectedCode}-${timeframe}-kline.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const fetchStockDataRef = useRef(fetchStockData);
  useEffect(() => { fetchStockDataRef.current = fetchStockData; }, [fetchStockData]);

  useEffect(() => {
    void fetchStockDataRef.current(initialStockCode, "initial");
  }, [initialStockCode]);

  const restoredShare = useRef(false);
  useEffect(() => {
    if (initialRouteState !== "ready" || !storageHydrated || restoredShare.current) return;
    restoredShare.current = true;
    const params = new URLSearchParams(window.location.search);
    const sharedTimeframe = params.get("tf");
    const sharedLower = params.get("lower");
    const sharedOverlays = params.get("ov")?.split(",").filter(Boolean) ?? [];
    const sharedFrom = params.has("from") ? Number(params.get("from")) : NaN;
    const sharedTo = params.has("to") ? Number(params.get("to")) : NaN;
    const sharedCode = params.get("stock") ?? "";
    const sharedMode = params.get("mode");
    const readBenchmark = (key: string) => {
      const raw = params.get(key);
      return raw && selectedMarket === "US" ? normalizeUSSymbol(raw) : raw;
    };
    const sharedBenchmark = readBenchmark("benchmark");
    const applySharedState = () => {
      const sharedMarket = parseStockRoute(sharedCode)?.market ?? parseStockRoute(initialStockCode)?.market ?? "CN";
      const hasTimeframe = timeframes.some((item) => item.key === sharedTimeframe);
      const hasLower = lowerIndicators.includes(sharedLower as LowerIndicator);
      const hasMode = sharedMode === "basic" || sharedMode === "pro";
      const hasBenchmark = Boolean(sharedBenchmark && benchmarkMatchesMarket(sharedBenchmark, sharedMarket));
      const hasRange = Number.isSafeInteger(sharedFrom) && Number.isSafeInteger(sharedTo) && sharedFrom >= 0 && sharedTo > sharedFrom;
      const hasOverlays = params.get("ov") === "" || sharedOverlays.some((key) => ["ma5", "ma10", "ma20", "ema", "boll", "vwap", "nineTurn", "guides"].includes(key));
      const hasSharedView = hasTimeframe || hasLower || hasMode || hasBenchmark || hasRange || hasOverlays;
      if (!hasSharedView) return;
      const rule = params.get("rule");
      const fee = params.get("fee");
      const overlay = readBenchmark("overlay");
      const layers = params.get("layers");
      const validRule = rule === "v2" || rule === "v3" || rule === "stable";
      const validFee = Boolean(fee?.trim()) && Number(fee) >= 0 && Number(fee) <= 5;
      if (validRule) setBsVersion(rule);
      if (validFee) setRoundTripCostPct(Number(fee));
      if (overlay && benchmarkMatchesMarket(overlay, sharedMarket)) setOverlayCode(overlay);
      if (layers === "price" || layers === "signal" || layers === "holding" || layers === "custom") setPreset(layers);
      else if (hasOverlays) setPreset("custom");
      if (hasMode) setViewMode(sharedMode as ViewMode);
      if (hasBenchmark) setBenchmarkCode(sharedBenchmark!);
      if (hasTimeframe) {
        const period = dataset.dataLevel.includes("日K聚合") ? "1d" : sharedTimeframe as Timeframe;
        setTimeframe(period);
        if (!hasRange) setRange(defaultRange(aggregateCandles(dataset.rows, selectedCode, period).length, period));
      }
      if (hasLower) setLowerIndicator(sharedLower as LowerIndicator);
      if (hasOverlays) {
        setOverlays((current) => Object.fromEntries(Object.keys(current).map((key) => [key, sharedOverlays.includes(key)])) as typeof current);
      }
      const first = params.get("first");
      const last = params.get("last");
      if (first && last) {
        const bars = aggregateCandles(dataset.rows, selectedCode, hasTimeframe && !dataset.dataLevel.includes("日K聚合") ? sharedTimeframe as Timeframe : "1d");
        const restored = locateStudyRange(bars, first, last);
        setRange(restored ?? defaultRange(bars.length, hasTimeframe ? sharedTimeframe as Timeframe : "1d"));
        setWorkspaceNotice(`${restored ? "已恢复" : "历史区间缺失，保留默认视窗"} · ${first} 至 ${last} · 基准 ${hasBenchmark ? sharedBenchmark : "沿用当前"} · 规则 ${validRule ? rule : "沿用当前"} · 摩擦 ${validFee ? Number(fee) + "%" : "沿用当前"}`);
      } else if (hasRange) {
        const period = hasTimeframe && !dataset.dataLevel.includes("日K聚合") ? sharedTimeframe as Timeframe : "1d";
        const length = aggregateCandles(dataset.rows, selectedCode, period).length;
        setRange(sharedTo < length ? { from: sharedFrom, to: sharedTo } : defaultRange(length, period));
        setWorkspaceNotice(sharedTo < length ? "已从分享链接恢复索引，请核对日期、规则和成本。" : "索引超出可用数据，已使用默认视窗。");
      } else if (sharedCode && (hasLower || hasMode || hasBenchmark || hasOverlays)) {
        setWorkspaceNotice("已从分享链接恢复可用参数，未指定的区间、规则或费用沿用当前设置。");
      }
    };
    applySharedState();
  }, [dataset, initialRouteState, initialStockCode, selectedCode, selectedMarket, storageHydrated]);

  const currentWorkspace = (): StudyView => ({
    firstKey: candles[range.from]?.key,
    lastKey: candles[range.to]?.key,
    tab: stockView, mode: viewMode, finance: stockView === "financials" ? financialWorkspaceView(new URL(window.location.href)) : undefined,
    prediction: stockView === "models" ? activePrediction.current : undefined,
    benchmark: benchmarkCode, overlay: overlayCode, rule: bsVersion, fee: roundTripCostPct, preset,
    version: 1,
    code: selectedCode,
    market: selectedMarket,
    isDemo,
    timeframe,
    lowerIndicator,
    overlays: Object.entries(overlays).filter(([, active]) => active).map(([key]) => key),
    range,
    savedAt: new Date().toISOString(),
  });

  const copyWorkspaceLink = () => {
    setShareNotice(null);
    const view = currentWorkspace();
    setShareImage(publicStudyImage({
      view, candles, history: dataset.dailyHistory, priceBasis: dataset.priceBasis,
      ready: marketLoad.phase === "success", cached: Boolean(marketLoad.cachedAt),
      pending: pricePending || quoteConflict, temporary: Boolean(scoreNotice),
      live: liveBarDate && realtimeSnapshot ? { date: liveBarDate, source: realtimeSnapshot.source, time: realtimeSnapshot.time } : undefined,
    }));
    setPreview(view);
  };
  const savedViews = savedWorkspace?.views ?? (savedWorkspace ? [savedWorkspace] : []);
  const hasSavedView = savedViews.length > 0;
  const saveWorkspace = () => {
    const title = window.prompt("为研究视图命名", `${selectedName || selectedCode} · ${candles[range.to]?.key ?? timeframe}`)?.trim();
    if (!title) return;
    try {
      const workspace = { ...(preview ?? currentWorkspace()), title };
      const stored = JSON.parse(accountStorage.getItem(workspaceStorageKey) ?? "null") as StudyLibrary | null;
      const existing = stored?.views ?? (stored ? [stored] : []);
      if (existing.some((item) => item.title === title) && !window.confirm("更新同名视图？")) return;
      const library = { ...workspace, views: [workspace, ...existing.filter((item) => item.title !== title)] };
      accountStorage.setItem(workspaceStorageKey, JSON.stringify(library));
      setSavedWorkspace(library);
      setViewIndex(0);
      setWorkspaceNotice(`“${title}”已加入保存队列，请查看账户同步状态。`);
      setPreview(null);
      reportTelemetry("workspace_saved");
    } catch {
      setWorkspaceNotice("保存研究视图失败，请查看同步状态并重试。");
    }
  };

  const restoreWorkspace = () => {
    try {
      const workspace = savedViews[viewIndex];
      if (!workspace || workspace.version !== 1) throw new Error("未找到有效视图");
      if (workspace.isDemo) {
        resetDemo();
        setTimeframe(workspace.timeframe);
        setRange(workspace.range);
      } else {
        window.location.assign(studyUrl(workspace, window.location.origin));
      }
    } catch {
      setWorkspaceNotice("保存的研究视图无效或已被清除。");
    }
  };

  const exportResearchReport = async () => {
    const exportedAt = new Date().toISOString();
    const report = buildResearchReport({
      benchmarkName: benchmarkName === benchmarkCode ? benchmarkCode : `${benchmarkName} (${benchmarkCode})`,
      stockStatus, benchmarkStatus,
      ...researchInputs,
      name: selectedName,
      timeframe,
      candles,
      // The exported report covers the complete series, independent of the viewport.
      conclusion: pricePending ? null : analyzeKlineConclusion(candles, indicators, candles.length - 1),
      backtest: signalBacktest,
      scoreGroups: dailyStudy.ready ? summarizeSignalPerformance(
        dailySignalSamples(dailyCandles, dailyIndicators.guidePoints, selectedMarket), "score",
      ) : undefined,
      newsDataset, newsLoad, marketObservedAt: freshness.market, generatedAt: exportedAt,
    });
    let appendix = "";
    let notice = "当前回测无可归档的定稿输入，未附日 K 版本。";
    if (dailyStudy.ready && signalBacktest.throughDate && buildResearchEvidence(researchInputs).close.status !== "conflict") {
      try {
        appendix = studyMarkdown(await saveStudy(dailyStudy, exportedAt));
        notice = "已附日 K 版本，可在「模型与风险」导入复算。";
      } catch (reason) {
        notice = "未附日 K 版本。" + (reason instanceof Error ? reason.message : "请重试。");
      }
    }
    const blob = new Blob([report, appendix], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${selectedCode}-${timeframe}-${exportedAt.replaceAll(":", "-")}-research-report.md`;
    anchor.click();
    URL.revokeObjectURL(url);
    setWorkspaceNotice("研究报告已导出。" + notice);
    reportTelemetry("report_exported");
  };

  const [selectedK, selectedD, selectedJ] = oscillatorReadings(indicators, "KDJ", selectedIndex);
  const currentIndicator = {
    ma5: indicators.ma5[selectedIndex],
    ma10: indicators.ma10[selectedIndex],
    ma20: indicators.ma20[selectedIndex],
    rsi: indicators.rsi[selectedIndex],
    dif: indicators.macdDif[selectedIndex],
    dea: indicators.macdDea[selectedIndex],
    k: selectedK.value,
    d: selectedD.value,
    j: selectedJ.value,
    atr: indicators.atr14[selectedIndex],
    nineTurn: indicators.nineTurn[selectedIndex],
    guide: indicators.guidePoints[selectedIndex],
  };

  // Rebuild only public navigation state. A financial subtab may come from a legacy anchor.
  const returnParams = new URLSearchParams({ stock: stockRouteKey(selectedIdentity), tab: stockView });
  if (stockView === "financials" && typeof window !== "undefined") {
    returnParams.set("finance", financialWorkspaceView(new URL(window.location.href)));
  }
  if (stockView === "models" && initialPrediction && typeof window !== "undefined") {
    writeStudyPrediction(returnParams, initialPrediction);
    const benchmark = new URLSearchParams(window.location.search).get("benchmark");
    if (benchmark && benchmarkMatchesMarket(benchmark, selectedMarket)) returnParams.set("benchmark", benchmark);
  }
  const returnToMinutes = stockView === "market" && typeof window !== "undefined" && window.location.hash === "#realtime-trading";
  const authReturnPath = `/?${returnParams}${returnToMinutes ? "#realtime-trading" : ""}`;
  const recovery = stockRecoveryPlan(marketLoad, financialLoad, newsLoad, offline);
  if (initialRouteState !== "ready") {
    const resolved = resolvedStock && stockRouteKey(resolvedStock) === stockRouteKey(selectedIdentity);
    return (
      <div className="research-page">
        <SiteBanner activePage="stock" currentStockCode={selectedCode} currentStockMarket={selectedMarket} currentStockTab={stockView} authReturnPath={authReturnPath} appearance={appearance} onToggleAppearance={toggleAppearance} onOpenStock={onOpenStock} onOpenPortfolio={onBackHome} statusText={initialRouteState === "loading" ? `正在加载 ${initialStockCode}` : resolved ? "日 K 待重试" : "证券识别待重试"} />
        <StockInitialLoading
          code={initialStockCode}
          backLabel={user ? "返回工作台" : "返回股票查询"}
          phase={initialRouteState}
          error={resolved ? [isNetworkFailure(initialRouteError) ? "" : initialRouteError, recovery.message].filter(Boolean).join(" ")
            : offline || isNetworkFailure(initialRouteError) ? "当前网络不可用，请联网后重新识别证券。" : initialRouteError}
          resolved={Boolean(resolved)}
          sessionCode={resolved && initialRouteState === "error" && selectedMarket === "US" ? selectedCode : undefined}
          busy={fetchingStock}
          market={selectedMarket}
          loads={{ market: marketLoad, financial: financialLoad, news: newsLoad }}
          financial={resolved && financialLoad.phase === "success" && financialDataset.code === selectedCode
            ? { reports: financialDataset.reports, source: financialDataset.source } : undefined}
          news={resolved && newsLoad.phase === "success" ? visibleNews : undefined}
          freshness={freshness}
          onBackHome={onBackHome}
          onRetry={() => {
            if (fetchingStock) return;
            setInitialRouteState("loading");
            setInitialRouteError("");
            void fetchStockData(stockRouteKey(selectedIdentity), resolved ? recovery.mode : "initial");
          }}
        />
      </div>
    );
  }

  const fund = selectedMarket === "US" ? fundObjectives.get(selectedCode) : undefined;
  const showFund = Boolean(fund) || (selectedMarket === "US" && identifiedFundCode === selectedCode);
  const researchInputs = {
    code: selectedCode, market: selectedMarket, marketLoad, priceBasis: dataset.priceBasis,
    pricePending, pricePendingReason: closeReview.conflict || closeReview.pendingUSClose ? closeReview.reason : undefined,
    financialDataset, financialLoad, isFund: showFund,
    observations: {
      history: retainedClose?.history ?? dataset.dailyHistory,
      quote: retainedClose?.quote ?? liveQuote ?? (displaySnapshot ? { ...displaySnapshot, quoteRefreshFailed: true } : null),
      retainedAt: retainedClose?.at, demo: isDemo,
    },
  };
  const sources = showFund ? [marketLoad, newsLoad] : [marketLoad, financialLoad, newsLoad];
  const [dailyCache, newsCache] = [marketLoad, newsLoad].map(({ cachedAt }, index) => {
    if (!cachedAt) return "";
    const clock = exchangeClock(selectedMarket, new Date(cachedAt));
    return (index ? "新闻" : "日 K ") + "只读缓存 · " + clock.date + " " + clock.time + (selectedMarket === "US" ? " 美东" : " 北京");
  });
  const cachedSources = [dailyCache, newsCache].filter(Boolean);
  const retrySources = () => void fetchStockData(stockRouteKey(selectedIdentity), recovery.mode);
  const sourceNames = showFund ? ["日 K", "新闻"] : ["日 K", "财务", "新闻"];
  const scoreNotice = isDemo ? "" : scoreReadiness(sources, sourceNames);
  const requestsReady = sources.filter(item => item.phase === "success" && !item.cachedAt).length;
  const marketOrder = [...new Set([...(order ?? []), ...Object.keys(holdings)])]
    .filter((code) => parseStockRoute(code)?.market === selectedMarket);
  const orderIndex = marketOrder?.indexOf(initialStockCode) ?? -1;
  const openNeighbor = (code: string) => onOpenStock(code, stockView, undefined, stockView === "market" && window.location.hash === "#realtime-trading", timeframe);
  const navigation = marketOrder && orderIndex >= 0 && marketOrder.length > 1 ? <nav className={workspaceStyles.positionNavigation} aria-label="持仓证券切换">
    <button type="button" disabled={orderIndex === 0} onClick={() => openNeighbor(marketOrder[orderIndex - 1])}>上一只</button>
    <span>{orderIndex + 1}/{marketOrder.length} · 列表及持仓</span>
    <button type="button" disabled={orderIndex === marketOrder.length - 1} onClick={() => openNeighbor(marketOrder[orderIndex + 1])}>下一只</button>
  </nav> : null;
  return (
    <div className="research-page">
      <SiteBanner activePage="stock" currentStockCode={selectedCode} currentStockMarket={selectedMarket} currentStockTab={stockView} authReturnPath={authReturnPath} appearance={appearance} onToggleAppearance={toggleAppearance} onOpenStock={onOpenStock} onOpenPortfolio={onBackHome} statusText={fetchingStock ? "行情、基本面与新闻更新中" : `${selectedNameForHeading || selectedCode} · ${requestsReady}/${sources.length} 项数据已就绪${cachedSources.length ? "，另有只读缓存" : ""}${sources.some((source) => source.phase === "error") ? "，部分数据待重试" : ""}`} />
      <main className={`app-shell view-${viewMode} ${workspaceStyles.workspace} ${printing ? workspaceStyles.printing : ""}`}>
      <div className={workspaceStyles.content}>
      <StockWorkspaceHeader
        backLabel={user ? "我的工作台" : "股票查询"}
        watchlist={!isDemo && resolvedStock && stockRouteKey(resolvedStock) === stockRouteKey(selectedIdentity) ? {
          stock: { ...selectedIdentity, name: selectedName || resolvedStock.name || selectedCode },
          loginHref: user ? undefined : `/login?next=${encodeURIComponent(authReturnPath)}`,
        } : undefined}
        extended={selectedMarket === "US" && !backupQuote && displaySnapshot ? currentExtendedQuote(displaySnapshot, Boolean(staleQuote)) : null}
        name={selectedNameForHeading || selectedCode} code={selectedCode} market={marketLabel(selectedMarket)}
        status={`${closeQuoteLabel} · ${sidebarMarketStatus}`} quoteStamp={quoteEvidence.stamp} navigation={navigation}
        quoteUnavailable={realtimeLoad.phase === "error" && !displaySnapshot}
        dayRange={!staleQuote && !pricePending && !backupQuote && !retainedClose && displaySnapshot
          && (quoteEvidence.kind === "available" || quoteEvidence.kind === "delayed" || quoteEvidence.kind === "close")
          && displaySnapshot.low != null && displaySnapshot.high != null && displaySnapshot.volume > 0
          ? { low: displaySnapshot.low, high: displaySnapshot.high, price: displaySnapshot.price } : null}
        price={displayPrice == null || isolated ? "—" : `${currencySymbol(selectedIdentity.currency)}${priceText(displayPrice)}`}
        change={closeReview.conflict ? "涨跌待核验" : priceReview?.result ? `含现金理论总回报 ${formatNumber(priceReview.result.totalPct, 2)}%` : priceReview?.issue || (sidebarChangePct == null || displayChange == null ? "涨跌待核验" : `${displayChange >= 0 ? "+" : ""}${formatNumber(displayChange, priceDigits(displayChange))} · ${sidebarChangePct >= 0 ? "+" : ""}${formatNumber(sidebarChangePct, 2)}%${selectedMarket === "US" && !backupQuote && displaySnapshot ? " · 延时报价" : ""}`)}
        direction={quoteConflict || sidebarChangePct == null ? "" : directionClass} viewMode={viewMode} onViewModeChange={changeViewMode}
        onBack={onBackHome} onRefresh={() => {
          void refreshRealtime(selectedCode, true);
          void fetchStockData(stockRouteKey(selectedIdentity));
        }} onShare={() => void copyWorkspaceLink()} busy={busy}
        stats={[
          { label: "开盘", value: priceText(sidebarPrices.open) },
          { label: "最高", value: priceText(sidebarPrices.high) },
          { label: "最低", value: priceText(sidebarPrices.low) },
          { label: "成交量", unit: "股", value: sidebarVolumeText, title: sidebarVolumeTitle },
          { label: "成交额", unit: (selectedMarket === "US" ? "美元" : "元") + (amountEstimated ? " · 估算" : ""), value: sidebarAmountText, title: sidebarAmountTitle },
          { label: "换手率", value: sidebarTurnoverPct == null ? "—" : `${formatNumber(sidebarTurnoverPct, 2)}%` },
        ]}
        selection={dataset.codes.length > 1 ? (
            <AppSelect
              aria-label="选择股票代码"
              value={selectedCode}
              onChange={(event) => {
                const code = event.target.value;
                setSelectedCode(code);
                setRange(defaultRange(aggregateCandles(dataset.rows, code, timeframe).length, timeframe));
                setHoverIndex(null);
              }}
            >
              {dataset.codes.map((code) => (
                <SelectOption key={code} value={code}>{dataset.stockNames[code] ? `${dataset.stockNames[code]} · ${code}` : code}</SelectOption>
              ))}
            </AppSelect>
          ) : null}
      />
      <div className={workspaceStyles.printSource}>报价 · {displaySnapshot?.source ?? marketSourceLabel} · {dataset.dataLevel} · 历史区间 {firstRow?.date ?? "—"} → {lastRow?.date ?? "—"}
        {dataset.dailyHistory?.covered && closeReview.verified && <p>{verifiedDate} 日 K 已定稿 · {closeReview.reason}</p>}
      </div>
      {preview && <StudyShare view={preview} image={shareImage} onSave={user ? saveWorkspace : undefined} onClose={(text) => {
        setPreview(null);
        setShareNotice({ tab: stockView, text });
        window.requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("[data-study-share]")?.focus({ preventScroll: true }));
      }} />}
      {shareNotice?.tab === stockView && <p className="study-note" role="status">{shareNotice.text}</p>}
      {workspaceNotice && <p className="study-note" role="status">{workspaceNotice}</p>}
      {priceReview && !closeReview.conflict && <PriceReviewNote review={priceReview} />}
      {quoteConflict ? <p className="study-note" role="alert">{displaySnapshot?.date} · {displaySnapshot?.crossCheck?.detail}。暂停估值、当日盈亏、B/S、评分和回测，等待新报价。可在分时行情查看两源原始数据。</p>
      : closeReview.conflict ? <p className="study-note" role="alert">{closeReview.evidence?.date || closeReview.date} {selectedMarket === "US" ? "美东" : "北京"} · 日 K 未定稿 · {closeReview.reason}。
        {isolated ? "暂停估值、B/S、评分和回测。" : "仅限估值，暂停日收益定稿、B/S、评分和回测。"}{stopReviewDate ? "已停止本交易日自动日 K 复核，取得新证据后请手动刷新。" : "等待独立收盘证据，将自动重试。"}{reviewFailed && "上次复核失败，保留旧行情。"}</p>
        : pricePending && !closeReview.pendingUSClose && <p className="study-note" role="status">权益或价格口径待核验，暂停日线信号、评分、持仓参考和回测。{!priceReview?.valuationBlocked && displayPrice != null && !staleQuote && "原始报价可用于估算市值和成本浮盈，不代表含权益的总回报。"}</p>}
      {retainedClose && <p className="study-note" role="status">本次刷新未取得完整证据，沿用 {new Date(retainedClose.at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（北京时间）的收盘核验。</p>}
      {dataset.dailyHistory?.covered && !closeReview.verified && !closeReview.conflict && (latestDaily?.provisional || closeReview.postClose) && (
        <p className="study-note">{closeReview.date || latestDaily?.date} 日 K 未定稿 · {closeReview.reason}。
          {reviewFailed ? "上次复核失败，保留旧行情。" : null}
          {closeReview.pendingUSClose ? <>
            {!priceReview?.valuationBlocked && displayPrice != null && !staleQuote && "原始价格可暂估市值和成本浮盈。"}
            交易日盈亏暂不计入，暂停 B/S、评分、风控与回测。
          </> :
            `风控与回测仅使用截至 ${dailyCandles.at(latestDaily?.provisional ? -2 : -1)?.date || "暂无"} 的完整日线。`}</p>
      )}
      {cachedSources.length > 0 && <p className="study-note" role="status">{cachedSources.join("　/　")} · 网络恢复后请刷新</p>}
      <div className={workspaceStyles.connection}>
        <details className={workspaceStyles.sources}>
          <summary className={workspaceStyles.sourceSummary}>
            <b>资料加载 {requestsReady}/{sources.length}</b>
            {sources.map((source, index) => (
              <span key={sourceNames[index]} data-phase={source.cachedAt ? "cached" : source.phase}>
                {sourceNames[index]} {source.cachedAt ? "缓存" : source.phase === "error" ? "失败" : source.phase === "success" ? "就绪" : "加载中"}
              </span>
            ))}
            {dataset.dailyHistory?.covered && closeReview.verified && <span>{verifiedDate} 日 K 已定稿{closeReview.evidence?.minuteDiffers && " · 分钟收盘待核验"}</span>}
            {dataset.priceBasis && <span>{dataset.priceBasis}</span>}
          </summary>
          <div className={workspaceStyles.metadata}>
            {newsLoad.phase === "success" && <span>{newsWindow.windowLabel}</span>}
            <span>报价 · {displaySnapshot?.source ?? marketSourceLabel}</span><span>{dataset.dataLevel}</span>
            <span>历史区间 · {firstRow?.date ?? "—"} → {lastRow?.date ?? "—"}</span>
          </div>
          {dataset.dailyHistory?.covered && closeReview.verified && <p className="study-note">{verifiedDate} 日 K 已定稿 · {closeReview.reason}</p>}
          {selectedMarket === "US" && dataset.adjustmentSource && <details className="study-note">
            <summary>{dataset.priceBasis} · 复权源 {dataset.adjustmentSource} · 已识别 {dataset.dailyHistory?.actions?.length ?? 0} 项权益事件</summary>
            <p>日 K 按比例折算，报价保留交易时原价。数据源可能延迟或遗漏分配，未识别事件不代表没有分配。</p>
            {dataset.dailyHistory?.actions?.slice().reverse().map(item => <div key={item.date}>
              {item.date} · 每旧股换 {Number(item.ratio.toFixed(8))} 股 · 派现 {item.cash} USD · {item.source}
            </div>)}
          </details>}
          <section className={`query-strip ${fetchingStock ? "is-loading" : ""}`} aria-label="股票查询与数据源状态">
            <div className="query-sources" aria-live="polite">
              <div className="query-source">
                <div className={`source-icon ${marketLoad.phase === "loading" ? "is-loading" : ""}`}>K线</div>
                <div>
                  <div className="source-title-row">
                    <strong title={marketSourceLabel}>{marketSourceLabel}</strong>
                    {marketLoad.cachedAt ? <span>只读缓存</span> : <LoadBadge phase={marketLoad.phase} />}
                  </div>
                  <p title={marketLoad.detail}>{marketLoad.detail}</p>
                </div>
              </div>
              <div className="source-divider" aria-hidden="true" />
              <div className="query-source financial-source">
                <div className={`source-icon financial-icon ${financialLoad.phase === "loading" ? "is-loading" : ""}`}>{showFund ? "基金" : "基本面"}</div>
                <div>
                  <div className="source-title-row">
                    <strong title={financialSourceLabel}>{financialSourceLabel}</strong>
                    {fund ? <a href={fund.url} target="_blank" rel="noreferrer">发行人资料 ↗</a>
                      : showFund ? <span>待核验</span> : <LoadBadge phase={financialLoad.phase} />}
                  </div>
                  <p title={financialLoad.detail}>{financialLoad.detail}</p>
                </div>
              </div>
              <div className="source-divider" aria-hidden="true" />
              <div className="query-source news-source">
                <div className={`source-icon news-icon ${newsLoad.phase === "loading" ? "is-loading" : ""}`}>舆情</div>
                <div>
                  <div className="source-title-row">
                    <strong title={newsSourceLabel}>{newsSourceLabel}</strong>
                    {newsLoad.cachedAt ? <span>只读缓存</span> : <LoadBadge phase={newsLoad.phase} />}
                  </div>
                  <p title={newsLoad.detail}>{newsLoad.phase === "success" ? newsWindow.summary : newsLoad.detail}</p>
                </div>
              </div>
            </div>
          </section>
        </details>
        {(error || recovery.message) && <div className={workspaceStyles.retry}>
          <span role="alert">{[recovery.message, error].filter(Boolean).join(" ")}</span>
          <button className="retry-button" type="button" onClick={retrySources} disabled={busy}>重试失败项</button>
        </div>}
      </div>
      <WorkspaceTabs id="stock" label="个股研究视图" value={stockView} onChange={(value) => { setShareNotice(null); setStockView(value); }} tabs={[
        { id: "overview", label: "概览" }, { id: "market", label: "行情与技术" },
        { id: "financials", label: "财务" }, { id: "news", label: "新闻" },
        { id: "models", label: "模型与风险" }, { id: "notes", label: "交易复盘" },
      ]} />

      {fetchingStock && marketLoad.phase === "loading" ? (
        <div className="stale-data-banner" role="status">
          <span className="loading-spinner" aria-hidden="true" />
          正在更新 {pendingQuery || "新股票"} 的日 K，当前仍显示 {selectedName || selectedCode} 的上一份成功数据。
        </div>
      ) : null}

      <WorkspacePanel id="stock" view="overview" active={stockView}>
        {pricePending ? <p className="study-note">价格口径待核验，暂不评价趋势。</p> : <>
        <div className={workspaceStyles.overviewSummary}>
          <div>
            <span>研究评分</span><strong>{stockScore.score}/100</strong>
            {scoreNotice && <small role="status" className={workspaceStyles.scoreNotice}>{scoreNotice}</small>}
            <small>{stockScore.signal.action}</small>
          </div>
          <div><span>证据覆盖</span><strong>{stockScore.coverage}%</strong><progress value={stockScore.coverage} max="100" aria-label="评分证据覆盖率" /></div>
          <div><span>近日技术信号</span>{dailySignalSeries.records[0] ? <SignalInspection signal={dailySignalSeries.records[0]} currency={selectedIdentity.currency} source={dailySignalSeries.source} /> : <strong>{dailySignalSeries.count ? "近期日 K 无规则触发" : "日 K 待取得"}</strong>}</div></div>
        {!isDemo && latestDaily && <ScoreComparison report={stockScore} date={latestDaily.date}
          scope={JSON.stringify([selectedHoldingKey, stockScoreModelVersion, dataset.priceBasis, bsVersion, benchmarkCode, roundTripCostPct, showFund])}
          refreshing={marketLoad.phase !== "success"} provisional={!!scoreNotice}
          financialMissing={!showFund && financialLoad.phase === "error"} />}
        {user && viewMode === "basic" ? (
          <BeginnerGuideCard
            report={stockScore}
            stockName={selectedName || selectedCode}
            financialState={showFund ? "fund" : financialLoad.phase}
            onRetry={retrySources}
            busy={busy}
            dataWarnings={dataset.quality.warnings.length}
            newsCount={newsWindow.count} drawdown={riskMetrics.maxDrawdown}
          />
        ) : null}

        <StockScoreCard report={stockScore} stockName={selectedName || selectedCode} notice={scoreNotice} />
        </>}
      </WorkspacePanel>

      <WorkspacePanel id="stock" view="market" active={stockView}>
        <section className={workspaceStyles.market} id="stock-market" aria-label="K 线与技术分析">
        {stockView === "market" && selectedMarket === "US" && selectedCode &&
          <USSessionPanel key={selectedCode} code={selectedCode} />}
        <div className={`chart-card ${fetchingStock ? "is-stale" : ""}`}>
          <div className="chart-toolbar study-toolbar">
            <div className="chart-toolbar-title">
              <span aria-hidden="true">⌁</span>
              <div>
                <strong>价格走势</strong>
                <small>{timeframes.find((item) => item.key === timeframe)?.label} · {selectedMarket === "US" ? "美元日K" : "前复权"} · {preset !== "custom" ? `计算 ${benchmarkName}` : lineBars.length ? `叠图 ${overlayCode || benchmarkName}` : "叠图基准待核验"}{timeframe === "1d" && realtimeDailySeries.included ? ` · 含今日${realtimeDailySeries.time.slice(0, 5)}${dailySignalSeries.closed ? "收盘" : "未定稿"}K线` : ""}</small>
              </div>
            </div>
            {!dailyOnly && <div className="segmented" aria-label="K线周期">
              {timeframes.map(({ key, label }) => (
                <button
                  key={key}
                  type="button"
                  className={timeframe === key ? "active" : ""}
                  aria-pressed={timeframe === key}
                  onClick={() => {
                    setTimeframe(key);
                    const nextLength = key === "1d" ? dailyCandles.length : aggregateCandles(analyticalDataset.rows, selectedCode, key).length;
                    setRange(defaultRange(nextLength, key));
                    setHoverIndex(null);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>}
            {dailyOnly && <div className="study-actions">{selectedMarket === "CN"
              ? <a href="#realtime-trading">仅日 K · 看今日分时</a>
              : <a href="#realtime-trading">看常规盘分钟 K、B/S 与扩展时段报价</a>}</div>}
            <div className="study-actions study-presets" role="group" aria-label="图层预设">
              {(["price", "signal", "holding", "custom"] as const).map((key) => <button key={key} type="button" aria-pressed={preset === key}
                onClick={() => { setPreset(key); setOverlays(layersFor(key)); }}>
                {{ price: "只看价格", signal: "看信号", holding: "看持仓", custom: "综合" }[key]}
              </button>)}
              <small>仅切换图层</small>
              <button type="button" onClick={() => setChartMode("focus")} aria-haspopup="dialog">专注看价</button>
              <button type="button" className={workspaceStyles.chartAction} onClick={openChartFullscreen}
                title="全屏研究图表" aria-label="全屏研究图表" aria-haspopup="dialog">
                <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5" /></svg>全屏
              </button>
              {preset === "holding" && !holdingRiskPlan && <small>当前证券暂无持仓参考线</small>}
            </div>
            <details className={workspaceStyles.chartSettings} open={viewMode === "pro"}>
              <summary>指标、比较基准与图表操作</summary><div>
              <label className="benchmark-select">计算基准 · 会重算 V3
              <AppSelect value={benchmarkCode} onChange={(event) => {
                setPreviousSample(benchmarkCandles.length ? { code: benchmarkCode, samples, rule: chartVersion + timeframe } : null);
                changeBenchmark(event.target.value);
              }} aria-label="相对表现比较基准">
                {selectedMarket === "US" ? <><SelectOption value="SPY">标普500 ETF（SPY）</SelectOption><SelectOption value="QQQ">纳斯达克100 ETF（QQQ）</SelectOption><SelectOption value="DIA">道琼斯 ETF（DIA）</SelectOption></> : <><SelectOption value="000300">沪深300</SelectOption><SelectOption value="000001">上证指数</SelectOption><SelectOption value="399001">深证成指</SelectOption><SelectOption value="399006">创业板指</SelectOption></>}
              </AppSelect>
              </label>
              <label className="benchmark-select">仅叠图
                <AppSelect value={overlayCode} aria-label="仅叠图基准" onChange={(event) => { setOverlayCode(event.target.value); setPreset("custom"); }}>
                  <SelectOption value="">跟随计算基准</SelectOption>
                {selectedMarket === "US" ? <><SelectOption value="SPY">标普500 ETF（SPY）</SelectOption><SelectOption value="QQQ">纳斯达克100 ETF（QQQ）</SelectOption><SelectOption value="DIA">道琼斯 ETF（DIA）</SelectOption></> : <><SelectOption value="000300">沪深300</SelectOption><SelectOption value="000001">上证指数</SelectOption><SelectOption value="399001">深证成指</SelectOption><SelectOption value="399006">创业板指</SelectOption></>}
                </AppSelect>
              </label>
              <div className="indicator-toggles" aria-label="主图指标" onClickCapture={(event) => { if ((event.target as HTMLElement).closest("button")) setPreset("custom"); }}>
              <Toggle active={overlays.ma5} label="MA5" color="gold" onClick={() => setOverlays((value) => ({ ...value, ma5: !value.ma5 }))} />
              <Toggle active={overlays.ma10} label="MA10" color="blue" onClick={() => setOverlays((value) => ({ ...value, ma10: !value.ma10 }))} />
              <Toggle active={overlays.ma20} label="MA20" color="purple" onClick={() => setOverlays((value) => ({ ...value, ma20: !value.ma20 }))} />
              <Toggle active={overlays.ema} label="EMA" color="orange" onClick={() => setOverlays((value) => ({ ...value, ema: !value.ema }))} />
              <Toggle active={overlays.boll} label="BOLL" color="indigo" onClick={() => setOverlays((value) => ({ ...value, boll: !value.boll }))} />
              <Toggle active={overlays.vwap} label="VWAP" color="pink" onClick={() => setOverlays((value) => ({ ...value, vwap: !value.vwap }))} />
              <Toggle active={overlays.nineTurn} label="九转" color="cyan" onClick={() => setOverlays((value) => ({ ...value, nineTurn: !value.nineTurn }))} />
              <Toggle active={overlays.guides} label="B/S指引" color="red" onClick={() => setOverlays((value) => ({ ...value, guides: !value.guides }))} />
              </div>
              {timeframe === "1d" && realtimeDailySeries.included ? (
                <span className="event-count" title="今日 K 线和 B/S 使用实时快照计算，收盘前会随行情变化">
                  今日{dailySignalSeries.closed ? "收盘确认" : "盘中预估"} · {todayGuide ? formatGuide(todayGuide) : "观察"} @ {formatNumber(dailyCandles.at(-1)?.close ?? NaN, 3)} · {realtimeDailySeries.time.slice(0, 5)}
                </span>
              ) : null}
              {chartEvents.length ? <span className="event-count" title="N 新闻 · F 财报 · D 分红">事件 {chartEvents.length}</span> : null}
              <div className="kline-export" role="group" aria-label="K线 CSV">
              <label className="benchmark-select">导出范围<AppSelect aria-label="导出日期范围" value={exportWindow ? "visible" : "history"} onChange={(event) => setExportWindow(event.target.value === "visible")}>
                <SelectOption value="visible">可见范围</SelectOption><SelectOption value="history">全历史</SelectOption>
              </AppSelect></label>
              {timeframe === "1d" && <label className="benchmark-select">定稿状态<AppSelect aria-label="导出定稿状态" value={includeProvisional ? "all" : "closed"} onChange={(event) => setIncludeProvisional(event.target.value === "all")}>
                <SelectOption value="closed">仅已定稿</SelectOption><SelectOption value="all">含暂态</SelectOption>
              </AppSelect></label>}
              <label><input type="checkbox" aria-label="包含当前指标" checked={exportIndicators}
                onChange={event => setExportIndicators(event.target.checked)} />包含当前指标</label>
              <output aria-label="K线导出预览">{exportPlan.indices.length
                ? `${exportPlan.first} → ${exportPlan.last} · ${exportPlan.indices.length} 行`
                : "0 行 · 请调整日期或定稿状态"}</output>
              <button type="button" disabled={!exportPlan.indices.length} className={workspaceStyles.chartAction} onClick={exportCandles} title="导出当前周期K线" aria-label="导出当前周期K线">
                <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" /></svg>导出 CSV
              </button>
              </div>
            </div></details>
          </div>

          {timeframe === "1d" && <details className="study-note">
            <summary>日 K 核验 · 计算基准 {benchmarkName} · {benchmarkDetail}</summary>
            <p>{stockStatus}</p><p>{benchmarkStatus}</p>
            {user && viewMode === "pro" && dailyStudy.ready && dailyChartEvidence(signalBacktest).map(line => <p key={line}>{line}</p>)}
            {!isDemo && benchmark && <button type="button" className={workspaceStyles.chartAction}
              onClick={() => setBenchmarkRevision(value => value + 1)}>重新加载计算基准</button>}
            {!isDemo && separateOverlay && <p>仅叠图 {separateOverlay} · {overlayData?.key === overlayKey ? overlayData.status : "加载中"}</p>}
          </details>}
          {changes && previousSample && <details className="study-note">
            <summary>计算基准 {previousSample.code} → {benchmarkCode} · 正式信号 {previousSample.samples.length} → {samples.length} · 新增 {changes.added.length}，移出 {changes.removed.length}</summary>
            <p>新增 {changes.added.join("、") || "无"}</p><p>移出 {changes.removed.join("、") || "无"}</p>
          </details>}
          <div className="ohlc-ribbon" aria-live="polite">
            <span>{selectedCandle?.key ?? "—"}</span>
            <span>开 <b>{priceText(selectedCandle?.open)}</b></span>
            <span>高 <b>{priceText(selectedCandle?.high)}</b></span>
            <span>低 <b>{priceText(selectedCandle?.low)}</b></span>
            <span title="收盘相对开盘">收 <b className={selectedTone.body}>{priceText(selectedCandle?.close)}</b></span>
            <span title={timeframe === "1d" ? "相对昨收" : "相对前根收盘"}>幅 <b className={selectedTone.returnPct}>{selectedCandle ? `${selectedCandle.changePct >= 0 ? "+" : ""}${formatNumber(selectedCandle.changePct, 2)}%` : "—"}</b></span>
          </div>

          <ChartView
            mode={chartMode} onExit={closeChart}
            security={`${marketLabel(selectedMarket)} ${selectedCode}`}
            period={timeframes.find(item => item.key === timeframe)?.label ?? timeframe}
            priceBasis={dataset.priceBasis || "价格口径待核验"}
            quote={`${isolated ? "—" : priceText(displayPrice)} ${selectedIdentity.currency} · ${quoteEvidence.stamp} · ${closeQuoteLabel} · ${sidebarMarketStatus}${selectedMarket === "US" && !backupQuote ? " · 延时报价" : ""}${pricePending ? " · 价格待核验" : ""}${marketLoad.cachedAt ? " · 只读缓存" : ""}`}
            dailyContexts={chartDailyContexts}
            appearance={appearance}
            candles={candles}
            benchmarkCandles={timeframe === "1d" && preset === "custom" ? lineBars : []}
            benchmarkName={overlayCode || benchmarkName}
            indicators={indicators}
            overlays={overlays}
            lowerIndicator={lowerIndicator}
            range={range}
            resetVisible={candles.length - defaultRange(candles.length, timeframe).from}
            events={preset === "custom" ? chartEvents : []}
            annotations={preset !== "custom" ? [] : annotations.filter((item) => item.code === selectedCode)}
            holdingRiskPlan={preset === "holding" || preset === "custom" ? chartRiskPlan : null}
            onRangeChange={setRange}
            onHover={setHoverIndex}
          />
          {hoverIndex != null && selectedCandle && <div className="study-note">{selectedCandle.key} · 收 {selectedCandle.close} · {currentIndicator.guide?.reasons.join("、") || klineConclusion?.summary || "暂无信号依据"}</div>}

          <HoldingRiskSummary plan={holdingRiskPlan} currentPrice={riskQuotePrice} />
          <div className="chart-footer-controls">
            <div className="segmented compact" aria-label="副图指标">
              {lowerIndicators.map((indicator) => (
                <button key={indicator} type="button" className={lowerIndicator === indicator ? "active" : ""} aria-pressed={lowerIndicator === indicator} onClick={() => setLowerIndicator(indicator)}>
                  {indicator}
                </button>
              ))}
            </div>
            <div className="range-control">
              <span>{candles[range.from]?.key ?? "—"}</span>
              <div className="dual-range">
                <input
                  aria-label="可视区间起点"
                  type="range"
                  min={0}
                  max={Math.max(0, candles.length - 1)}
                  value={Math.min(range.from, Math.max(0, candles.length - 1))}
                  onChange={(event) => {
                    const from = Math.min(Number(event.target.value), Math.max(0, range.to - 1));
                    setRange({ from, to: range.to });
                  }}
                />
                <input
                  aria-label="可视区间终点"
                  type="range"
                  min={0}
                  max={Math.max(0, candles.length - 1)}
                  value={Math.min(range.to, Math.max(0, candles.length - 1))}
                  onChange={(event) => {
                    const to = Math.max(Number(event.target.value), Math.min(candles.length - 1, range.from + 1));
                    setRange({ from: range.from, to });
                  }}
                />
              </div>
              <span>{candles[range.to]?.key ?? "—"}</span>
            </div>
          </div>
          <details className="chart-data-alternative">
            <summary>图表文字摘要与可访问数据</summary>
            <p id="chart-accessible-summary">{klineConclusion?.summary ?? "当前样本不足。"} 全样本日线收益 {riskMetrics.totalReturn == null ? "—" : `${riskMetrics.totalReturn.toFixed(2)}%`}，最大回撤 {riskMetrics.maxDrawdown == null ? "—" : `${riskMetrics.maxDrawdown.toFixed(2)}%`}。</p>
            <div className="table-wrap"><table><caption>可视区间最近 20 根 · {selectedIdentity.currency} · {dataset.priceBasis || "价格口径待核验"}</caption><thead><tr><th>日期</th><th>开</th><th>高</th><th>低</th><th>收</th><th>涨跌幅</th></tr></thead><tbody>{candles.slice(Math.max(range.from, range.to - 19), range.to + 1).reverse().map((candle) => <tr key={candle.key}><td>{candle.key}</td><td>{priceText(candle.open)}</td><td>{priceText(candle.high)}</td><td>{priceText(candle.low)}</td><td>{priceText(candle.close)}</td><td>{candle.changePct.toFixed(2)}%</td></tr>)}</tbody></table></div>
          </details>
        </div>

        <aside className={workspaceStyles.analysis}>
          <section className="rail-card conclusion-card" id="kline-analysis">
            <div className="rail-heading">
              <div>
                <p className="eyebrow">KLINE READOUT</p>
                <h3>K线研判</h3>
              </div>
              <span className="calc-badge">{timeframe.toUpperCase()}</span>
            </div>
            <label className="method-note">BS 规则
              <AppSelect aria-label="BS 规则版本" value={chartVersion} onChange={(event) => setBsVersion(event.target.value === "v3" ? "v3" : event.target.value === "v2" ? "v2" : "stable")}>
                <SelectOption value="stable">标准版（默认）</SelectOption>
                <SelectOption value="v2">九转降权研究版</SelectOption>
                <SelectOption value="v3" disabled={timeframe !== "1d"}>V3 分类研究版（日 K）</SelectOption>
              </AppSelect>
            </label>
            {klineConclusion ? (
              <>
                <div className="conclusion-hero">
                  <strong className={klineConclusion.tone === "up" ? "is-up" : klineConclusion.tone === "down" ? "is-down" : ""}>
                    {klineConclusion.label}
                  </strong>
                  <span>{selectedCandle?.key}</span>
                </div>
                <p className="conclusion-copy">{klineConclusion.summary}</p>
                <div className="readout-grid">
                  <IntentMetric label="近20期支撑" value={formatNumber(klineConclusion.support, 3)} />
                  <IntentMetric label="近20期压力" value={formatNumber(klineConclusion.resistance, 3)} />
                  <IntentMetric label="ATR14" value={klineConclusion.atr == null ? "—" : formatNumber(klineConclusion.atr, 3)} />
                  <IntentMetric
                    label="九转阶段"
                    value={klineConclusion.nineTurn ? `${klineConclusion.nineTurn.direction === "buy" ? "下跌" : "上涨"}${klineConclusion.nineTurn.count}${klineConclusion.nineTurn.completed ? "完成" : ""}` : "—"}
                  />
                </div>
                <ul className="analysis-points">
                  {klineConclusion.points.slice(0, 5).map((point) => <li key={point}>{point}</li>)}
                </ul>
              <p className="method-note">
                {chartVersion === "v3" ? <>
                  小写 b、s 不参与回测或评分。{!benchmarkCandles.length && "当前缺少基准，暂不产生正式 B。"}{observations}
                  <button type="button" aria-label="研究版信号规则" data-help={`正式 B 只验证超跌反弹。量能低于前 5 日均量、缺同期基准，或近 20 期${benchmarkName}下跌且个股未跑赢时，只作观察。趋势回踩和放量突破也标为 b。s 提示过热，S 表示动能转弱，强 S 表示放量跌破前 10 日低点。分数表示规则强度，实时分钟图和持仓仍用标准版。`} />
                </> : <>
                  盘中信号随当日 K 线变化。小写 b 仅观察。
                  <button type="button" aria-label="B 点与量能规则" data-help={`B 点须由 RSI 超卖回升或 BOLL 下轨承接锚定，含量能的总分至少 3 分。${chartVersion === "v2" ? "研究版将下跌九转从3分降为1分。" : "标准版保留原评分权重。"}量能确认表示不低于前 5 根均量。黄色小写 b 不进入回测、评分或组合交易。`} />
                </>}
              </p>
              </>
            ) : <p className="empty-note">当前周期暂无足够 K 线用于研判。</p>}
          </section>

          <details className={workspaceStyles.technicalDetails} open={viewMode === "pro"}>
            <summary>资金行为、当前 K 线、持仓与技术快照</summary>
            <div className={workspaceStyles.technicalGrid}>
          <section className="rail-card data-card">
            <div className="rail-heading">
              <div>
                <p className="eyebrow">DATASET</p>
                <h3>数据概览</h3>
              </div>
              <span className="live-indicator"><i /> {isDemo ? "DEMO" : "HTTPS"}</span>
            </div>
            <div className="data-grid">
              <Stat label="行情数据点" value={analyticalDataset.rows.length.toLocaleString("zh-CN")} />
              <Stat label="K线数量" value={candles.length.toLocaleString("zh-CN")} />
              <Stat label="股票数量" value={String(dataset.codes.length)} />
              <Stat label="跳过异常" value={String(dataset.skipped)} />
              <Stat label="性质覆盖" value={`${formatNumber(dataset.quality.sideCoverage * 100, 1)}%`} />
              <Stat label="疑似重复" value={`${formatNumber(dataset.quality.duplicateRate * 100, 2)}%`} />
            </div>
          </section>

          <section className="rail-card intent-card">
            <div className="rail-heading">
              <div>
                <p className="eyebrow">L1 BEHAVIOR PROXY</p>
                <h3>主力行为代理</h3>
              </div>
              <span className="calc-badge">{intent?.date ?? "—"}</span>
            </div>
            {intent ? (
              <>
                <div className="intent-hero">
                  <strong className={intent.tone === "up" ? "is-up" : intent.tone === "down" ? "is-down" : ""}>{intent.label}</strong>
                  <span>{intent.confidence}% 置信 · {intent.basis === "level1" ? "L1" : "日线量价"}</span>
                </div>
                <div className="confidence-track" role="meter" aria-label="代理信号置信度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={intent.confidence}>
                  <i style={{ width: `${intent.confidence}%` }} />
                </div>
                <div className="intent-grid">
                  <IntentMetric label={intent.basis === "level1" ? "主动净额" : "量价方向额"} value={signedCompact(intent.activeNetAmount)} tone={intent.activeNetAmount} />
                  <IntentMetric label={intent.basis === "level1" ? "主动净比" : "日线资金强度"} value={signedPercent(intent.activeNetRatio)} tone={intent.activeNetRatio} />
                  <IntentMetric label={intent.basis === "level1" ? "大额净额" : "量能加权额"} value={signedCompact(intent.largeNetAmount)} tone={intent.largeNetAmount} />
                  <IntentMetric label={intent.basis === "level1" ? "尾盘净比" : "收盘/开盘"} value={signedPercent(intent.tailNetRatio)} tone={intent.tailNetRatio} />
                  <IntentMetric label="收盘/VWAP" value={signedPercent(intent.closeVsVwapPct)} tone={intent.closeVsVwapPct} />
                  <IntentMetric label="换手率" value={intent.turnoverPct == null ? "—" : `${formatNumber(intent.turnoverPct, 2)}%`} />
                </div>
                <ul className="signal-list">
                  {intent.evidence.slice(0, 4).map((item) => <li key={item}>{item}</li>)}
                </ul>
                <details className="quality-note">
                  <summary>数据限制与质量提示</summary>
                  <ul>{intent.warnings.slice(0, 5).map((warning) => <li key={warning}>{warning}</li>)}</ul>
                </details>
              </>
            ) : <p className="empty-note">当前日期没有可分析的行情记录。</p>}
          </section>

          <section className="rail-card focus-card">
            <div className="rail-heading">
              <div>
                <p className="eyebrow">CURSOR</p>
                <h3>当前 K 线</h3>
              </div>
              <span className="mono-date">{selectedCandle?.key ?? "—"}</span>
            </div>
            <div className="focus-price">
              <strong className={selectedTone.body}>{priceText(selectedCandle?.close)}</strong>
              <span className={selectedTone.returnPct}>{selectedCandle ? `${selectedCandle.changePct >= 0 ? "+" : ""}${formatNumber(selectedCandle.changePct, 2)}%` : "—"}</span>
            </div>
            <dl className="detail-list">
              <Detail label="振幅" value={selectedCandle ? `${formatNumber(((selectedCandle.high - selectedCandle.low) / selectedCandle.open) * 100, 2)}%` : "—"} />
              <Detail label="成交量" value={selectedCandle ? compactNumber(selectedCandle.volume) : "—"} />
              <Detail label="成交额" value={selectedCandle ? amountPrefix + compactNumber(selectedCandle.amount) : "—"} />
              <Detail label="VWAP" value={selectedCandle?.volume ? amountPrefix + priceText(selectedCandle.vwap) : "—"} />
              <Detail label="ATR14" value={currentIndicator.atr == null ? "—" : formatNumber(currentIndicator.atr, 3)} />
              <Detail label="神奇九转" value={currentIndicator.nineTurn ? `${currentIndicator.nineTurn.direction === "buy" ? "下跌" : "上涨"} ${currentIndicator.nineTurn.count}${currentIndicator.nineTurn.completed ? " · 完成" : ""}` : "—"} />
              <Detail label="买卖指引" value={currentIndicator.guide ? formatGuide(currentIndicator.guide) : "—"} />
              {realtimeDailySeries.included ? <Detail label={`今日B/S（${dailySignalSeries.closed ? "收盘确认" : "盘中预估"}）`} value={`${todayGuide ? formatGuide(todayGuide) : "观察"} @ ${formatNumber(dailyCandles.at(-1)?.close ?? NaN, 3)} · ${realtimeDailySeries.time.slice(0, 5)}`} /> : null}
              <Detail label="换手率" value={selectedCandle?.turnoverPct == null ? "—" : `${formatNumber(selectedCandle.turnoverPct, 2)}%`} />
            </dl>
            {timeframe === "1d" && selectedCandle && !isDemo && (
              <VolumeAudit key={`${selectedMarket}:${selectedCode}`} market={selectedMarket} code={selectedCode}
                bars={candles} date={selectedCandle.date} basis={dataset.priceBasis} provider={dataset.dailyHistory?.source}
                observedAt={freshness.market} liveDate={liveBarDate} liveSource={liveQuote?.source} liveAt={liveQuote?.fetchedAt} />
            )}
          </section>

          {user && <div className={workspaceStyles.holdingSyncBlock}><HoldingProfitCard
            key={`${selectedCode}-${currentHolding?.updatedAt ?? "new"}`}
            code={selectedCode}
            name={selectedName}
            currentPrice={isolated || priceReview?.valuationBlocked ? null : displayPrice}
            quoteStamp={[closeQuoteLabel, quoteEvidence.stamp].filter(Boolean).join(" · ")}
            holding={currentHolding}
            currency={selectedIdentity.currency}
            isDemo={isDemo}
            onSave={saveHolding}
            onClear={clearHolding} pending={holdingsSync.invalidBook || holdingsSync.pending || holdingsSync.undoPending}
          /><HoldingSyncReceipt sync={holdingsSync} />
            {holdingsSync.removed && <div className="study-actions"><button type="button" disabled={holdingsSync.pending || holdingsSync.undoPending} onClick={() => void holdingsSync.undoRemoval()}>撤销清空 {holdingsSync.removed.code}</button></div>}
            {holdingsSync.undoMessage && <p role="status">{holdingsSync.undoMessage}</p>}
          </div>}

          <section className="rail-card indicator-card">
            <div className="rail-heading">
              <div>
                <p className="eyebrow">INDICATORS</p>
                <h3>技术快照</h3>
              </div>
              <span className="calc-badge">AUTO</span>
            </div>
            <div className="indicator-list">
              <Indicator label="MA 5 / 10 / 20" values={[currentIndicator.ma5, currentIndicator.ma10, currentIndicator.ma20]} colors={["gold", "blue", "purple"]} />
              <Indicator label="MACD DIF / DEA" values={[currentIndicator.dif, currentIndicator.dea]} colors={["gold", "blue"]} />
              <Indicator label="KDJ K / D / J" values={[currentIndicator.k, currentIndicator.d, currentIndicator.j]} colors={["gold", "blue", "purple"]} />
              <Indicator label="RSI 14" values={[currentIndicator.rsi]} colors={["blue"]} />
              <Indicator label="ATR 14" values={[currentIndicator.atr]} colors={["pink"]} />
            </div>
          </section>
            </div>
          </details>
        </aside>
        </section>
        <div className={workspaceStyles.supplement}>
          {dailySignalSeries.records.length ? <details className={workspaceStyles.sources}>
            <summary>近日 B/S 日 K 明细</summary>
            {dailySignalSeries.records.map((signal) => <SignalInspection key={signal.key} signal={signal} currency={selectedIdentity.currency} source={dailySignalSeries.source} />)}
          </details> : null}
          <RealtimeTradingPanel appearance={appearance} userId={user?.id} snapshot={displaySnapshot} priceReview={priceReview} minuteSignals={activeRealtime?.minutes} minutesStale={activeRealtime?.view.minutesStale} lastDailyDate={latestDaily?.date}
            usDailyReview={selectedMarket === "US" ? { close: closeReview, history: retainedClose?.history ?? dataset.dailyHistory, retained: Boolean(retainedClose) } : undefined}
            minuteIssue={activeRealtime?.view.minuteIssue}
            signalPauseReason={quoteConflict ? "多源报价冲突" : closeReview.conflict ? "收盘价冲突"
              : closeReview.pendingUSClose ? "等待收盘价核验" : undefined}
            minuteDaily={liveQuote && dataset.priceBasis === "前复权" && marketLoad.phase === "success" && realtimeLoad.phase === "success" ? {
              candles: dailyCandles, factorOn: (date: string) => dataset.dailyContexts[date]?.adjustmentFactor,
              quoteDate: liveQuote.date, previousClose: liveQuote.previousClose,
            } : undefined}
            load={realtimeLoad} market={selectedMarket} onRefresh={() => void refreshRealtime(selectedCode)} />
        </div>
      </WorkspacePanel>

      <WorkspacePanel id="stock" view="models" active={stockView} className={workspaceStyles.models}>
        {user ? <>
        {pricePending && <p className="study-note" role="status">{closeReview.conflict || closeReview.pendingUSClose
          ? `日 K 尚未通过收盘核验。 ${closeReview.reason}`
          : "价格或权益口径待核验。"} 当前暂停预测和历史回测，可在行情页核对报价与日 K。</p>}
        {!pricePending && marketLoad.phase !== "success" && <p className="study-note" role="status">{stockStatus}，暂停预测和历史回测。</p>}
        {!pricePending && marketLoad.phase === "success" && <StockModelContent active={stockView === "models" || printing || viewMode === "pro"}>
        <NextDayPredictionCard
          initialPrediction={initialPrediction}
          onPredictionChange={capturePrediction}
          candles={dailyCandles}
          benchmarkCandles={benchmarkCandles}
          benchmarkName={benchmarkName}
          newsItems={selectedNews}
          dailySource={dailyCache || "日 K 已加载"}
          newsSource={newsLoad.phase === "success"
            ? `${newsCache || "新闻已加载"}（${newsWindow.source}）`
            : newsLoad.phase === "error" ? "新闻未取得" : "新闻加载中"}
          financialSource={showFund || financialLoad.phase === "success" ? undefined : financialLoad.phase === "error" ? "财务未取得" : "财务加载中"}
          realtimeSnapshot={liveQuote}
          market={selectedMarket}
          stockName={selectedName || selectedCode}
          onInspectDate={inspectPredictionDate}
        />
        <SignalBacktestCard backtest={signalBacktest} benchmarkName={benchmarkPending ? benchmarkName + "（复权待核验，已排除）" : benchmarkName} market={selectedMarket}
          stockStatus={stockStatus} benchmarkStatus={benchmarkStatus} benchmarkDetail={benchmarkDetail}
          trendStudy={!pricePending && dailyCandles.length ? <TrendStudy key={selectedHoldingKey}
            candles={dailyCandles} benchmark={benchmarkCandles} benchmarkCode={benchmarkCode} market={selectedMarket}
            code={selectedCode} name={dataset.stockNames[selectedCode] ?? ""} fee={roundTripCostPct} /> : null}
          dailyCandles={dailyCandles} dailyGuides={dailyIndicators.guidePoints}
          priceBasis={dataset.priceBasis ?? ""} onCostChange={setRoundTripCostPct}>
          <ResearchVersions key={user.id + ":" + selectedHoldingKey} study={dailyStudy} />
        </SignalBacktestCard>
        <AdvancedResearchPanel risk={riskMetrics} factors={factorProfile} events={eventStudies} benchmarkName={benchmarkName} />
        </StockModelContent>}
        </> : <MemberNotice next={authReturnPath} feature="模型与风险" />}
      </WorkspacePanel>

      <WorkspacePanel id="stock" view="financials" active={stockView}>
        {showFund ? <USFundPanel key={selectedCode} code={selectedCode} profile={fund} active={stockView === "financials"} />
          : <FinancialDashboard dataset={financialDataset} load={financialLoad} currency={selectedIdentity.currency} />}
        {selectedMarket === "CN" ? <details className="legacy-financial-summary">
          <summary>查看原始报告摘要、估值与分红明细</summary>
          <FundamentalsPanel dataset={financialDataset} load={financialLoad} />
          <FinancialReports dataset={financialDataset} load={financialLoad} />
        </details> : null}
        {!showFund && <section className={`rail-card ${workspaceStyles.supplement}`}><HolderMix structure={financialDataset.holderStructure} loading={financialLoad.phase === "loading"} market={selectedMarket} failed={financialLoad.phase === "error"} /></section>}
      </WorkspacePanel>

      <WorkspacePanel id="stock" view="notes" active={stockView}>
        {user && (stockView === "notes" || printing) && <ResearchEvidenceCard evidence={buildResearchEvidence(researchInputs)}
          closeQuote={researchInputs.observations.quote} currency={selectedIdentity.currency} />}
        {user ? <StockReviewEntry
          key={`${selectedMarket}:${selectedCode}`}
          code={selectedCode}
          name={selectedName}
          market={selectedMarket}
          active={stockView === "notes" || printing}
          legacyAnnotations={annotations.filter((item) => item.code === selectedCode)}
          researchTools={<>
            <button type="button" onClick={saveWorkspace}>保存视图</button>
            <button type="button" onClick={() => void restoreWorkspace()} disabled={!hasSavedView || busy}>恢复视图</button>
            <button type="button" onClick={exportResearchReport}>导出报告</button>
            <button type="button" onClick={() => void printResearch().catch(() => setWorkspaceNotice("打印准备失败，请重试。"))}>打印 / PDF</button>
            {hasSavedView && <AppSelect aria-label="已保存的研究视图" value={viewIndex} onChange={(event) => setViewIndex(Number(event.target.value))}>
              {savedViews.map((item, index) => <SelectOption key={item.savedAt} value={index}>{item.title || item.code} · {item.rule || "旧版"}</SelectOption>)}
            </AppSelect>}
            <small>账户保存图表视图与参数。要保留日 K 版本或趋势实验参数，请在「模型与风险」中分别导出。</small>
          </>}
        /> : <MemberNotice next={authReturnPath} feature="交易复盘" />}
      </WorkspacePanel>

      <WorkspacePanel id="stock" view="news" active={stockView}>
      <section className="news-card" id="stock-news">
        <div className="section-heading news-heading">
          <div>
            <h3>舆情资讯</h3>
            {newsLoad.phase === "success" ? <>
              <p className="study-note">{newsWindow.summary}</p>
              <p className="study-note">近期 · {newsWindow.source} · 最多 {recentNewsLimit} 篇 · 最新发布 {newsWindow.last ? `${newsWindow.last} ${newsWindow.zone}` : "未取得"}</p>
              <p className="study-note">仅窗口内事件参与日线评分 · {newsWindowRange(newsWindow.cutoff)}{newsLoad.cachedAt && " · 只读缓存"}</p>
            </> : <p className="study-note">{newsLoad.detail}</p>}
          </div>
          <div className="news-heading-actions">
            {selectedNews.length > 0 && <input className="news-search" type="search" aria-label="搜索新闻标题或来源" placeholder="搜索标题或来源"
              value={newsQuery} onChange={(event) => { setNewsQuery(event.target.value); setNewsExpanded(false); }} />}
            <div className="news-filters" aria-label="按情绪筛选新闻">
              {(["全部", "正面", "中性", "负面"] as const).map((filter) => (
                <button
                  key={filter}
                  type="button"
                  className={newsFilter === filter ? "active" : ""}
                  aria-pressed={newsFilter === filter}
                  onClick={() => { setNewsFilter(filter); setNewsExpanded(false); }}
                >
                  {filter}
                </button>
              ))}
            </div>
            {displayedNewsCounts.行情报道 > 0 && <label className={workspaceStyles.priceNewsFilter}>
              <input type="checkbox" checked={hidePriceNews} onChange={event => {
                setHidePriceNews(event.target.checked);
                setNewsExpanded(false);
              }} />
              隐藏行情报道（{displayedNewsCounts.行情报道}）
            </label>}
          </div>
        </div>
        {selectedMarket === "CN" && /^[036]\d{5}$/.test(selectedCode) && newsWindow.cutoff
          ? <HistoricalNews key={selectedCode + newsWindow.cutoff} code={selectedCode} cutoff={newsWindow.cutoff} /> : null}
        {selectedMarket === "CN" && /^[036]\d{5}$/.test(selectedCode) && newsWindow.cutoff &&
          (user ? <AnnouncementAlignment stockKey={selectedCode} date={newsWindow.cutoff} /> :
            <p className="study-note"><a href={`/login?next=${encodeURIComponent(authReturnPath)}`}>登录后核验巨潮公告原文</a> · 行情日前后各一天，最晚到今天。报道不能代替原始披露，公告查询不参与评分。</p>)}
        {newsDataset.items.length > 0 ? (
          <div className="news-layout">
            <aside className="news-summary-panel">
              <p className="eyebrow">SENTIMENT PULSE</p>
              <strong className={sentimentClass(newsDataset.summary.tone)}>关键词倾向 · {newsDataset.summary.tone}</strong>
              <span className="news-score">综合分 {newsDataset.summary.averageScore >= 0 ? "+" : ""}{newsDataset.summary.averageScore.toFixed(3)}</span>
              <dl>
                <Detail label="综合分样本" value={`近期 ${newsDataset.summary.total} 个事件`} />
                <Detail label="检索入口" value={`${newsDataset.summary.portals} 个`} />
                <Detail label="跳过异常记录" value={String(newsDataset.skipped)} />
              </dl>
              <div className={workspaceStyles.newsSummary}>{Object.entries(displayedNewsCounts).map(([label, count]) => <span key={label}>{label} {count}</span>)}</div>
              {displayedNewsCounts.行情报道 > 0 && <p>行情报道单列，不计入正负面分类。关键词综合分保留这些报道，筛选只影响列表。</p>}
              <p>筛选后 {visibleNews.length} 组相关报道 · 观点以原文为准</p>
              <details className={workspaceStyles.newsSources}>
                <summary>新闻归并与评分范围</summary>
                <p>同一原文、公告或可核对的交易和人事变动归为一个事件。中性表示未识别出明确情绪，消息仍可能有重要影响。</p>
                <p>综合分涵盖全部近期事件，日线评分参考行情日及此前 14 天。列表可合并同一事件的多次进展，筛选不改变评分。历史预测只取当时已发布的报道。</p>
              </details>
            </aside>
            <div className="news-feed" aria-live="polite">
              {visibleNews.length > 0 ? (viewMode === "basic" && !newsExpanded ? visibleNews.slice(0, 3) : visibleNews).map((event) => (
                <NewsArticle key={event.key} event={event} market={selectedMarket} />
              )) : <div className="news-empty-filter"><p>当前筛选条件下没有新闻。</p><button className="retry-button" type="button" onClick={() => { setNewsFilter("全部"); setHidePriceNews(false); setNewsQuery(""); }}>查看全部新闻</button></div>}
              {viewMode === "basic" && visibleNews.length > 3 ? <button className="basic-news-more" type="button" onClick={() => setNewsExpanded((value) => !value)}>{newsExpanded ? "收起新闻列表" : `查看全部 ${visibleNews.length} 组相关报道`}</button> : null}
            </div>
          </div>
        ) : (
          <div className={`news-empty-state ${newsLoad.phase === "loading" ? "is-loading" : ""}`} aria-live="polite">
            <div className="news-empty-mark">{newsLoad.phase === "loading" ? <span className="loading-spinner" /> : "NEWS"}</div>
            <div>
              <h4>{newsLoad.phase === "loading" ? "新闻数据加载中" : newsLoad.phase === "error" ? "新闻暂时无法加载" : "暂无相关股票新闻"}</h4>
              <p>{newsLoad.phase === "loading" ? "正在汇总最新报道，完成后会自动显示。" : newsLoad.phase === "error" ? "行情与财务仍可查看，可以稍后重新获取新闻。" : "当前数据源没有提供相关报道，可以继续查看行情与财务信息。"}</p>
              {newsLoad.phase === "error" ? <button className="retry-button" type="button" disabled={busy} onClick={retrySources}>重试失败项</button> : null}
            </div>
          </div>
        )}
      </section>
      </WorkspacePanel>

      <footer className="footer-note">
        <span>输入股票后，行情、估值分红、历史财报诊断与新闻会同步获取，先完成的数据会先更新页面。</span>
        <span>日K聚合、Level-1、九转、B/S、因子、主力行为与新闻情绪均为研究代理，只供投资参考，不构成投资建议。</span>
      </footer>
      </div>
      </main>
    </div>
  );
}

function StockInitialLoading({
  code,
  sessionCode,
  backLabel,
  phase,
  error,
  resolved,
  busy,
  market,
  loads,
  financial,
  news,
  freshness,
  onBackHome,
  onRetry,
}: {
  code: string;
  sessionCode?: string;
  backLabel: string;
  phase: "loading" | "error";
  error: string;
  resolved: boolean;
  busy: boolean;
  market: StockMarket;
  loads: Record<"market" | "financial" | "news", LoadState>;
  financial?: Pick<FinancialDataset, "reports" | "source">;
  news?: NewsEvent[];
  freshness: { financial: string; news: string };
  onBackHome: () => void;
  onRetry: () => void;
}) {
  const zone = market === "US" ? "美东" : "北京";
  const timestamp = (at: string) => {
    if (!at || !Number.isFinite(Date.parse(at))) return "采集时间待核验";
    const clock = exchangeClock(market, new Date(at));
    return `${clock.date} ${clock.time} ${zone}时间`;
  };
  const sources = [
    { name: "行情与 K 线", load: loads.market, detail: "日 K、成交量、技术指标" },
    { name: "基本面", load: loads.financial, detail: financial
      ? `${financial.reports.length} 期财报 · ${timestamp(freshness.financial)}` : "财务报表与分红" },
    { name: "舆情资讯", load: loads.news, detail: news
      ? `${news.length} 个事件 · ${timestamp(freshness.news)}` : "新闻、事件与情绪" },
  ];
  return (
    <main className={`stock-initial-shell ${initialStyles.shell}`} data-recovery={phase === "error"}>
      <header className="stock-initial-header">
        <button type="button" onClick={onBackHome}><span aria-hidden="true">‹</span> {backLabel}</button>
        <div className="stock-initial-brand"><i aria-hidden="true" /><span><strong>TrendSight</strong><small>市场研究工作台</small></span></div>
        <span className="stock-initial-code">{code}</span>
      </header>
      <section className={`stock-initial-card ${phase === "error" ? "is-error" : ""}`} aria-live="polite">
        <div className="stock-initial-orbit" aria-hidden="true"><i /><i /><span>{phase === "loading" ? "···" : "!"}</span></div>
        <p>STOCK RESEARCH</p>
        <h1>{phase === "loading" ? `正在加载 ${code}` : resolved ? `${code} 日 K 加载失败` : `${code} 证券识别失败`}</h1>
        <h2>{phase === "error" ? error || "数据服务暂时不可用" : resolved ? "正在获取日 K" : "正在识别证券"}</h2>
        {phase === "error" && Boolean(news?.length) && <button type="button" className={initialStyles.newsJump}
          aria-controls="initial-news" onClick={() => {
            const panel = document.getElementById("initial-news");
            panel?.focus({ preventScroll: true });
            panel?.scrollIntoView({ block: "start" });
          }}>看资讯 {news?.length} 条 ↓</button>}
        <div className="stock-initial-sources">
          {sources.map(({ name, load, detail }, index) => {
            const status = resolved ? load.phase : "idle";
            const label = !resolved ? (phase === "error" ? "未启动" : "等待识别")
              : { idle: "不适用", loading: "加载中", error: "失败", success: load.cachedAt ? "只读缓存" : "已就绪" }[status];
            return (
              <div key={name} className={initialStyles.source} data-status={status}>
                <i className={status === "error" ? "is-stopped" : `delay-${index}`} aria-hidden="true" />
                <span><strong>{name}</strong><small>{resolved && index > 0 && (status === "error" || status === "idle") ? load.detail : detail}</small></span>
                <em>{label}</em>
              </div>
            );
          })}
        </div>
        {resolved && <small className="stock-initial-note">日 K 就绪前暂停{sessionCode ? "日线分析" : "行情图表"}、估值、B/S 信号和模型。{sessionCode ? "分时段 K 线可单独查看。" : (financial || news) && "已就绪的数据可在下方查看。"}</small>}
        {phase === "error" ? <div className="stock-initial-actions">
          <button className="stock-initial-retry" type="button" onClick={onRetry} disabled={busy}>
            {busy ? "等待其他请求完成" : resolved ? "重试失败项" : "重新识别证券"}
          </button>
          <button className="stock-initial-retry stock-initial-back" type="button" onClick={onBackHome}>{backLabel}</button>
        </div> : null}
      </section>
      {sessionCode && <div className={initialStyles.sessions}><USSessionPanel key={sessionCode} code={sessionCode} recovery /></div>}
      {financial && <section className={`financial-card ${initialStyles.preview}`} aria-label="已加载的财务报表">
        <h2>{code} · 财务报表</h2>
        <p className="study-note">{financial.source} · {market === "US" ? "单季度 · USD" : "报告期累计 · CNY"} · {timestamp(freshness.financial)}</p>
        <div className="table-wrap"><table><thead><tr>
          <th>报告期</th><th>披露日</th><th>{market === "US" ? "营业收入" : "营业总收入"}</th><th>同比</th><th>归母净利润</th><th>同比</th>
        </tr></thead><tbody>
          {financial.reports.map(report => <tr key={report.reportDate}>
            <th scope="row">{report.periodLabel || report.reportDate}</th><td>{report.noticeDate || "—"}</td>
            <td>{report.revenue == null ? "—" : formatNumber(report.revenue)}</td><td>{formatFinancialPercent(report.revenueYoY)}</td>
            <td>{report.netProfit == null ? "—" : formatNumber(report.netProfit)}</td><td>{formatFinancialPercent(report.netProfitYoY)}</td>
          </tr>)}
        </tbody></table></div>
      </section>}
      {news && <section id="initial-news" tabIndex={-1} className={`news-card ${initialStyles.preview}`} aria-label="已加载的舆情资讯">
        <h2>{code} · 舆情资讯</h2>
        <p className="study-note">{loads.news.cachedAt ? "只读缓存" : "新闻采集"} · {timestamp(freshness.news)}</p>
        <div className="news-feed">{news.length
          ? news.map(event => <NewsArticle key={event.key} event={event} market={market} />)
          : <p>当前数据源没有提供相关报道。</p>}</div>
      </section>}
    </main>
  );
}

function LoadBadge({ phase }: { phase: LoadPhase }) {
  const label = {
    idle: "等待",
    loading: "加载中",
    success: "已就绪",
    error: "失败",
  }[phase];

  return (
    <span className={`load-badge is-${phase}`}>
      {phase === "loading" ? <i className="loading-spinner" aria-hidden="true" /> : null}
      {label}
    </span>
  );
}

function FundamentalsPanel({ dataset, load }: { dataset: FinancialDataset; load: LoadState }) {
  const latestReport = dataset.reports[0];
  const snapshot = dataset.snapshot;
  const hasFundamentals = Boolean(dataset.reports.length || snapshot.asOfDate);
  const dividendNote = snapshot.cashDividendPerShareTtm == null
    ? "未取得可核验的近 12 个月派现数据"
    : `近12个月 ${formatPerShare(snapshot.cashDividendPerShareTtm)} · ${snapshot.dividendPaymentsTtm} 次`;

  return (
    <section className="fundamentals-card" id="stock-fundamentals" aria-live="polite">
      <div className="fundamentals-heading">
        <div>
          <p className="eyebrow">FUNDAMENTAL SNAPSHOT</p>
          <h3>基本面全景</h3>
        </div>
        <div className="fundamentals-heading-meta">
          {snapshot.industry ? <span className="industry-pill">{snapshot.industry}</span> : null}
          <span>{snapshot.asOfDate ? `估值截至 ${snapshot.asOfDate}` : "随股票查询同步更新"}</span>
          {latestReport ? <span>财报 {latestReport.periodLabel}</span> : null}
          <LoadBadge phase={load.phase} />
        </div>
      </div>
      {hasFundamentals ? (
        <>
          <div className="fundamental-groups">
            <FundamentalGroup title="估值水平" subtitle="VALUATION">
              <FundamentalMetric label="市盈率 TTM" value={formatMultiple(snapshot.peTtm)} note="滚动12个月" />
              <FundamentalMetric label="市盈率 静态" value={formatMultiple(snapshot.peStatic)} note="最近年报" />
              <FundamentalMetric label="市净率 MRQ" value={formatMultiple(snapshot.pb)} note="最近报告期" />
              <FundamentalMetric label="市销率 TTM" value={formatMultiple(snapshot.psTtm)} note="滚动12个月" />
            </FundamentalGroup>
            <FundamentalGroup title="规模与现金流" subtitle="MARKET SCALE">
              <FundamentalMetric label="总市值" value={formatFinancialAmount(snapshot.totalMarketCap)} />
              <FundamentalMetric label="流通市值" value={formatFinancialAmount(snapshot.floatMarketCap)} />
              <FundamentalMetric label="市现率 TTM" value={formatMultiple(snapshot.pcfTtm)} note="经营现金流" />
              <FundamentalMetric label="PEG" value={formatMultiple(snapshot.peg)} note="增长估值比" />
            </FundamentalGroup>
            <FundamentalGroup title="每股数据" subtitle="PER SHARE">
              <FundamentalMetric label="基本每股收益" value={formatPerShare(latestReport?.basicEps ?? null)} note={latestReport?.periodLabel} />
              <FundamentalMetric label="每股净资产" value={formatPerShare(latestReport?.bookValuePerShare ?? null)} note={latestReport?.periodLabel} />
              <FundamentalMetric label="每股经营现金流" value={formatPerShare(latestReport?.operatingCashFlowPerShare ?? null)} note={latestReport?.periodLabel} />
              <FundamentalMetric label="总股本" value={formatShares(snapshot.totalShares)} />
            </FundamentalGroup>
            <FundamentalGroup title="股东回报" subtitle="RETURN">
              <FundamentalMetric label="股息率 TTM" value={formatFinancialPercent(snapshot.dividendYieldTtm, false)} note={dividendNote} accent="gold" />
              <FundamentalMetric label="每股现金分红 TTM" value={formatPerShare(snapshot.cashDividendPerShareTtm)} note="税前已实施" />
              <FundamentalMetric label="加权 ROE" value={formatFinancialPercent(latestReport?.roe ?? null, false)} note={latestReport?.periodLabel} />
              <FundamentalMetric label="总资产净利率" value={formatFinancialPercent(latestReport?.roa ?? null, false)} note={latestReport?.periodLabel} />
            </FundamentalGroup>
            <FundamentalGroup title="成长与质量" subtitle="QUALITY">
              <FundamentalMetric label="营业总收入同比" value={formatFinancialPercent(latestReport?.revenueYoY ?? null)} tone={latestReport?.revenueYoY} />
              <FundamentalMetric label="归母净利润同比" value={formatFinancialPercent(latestReport?.netProfitYoY ?? null)} tone={latestReport?.netProfitYoY} />
              <FundamentalMetric label="销售净利率" value={formatFinancialPercent(latestReport?.netMargin ?? null, false)} />
              <FundamentalMetric label="资产负债率" value={formatFinancialPercent(latestReport?.debtAssetRatio ?? null, false)} />
            </FundamentalGroup>
          </div>
          <div className="fundamentals-note">
            <span>股息率按近12个月已实施税前现金分红 ÷ 估值日收盘价计算。</span>
            {snapshot.latestDividendProfile ? (
              <span>最近分红：{snapshot.latestDividendProfile}{snapshot.latestDividendDate ? ` · ${snapshot.latestDividendDate}` : ""}</span>
            ) : null}
            <span>来源：{dataset.source}</span>
          </div>
        </>
      ) : (
        <div className={`fundamentals-empty ${load.phase === "loading" ? "is-loading" : ""}`}>
          {load.phase === "loading" ? <span className="loading-spinner" aria-hidden="true" /> : <span className="fundamentals-empty-mark">20</span>}
          <div>
            <strong>{load.phase === "loading" ? "正在汇总基本面指标" : load.phase === "error" ? "基本面暂时未加载" : "输入股票查看 20 项常用基本面指标"}</strong>
            <span>{load.detail}</span>
          </div>
        </div>
      )}
    </section>
  );
}

function FundamentalGroup({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return (
    <section className="fundamental-group">
      <header><strong>{title}</strong><span>{subtitle}</span></header>
      <div className="fundamental-metrics">{children}</div>
    </section>
  );
}

function FundamentalMetric({
  label,
  value,
  note,
  tone,
  accent,
}: {
  label: string;
  value: string;
  note?: string;
  tone?: number | null;
  accent?: "gold";
}) {
  const toneClass = tone == null || !Number.isFinite(tone) ? "" : metricToneClass(tone);
  return (
    <div className={`fundamental-metric ${accent ? `is-${accent}` : ""}`} title={note || undefined}>
      <span>{label}</span>
      <strong className={toneClass}>{value}</strong>
      {note ? <small>{note}</small> : null}
    </div>
  );
}

function FinancialReports({ dataset, load }: { dataset: FinancialDataset; load: LoadState }) {
  const chartReports = [...dataset.reports].reverse();
  const maxRevenue = Math.max(0, ...chartReports.map((report) => report.revenue ?? 0));

  return (
    <section className="financial-card" id="stock-financial-reports">
      <div className="section-heading financial-heading">
        <div>
          <p className="eyebrow">FINANCIAL REPORTS</p>
          <h3>近三期财报</h3>
        </div>
        <div className="financial-heading-meta">
          <span>{dataset.name ? `${dataset.name} · ${dataset.code}` : "随股票查询同步更新"}</span>
          <LoadBadge phase={load.phase} />
        </div>
      </div>
      {dataset.reports.length > 0 ? (
        <div className="financial-layout">
          <div className="financial-report-list">
            {dataset.reports.map((report) => (
              <FinancialReportCard key={report.reportDate} report={report} />
            ))}
          </div>
          <figure className="revenue-figure">
            <figcaption>
              <div>
                <p className="eyebrow">REVENUE CHANGE</p>
                <h4>营业总收入变化</h4>
              </div>
              <span>报告期累计值</span>
            </figcaption>
            <div
              className="revenue-bars"
              role="img"
              aria-label={chartReports.map((report) => `${report.periodLabel}营业总收入${formatFinancialAmount(report.revenue)}`).join("，")}
            >
              {chartReports.map((report, index) => {
                const height = report.revenue == null || maxRevenue <= 0
                  ? 0
                  : Math.max(0, report.revenue) / maxRevenue * 100;
                return (
                  <div className="revenue-column" key={report.reportDate}>
                    <span className="revenue-value">{formatFinancialAmount(report.revenue)}</span>
                    <div className="revenue-track">
                      <i className={`revenue-bar bar-${index + 1}`} style={{ height: `${height}%` }} />
                    </div>
                    <strong>{report.periodLabel}</strong>
                    <span className={metricToneClass(report.revenueYoY)}>
                      同比 {formatFinancialPercent(report.revenueYoY)}
                    </span>
                  </div>
                );
              })}
            </div>
            <p className="financial-method-note">
              口径：最近三份已披露定期报告；营收为各报告期累计值，并非单季度值。来源：{dataset.source}。
            </p>
          </figure>
        </div>
      ) : (
        <div className={`financial-empty-state ${load.phase === "loading" ? "is-loading" : ""}`} aria-live="polite">
          <div className="financial-empty-mark">{load.phase === "loading" ? <span className="loading-spinner" /> : "FIN"}</div>
          <div>
            <h4>{load.phase === "loading" ? "财报数据加载中" : load.phase === "error" ? "财报暂时未加载" : "输入股票查看近三期财报"}</h4>
            <p>{load.detail}</p>
          </div>
        </div>
      )}
    </section>
  );
}

function FinancialReportCard({ report }: { report: FinancialReport }) {
  return (
    <article className="financial-report-card">
      <header>
        <div>
          <strong>{report.periodLabel}</strong>
          <span>{report.reportType} · {report.reportDate}</span>
        </div>
        {report.noticeDate ? <span>披露 {report.noticeDate}</span> : null}
      </header>
      <div className="financial-metrics">
        <FinancialMetric label="营业总收入" value={formatFinancialAmount(report.revenue)} change={report.revenueYoY} />
        <FinancialMetric label="归母净利润" value={formatFinancialAmount(report.netProfit)} change={report.netProfitYoY} />
        <FinancialMetric label="基本每股收益" value={report.basicEps == null ? "—" : `${formatNumber(report.basicEps, 3)} 元`} />
        <FinancialMetric label="加权净资产收益率" value={formatFinancialPercent(report.roe)} />
      </div>
    </article>
  );
}

function FinancialMetric({ label, value, change }: { label: string; value: string; change?: number | null }) {
  return (
    <div className="financial-metric">
      <span>{label}</span>
      <strong>{value}</strong>
      {change !== undefined ? <small className={metricToneClass(change)}>同比 {formatFinancialPercent(change)}</small> : null}
    </div>
  );
}

function formatFinancialAmount(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const absolute = Math.abs(value);
  if (absolute >= 100_000_000) return `${formatNumber(value / 100_000_000, absolute >= 10_000_000_000 ? 1 : 2)} 亿`;
  if (absolute >= 10_000) return `${formatNumber(value / 10_000, 2)} 万`;
  return `${formatNumber(value, 0)} 元`;
}

function formatFinancialPercent(value: number | null, signed = true): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${signed && value >= 0 ? "+" : ""}${formatNumber(value, 2)}%`;
}

function formatMultiple(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${formatNumber(value, 2)}×`;
}

function formatPerShare(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${formatNumber(value, 3)} 元`;
}

function formatShares(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value >= 100_000_000
    ? `${formatNumber(value / 100_000_000, 2)} 亿股`
    : `${formatNumber(value / 10_000, 2)} 万股`;
}

function metricToneClass(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "";
  return value >= 0 ? "is-up" : "is-down";
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="stat"><span>{label}</span><strong>{value}</strong></div>;
}

function Detail({ label, value }: { label: string; value: string }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function NewsArticle({ event, market }: { event: NewsEvent; market: StockMarket }) {
  const { item, sources, stage, disclosure } = event;
  const priceBasis = priceReportBasis(item);
  const matchedTerms = item.sentiment === "负面" ? item.negativeTerms : item.sentiment === "正面" ? item.positiveTerms : [...item.positiveTerms, ...item.negativeTerms];
  const session = market === "US" && item.publishedAt ? equitySessionLabel("US", item.publishedAt.slice(0, 10), item.publishedAt.slice(11)) : "";
  return (
    <article className="news-item">
      <div className="news-item-meta">
        {priceBasis ? <span className="sentiment-chip is-neutral">行情报道</span> :
          <span className={`sentiment-chip ${sentimentClass(item.sentiment)}`}>{item.sentiment} {item.sentimentScore >= 0 ? "+" : ""}{item.sentimentScore.toFixed(3)}</span>}
        {!priceBasis && item.eventType ? <span>{item.eventType}</span> : null}
        {item.sourceQuality ? <span title={item.sourceQualityReason}>来源质量 {item.sourceQuality}</span> : null}
        {stage ? <span>标题阶段 · {stage}</span> : null}
        {disclosure ? <span>含原始披露</span> : stage || item.title.includes("公告") ? <span>原始披露待核验</span> : null}
        <span>{item.publishedAt || "时间未知"}{session && ` · 美东${session}`}</span>
        <span>{item.media || item.portal || "来源未知"}</span>
        {item.relevance > 0 ? <span>相关性 {Math.round(item.relevance * 100)}%</span> : null}
      </div>
      <a href={item.url} target="_blank" rel="noreferrer">
        <h4>{item.title}</h4>
      </a>
      {item.summary && (item.summary.length > 100
        ? <details className={workspaceStyles.newsSources}><summary>展开报道摘要</summary><p>{item.summary}</p></details>
        : <p>{item.summary}</p>)}
      {sources.length > 1 ? <details className={workspaceStyles.newsSources}>
        <summary>查看 {sources.length} 份来源与进展{disclosure?.publishedAt ? ` · 窗口内最早原文日期 ${disclosure.publishedAt.slice(0, 10)}` : ""}</summary>
        <ol>{sources.map((source) => <li key={`${source.url}:${source.stage}`}>
          <span>{source.publishedAt || "时间未知"} · {source.official ? "原始披露" : source.media || source.portal || "相关报道"}{source.stage ? ` · ${source.stage}` : ""}</span>
          <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>
        </li>)}</ol>
      </details> : null}
      <div className="news-item-footer">
        <span>{[item.portal, item.channel].filter(Boolean).join(" · ")}</span>
        {priceBasis ? <span className="term-list">行情报道依据 · {priceBasis}</span> : matchedTerms.length > 0 ? (
          <span className="term-list">依据：{matchedTerms.slice(0, 4).join(" / ")}</span>
        ) : <span>未命中显著情绪词</span>}
      </div>
    </article>
  );
}

function sentimentClass(sentiment: NewsSentiment): string {
  if (sentiment === "正面") return "is-positive";
  if (sentiment === "负面") return "is-negative";
  return "is-neutral";
}

function IntentMetric({ label, value, tone = 0 }: { label: string; value: string; tone?: number }) {
  return <div><span>{label}</span><strong className={tone > 0 ? "is-up" : tone < 0 ? "is-down" : ""}>{value}</strong></div>;
}

function HolderMix({ structure, loading, market, failed }: { structure: HolderStructure; loading: boolean; market: StockMarket; failed: boolean }) {
  if (structure.institutionalRatio == null || structure.retailProxyRatio == null) {
    return (
      <section className="ownership-block is-empty" aria-label="已识别机构占流通盘比例">
        <header><div><span>HOLDER MIX</span><strong>最新持仓结构</strong></div></header>
        <p>{loading ? "正在获取最新流通股东数据…" : failed ? "股东数据加载失败，请刷新。" : market === "US" ? "SEC 财务源不提供前十流通股东结构。" : structure.analysis || "未取得可核验的前十流通股东数据。"}</p>
      </section>
    );
  }
  const change = structure.institutionalChangePp;
  return (
    <section className="ownership-block" aria-label="已识别机构占流通盘比例">
      <header>
        <div><span>HOLDER MIX</span><strong>最新持仓结构</strong></div>
        <small>{structure.asOfDate || "—"}</small>
      </header>
      <div className="ownership-ratio-grid">
        <div><span>前十中识别出的机构</span><strong>{formatNumber(structure.institutionalRatio, 2)}%</strong><small>占流通盘</small></div>
        <div><span>其余流通盘</span><strong>{formatNumber(structure.retailProxyRatio, 2)}%</strong><small>未区分账户类型</small></div>
      </div>
      <div className="ownership-bar" role="img" aria-label={`前十机构 ${formatNumber(structure.institutionalRatio, 2)}%，未区分账户类型 ${formatNumber(structure.retailProxyRatio, 2)}%`}>
        <i style={{ width: `${structure.institutionalRatio}%` }} />
        <i style={{ width: `${structure.retailProxyRatio}%` }} />
      </div>
      <dl className="ownership-facts">
        <div><dt>前三机构</dt><dd>{structure.topThreeInstitutionalRatio == null ? "—" : `${formatNumber(structure.topThreeInstitutionalRatio, 2)}%`}</dd></div>
        <div><dt>较上期</dt><dd className={(change ?? 0) > 0 ? "is-up" : (change ?? 0) < 0 ? "is-down" : ""}>{change == null ? "—" : `${change >= 0 ? "+" : ""}${formatNumber(change, 2)}pp`}</dd></div>
        <div><dt>机构席位</dt><dd>{structure.institutionCount} / 10</dd></div>
      </dl>
      <p className="ownership-analysis">{structure.analysis}</p>
      {structure.topInstitutions.length ? (
        <details className="ownership-details">
          <summary>查看主要机构与识别依据</summary>
          <p>{structure.asOfDate} 前十流通股东中按来源机构标识识别，以流通股为分母。其余部分包含未识别机构和个人等。</p>
          <ol>{structure.topInstitutions.map((holder) => <li key={`${holder.name}-${holder.ratio}`}><span>{holder.name} · {holder.state}</span><b>{formatNumber(holder.ratio, 2)}%</b></li>)}</ol>
        </details>
      ) : null}
      <p className="method-note">“主力”仅统计最新一期前十流通股东中的机构；“散户”是 100% 减去该比例的剩余流通盘代理，可能包含未进入前十的机构。</p>
    </section>
  );
}

function signedPercent(value: number): string {
  return `${value >= 0 ? "+" : ""}${formatNumber(value, 2)}%`;
}

function signedCompact(value: number): string {
  return `${value >= 0 ? "+" : "-"}${compactNumber(Math.abs(value))}`;
}

function Toggle({ active, label, color, onClick }: { active: boolean; label: string; color: string; onClick: () => void }) {
  return (
    <button type="button" className={active ? "active" : ""} aria-pressed={active} onClick={onClick}>
      <i className={`dot ${color}`} aria-hidden="true" />{label}
    </button>
  );
}

function Indicator({ label, values, colors }: { label: string; values: Array<number | null | undefined>; colors: string[] }) {
  return (
    <div className="indicator-row">
      <span>{label}</span>
      <div>
        {values.map((value, index) => (
          <b key={`${label}-${index}`} className={colors[index]}>{value == null || !Number.isFinite(value) ? "—" : formatNumber(value, 3)}</b>
        ))}
      </div>
    </div>
  );
}

function parseAnnotations(value: unknown): ChartAnnotation[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const annotation = item as Partial<ChartAnnotation>;
    const id = String(annotation.id ?? "").slice(0, 80);
    const code = String(annotation.code ?? "");
    const text = String(annotation.text ?? "").trim().slice(0, 180);
    if (!id || seen.has(id) || !/^\d{6}$/.test(code) || !text) return [];
    seen.add(id);
    const price = annotation.price == null ? null : Number(annotation.price);
    return [{ id, code, text, date: String(annotation.date ?? "").slice(0, 10), price: Number.isFinite(price) ? price : null, createdAt: String(annotation.createdAt ?? "") }];
  }).slice(0, 100);
}

function MemberNotice({ next, feature }: { next: string; feature: string }) {
  const query = `?next=${encodeURIComponent(next)}`;
  return <section className="member-notice">
    <h2>登录后查看{feature}</h2>
    <p>登录或注册后，继续查看这只股票的「{feature}」。</p>
    <a href={`/login${query}`}>登录</a><a href={`/register${query}`}>创建账号</a>
  </section>;
}
