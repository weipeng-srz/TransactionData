"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pollMarket } from "../lib/marketCadence";
import { useAppearance } from "../components/AppearanceProvider";
import KlineViewportControls from "../components/KlineViewportControls";
import SiteBanner from "../components/SiteBanner";
import { plotIndexFromPointer } from "../lib/chartInteraction";
import { previousEquitySessions } from "../lib/equitySessions";
import { analyzeShanghaiIndexHistory, summarizeIndexBreadth, validSnapshot, GLOBAL_INDEXES, type ASharePressure, type FearGaugeCandle, type FearGaugeQuote, type GlobalIndexFeed, type GlobalIndexQuote, type GlobalRegion, type ShanghaiIndexCandle } from "../lib/globalIndexes";
import {
  bindKlineWheelGuard,
  cancelKlineDrag,
  getKlineWheelIntent,
  normalizeWheelDelta,
  panKlineRange,
  rangeForLatest,
  resolveKlineDragIntent,
  wheelDeltaToKlinePan,
  zoomKlineRange,
  type KlineDragIntent,
  type KlineRange,
} from "../lib/klineViewport";
import { createRequestDeadline } from "../lib/requestDeadline";
import { parseStockRoute, stockRouteKey } from "../lib/security";
import { currentProxyIssue, US_INDEXES, type USIndexSessionQuote, type USMarketPhase } from "../lib/usMarketIndexes";
import { WorkspacePanel, WorkspaceTabs } from "../components/WorkspaceTabs";
import { useWorkspaceView } from "../hooks/useWorkspaceView";
import { workspaceAnchor } from "../lib/workspaceNavigation";
import MarketMap from "../features/global-markets/MarketMap";
import USIndexTrend from "../features/global-markets/USIndexTrend";
import IndexMacd from "../features/global-markets/IndexMacd";
import MarketOverview from "../features/global-markets/MarketOverview";
import MarketCardBoundary from "../features/global-markets/MarketCardBoundary";
import { cashEvidence, type CashEvidence, fearTone, formatPrice, gaugeSource, localCollectionTime, shanghaiHistorySource, shanghaiSource, signedPercent, tone } from "../features/global-markets/format";
import styles from "../features/global-markets/GlobalWorkspace.module.css";
import "./global-markets.css";

const globalViews = ["overview", "regions", "trend", "map"] as const;
const globalAnchors = {
  "global-overview": "overview", "global-regions": "regions", "a-share-indexes": "regions",
  "us-indexes": "regions", "us-volatility": "regions", "americas-indexes": "regions", "europe-indexes": "regions", "asia-indexes": "regions",
  ...Object.fromEntries([...GLOBAL_INDEXES, ...US_INDEXES].map(({ id }) => [`quote-${id}`, "regions" as const])),
  "shanghai-index": "trend", "global-map": "map",
} as const;
const globalTabs = [
  { id: "overview", label: "市场概览" }, { id: "regions", label: "区域行情" },
  { id: "trend", label: "指数趋势" }, { id: "map", label: "市场地图" },
] as const;

const trendKeys = ["shanghai", "sp500", "nasdaq", "dow"] as const;
const trendLabels = { shanghai: "上证指数", sp500: "标普 500", nasdaq: "纳斯达克综合", dow: "道琼斯工业" };
const trendAnchors = { "shanghai-index": "shanghai" } as const;
const trendContext = { view: "trend" };

type FeedState = "loading" | "live" | "refreshing" | "error";

export default function GlobalMarketsPage() {
  const { appearance, toggleAppearance } = useAppearance();
  const [quotes, setQuotes] = useState<GlobalIndexQuote[]>([]);
  const [usQuotes, setUSQuotes] = useState<USIndexSessionQuote[]>([]);
  const [fearGauges, setFearGauges] = useState<FearGaugeQuote[]>([]);
  const [shanghaiHistory, setShanghaiHistory] = useState<ShanghaiIndexCandle[]>([]);
  const [historyIssues, setHistoryIssues] = useState<string[]>([]);
  const [feedState, setFeedState] = useState<FeedState>("loading");
  const [fetchedAt, setFetchedAt] = useState("");
  const [checkedAt, setCheckedAt] = useState(0);
  const [error, setError] = useState("");
  const [paused, setPaused] = useState(false);
  const [preservedStock, setPreservedStock] = useState<(NonNullable<ReturnType<typeof parseStockRoute>> & { tab?: string }) | null>(null);
  const [globalView, setGlobalView] = useWorkspaceView(globalViews, "overview", "view", globalAnchors);
  const [trend, setTrend] = useWorkspaceView(trendKeys, "shanghai", "index", trendAnchors, trendContext);
  const usTrend = US_INDEXES.find(index => index.id === trend);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const requestRef = useRef<AbortController | null>(null);
  const pendingQuote = useRef("");
  const firstSnapshotReady = Boolean(fetchedAt);

  // The anchor initially targets an empty quote card. A late VIX chart and
  // quote details can displace it. Do not compete with the reader or polling.
  useEffect(() => {
    if (!firstSnapshotReady) {
      const id = workspaceAnchor(window.location.hash ?? "");
      if (!id.startsWith("quote-") || !Object.hasOwn(globalAnchors, id)) return;
      pendingQuote.current = id;
      const cancel = () => { pendingQuote.current = ""; };
      const events = ["wheel", "touchmove", "pointerdown", "keydown", "popstate", "hashchange"];
      for (const name of events) window.addEventListener(name, cancel, { passive: true });
      return () => { for (const name of events) window.removeEventListener(name, cancel); };
    }
    if (!pendingQuote.current) return;
    const frame = window.requestAnimationFrame(() => {
      const id = pendingQuote.current;
      pendingQuote.current = "";
      if (id !== workspaceAnchor(window.location.hash)) return;
      const target = document.getElementById(id);
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const nav = document.getElementById("global-tab-regions")?.closest("nav");
      if (rect.height && (rect.top < (nav?.getBoundingClientRect().bottom ?? 0) || rect.bottom > window.innerHeight)) {
        target.scrollIntoView({ block: "center", behavior: "instant" });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [firstSnapshotReady]);

  useEffect(() => {
    document.title = "全球市场 · TrendSight";
    return () => { document.title = "TrendSight · 市场研究工作台"; };
  }, []);

  const refresh = useCallback(async (silent = false) => {
    if (paused) return;
    // Optional histories can take longer than the 10 s polling interval.
    if (silent && requestRef.current && !requestRef.current.signal.aborted) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const deadline = createRequestDeadline(controller.signal, 18_000);
    if (!silent) setFeedState((current) => current === "loading" ? "loading" : "refreshing");
    try {
      const body = await deadline.run(async () => {
        const response = await fetch("/api/global-indexes", { cache: "no-store", signal: deadline.signal });
        const data = await response.json() as GlobalIndexFeed & { error?: string };
        if (!response.ok) throw new Error(data?.error || "全球指数行情暂不可用");
        if (!validSnapshot(data)) {
          throw new Error("未取得有效的指数快照或采集时间");
        }
        return data;
      });
      if (controller.signal.aborted || requestRef.current !== controller) return;
      setQuotes(body.quotes);
      setUSQuotes(body.usQuotes);
      setFearGauges(body.fearGauges ?? []);
      setShanghaiHistory(body.shanghaiHistory ?? []);
      setHistoryIssues(body.historyIssues ?? []);
      setFetchedAt(body.fetchedAt);
      setCheckedAt(Date.now());
      setError("");
      setFeedState("live");
    } catch (reason) {
      if (controller.signal.aborted || requestRef.current !== controller) return;
      setCheckedAt(Date.now());
      setError(reason instanceof Error ? reason.message : "全球指数刷新失败");
      setFeedState("error");
    } finally {
      deadline.dispose();
      if (requestRef.current === controller) requestRef.current = null;
    }
  }, [paused]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams(window.location.search);
      const stock = parseStockRoute(params.get("stock"));
      const tab = params.get("stockTab");
      setPreservedStock(stock && { ...stock, tab: tab && ["overview", "market", "financials", "news", "models", "notes"].includes(tab) ? tab : undefined });
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (paused) return;
    const initialTimer = window.setTimeout(() => { void refresh(); }, 0);
    const stop = pollMarket(window, ["CN", "US"], 15_000, () => {
      if (document.visibilityState === "visible") void refresh(true);
    });
    const handleVisibility = () => {
      if (document.visibilityState !== "visible") return;
      setCheckedAt(Date.now());
      void refresh(true);
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.clearTimeout(initialTimer);
      stop();
      document.removeEventListener("visibilitychange", handleVisibility);
      requestRef.current?.abort();
    };
  }, [refresh, paused]);

  const quoteById = useMemo(() => new Map(quotes.map((quote) => [quote.id, quote])), [quotes]);
  const usQuoteById = useMemo(() => new Map(usQuotes.map((quote) => [quote.id, quote])), [usQuotes]);
  const breadth = useMemo(
    () => summarizeIndexBreadth(quotes, usQuotes, fetchedAt ? new Date(fetchedAt) : null, new Date(checkedAt)),
    [quotes, usQuotes, fetchedAt, checkedAt],
  );
  const { open: openMarketMoves, snapshot, venues, nextCheckAt, pressure } = breadth;
  const statuses = breadth.statuses ?? new Map<string, string>();
  const staleOpenIds = breadth.staleOpenIds ?? new Set<string>();
  const includedIds = breadth.includedIds ?? new Set<string>();
  // Re-evaluate a retained snapshot at the next quote or session boundary,
  // even when fetching is slow or failing. Never refresh its collection time.
  useEffect(() => {
    if (paused || nextCheckAt == null) return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState === "visible") setCheckedAt(Date.now());
    }, Math.max(0, nextCheckAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [nextCheckAt, checkedAt, paused]);
  const hasMarketData = quotes.length + usQuotes.length > 0;
  const loading = feedState === "loading" || feedState === "refreshing";
  const pendingStatus = loading ? "等待行情" : "暂无行情";
  const retained = Boolean(error && hasMarketData);
  // The rankings and the gap list partition the same set of cash indices.
  const cashMoves = [
    ...GLOBAL_INDEXES.map(({ id, name, city, timezone }) => ({ id, name, city, timezone, changePct: quoteById.get(id)?.changePct })),
    ...US_INDEXES.map(({ id, name }) => ({ id, name, city: "纽约", timezone: "America/New_York", changePct: usQuoteById.get(id)?.cashChangePct })),
  ].map(({ id, name, city, timezone, changePct }) => {
    const evidence = cashEvidence(id, timezone, quoteById.get(id) ?? usQuoteById.get(id), breadth, fetchedAt, checkedAt, retained, pendingStatus);
    return { id, name, city, changePct, evidence };
  });
  const evidenceById = new Map(cashMoves.map(({ id, evidence }) => [id, evidence]));
  const rankedMoves = cashMoves.flatMap(({ id, name, changePct }) => {
    if (changePct == null || !Number.isFinite(changePct)) return [];
    const status = staleOpenIds.has(id) ? "报价待核验" : statuses.get(id);
    return [{ id, name, changePct, status, stamp: evidenceById.get(id)!.stamp }];
  }).sort((left, right) => Math.abs(right.changePct) - Math.abs(left.changePct));
  const missingMoves = cashMoves.filter(({ changePct }) => !Number.isFinite(changePct));
  const staleMoves = cashMoves.filter(({ id }) => staleOpenIds.has(id));
  const includedMoves = cashMoves.filter(({ id }) => includedIds.has(id));
  const closedMoves = cashMoves.filter(({ id, changePct }) => Number.isFinite(changePct) && !staleOpenIds.has(id) && !includedIds.has(id));
  const shanghaiQuote = quoteById.get("shanghai");
  const usFearGauge = fearGauges.find((quote) => quote.id === "us-vix");
  const mappedMarkets = [
    ...GLOBAL_INDEXES.filter((item) => item.map && ["bovespa", "ftse", "shanghai", "asx"].includes(item.id)).map((definition) => {
      const quote = quoteById.get(definition.id);
      return {
        id: definition.id, city: definition.city, name: definition.name, ...definition.map!,
        changePct: quote?.changePct, ...evidenceById.get(definition.id)!,
      };
    }),
    ...US_INDEXES.filter((item) => item.map).map((definition) => ({
      id: definition.id, city: "纽约", name: definition.name, ...definition.map!,
      changePct: usQuoteById.get(definition.id)?.cashChangePct ?? undefined, ...evidenceById.get(definition.id)!,
    })),
  ];
  const coverageIssue = [
    snapshot.missing > 0 && `现货涨跌幅缺 ${snapshot.missing} 项`,
    staleMoves.length > 0 && `${staleMoves.length} 项开市报价待核验`,
  ].filter(Boolean).join(" · ");
  const feedStatus = paused ? "更新已暂停 · 快照可能过期" : loading ? "正在更新行情"
    : error ? hasMarketData ? "暂用上次行情" : "行情连接异常"
      : coverageIssue || "行情已更新";

  return (
    <div className="global-page">
      <SiteBanner
        activePage="global"
        currentStockCode={preservedStock?.code}
        currentStockMarket={preservedStock?.market}
        currentStockTab={preservedStock?.tab}
        appearance={appearance}
        onToggleAppearance={toggleAppearance}
        statusText={fetchedAt ? `${paused ? "已暂停" : feedLabel(feedState)} · ${formatFetchedAt(fetchedAt)}` : feedLabel(feedState)}
      />
      <main className={`app-shell global-page-shell ${styles.shell}`}>
      <div className="app-workspace-shell global-main">
        <header className="global-workspace-heading">
          <div className={styles.marketTitle}>
            <h1>全球市场</h1>
            {preservedStock && <a href={`/?stock=${encodeURIComponent(stockRouteKey(preservedStock))}${preservedStock.tab ? "&tab=" + preservedStock.tab : ""}`}>返回 {preservedStock.code} 研究</a>}
          </div>
          <div className="global-heading-actions">
            <div className={`global-heading-status ${paused || error || (hasMarketData && coverageIssue) ? "has-error" : ""}`}>
              <strong role="status"><i aria-hidden="true" />{feedStatus}</strong>
              <small>{fetchedAt ? `采集 ${formatFetchedAt(fetchedAt)} · ${paused ? "时段与广度以暂停时为准" : "按交易时段刷新"}` : "可见时按交易时段自动刷新"}</small>
            </div>
            <div className={styles.feedControls}>
            <button type="button" className={styles.pause} disabled={!hasMarketData} onClick={() => {
              if (paused) {
                setCheckedAt(Date.now());
                setPaused(false);
              } else {
                requestRef.current?.abort();
                setFeedState(error ? "error" : "live");
                setPaused(true);
              }
            }}>{paused ? "恢复更新" : "暂停更新"}</button>
            {!paused && <button
              className="global-mobile-refresh"
              type="button"
              disabled={loading}
              onClick={() => {
                if (globalView === "trend" && usTrend) setHistoryRefresh(value => value + 1);
                void refresh();
              }}
            >
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M20 10a8 8 0 0 0-14-3L4 10m0-6v6h6m-6 4a8 8 0 0 0 14 3l2-3m0 6v-6h-6" />
              </svg>
              {loading ? "更新中…" : "刷新行情"}
            </button>}
            </div>
          </div>
        </header>
        <WorkspaceTabs id="global" label="全球市场视图" tabs={globalTabs} value={globalView} onChange={setGlobalView} />
        {error ? <div className="global-error" role="status"><strong>{hasMarketData ? "刷新失败，已保留上次行情" : "暂时无法获取行情"}</strong><span>{error} · {paused ? "恢复更新后重试" : "稍后自动重试"}</span></div> : null}
        {historyIssues.length > 0 && <div className="global-error" role="status"><strong>历史数据提示</strong><ul>{historyIssues.map(issue => <li key={issue}>{issue}</li>)}</ul></div>}

        <WorkspacePanel id="global" view="overview" active={globalView}>
          <MarketCardBoundary name="市场概览" snapshot={fetchedAt} onRetry={() => void refresh()}>
          <MarketOverview loading={loading} hasMarketData={hasMarketData} open={openMarketMoves} snapshot={snapshot}
            pendingCalendars={[...statuses.values()].filter((status) => status === "日历待核验").length}
            venues={venues} rankedMoves={rankedMoves} missingMoves={missingMoves} staleMoves={staleMoves}
            includedMoves={includedMoves} closedMoves={closedMoves}
            retained={retained} shanghaiQuote={shanghaiQuote} shanghaiHistory={shanghaiHistory} usFearGauge={usFearGauge} />
          </MarketCardBoundary>
        </WorkspacePanel>

        <WorkspacePanel id="global" view="regions" active={globalView}>
        <section id="global-regions" className={`global-region-board ${styles.regions}`} aria-label="全球指数行情列表" tabIndex={-1}>
          <nav className="global-region-jumps" aria-label="选择市场区域"><span>按区域查看</span><a href="#a-share-indexes">A 股</a><a href="#us-indexes">美股核心</a><a href="#americas-indexes">美洲</a><a href="#europe-indexes">欧洲</a><a href="#asia-indexes">亚太</a></nav>
          <section id="a-share-indexes" className="global-a-share-board" aria-label="A股核心指数行情" tabIndex={-1}>
            <MarketCardBoundary name="A 股行情" snapshot={fetchedAt} onRetry={() => void refresh()}>
            <RegionPanel evidenceById={evidenceById} statuses={statuses} region="A股" definitions={GLOBAL_INDEXES.filter((item) => item.region === "A股")} quoteById={quoteById} pressure={pressure} feedState={feedState} onRetry={() => void refresh()} />
            </MarketCardBoundary>
          </section>
          <MarketCardBoundary name="美股行情" snapshot={fetchedAt} onRetry={() => void refresh()}>
          <USMarketPanel fetchedAt={fetchedAt} currentPhase={statuses.get("dow")} quotes={usQuotes} evidenceById={evidenceById} checkedAt={checkedAt} fearGauge={usFearGauge} feedState={feedState} onRetry={() => void refresh()}
            stockKey={preservedStock && stockRouteKey(preservedStock)}
            stockTab={preservedStock?.tab}
            onOpenTrend={(id) => {
              setTrend(id);
              // The link is now hidden. Keep keyboard navigation with the selected index.
              window.requestAnimationFrame(() => {
                const choice = document.getElementById(`global-index-${id}`);
                if (choice?.getAttribute("aria-pressed") !== "true") return;
                choice.focus({ preventScroll: true });
                choice.parentElement?.scrollIntoView({ block: "start", behavior: "instant" });
              });
            }} />
          </MarketCardBoundary>
          {(["美洲", "欧洲", "亚太"] as GlobalRegion[]).map((region) => (
            <MarketCardBoundary key={region} name={region + "行情"} snapshot={fetchedAt} onRetry={() => void refresh()}>
              <RegionPanel evidenceById={evidenceById} statuses={statuses} region={region} definitions={GLOBAL_INDEXES.filter((item) => item.region === region)} quoteById={quoteById} feedState={feedState} onRetry={() => void refresh()} />
            </MarketCardBoundary>
          ))}
        </section>
        </WorkspacePanel>

        <WorkspacePanel id="global" view="trend" active={globalView}>
          <MarketCardBoundary name="指数趋势" snapshot={fetchedAt} onRetry={() => void refresh()}>
          <div className={styles.trendSwitch} role="group" aria-label="选择指数">
            {trendKeys.map(id => <button key={id} id={`global-index-${id}`} type="button" aria-pressed={trend === id}
              onClick={() => setTrend(id)}>{trendLabels[id]}</button>)}
          </div>
          {usTrend ? <USIndexTrend key={usTrend.id} index={usTrend} active={globalView === "trend" && !paused} paused={paused} refresh={historyRefresh}>
            {(candles, source) => <FearKlineChart key={usTrend.id + candles.at(-1)?.date} candles={candles} feedState="live"
              onRetry={() => setHistoryRefresh(value => value + 1)}
              instrument={{ id: usTrend.id, code: usTrend.code, name: usTrend.name, source }} />}
          </USIndexTrend> : <ShanghaiIndexPanel quote={shanghaiQuote} key={`shanghai-${shanghaiHistory.length}`} candles={shanghaiHistory} feedState={feedState} onRetry={() => void refresh()} />}
          </MarketCardBoundary>
        </WorkspacePanel>

        <WorkspacePanel id="global" view="map" active={globalView}>
          <MarketCardBoundary name="市场地图" snapshot={fetchedAt} onRetry={() => void refresh()}>
            <MarketMap mappedMarkets={mappedMarkets} loading={loading && !hasMarketData} />
          </MarketCardBoundary>
        </WorkspacePanel>


      </div>
      </main>
    </div>
  );
}

// A gap breaks both the day-over-day comparison and the trailing average.
function turnoverWindows(candles: ShanghaiIndexCandle[]) {
  let consecutive = 0;
  return candles.map(({ date, amountCny }, index) => {
    const previous = candles[index - 1];
    const adjacent = previous && previousEquitySessions("CN", date, 1)[0] === previous.date;
    consecutive = adjacent ? consecutive + 1 : 1;
    const changePct = adjacent ? (amountCny / previous.amountCny - 1) * 100 : null;
    const ma20 = consecutive >= 20
      ? candles.slice(index - 19, index + 1).reduce((sum, candle) => sum + candle.amountCny, 0) / 20 / 100_000_000
      : null;
    return { changePct, ma20 };
  });
}

function MarketPeriods({ label, total, range, onChange }: {
  label: string; total: number; range: KlineRange; onChange: (next: KlineRange) => void;
}) {
  const periods = [20, 60, 120].filter((value) => !total || value <= total);
  if (total && !periods.includes(total)) periods.push(total);
  return <div className="global-fear-periods" role="group" aria-label={label}>
    {periods.map((value) => {
      const active = range.to === total - 1 && range.to - range.from + 1 === value;
      return <button key={value} type="button" disabled={!total} className={active ? "is-active" : ""}
        aria-pressed={active} aria-label={value > 120 ? `全部 ${value} 个交易日` : undefined}
        onClick={() => onChange(rangeForLatest(total, value))}>{value > 120 ? "全部" : `${value}日`}</button>;
    })}
  </div>;
}

function ChartGuide({ id, count }: { id: string; count: number }) {
  return <div className="global-chart-guide" id={id}>
    <span>日 K · {count} 个交易日</span>
    <details>
      <summary>图表操作与快捷键</summary>
      <p>拖动平移 · Ctrl / ⌘ + 滚轮缩放 · 悬停或轻触查看单日 · 再点同一日收起 · 双击复位</p>
      <p>← → 平移 · Enter 查看单日后用 ← → 逐日查看 · + / − 缩放 · 0 复位 · Esc 收起详情</p>
      <p>日 K 与 MACD 同步定位。DIF 为 12 日和 26 日指数均线之差，DEA 为 DIF 的 9 日指数均线，柱为两线差值的两倍。前 25 根为初始化期。</p>
    </details>
  </div>;
}

// Track the actual plot width so the axis labels stay legible at every size.
function useIndexStage(initialWidth: number) {
  const [width, setWidth] = useState(initialWidth);
  const ref = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const unbind = bindKlineWheelGuard(element);
    const measure = () => { if (element.clientWidth) setWidth(Math.max(220, element.clientWidth)); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => { observer.disconnect(); unbind?.(); };
  }, []);
  return { width, ref };
}

function ShanghaiIndexPanel({ candles, quote, feedState, onRetry }: { quote?: GlobalIndexQuote; candles: ShanghaiIndexCandle[]; feedState: FeedState; onRetry: () => void }) {
  const [range, setRange] = useState<KlineRange>(() => rangeForLatest(candles.length, 60));
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{
    x: number;
    y: number;
    range: KlineRange;
    pointerId: number;
    intent: KlineDragIntent;
  } | null>(null);
  const visible = useMemo(() => candles.slice(range.from, range.to + 1), [candles, range]);
  const analysis = useMemo(() => analyzeShanghaiIndexHistory(candles), [candles]);
  const turnover = useMemo(() => turnoverWindows(candles), [candles]);
  const latest = candles.at(-1);

  const { width, ref } = useIndexStage(960);
  const height = 370;
  const padding = { top: 18, right: 72, bottom: 25, left: 10 };
  const plotWidth = width - padding.left - padding.right;
  const priceHeight = 222;
  const amountTop = 270;
  const amountHeight = 68;
  const low = visible.length ? Math.min(...visible.map((candle) => candle.low)) : 0;
  const high = visible.length ? Math.max(...visible.map((candle) => candle.high)) : 1;
  const rangePadding = Math.max((high - low) * .08, 8);
  const minimum = Math.max(0, low - rangePadding);
  const maximum = high + rangePadding;
  const step = plotWidth / Math.max(1, visible.length);
  const bodyWidth = Math.min(9, step * .58);
  const barWidth = Math.min(10, step * .68);
  const priceY = (value: number) => padding.top + ((maximum - value) / Math.max(.001, maximum - minimum)) * priceHeight;
  const amountValues = visible.map((candle) => candle.amountCny / 100_000_000);
  const visibleOffset = range.from;
  const amountMa20 = visible.flatMap((_, index) => {
    const value = turnover[visibleOffset + index].ma20;
    return value == null ? [] : [{ index, value }];
  });
  const maximumAmount = Math.max(1, ...amountValues, ...amountMa20.map(({ value }) => value)) * 1.08;
  const amountY = (value: number) => amountTop + amountHeight - (value / maximumAmount) * amountHeight;
  const ma20Path = amountMa20.map(({ value, index }, point) => {
    const connected = point > 0 && amountMa20[point - 1].index === index - 1;
    return `${connected ? "L" : "M"}${padding.left + (index + .5) * step},${amountY(value)}`;
  }).join(" ");
  const activeIndex = hoverIndex == null || !visible.length ? null : Math.min(visible.length - 1, hoverIndex);
  const active = activeIndex == null ? undefined : visible[activeIndex];
  const activeX = activeIndex == null ? 0 : padding.left + (activeIndex + .5) * step;
  const visibleLatest = visible.at(-1);
  const activeAmountChangePct = activeIndex == null ? null : turnover[visibleOffset + activeIndex].changePct;
  const activeVolumeState = activeAmountChangePct == null ? undefined : volumeState(activeAmountChangePct);

  return (
    <section id="shanghai-index" className="global-shanghai-panel" aria-label="上证指数日K与沪深两市成交额" tabIndex={-1}>
      <header className="global-shanghai-header">
        <div><h2>上证指数日 K 与沪深两市成交额</h2><small>000001 · 沪深成交额仅合并共同交易日 · 单位亿元</small></div>
        <div className="global-shanghai-latest">
          <span>最近收盘 {latest?.date}</span><strong>{latest ? formatPrice(latest.close) : "—"}</strong>
          <em className={tone(analysis?.priceChangePct)}>{analysis ? signedPercent(analysis.priceChangePct) : "—"}</em>
        </div>
        <div className="global-kline-actions">
          <MarketPeriods label="上证指数K线周期" total={candles.length} range={range} onChange={(next) => { setRange(next); setHoverIndex(null); }} />
          <KlineViewportControls className="is-inline is-apple" range={range} total={candles.length} minVisible={12} resetVisible={60} onRangeChange={(next) => { setRange(next); setHoverIndex(null); }} />
        </div>
      </header>

      <div className="global-shanghai-analysis" aria-label="上证指数量价分析">
        <article>
          <span>最新量能</span>
          <strong>{latest ? `${formatAmountHundredMillion(latest.amountCny)} 亿` : "—"}</strong>
          <small className={volumeStateTone(analysis?.volumeState)}>{analysis ? `${analysis.volumeState} ${signedPercent(analysis.amountChangePct)}` : latest ? "缺少前日成交额" : "等待历史成交额"}</small>
        </article>
        <article>
          <span>量价配合</span>
          <strong>{analysis?.signal ?? "—"}</strong>
          <small>{analysis?.headline ?? (latest ? "需连续两个交易日" : "历史日线载入后自动判断")}</small>
        </article>
        <article>
          <span>20日量能位置</span>
          <strong className={tone(analysis?.amountVs20DayPct ?? undefined)}>{analysis?.amountVs20DayPct == null ? "—" : signedPercent(analysis.amountVs20DayPct)}</strong>
          <small>{analysis?.amountVs20DayPct == null ? latest ? "前 20 日样本不足" : "以前 20 个完整交易日为基准" : "相比前 20 日均额"}</small>
        </article>
        <article>
          <span>近5日指数</span>
          <strong className={tone(analysis?.fiveDayPriceChangePct ?? undefined)}>{analysis?.fiveDayPriceChangePct == null ? "—" : signedPercent(analysis.fiveDayPriceChangePct)}</strong>
          <small>{latest && analysis?.fiveDayPriceChangePct == null ? "5 日样本不足" : "相比 5 个交易日前收盘"}</small>
        </article>
      </div>

      <details className={styles.note}>
        <summary>现货 {quote ? formatPrice(quote.price) : "—"} · {shanghaiSource(quote)} · 查看日 K 来源与量价解读</summary>
        <p>{shanghaiHistorySource(latest)}。来源或采样时点不同可能产生价差，展示时统一保留两位小数。</p>
        {analysis && <p>{analysis.detail} 单日量价关系仅反映交易活跃度与价格方向，不能单独确认趋势。</p>}
      </details>

      {visible.length ? (
        <>
          <ChartGuide id="shanghai-chart-guide" count={visible.length} />
          <div
            className={`global-shanghai-chart-stage ${isDragging ? "is-dragging" : ""}`}
            ref={ref}
            tabIndex={0}
            aria-describedby="shanghai-chart-guide"
            aria-label={`上证指数 K 线、成交额和 MACD 交互区，当前显示 ${visible.length} 根。按住 Ctrl 或 Command 并滚轮缩放，Shift 加滚轮或横向拖动平移，双击复位`}
            style={{ touchAction: "pan-y pinch-zoom" }}
            onPointerDown={(event) => {
              if (event.isPrimary === false || dragRef.current) return;
              if (event.pointerType === "mouse" && event.button !== 0) return;
              const intent = event.pointerType === "touch" ? "pending" : "horizontal";
              dragRef.current = {
                x: event.clientX,
                y: event.clientY,
                range,
                pointerId: event.pointerId,
                intent,
              };
              if (intent === "horizontal") {
                event.currentTarget.setPointerCapture(event.pointerId);
                setIsDragging(true);
                setHoverIndex(null);
              }
            }}
            onPointerLeave={(event) => { if (event.pointerType !== "touch" && !dragRef.current) setHoverIndex(null); }}
            onBlur={() => setHoverIndex(null)}
            onPointerMove={(event) => {
              if (dragRef.current ? dragRef.current.pointerId !== event.pointerId : event.pointerType === "touch") return;
              const bounds = event.currentTarget.getBoundingClientRect();
              if (dragRef.current && visible.length) {
                if (dragRef.current.intent === "pending") {
                  dragRef.current.intent = resolveKlineDragIntent(
                    event.clientX - dragRef.current.x,
                    event.clientY - dragRef.current.y,
                  );
                  if (dragRef.current.intent === "horizontal") {
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setIsDragging(true);
                    setHoverIndex(null);
                  }
                }
                if (dragRef.current.intent !== "horizontal") return;
                const candleWidth = (bounds.width * (plotWidth / width)) / visible.length;
                const delta = Math.round((dragRef.current.x - event.clientX) / Math.max(candleWidth, 1));
                setRange(panKlineRange(dragRef.current.range, candles.length, delta));
                return;
              }
              const pointerX = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
              setHoverIndex(plotIndexFromPointer({ pointerX, containerWidth: bounds.width, viewBoxWidth: width, plotLeft: padding.left, plotWidth, pointCount: visible.length }));
            }}
            onPointerUp={(event) => {
              if (dragRef.current?.pointerId !== event.pointerId) return;
              const gesture = dragRef.current;
              dragRef.current = null;
              setIsDragging(false);
              if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
              if (gesture?.intent === "pending") {
                const bounds = event.currentTarget.getBoundingClientRect();
                const pointerX = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
                const next = plotIndexFromPointer({ pointerX, containerWidth: bounds.width, viewBoxWidth: width, plotLeft: padding.left, plotWidth, pointCount: visible.length });
                setHoverIndex(current => current === next ? null : next);
              }
            }}
            onPointerCancel={(event) => cancelKlineDrag(event.pointerId, dragRef, setIsDragging)}
            onLostPointerCapture={(event) => cancelKlineDrag(event.pointerId, dragRef, setIsDragging)}
            onWheel={(event) => {
              const wheelIntent = getKlineWheelIntent(event);
              if (wheelIntent === "page") return;
              if (!event.defaultPrevented) return;
              const wheelDelta = wheelIntent === "pan" && Math.abs(event.deltaX) > Math.abs(event.deltaY)
                ? event.deltaX
                : event.deltaY;
              const delta = normalizeWheelDelta(wheelDelta, event.deltaMode, height);
              if (wheelIntent === "pan") {
                const candleDelta = wheelDeltaToKlinePan(delta, visible.length);
                if (candleDelta) setRange(panKlineRange(range, candles.length, candleDelta));
                setHoverIndex(null);
                return;
              }
              const bounds = event.currentTarget.getBoundingClientRect();
              const pointerX = (event.clientX - bounds.left) * (width / Math.max(bounds.width, 1));
              setRange(zoomKlineRange({
                range,
                total: candles.length,
                deltaY: delta,
                anchorRatio: (pointerX - padding.left) / Math.max(plotWidth, 1),
                minVisible: 12,
              }));
              setHoverIndex(null);
            }}
            onDoubleClick={() => { setRange(rangeForLatest(candles.length, 60)); setHoverIndex(null); }}
            onKeyDown={(event) => {
              if (event.ctrlKey || event.metaKey || event.altKey) return;
              if (event.key === "Escape") {
                event.preventDefault();
                setHoverIndex(null);
              } else if (event.key === "Enter") {
                event.preventDefault();
                setHoverIndex((current) => current == null ? visible.length - 1 : null);
              } else if (event.key === "+" || event.key === "=") {
                event.preventDefault();
                setRange(zoomKlineRange({ range, total: candles.length, deltaY: -120, anchorRatio: 1, minVisible: 12 }));
                setHoverIndex(null);
              } else if (event.key === "-") {
                event.preventDefault();
                setRange(zoomKlineRange({ range, total: candles.length, deltaY: 120, anchorRatio: 1, minVisible: 12 }));
                setHoverIndex(null);
              } else if (event.key === "0") {
                event.preventDefault();
                setRange(rangeForLatest(candles.length, 60));
                setHoverIndex(null);
              } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                const direction = event.key === "ArrowRight" ? 1 : -1;
                if (hoverIndex != null) setHoverIndex(Math.max(0, Math.min(visible.length - 1, hoverIndex + direction)));
                else setRange(panKlineRange(range, candles.length, direction * Math.max(1, Math.round(visible.length * .1))));
              }
            }}
          >
            <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`上证指数最近 ${visible.length} 个交易日日K和沪深两市成交额`}>
              <defs>
                <pattern id="shanghai-volume-contraction" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                  <line x1="0" y1="0" x2="0" y2="6" className="shanghai-volume-pattern-line" />
                </pattern>
              </defs>
              {[0, .5, 1].map((position) => {
                const gridY = padding.top + position * priceHeight;
                const label = maximum - position * (maximum - minimum);
                return (
                  <g key={position}>
                    <line className="fear-grid-line" x1={padding.left} x2={width - padding.right} y1={gridY} y2={gridY} />
                    {(!visibleLatest || Math.abs(gridY - priceY(visibleLatest.close)) > 16) &&
                      <text className="fear-axis-label" x={width - 5} y={gridY + 3} textAnchor="end">{label.toFixed(0)}</text>}
                  </g>
                );
              })}
              {[.25, .5, .75].map((position) => (
                <line className="fear-grid-line is-vertical" key={`x-${position}`} x1={padding.left + plotWidth * position} x2={padding.left + plotWidth * position} y1={padding.top} y2={amountTop + amountHeight} />
              ))}
              {visibleLatest ? (
                <g className="kline-last-price">
                  <line x1={padding.left} x2={width - padding.right} y1={priceY(visibleLatest.close)} y2={priceY(visibleLatest.close)} />
                  <text x={width - 5} y={priceY(visibleLatest.close) + 3} textAnchor="end">{visibleLatest.close.toFixed(2)}</text>
                </g>
              ) : null}
              <line className="shanghai-chart-divider" x1={padding.left} x2={width - padding.right} y1={amountTop - 16} y2={amountTop - 16} />
              <text className="shanghai-chart-section-label" x={padding.left} y={amountTop - 22}>
                {width < 420 ? "成交额 · 实心放量 / 斜纹缩量" : "成交额 · 实心放量 / 斜纹缩量 / 虚线20日均额（含当日）"}
              </text>
              <text className="fear-axis-label" x={width - 5} y={amountTop + 3} textAnchor="end">{maximumAmount.toFixed(0)}亿</text>
              <text className="fear-axis-label" x={width - 5} y={amountTop + amountHeight} textAnchor="end">0</text>
              {visible.map((candle, index) => {
                const x = padding.left + (index + .5) * step;
                const openY = priceY(candle.open);
                const closeY = priceY(candle.close);
                const rising = candle.close >= candle.open;
                const { changePct } = turnover[visibleOffset + index];
                const state = changePct == null ? null : volumeState(changePct);
                const amount = candle.amountCny / 100_000_000;
                return (
                  <g key={candle.date}>
                    <g className={rising ? "is-up" : "is-down"}>
                      <line className="fear-candle-wick" x1={x} x2={x} y1={priceY(candle.high)} y2={priceY(candle.low)} />
                      <rect className="fear-candle-body" x={x - bodyWidth / 2} y={Math.min(openY, closeY)} width={bodyWidth} height={Math.max(1.5, Math.abs(closeY - openY))} rx={1} />
                    </g>
                    <rect className={`shanghai-amount-bar ${state === "放量" ? "is-expand" : state === "缩量" ? "is-contract" : state ? "is-steady" : "is-unknown"}`} x={x - barWidth / 2} y={amountY(amount)} width={barWidth} height={Math.max(1, amountTop + amountHeight - amountY(amount))} rx={1} />
                  </g>
                );
              })}
              {ma20Path && <path className="shanghai-amount-ma20" d={ma20Path} />}
              {active ? (
                <g>
                  <line className="fear-crosshair" x1={activeX} x2={activeX} y1={padding.top} y2={amountTop + amountHeight} />
                  <line className="fear-crosshair is-horizontal" x1={padding.left} x2={width - padding.right} y1={priceY(active.close)} y2={priceY(active.close)} />
                </g>
              ) : null}
            </svg>
            <IndexMacd candles={candles} range={range} activeIndex={activeIndex} width={width} left={padding.left} right={padding.right} />
            {active ? (
              <div
                className={`global-shanghai-tooltip ${activeX < width / 2 ? "is-edge-end" : "is-edge-start"}`}
                style={activeX < width / 2 ? { right: 10 } : { left: 10 }}
              >
                <strong>{active.date}</strong>
                <span>开 {active.open.toFixed(2)}</span><span>高 {active.high.toFixed(2)}</span>
                <span>低 {active.low.toFixed(2)}</span><span>收 {active.close.toFixed(2)}</span>
                <b className={volumeStateTone(activeVolumeState)}>{activeAmountChangePct == null ? "缺少前日成交额" : `${activeVolumeState} ${signedPercent(activeAmountChangePct)}`}</b>
                <em>两市成交额 {formatAmountHundredMillion(active.amountCny)} 亿元</em>
              </div>
            ) : null}
          </div>
          <footer className="global-shanghai-footer"><span>{visible[0]?.date ?? "—"}</span><small>搜狐财经公开日线 · 上证与深证综指成交额按日求和 · 数据可能延迟一个交易日</small><span>{visible.at(-1)?.date ?? "—"}</span></footer>
        </>
      ) : <div className="global-shanghai-chart-empty" role="status">
        {feedState === "loading" || feedState === "refreshing" ? <span className="loading-spinner" aria-hidden="true" /> : null}
        <strong>{feedState === "loading" || feedState === "refreshing" ? "正在加载历史日线与成交额" : feedState === "error" ? "历史行情暂时无法加载" : "暂无可用的历史日线"}</strong>
        <p>{feedState === "loading" || feedState === "refreshing" ? "上证日线与沪深两市成交额准备就绪后会显示在这里。" : feedState === "error" ? "可手动重新加载，页面也会自动尝试连接。" : "本次数据未包含上证日线与沪深两市成交额，可稍后刷新。"}</p>
        <button type="button" disabled={feedState === "loading" || feedState === "refreshing"} onClick={onRetry}>{feedState === "loading" || feedState === "refreshing" ? "加载中…" : "重新加载行情"}</button>
      </div>}
    </section>
  );
}

function UnavailableQuote({ id, name, onRetry }: { id: string; name: string; onRetry: () => void }) {
  return <article className={styles.cardIssue} id={`quote-${id}`} tabIndex={-1}>
    <span>{name} · 市场状态缺失</span>
    <button type="button" onClick={onRetry}>重试{name}</button>
  </article>;
}

function USMarketPanel({ quotes, evidenceById, checkedAt, fearGauge, feedState, onRetry, fetchedAt, currentPhase, stockKey, stockTab, onOpenTrend }: {
  fetchedAt: string; currentPhase?: string; quotes: USIndexSessionQuote[]; evidenceById: Map<string, CashEvidence>; checkedAt: number;
  fearGauge?: FearGaugeQuote; feedState: FeedState; onRetry: () => void;
  stockKey: string | null; stockTab?: string; onOpenTrend: (id: typeof trendKeys[number]) => void;
}) {
  const quoteById = new Map(quotes.map((quote) => [quote.id, quote]));
  const phase = quotes[0]?.phase;
  const shifted = phase && currentPhase && phase !== currentPhase;
  const asOf = new Date(Math.max(checkedAt, Date.parse(fetchedAt)));
  return (
    <section id="us-indexes" className="global-region-card is-us-market" tabIndex={-1}>
      <header>
        <div><span>US</span><h3>美股核心指数</h3></div>
        <small>{phase ? `新浪财经 · 纽约采集 ${localCollectionTime(fetchedAt, "America/New_York")} · ${phase}` : feedState === "loading" || feedState === "refreshing" ? "正在连接美股行情" : "美股行情暂不可用"}{shifted && ` · 当前${currentPhase}`}</small>
      </header>
      <div className="global-us-disclosure">
        <span>现货与时段参考<button type="button" aria-label="指数与时段代理说明" data-help="现货指数为主口径。盘前盘后参考 ETF，夜盘参考指数期货。休市或日历待核验时仅列最近现货。" /></span>
        <b>代理仅看方向，不比较点位</b>
      </div>
      <div className="global-us-index-list">
        {US_INDEXES.map((definition) => {
          const quote = quoteById.get(definition.id);
          const trendId = trendKeys.find(id => id === definition.id);
          const usesProxy = !shifted && (quote?.phaseIsProxy ?? false);
          const spotValue = quote?.cashPrice;
          const spotChangePct = quote?.cashChangePct;
          const spotLabel = quote?.phase === "盘中" ? "现货指数" : quote?.closeLabel;
          const evidence = evidenceById?.get(definition.id);
          if (!evidence || evidence.statusMissing) return <UnavailableQuote key={definition.id} {...definition} onRetry={onRetry} />;
          const issue = usesProxy && quote ? currentProxyIssue(quote, asOf)
            : shifted || quote?.phaseIssue === "休市" ? null : quote?.phaseIssue;
          return (
            <article id={`quote-${definition.id}`} tabIndex={-1} key={definition.id}>
              <div className="global-us-index-head">
                <div><span className="global-country-code">{definition.code}</span><strong>{definition.name}</strong></div>
                <span className={`global-us-phase ${phaseTone(quote?.phase)}`}>{shifted && quote && "采集时"}{quote?.phase ?? (feedState === "loading" || feedState === "refreshing" ? "连接中" : "暂无行情")}</span>
              </div>
              <div className="global-us-stage-value">
                <div><small>{spotLabel ?? "最近现货指数"}</small><strong>{spotValue == null ? "—" : formatPrice(spotValue)}</strong></div>
                <span className={tone(spotChangePct ?? undefined)}>{spotChangePct == null ? "—" : signedPercent(spotChangePct)}</span>
              </div>
              {evidence.stamp && <small className="global-us-quote-time">{evidence.stamp}</small>}
              {evidence.collection && <small className="global-us-quote-time">{evidence.collection}</small>}
              <small className="global-us-quote-time">{evidence.status}</small>
              {evidence.age && <small className="global-quote-warning">{evidence.age}</small>}
              {evidence.issue && <small className="global-quote-warning">{evidence.issue}</small>}
              {usesProxy ? <div className="global-us-close-row is-proxy">
                <span>方向代理 · {quote?.phaseInstrument}</span>
                <strong className={issue ? "is-flat" : tone(quote?.phaseChangePct ?? undefined)}>{quote?.phaseChangePct == null ? "—" : signedPercent(quote.phaseChangePct)}</strong>
              </div> : quote?.phase === "盘中" ? <div className="global-us-close-row">
                <span>{quote.closeLabel}</span>
                <strong>{quote.closePrice == null ? "—" : formatPrice(quote.closePrice)}</strong>
              </div> : null}
              {usesProxy && <small className="global-us-quote-time">代理时间 {quote?.phaseUpdatedAt || "未知"}{quote?.phase === "夜盘" && quote.phaseUpdatedAt ? " 北京时间" : ""}</small>}
              {issue && <small className="global-quote-warning">{usesProxy && "代理 · "}{issue}</small>}
              {trendId && <a className={styles.trendLink} aria-label={`查看${definition.name}日 K 与 MACD`}
                href={`/global-markets?view=trend&index=${trendId}${stockKey ? "&stock=" + encodeURIComponent(stockKey) : ""}${stockTab ? "&stockTab=" + stockTab : ""}`}
                onClick={(event) => {
                  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  onOpenTrend(trendId);
                }}>日 K 与 MACD →</a>}
            </article>
          );
        })}
      </div>
      <FearGaugeCard gauge={fearGauge} market="美股" feedState={feedState} onRetry={onRetry} />
    </section>
  );
}

function RegionPanel({ region, definitions, statuses, evidenceById, quoteById, pressure, feedState, onRetry }: { region: GlobalRegion; definitions: typeof GLOBAL_INDEXES; statuses: Map<string, string>; evidenceById: Map<string, CashEvidence>; quoteById: Map<string, GlobalIndexQuote>; pressure?: ASharePressure; feedState: FeedState; onRetry: () => void }) {
  const phases = definitions.map((definition) => statuses?.get(definition.id));
  const open = phases.filter((phase) => phase === "交易中").length;
  const waiting = feedState === "loading" || feedState === "refreshing";
  const coverage = definitions.filter(({ id }) => Number.isFinite(quoteById.get(id)?.changePct)).length;
  const summary = !phases.some(Boolean) ? (waiting ? "正在连接行情" : "暂无可用行情")
    : `${open ? `${open} 交易中` : phases.includes("日历待核验") ? "日历待核验" : "暂无开市"} · 现货 ${coverage}/${definitions.length}`;
  const anchorId = region === "美洲" ? "americas-indexes" : region === "欧洲" ? "europe-indexes" : region === "亚太" ? "asia-indexes" : undefined;
  return (
    <section id={anchorId} className={`global-region-card ${region === "A股" ? "is-a-share" : ""}`} tabIndex={-1}>
      <header><div><span>{regionCode(region)}</span><h3>{region === "A股" ? "A股核心指数" : `${region}市场`}</h3></div><small>{summary}</small></header>
      {region === "A股" ? <FearGaugeCard gauge={pressure?.gauge} pressure={pressure} market="A股" feedState={feedState} onRetry={onRetry} /> : null}
      <div className="global-index-list">
        {definitions.map((definition) => {
          const quote = quoteById.get(definition.id);
          const evidence = evidenceById?.get(definition.id);
          if (!evidence || evidence.statusMissing) return <UnavailableQuote key={definition.id} {...definition} onRetry={onRetry} />;
          return (
            <article id={`quote-${definition.id}`} tabIndex={-1} key={definition.id}>
              <div>
                <span className="global-country-code">{definition.code}</span><strong>{definition.name}</strong>
                <small>{definition.city} · {evidence.status}</small>
                {evidence.stamp && <small>新浪财经 · {evidence.stamp}</small>}
                {evidence.collection && <small>{evidence.collection}</small>}
                {evidence.age && <small className="global-quote-warning">{evidence.age}</small>}
                {evidence.issue && <small className="global-quote-warning">{evidence.issue}</small>}
              </div>
              <div className="global-index-value"><strong>{quote ? formatPrice(quote.price) : "—"}</strong><span className={tone(quote?.changePct)}>{quote ? signedPercent(quote.changePct) : "—"}</span></div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function FearGaugeCard({ gauge, pressure, market, feedState, onRetry }: { gauge?: FearGaugeQuote; pressure?: ASharePressure; market: "A股" | "美股"; feedState: FeedState; onRetry: () => void }) {
  const metricName = market === "A股" ? "市场压力温度" : "恐慌指标";
  const waiting = feedState === "loading" || feedState === "refreshing";
  return (
    <article id={market === "美股" ? "us-volatility" : undefined} tabIndex={market === "美股" ? -1 : undefined}
      className={`global-fear-card ${market === "美股" ? "has-chart" : ""} ${gauge ? fearTone(gauge.value) : "is-flat"}`} aria-label={`${market}${metricName}`}>
      <div className="global-fear-heading">
        <span>{gauge?.code ?? (market === "美股" ? "VIX" : "CN-PRESSURE")}</span>
        <div><strong>{gauge?.name ?? `${market}${metricName}`}</strong><small>{market === "A股" ? "市场压力代理 · 非交易所官方指数" : gauge ? "官方指数 · 延时行情" : "等待指标来源与时点"}</small></div>
      </div>
      <div className="global-fear-value">
        <strong>{gauge ? market === "美股" ? formatPrice(gauge.value) : gauge.value.toFixed(1) : "—"}</strong>
        <span>{gauge?.level ?? pressure?.status ?? (waiting ? "连接中" : "暂不可用")}</span>
        {gauge?.changePct == null ? null : <em className={tone(gauge.changePct)}>{signedPercent(gauge.changePct)}</em>}
      </div>
      <p>{gauge?.description ?? pressure?.description ?? (waiting ? "正在获取并计算最新市场压力数据。" : "本次未获取到可用压力指标，请稍后刷新行情。")}</p>
      <small>{pressure?.stamp ?? (gauge ? gaugeSource(gauge) : "行情时间 —")}</small>
      {market === "A股" && gauge ? (
        <div className="global-fear-scale" aria-label={`A股市场压力温度 ${gauge.value.toFixed(1)} 分，满分 100`}>
          <div><i style={{ width: `${Math.max(0, Math.min(100, gauge.value))}%` }} /></div>
          <span>0 压力低</span><b>{gauge.value.toFixed(1)} / 100</b><span>100 压力高</span>
        </div>
      ) : null}
      {gauge ? (
        <details className="global-pressure-details">
          <summary>查看计算口径与构成 <span>{gauge.components.length} 项参考</span></summary>
        <dl className="global-pressure-components">
          <div><dt>计算公式</dt><dd>{gauge.formula}</dd></div>
          {gauge.components.map((component) => <div key={component.label}><dt>{component.label}</dt><dd>{component.value}</dd></div>)}
          <div><dt>历史分位</dt><dd>{gauge.historyPercentile == null ? "历史序列不足，暂不展示" : `${Math.round(gauge.historyPercentile * 100)}%`}</dd></div>
        </dl>
        </details>
      ) : null}
      {market === "美股" ? <FearKlineChart key={`vix-${gauge?.history.length ?? 0}`} candles={gauge?.history ?? []} feedState={feedState} onRetry={onRetry} /> : null}
    </article>
  );
}

const vixInstrument = { id: "vix", code: "VIX", name: "恐慌指数", source: "CBOE 官方日线 · 延时行情" };

function FearKlineChart({ candles, feedState, onRetry, instrument = vixInstrument }: {
  candles: FearGaugeCandle[];
  feedState: FeedState;
  onRetry: () => void;
  instrument?: typeof vixInstrument;
}) {
  const isVix = instrument.id === "vix";
  const title = isVix ? "CBOE VIX" : instrument.name;
  const guideId = instrument.id + "-chart-guide";
  const [range, setRange] = useState<KlineRange>(() => rangeForLatest(candles.length, 60));
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{
    x: number;
    y: number;
    range: KlineRange;
    pointerId: number;
    intent: KlineDragIntent;
  } | null>(null);
  const visible = useMemo(() => candles.slice(range.from, range.to + 1), [candles, range]);

  const { width, ref } = useIndexStage(720);
  const height = isVix ? 210 : 288;
  const padding = { top: 12, right: isVix ? 56 : 72, bottom: 24, left: 8 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const low = visible.length ? Math.min(...visible.map((candle) => candle.low)) : 0;
  const high = visible.length ? Math.max(...visible.map((candle) => candle.high)) : 1;
  const rangePadding = Math.max((high - low) * .08, .6);
  const minimum = Math.max(0, low - rangePadding);
  const maximum = high + rangePadding;
  const step = plotWidth / Math.max(1, visible.length);
  const bodyWidth = Math.min(8, step * .58);
  const y = (value: number) => padding.top + ((maximum - value) / Math.max(.001, maximum - minimum)) * plotHeight;
  const activeIndex = hoverIndex == null || !visible.length ? null : Math.min(visible.length - 1, hoverIndex);
  const active = activeIndex == null ? undefined : visible[activeIndex];
  const activeX = activeIndex == null ? 0 : padding.left + (activeIndex + .5) * step;
  const visibleLatest = visible.at(-1);

  return (
    <section className="global-fear-chart" data-index={instrument.id} aria-label={`${title} 历史日 K`}>
      <header>
        <div><span>{instrument.code}</span><strong>{isVix ? "恐慌指数日 K" : "现货日 K"} · 点</strong></div>
        <div className="global-kline-actions">
          <MarketPeriods label={`${instrument.code} K线周期`} total={candles.length} range={range} onChange={(next) => { setRange(next); setHoverIndex(null); }} />
          <KlineViewportControls className="is-inline is-apple is-compact" range={range} total={candles.length} minVisible={10} resetVisible={60} onRangeChange={(next) => { setRange(next); setHoverIndex(null); }} />
        </div>
      </header>
      {visible.length ? (
        <>
          <ChartGuide id={guideId} count={visible.length} />
          <div
            className={`global-fear-chart-stage ${isDragging ? "is-dragging" : ""}`}
            ref={ref}
            tabIndex={0}
            aria-describedby={guideId}
            aria-label={`${instrument.code} K 线和 MACD 交互区，当前显示 ${visible.length} 根。按住 Ctrl 或 Command 并滚轮缩放，Shift 加滚轮或横向拖动平移，双击复位`}
            style={{ touchAction: "pan-y pinch-zoom" }}
            onPointerDown={(event) => {
              if (event.isPrimary === false || dragRef.current) return;
              if (event.pointerType === "mouse" && event.button !== 0) return;
              const intent = event.pointerType === "touch" ? "pending" : "horizontal";
              dragRef.current = {
                x: event.clientX,
                y: event.clientY,
                range,
                pointerId: event.pointerId,
                intent,
              };
              if (intent === "horizontal") {
                event.currentTarget.setPointerCapture(event.pointerId);
                setIsDragging(true);
                setHoverIndex(null);
              }
            }}
            onPointerLeave={(event) => { if (event.pointerType !== "touch" && !dragRef.current) setHoverIndex(null); }}
            onBlur={() => setHoverIndex(null)}
            onPointerMove={(event) => {
              if (dragRef.current ? dragRef.current.pointerId !== event.pointerId : event.pointerType === "touch") return;
              const bounds = event.currentTarget.getBoundingClientRect();
              if (dragRef.current && visible.length) {
                if (dragRef.current.intent === "pending") {
                  dragRef.current.intent = resolveKlineDragIntent(
                    event.clientX - dragRef.current.x,
                    event.clientY - dragRef.current.y,
                  );
                  if (dragRef.current.intent === "horizontal") {
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setIsDragging(true);
                    setHoverIndex(null);
                  }
                }
                if (dragRef.current.intent !== "horizontal") return;
                const candleWidth = (bounds.width * (plotWidth / width)) / visible.length;
                const delta = Math.round((dragRef.current.x - event.clientX) / Math.max(candleWidth, 1));
                setRange(panKlineRange(dragRef.current.range, candles.length, delta));
                return;
              }
              const pointerX = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
              setHoverIndex(plotIndexFromPointer({
                pointerX,
                containerWidth: bounds.width,
                viewBoxWidth: width,
                plotLeft: padding.left,
                plotWidth,
                pointCount: visible.length,
              }));
            }}
            onPointerUp={(event) => {
              if (dragRef.current?.pointerId !== event.pointerId) return;
              const gesture = dragRef.current;
              dragRef.current = null;
              setIsDragging(false);
              if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
              if (gesture?.intent === "pending") {
                const bounds = event.currentTarget.getBoundingClientRect();
                const pointerX = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
                const next = plotIndexFromPointer({
                  pointerX,
                  containerWidth: bounds.width,
                  viewBoxWidth: width,
                  plotLeft: padding.left,
                  plotWidth,
                  pointCount: visible.length,
                });
                setHoverIndex(current => current === next ? null : next);
              }
            }}
            onPointerCancel={(event) => cancelKlineDrag(event.pointerId, dragRef, setIsDragging)}
            onLostPointerCapture={(event) => cancelKlineDrag(event.pointerId, dragRef, setIsDragging)}
            onWheel={(event) => {
              const wheelIntent = getKlineWheelIntent(event);
              if (wheelIntent === "page") return;
              if (!event.defaultPrevented) return;
              const wheelDelta = wheelIntent === "pan" && Math.abs(event.deltaX) > Math.abs(event.deltaY)
                ? event.deltaX
                : event.deltaY;
              const delta = normalizeWheelDelta(wheelDelta, event.deltaMode, height);
              if (wheelIntent === "pan") {
                const candleDelta = wheelDeltaToKlinePan(delta, visible.length);
                if (candleDelta) setRange(panKlineRange(range, candles.length, candleDelta));
                setHoverIndex(null);
                return;
              }
              const bounds = event.currentTarget.getBoundingClientRect();
              const pointerX = (event.clientX - bounds.left) * (width / Math.max(bounds.width, 1));
              setRange(zoomKlineRange({
                range,
                total: candles.length,
                deltaY: delta,
                anchorRatio: (pointerX - padding.left) / Math.max(plotWidth, 1),
                minVisible: 10,
              }));
              setHoverIndex(null);
            }}
            onDoubleClick={() => { setRange(rangeForLatest(candles.length, 60)); setHoverIndex(null); }}
            onKeyDown={(event) => {
              if (event.ctrlKey || event.metaKey || event.altKey) return;
              if (event.key === "Escape") {
                event.preventDefault();
                setHoverIndex(null);
              } else if (event.key === "Enter") {
                event.preventDefault();
                setHoverIndex((current) => current == null ? visible.length - 1 : null);
              } else if (event.key === "+" || event.key === "=") {
                event.preventDefault();
                setRange(zoomKlineRange({ range, total: candles.length, deltaY: -120, anchorRatio: 1, minVisible: 10 }));
                setHoverIndex(null);
              } else if (event.key === "-") {
                event.preventDefault();
                setRange(zoomKlineRange({ range, total: candles.length, deltaY: 120, anchorRatio: 1, minVisible: 10 }));
                setHoverIndex(null);
              } else if (event.key === "0") {
                event.preventDefault();
                setRange(rangeForLatest(candles.length, 60));
                setHoverIndex(null);
              } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                const direction = event.key === "ArrowRight" ? 1 : -1;
                if (hoverIndex != null) setHoverIndex(Math.max(0, Math.min(visible.length - 1, hoverIndex + direction)));
                else setRange(panKlineRange(range, candles.length, direction * Math.max(1, Math.round(visible.length * .1))));
              }
            }}
          >
            <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`${instrument.code} 最近 ${visible.length} 个交易日日 K`}>
              {[0, .5, 1].map((position) => {
                const gridY = padding.top + position * plotHeight;
                const label = maximum - position * (maximum - minimum);
                return (
                  <g key={position}>
                    <line className="fear-grid-line" x1={padding.left} x2={width - padding.right} y1={gridY} y2={gridY} />
                    {(!visibleLatest || Math.abs(gridY - y(visibleLatest.close)) > 16) &&
                      <text className="fear-axis-label" x={width - 5} y={gridY + 3} textAnchor="end">{label.toFixed(isVix ? 1 : 0)}</text>}
                  </g>
                );
              })}
              {[.25, .5, .75].map((position) => (
                <line className="fear-grid-line is-vertical" key={`x-${position}`} x1={padding.left + plotWidth * position} x2={padding.left + plotWidth * position} y1={padding.top} y2={height - padding.bottom} />
              ))}
              {visibleLatest ? (
                <g className="kline-last-price">
                  <line x1={padding.left} x2={width - padding.right} y1={y(visibleLatest.close)} y2={y(visibleLatest.close)} />
                  <text x={width - 5} y={y(visibleLatest.close) + 3} textAnchor="end">{visibleLatest.close.toFixed(2)}</text>
                </g>
              ) : null}
              {visible.map((candle, index) => {
                const x = padding.left + (index + .5) * step;
                const openY = y(candle.open);
                const closeY = y(candle.close);
                const rising = candle.close >= candle.open;
                return (
                  <g className={rising ? "is-up" : "is-down"} key={candle.date}>
                    <line className="fear-candle-wick" x1={x} x2={x} y1={y(candle.high)} y2={y(candle.low)} />
                    <rect className="fear-candle-body" x={x - bodyWidth / 2} y={Math.min(openY, closeY)} width={bodyWidth} height={Math.max(1.5, Math.abs(closeY - openY))} rx={1} />
                  </g>
                );
              })}
              {active ? (
                <g>
                  <line className="fear-crosshair" x1={activeX} x2={activeX} y1={padding.top} y2={height - padding.bottom} />
                  <line className="fear-crosshair is-horizontal" x1={padding.left} x2={width - padding.right} y1={y(active.close)} y2={y(active.close)} />
                </g>
              ) : null}
            </svg>
            <IndexMacd candles={candles} range={range} activeIndex={activeIndex} width={width} left={padding.left} right={padding.right} />
            {active ? (
              <div
                className={`global-fear-tooltip ${activeX < width / 2 ? "is-edge-end" : "is-edge-start"}`}
                style={activeX < width / 2 ? { right: 10 } : { left: 10 }}
              >
                <strong>{active.date}</strong>
                <span>开 {active.open.toFixed(2)}</span><span>高 {active.high.toFixed(2)}</span>
                <span>低 {active.low.toFixed(2)}</span><span>收 {active.close.toFixed(2)}</span>
              </div>
            ) : null}
          </div>
          <footer><span>{visible[0]?.date ?? "—"}</span><small>{instrument.source}</small><span>{visible.at(-1)?.date ?? "—"}</span></footer>
        </>
      ) : <div className="global-fear-chart-empty" role="status" aria-busy={feedState === "loading" || feedState === "refreshing"}>
        {feedState === "loading" || feedState === "refreshing" ? <span className="loading-spinner" aria-hidden="true" /> : null}
        <strong>{feedState === "loading" || feedState === "refreshing" ? `正在加载 ${title} 历史日线` : feedState === "error" ? `${title} 历史行情暂时无法加载` : `暂无可用的 ${title} 历史日线`}</strong>
        <p>{isVix ? "历史日线准备就绪后会显示在这里。上方指标与现货指数独立展示。" : "仅用现货指数日线计算 MACD，盘前盘后代理不参与。"}</p>
        <button type="button" disabled={feedState === "loading" || feedState === "refreshing"} onClick={onRetry}>{feedState === "loading" || feedState === "refreshing" ? "加载中…" : "重新加载行情"}</button>
      </div>}
    </section>
  );
}

function feedLabel(state: FeedState) { return state === "loading" ? "连接中" : state === "refreshing" ? "刷新中" : state === "error" ? "自动重试" : "行情快照"; }
function regionCode(region: GlobalRegion) { return region === "美洲" ? "AMER" : region === "欧洲" ? "EMEA" : region === "亚太" ? "APAC" : "CN-A"; }
function phaseTone(phase: USMarketPhase | undefined) { return phase === "盘中" ? "is-regular" : phase === "盘前" ? "is-pre" : phase === "盘后" ? "is-post" : phase === "夜盘" ? "is-night" : "is-closed"; }
function volumeState(value: number) { return value > 5 ? "放量" : value < -5 ? "缩量" : "量能平稳"; }
function volumeStateTone(value: string | undefined) { return value === "放量" ? "is-volume-up" : value === "缩量" ? "is-volume-down" : "is-flat"; }
function formatAmountHundredMillion(value: number) { return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(value / 100_000_000); }
function formatFetchedAt(value: string) {
  return new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset" });
}
