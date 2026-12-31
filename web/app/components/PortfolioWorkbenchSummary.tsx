"use client";

import { AppSelect, SelectOption } from "./AppSelect";
import Link from "next/link";
import { useEffect, useId, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { formatCurrency, formatUnitPrice, holdingReturnPercent } from "../features/portfolio/formatting";
import { useCandidateQuotes } from "../features/screener/useCandidateQuotes";
import { createRequestDeadline } from "../lib/requestDeadline";
import {
  buildPortfolioSignalAvailability,
  discoveryReviewPool,
  reviewPortfolioDiscovery,
  type PortfolioWorkbenchActionName,
  type PortfolioWorkbenchDigest,
} from "../lib/portfolioWorkbench";
import { candidateSnapshotIssue } from "../lib/screenerAssessment";
import { stockRouteKey, stockStorageKey, type StockMarket } from "../lib/security";
import type { ScreenerFeed } from "../lib/screenerTypes";
import type { WatchlistStock } from "../lib/watchlist";
import type { PortfolioInsightSummary } from "../lib/portfolioPresentation";
import styles from "./PortfolioWorkbenchSummary.module.css";

type MarketLoadState = "idle" | "loading" | "ready" | "error";
type DiscoveryState = {
  feeds: Partial<Record<StockMarket, ScreenerFeed>>;
  markets: Record<StockMarket, MarketLoadState>;
  errors: Partial<Record<StockMarket, string>>;
};
type HoldingFilter = "all" | "review" | "profit" | "loss";
type HoldingSort = "priority" | "weight" | "profitAsc" | "profitDesc";

const markets: StockMarket[] = ["CN", "US"];
const actionPageSize = 6;
const holdingPageSize = 8;

export async function readDiscoveryFeed(market: StockMarket, latest: boolean, signal: AbortSignal) {
  const endpoint = `/api/screener?market=${market}`;
  let response = await fetch(endpoint + "&source=monitor" + (latest ? "&snapshot=latest" : ""), { signal, cache: "no-store" });
  // Only a confirmed cache miss can start a separate scan. A timeout or an account
  // error must not silently start a second scan or replace the last ranking.
  if (response.status === 404) {
    response = await fetch(endpoint + (latest ? "&refresh=1" : ""), { signal });
  }
  const payload = await response.json() as ScreenerFeed & { error?: string };
  if (!response.ok || payload?.market !== market || !Array.isArray(payload.opportunities) || !payload.diagnostics) {
    throw new Error(payload?.error || `${marketName(market)}选股数据暂不可用`);
  }
  return payload;
}

function marketStamp(market: StockMarket, value?: string) {
  const timestamp = Date.parse(value ?? "");
  if (!Number.isFinite(timestamp)) return "时点未知";
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    timeZone: market === "US" ? "America/New_York" : "Asia/Shanghai", hourCycle: "h23",
  });
}

// Each market finishes independently. Leaving the review tab cancels only unfinished work.
function useDiscoveryMarket(
  market: StockMarket,
  loading: boolean,
  refresh: boolean,
  setDiscovery: Dispatch<SetStateAction<DiscoveryState>>,
  setReviewTime: (time: Date) => void,
) {
  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    const deadline = createRequestDeadline(controller.signal, 25_000);
    void deadline.run(() => readDiscoveryFeed(market, refresh, deadline.signal)).then((payload) => {
      if (controller.signal.aborted) return;
      setReviewTime(new Date());
      setDiscovery((current) => ({
        feeds: { ...current.feeds, [market]: payload },
        markets: { ...current.markets, [market]: "ready" },
        errors: { ...current.errors, [market]: undefined },
      }));
    }).catch((reason) => {
      if (controller.signal.aborted) return;
      const message = deadline.signal.aborted ? "读取候选超过 25 秒"
        : reason instanceof Error ? reason.message : "选股数据暂不可用";
      setDiscovery((current) => ({
        ...current,
        markets: { ...current.markets, [market]: "error" },
        errors: { ...current.errors, [market]: message },
      }));
    }).finally(deadline.dispose);
    return () => controller.abort();
  }, [market, loading, refresh, setDiscovery, setReviewTime]);
}

export default function PortfolioWorkbenchSummary({
  active,
  watchlist,
  digest,
  insights,
  usdCny,
  onOpenStock,
  onAddStock,
  onRetryNews,
}: {
  active: boolean;
  watchlist: WatchlistStock[];
  digest: PortfolioWorkbenchDigest;
  insights?: PortfolioInsightSummary;
  usdCny?: number;
  onOpenStock: (code: string) => void;
  onAddStock: (stock: WatchlistStock) => void;
  onRetryNews: (stock: WatchlistStock) => Promise<void>;
}) {
  const [discovery, setDiscovery] = useState<DiscoveryState>({ feeds: {}, markets: { CN: "loading", US: "loading" }, errors: {} });
  const [manualScan, setManualScan] = useState(false);
  const [showAllConflicts, setShowAllConflicts] = useState(false);
  const [includeObservedActions, setIncludeObservedActions] = useState(false);
  const [visibleActionCount, setVisibleActionCount] = useState(actionPageSize);
  const [holdingFilter, setHoldingFilter] = useState<HoldingFilter>("all");
  const [holdingSort, setHoldingSort] = useState<HoldingSort>("priority");
  const [holdingQuery, setHoldingQuery] = useState("");
  const [visibleHoldingCount, setVisibleHoldingCount] = useState(holdingPageSize);
  const [lastNews, setLastNews] = useState("");
  const [hidePriceNews, setHidePriceNews] = useState(false);
  const [selectedChapter, setMobileChapter] = useState<"priority" | "evidence" | "discovery">("priority");
  const positioned = digest.holdings.length > 0;
  const mobileChapter = !positioned && selectedChapter === "priority" ? "evidence" : selectedChapter;
  const workbenchId = useId();
  const [reviewTime, setReviewTime] = useState(() => new Date());
  const { CN, US } = discovery.feeds;
  const cnTargets = useMemo(() => CN && { ...CN, opportunities: discoveryReviewPool(CN, watchlist).slice(0, 3) }, [CN, watchlist]);
  const usTargets = useMemo(() => US && { ...US, opportunities: discoveryReviewPool(US, watchlist).slice(0, 3) }, [US, watchlist]);
  const cnIssue = CN && (discovery.markets.CN === "ready" ? candidateSnapshotIssue(CN, reviewTime) : "上版仅供回看");
  const usIssue = US && (discovery.markets.US === "ready" ? candidateSnapshotIssue(US, reviewTime) : "上版仅供回看");
  const cnChecks = useCandidateQuotes(cnTargets, null, Boolean(!active || cnIssue || !cnTargets?.opportunities.length));
  const usChecks = useCandidateQuotes(usTargets, null, Boolean(!active || usIssue || !usTargets?.opportunities.length));
  const { ideas, verified, invalid } = useMemo(() => reviewPortfolioDiscovery({
    CN: cnTargets && { ...cnTargets, opportunities: cnTargets.opportunities.map(stock => ({ ...stock, check: cnChecks?.[stock.symbol] })) },
    US: usTargets && { ...usTargets, opportunities: usTargets.opportunities.map(stock => ({ ...stock, check: usChecks?.[stock.symbol] })) },
  }, watchlist, 6, reviewTime), [cnTargets, cnChecks, usTargets, usChecks, watchlist, reviewTime]);

  useEffect(() => {
    const tick = () => { if (!document.hidden) setReviewTime(new Date()); };
    const next = Math.min(reviewTime.getTime() + 15_000,
      ...[cnTargets, usTargets].flatMap(feed => feed ? [
        Date.parse(feed.fetchedAt) + 300_000, Date.parse(feed.diagnostics.round?.freshUntil ?? ""),
        ...feed.opportunities.map(stock => Date.parse(stock.quoteEvidence?.capturedAt ?? "") + 300_000),
      ] : []).filter(time => time > reviewTime.getTime()),
      ...[cnChecks, usChecks].flatMap(checks => Object.values(checks ?? {}).map(check => check.validUntil ?? 0))
        .filter(time => time > reviewTime.getTime()),
    );
    const timer = window.setTimeout(tick, Math.max(0, next - Date.now()));
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [reviewTime, cnTargets, usTargets, cnChecks, usChecks]);

  useDiscoveryMarket("CN", active && discovery.markets.CN === "loading", manualScan, setDiscovery, setReviewTime);
  useDiscoveryMarket("US", active && discovery.markets.US === "loading", manualScan, setDiscovery, setReviewTime);

  const visibleConflicts = showAllConflicts ? digest.conflicts : digest.conflicts.slice(0, 3);
  const actionableActions = digest.actions.filter((item) => item.actionable);
  const actionPool = includeObservedActions ? digest.actions : actionableActions;
  const visibleActions = actionPool.slice(0, visibleActionCount);
  const holdingStats = useMemo(() => ({
    review: digest.holdings.filter((item) => item.action.actionable).length,
    profit: digest.holdings.filter((item) => (item.profitPct ?? 0) > 0).length,
    loss: digest.holdings.filter((item) => (item.profitPct ?? 0) < 0).length,
  }), [digest.holdings]);
  const filteredHoldings = useMemo(() => {
    const normalizedQuery = holdingQuery.trim().toLocaleLowerCase();
    const items = digest.holdings.filter((item) => {
      if (normalizedQuery && !`${item.stockName} ${item.code}`.toLocaleLowerCase().includes(normalizedQuery)) return false;
      if (holdingFilter === "review") return item.action.actionable;
      if (holdingFilter === "profit") return (item.profitPct ?? 0) > 0;
      if (holdingFilter === "loss") return (item.profitPct ?? 0) < 0;
      return true;
    });
    return items.sort((left, right) => {
      if (holdingSort === "weight") return (right.weightPct ?? -1) - (left.weightPct ?? -1) || right.action.priority - left.action.priority;
      if (holdingSort === "profitAsc") return (left.profitPct ?? Number.POSITIVE_INFINITY) - (right.profitPct ?? Number.POSITIVE_INFINITY);
      if (holdingSort === "profitDesc") return (right.profitPct ?? Number.NEGATIVE_INFINITY) - (left.profitPct ?? Number.NEGATIVE_INFINITY);
      return right.action.priority - left.action.priority || (left.profitPct ?? 0) - (right.profitPct ?? 0);
    });
  }, [digest.holdings, holdingFilter, holdingQuery, holdingSort]);
  const visibleHoldings = filteredHoldings.slice(0, visibleHoldingCount);
  const holdingHasControls = digest.holdings.length > 6 || !!holdingQuery || holdingFilter !== "all" || holdingSort !== "priority";
  const holdingMeta = [
    !holdingHasControls && digest.holdings.length > 0 && `需复核 ${holdingStats.review} 只`,
    visibleHoldings.some(position => position.portfolioWeightPct != null) &&
      (usdCny ? `全仓折算 USD/CNY ${usdCny}` : "折算汇率待核验"),
  ].filter(Boolean).join(" · ");
  const newsFailedStocks = watchlist.filter((stock) => digest.newsCoverage.failedKeys.includes(stockStorageKey(stock)));
  const discoveryHasError = markets.some((market) => discovery.markets[market] === "error");
  const discoveryLoading = markets.some((market) => discovery.markets[market] === "loading");
  const discoveryErrors = markets.flatMap((market) => discovery.errors[market] ? [`${marketName(market)}：${discovery.errors[market]}`] : []);
  const signalKpi = buildPortfolioSignalAvailability(digest.quoteCoverage, digest.technicalSignalCount, digest.evidenceSignalCount);
  const newsKpi = newsKpiValue(digest.newsCoverage, digest.attentionNews.length, digest.negativeNewsCount);
  const nonPrice = (item: PortfolioWorkbenchDigest["attentionNews"][number]) => item.attention !== "行情报道";
  const currentNews = hidePriceNews ? digest.attentionNews.filter(nonPrice) : digest.attentionNews;
  const priorNews = hidePriceNews ? digest.previousNews.filter(nonPrice) : digest.previousNews;
  const hasPriceNews = digest.attentionNews.some(item => !nonPrice(item)) || digest.previousNews.some(item => !nonPrice(item));
  const retryDiscovery = (failedOnly: boolean) => {
    const requested = failedOnly ? markets.filter((market) => discovery.markets[market] === "error") : markets;
    setDiscovery((current) => {
      const nextMarkets = { ...current.markets };
      const nextErrors = { ...current.errors };
      const feeds = { ...current.feeds };
      requested.forEach((market) => {
        nextMarkets[market] = "loading";
        delete nextErrors[market];
      });
      return { feeds, markets: nextMarkets, errors: nextErrors };
    });
    setManualScan(true);
  };
  const retryFailedNews = async () => {
    for (const stock of newsFailedStocks) {
      try { await onRetryNews(stock); } catch { /* each stock keeps its own visible failure state */ }
    }
  };
  const jumpTo = (panel: "positions" | "priority" | "signals" | "news") => {
    setMobileChapter(panel === "positions" || panel === "priority" ? "priority" : "evidence");
    requestAnimationFrame(() => {
      const target = document.getElementById(`${workbenchId}-panel-${panel}`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "start" });
    });
  };

  const renderNews = (item: PortfolioWorkbenchDigest["attentionNews"][number]) => (
    <a key={item.key} href={item.url} target="_blank" rel="noreferrer" className={styles.newsRow}
      data-last-read={item.key === lastNews} onClick={() => setLastNews(item.key)}>
      <span className={`${styles.newsTone} ${item.attention === "风险" ? styles.riskNews : item.attention === "利好" ? styles.positiveNews : ""}`}>{item.attention}</span>
      <span><b>{item.title}</b>{item.key === lastNews && <small>刚刚查看</small>}<small>
        {item.publishedAt ? `发布 · ${item.market === "US" ? "美东" : "北京"} ${item.publishedAt.slice(5, 16)}` : "发布时间待核验"}
        {" · "}{item.eventType} · {item.media} · 来源质量 {item.sourceQuality}</small>
        {item.eventSummary ? <small title={item.eventSummary}>{item.eventSummary}</small> : null}
      </span>
      <i aria-hidden="true">↗</i>
    </a>
  );

  return (
    <section className={styles.summary} aria-labelledby="workbench-summary-title">
      <header className={styles.header}>
        <h2 id="workbench-summary-title">组合研究复核</h2>
        <div className={styles.asOf}>
          <div className={styles.statusItems}>
            {insights && <strong>本次核验 {insights.validation.verified}/{insights.tracked}</strong>}
            {!!insights?.retained && <span className={styles.issue}>沿用 {insights.retained} 只旧报价，仅供参考</span>}
            <span>可估值 {digest.quoteCoverage.priced}/{digest.quoteCoverage.tracked}{insights?.retained ? "（含旧报价）" : ""}</span>
            <span>行情请求成功 {digest.quoteCoverage.ready + digest.quoteCoverage.partial}/{digest.quoteCoverage.tracked}</span>
            {digest.quoteCoverage.partial > 0 && <span>资料不完整 {digest.quoteCoverage.partial} 只</span>}
            {digest.quoteCoverage.loading > 0 && <span>加载中 {digest.quoteCoverage.loading} 只</span>}
            {digest.quoteCoverage.failed > 0 && <span className={styles.issue}>失败 {digest.quoteCoverage.failed} 只</span>}
            {digest.quoteCoverage.lagging > 0 && <span className={styles.issue}>落后同市场 {digest.quoteCoverage.lagging} 只</span>}
          </div>
          <details className={styles.guide}>
            <summary>报价与权重说明</summary>
            <p>共跟踪自选与持仓 {digest.quoteCoverage.tracked} 只。本次核验统计报价来源和日期、涨跌复算、高低区间三项一致的报价，排除沿用旧值和日 K 回退。收盘定稿另行核对。</p>
            <p>市值按原币列示。仓内权重按同币种市值计算，全部持仓可估值且汇率有效时才显示全仓权重。</p>
          </details>
        </div>
      </header>

      <div className={styles.kpis} data-watch-only={!positioned} aria-label="自选工作台关键数字">
        {positioned && <SummaryKpi label="需优先复核" value={`${digest.actionableCount} 只`} detail={digest.holdingConflictCount ? `${digest.holdingConflictCount} 只持仓存在模型分歧` : `${digest.observeCount} 只继续观察`} tone={digest.actionableCount ? "warning" : "neutral"}
          controls={`${workbenchId}-panel-priority`} onClick={() => jumpTo("priority")} />}
        {positioned && <SummaryKpi label="持仓股票" value={`${digest.totals.positioned} 只`} detail={currencyTotalsText(digest.totals.byCurrency)}
          controls={`${workbenchId}-panel-positions`} onClick={() => jumpTo("positions")} />}
        <SummaryKpi label="技术 B/S 触发" value={signalKpi.value} detail={signalKpi.detail} tone={signalKpi.tone}
          controls={`${workbenchId}-panel-signals`} onClick={() => jumpTo("signals")} />
        <SummaryKpi label="新闻关注" value={newsKpi.value} detail={newsKpi.detail} tone={digest.newsCoverage.failed ? "risk" : digest.newsCoverage.loading ? "warning" : "neutral"}
          controls={`${workbenchId}-panel-news`} onClick={() => jumpTo("news")} />
      </div>

      <nav className="platform-mobile-section-nav" aria-label="决策工作台信息分组">
        {positioned && <button type="button" aria-pressed={mobileChapter === "priority"} onClick={() => setMobileChapter("priority")}>优先复核</button>}
        <button type="button" aria-pressed={mobileChapter === "evidence"} onClick={() => setMobileChapter("evidence")}>信号与新闻</button>
        <button type="button" aria-pressed={mobileChapter === "discovery"} onClick={() => setMobileChapter("discovery")}>研究候选</button>
      </nav>

      {digest.conflicts.length ? (
            <div className={styles.conflictBanner} role="status">
              <strong>{digest.signalConflictCount} 项模型分歧</strong>
              <ul id={`${workbenchId}-conflicts`}>{visibleConflicts.map((item) =>
                <li key={item.key}><b>{item.stockName}</b> {item.summary}</li>
              )}</ul>
              {digest.conflicts.length > 3 ? <button type="button" aria-expanded={showAllConflicts} aria-controls={`${workbenchId}-conflicts`} onClick={() => setShowAllConflicts((value) => !value)}>{showAllConflicts ? "收起分歧" : `查看全部 ${digest.conflicts.length} 项`}</button> : null}
            </div>
      ) : null}
      {positioned && <div className={`${styles.primaryGrid} platform-mobile-visibility`} data-active={mobileChapter === "priority"}>
        <article className={`${styles.panel} ${styles.priorityPanel}`} id={`${workbenchId}-panel-priority`} tabIndex={-1} aria-label="持仓操作复核">
          <PanelHeader title="持仓操作复核" />
          <div className={`${styles.actionList} ${actionPool.length > actionPageSize ? styles.actionViewport : ""}`} id={`${workbenchId}-actions`}>
            {visibleActions.length ? visibleActions.map((item) => (
              <button key={item.key} className={styles.actionRow} type="button" onClick={() => onOpenStock(stockRouteKey({ code: item.code, market: item.market }))}>
                <ActionBadge action={item.action} />
                <span><b>{item.stockName}</b><small>{item.reason}</small>
                  {item.secondaryReasons.map(reason => <small key={reason}>· {reason}</small>)}
                </span>
                <span className={styles.actionMeta}><b>{item.referencePrice == null ? item.source : formatUnitPrice(item.referencePrice, item.currency)}</b><small>{item.referenceLabel}{item.source !== "明日模型" || item.confidence == null ? "" : ` · 模型置信分 ${item.confidence}/100`}{item.quoteDate ? ` · 行情 ${item.quoteDate.slice(5)}` : ""}</small></span>
              </button>
            )) : <EmptyCopy>暂无需优先复核的持仓。</EmptyCopy>}
          </div>
          {actionPool.length > actionPageSize || digest.observeCount ? (
            <div className={styles.listPager}>
              {actionPool.length > 0 && <span role="status">显示 {visibleActions.length}/{actionPool.length} 只{includeObservedActions ? "持仓" : "需复核持仓"}</span>}
              <div>
                {digest.observeCount ? (
                  <button
                    type="button"
                    aria-pressed={includeObservedActions}
                    onClick={() => {
                      setIncludeObservedActions((value) => !value);
                      setVisibleActionCount(actionPageSize);
                    }}
                  >
                    {includeObservedActions ? "隐藏继续观察" : `包含 ${digest.observeCount} 只继续观察`}
                  </button>
                ) : null}
                {visibleActionCount > actionPageSize ? <button type="button" onClick={() => setVisibleActionCount(actionPageSize)}>收起</button> : null}
                {visibleActions.length < actionPool.length ? (
                  <button type="button" onClick={() => setVisibleActionCount((count) => count + actionPageSize)}>
                    再显示 {Math.min(actionPageSize, actionPool.length - visibleActions.length)} 只
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <p className={styles.modelNotice}>止损、止盈和加减仓仅为模型候选，请核对交易计划、持有周期、仓位和风险预算。</p>
        </article>

        <article className={styles.panel} id={`${workbenchId}-panel-positions`} tabIndex={-1} aria-label="持仓分析">
          <PanelHeader title="持仓分析" meta={holdingMeta} />
          {holdingHasControls ? (
            <div className={styles.positionControls}>
              <div className={styles.positionQuickFilters} role="group" aria-label="持仓筛选">
                <button type="button" aria-pressed={holdingFilter === "all"} onClick={() => { setHoldingFilter("all"); setVisibleHoldingCount(holdingPageSize); }}>全部 {digest.holdings.length}</button>
                <button type="button" aria-pressed={holdingFilter === "review"} onClick={() => { setHoldingFilter("review"); setVisibleHoldingCount(holdingPageSize); }}>需复核 {holdingStats.review}</button>
                <button type="button" aria-pressed={holdingFilter === "profit"} onClick={() => { setHoldingFilter("profit"); setVisibleHoldingCount(holdingPageSize); }}>盈利 {holdingStats.profit}</button>
                <button type="button" aria-pressed={holdingFilter === "loss"} onClick={() => { setHoldingFilter("loss"); setVisibleHoldingCount(holdingPageSize); }}>亏损 {holdingStats.loss}</button>
              </div>
              <label className={styles.positionSearch}>
                <span>搜索</span>
                <input
                  aria-label="搜索持仓股票"
                  type="search"
                  value={holdingQuery}
                  placeholder="名称 / 代码"
                  onChange={(event) => {
                    setHoldingQuery(event.target.value);
                    setVisibleHoldingCount(holdingPageSize);
                  }}
                />
              </label>
              <label className={styles.positionSort}>
                <span>排序</span>
                <AppSelect
                  aria-label="持仓排序"
                  value={holdingSort}
                  onChange={(event) => {
                    setHoldingSort(event.target.value as HoldingSort);
                    setVisibleHoldingCount(holdingPageSize);
                  }}
                >
                  <SelectOption value="priority">风险优先</SelectOption>
                  <SelectOption value="weight">仓位从高到低</SelectOption>
                  <SelectOption value="profitAsc">收益从低到高</SelectOption>
                  <SelectOption value="profitDesc">收益从高到低</SelectOption>
                </AppSelect>
              </label>
            </div>
          ) : null}
          {holdingHasControls ? <div className={styles.positionColumns} aria-hidden="true"><span>股票</span><span>市值 / 权重</span><span>收益 / 涨跌</span><span>复核状态</span></div> : null}
          <div className={`${styles.positionList} ${holdingHasControls ? styles.positionViewport : ""}`} id={`${workbenchId}-holdings`}>
            {visibleHoldings.length ? visibleHoldings.map((position) => (
              <button key={position.key} className={styles.positionRow} type="button" onClick={() => onOpenStock(stockRouteKey({ code: position.code, market: position.market }))}>
                <span className={styles.stockIdentity}><b>{position.stockName}</b><small>{position.stockName !== position.code && `${position.code} · `}{position.currency}</small></span>
                <span>
                  <small>{position.currency === "USD" ? "美元" : "人民币"}仓内 {percent(position.weightPct)}</small>
                  <b>{money(position.marketValue, position.currency)}</b>
                  {position.portfolioWeightPct != null ? <small>全仓 {percent(position.portfolioWeightPct)}</small> : null}
                </span>
                <span className={styles.positionMoves}>
                  <small>持仓收益 <b className={toneClass(position.profitPct)}>{signedPercent(position.profitPct)}</b></small>
                  <small>当日涨跌 <b className={toneClass(position.dayChangePct)}>{signedPercent(position.dayChangePct)}</b></small>
                </span>
                <ActionBadge action={position.action.action} />
              </button>
            )) : <EmptyCopy>没有符合筛选条件的持仓。</EmptyCopy>}
          </div>
          {holdingHasControls ? (
            <div className={styles.listPager}>
              <span role="status">显示 {visibleHoldings.length}/{filteredHoldings.length} 只{holdingQuery.trim() || holdingFilter !== "all" ? "匹配持仓" : "持仓"}</span>
              <div>
                {visibleHoldingCount > holdingPageSize ? <button type="button" onClick={() => setVisibleHoldingCount(holdingPageSize)}>收起</button> : null}
                {visibleHoldings.length < filteredHoldings.length ? (
                  <button type="button" onClick={() => setVisibleHoldingCount((count) => count + holdingPageSize)}>
                    再显示 {Math.min(holdingPageSize, filteredHoldings.length - visibleHoldings.length)} 只
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </article>
      </div>}

      <div className={`${styles.secondaryGrid} platform-mobile-visibility`} data-active={mobileChapter === "evidence"}>
        <article className={styles.panel} id={`${workbenchId}-panel-signals`} tabIndex={-1} aria-label="B/S 触发与证据倾向">
          <PanelHeader title="B/S 触发与证据倾向" />
          {signalKpi.state === "error" && digest.bsSignals.length > 0 && (
            <div role="status" className={styles.coverageBanner}>当前行情未取得，下列记录仅供回看，无法判断最新 B/S 触发情况。</div>
          )}
          {digest.bsSignals.length ? (
            <ReviewGroups items={digest.bsSignals} label="信号" pageSize={6}>
              {(signal) => (
              <button key={signal.key} className={styles.signalRow} type="button" onClick={() => onOpenStock(stockRouteKey({ code: signal.code, market: signal.market }))}>
                <i className={signal.kind === "technical" ? signal.side === "B" ? styles.buySignal : styles.sellSignal : signal.side === "B" ? styles.positiveEvidence : styles.riskEvidence}>{signal.kind === "technical" ? signal.side : signal.side === "B" ? "偏强" : "偏弱"}</i>
                <span><b>{signal.headline}</b><small>{signal.detail}</small></span>
                <span><b>{signal.kind === "technical" ? formatUnitPrice(signal.price, signal.market === "US" ? "USD" : "CNY") : signal.score}</b><small>{signal.kind === "technical" ? `日 K 收盘价 · ${signal.occurredAt || "时点待核验"}` : signal.coverage == null ? "覆盖待核验" : `覆盖 ${signal.coverage}%`}{signal.hasHolding ? " · 持仓" : " · 自选"}</small></span>
              </button>
              )}
            </ReviewGroups>
          ) : <EmptyCopy>{signalKpi.emptyText}</EmptyCopy>}
        </article>

        <article className={`${styles.panel} ${styles.newsPanel}`} id={`${workbenchId}-panel-news`} tabIndex={-1} aria-label="自选与持仓新闻">
          <PanelHeader title="自选与持仓新闻" meta={`本次覆盖 ${digest.newsCoverage.ready}/${digest.newsCoverage.tracked || 0} 只 · 近 14 日重点事件`} />
          {digest.newsCoverage.loading || digest.newsCoverage.failed ? (
            <div className={`${styles.coverageBanner} ${digest.newsCoverage.failed ? styles.coverageError : ""}`} role="status">
              <span>{digest.newsCoverage.loading ? `${digest.newsCoverage.loading} 只新闻仍在加载` : ""}{digest.newsCoverage.loading && digest.newsCoverage.failed ? " · " : ""}{digest.newsCoverage.failed ? `${digest.newsCoverage.failed} 只本次扫描失败，不能视为无风险` : ""}</span>
              {newsFailedStocks.length ? <button type="button" onClick={() => void retryFailedNews()}>依次重试新闻扫描</button> : null}
            </div>
          ) : null}
          {hasPriceNews && <label className={styles.priceNewsFilter}>
            <input type="checkbox" checked={hidePriceNews} onChange={event => setHidePriceNews(event.target.checked)} />
            隐藏行情报道
          </label>}
          {currentNews.length ? (
            <ReviewGroups items={currentNews} label="新闻" pageSize={4}>{renderNews}</ReviewGroups>
          ) : digest.attentionNews.length ? <EmptyCopy>本次仅有行情报道，已按筛选条件隐藏。</EmptyCopy>
          : digest.newsCoverage.ready || !digest.previousScans.length ? <EmptyCopy>{newsEmptyText(digest.newsCoverage)}</EmptyCopy> : null}
          {!!digest.previousScans.length && <section className={styles.previousNews} aria-label="上次成功扫描">
            <h4>上次成功扫描 · 仅供回看</h4>
            <ul aria-label="上次新闻采集时间" tabIndex={0}>
              {digest.previousScans.map(scan => <li key={scan.key}>{scan.name} · 上次 {scan.count} 条 · {scan.market === "US" ? "美东" : "北京"}{" "}
                {scan.fetchedAt ? `采集 ${scan.fetchedAt}` : `采集时间未知 · 本页接收 ${marketStamp(scan.market, scan.receivedAt)}`}
              </li>)}
            </ul>
            {priorNews.length ? <ReviewGroups items={priorNews} label="历史新闻" pageSize={4}>{renderNews}</ReviewGroups>
              : digest.previousNews.length ? <EmptyCopy>上次扫描的行情报道已隐藏。</EmptyCopy> : null}
          </section>}
        </article>
      </div>

      {!positioned && <details className={styles.holdingHelp}>
        <summary>记录持仓后可查看持仓分析与操作复核</summary>
        <p>在自选列表编辑持有股数和成本，或在持仓页导入清单。<a href="#watchlist">前往自选</a> · <a href="#portfolio-overview">前往持仓</a></p>
      </details>}
      <article className={`${styles.panel} ${styles.discoveryPanel} platform-mobile-visibility`} data-active={mobileChapter === "discovery"}>
        <PanelHeader title="新票研究候选" meta="评分快照最多 5 分钟 · 独立核验最多 2 分钟" />
        <div className={styles.discoveryStatus} role="status">
          <div>
            <div className={styles.statusItems}>
              <span>A 股 · {cnIssue || marketLoadText(discovery.markets.CN)}</span>
              <span>美股 · {usIssue || marketLoadText(discovery.markets.US)}</span>
            </div>
            {markets.map(market => {
              const feed = discovery.feeds[market];
              if (!feed) return null;
              const monitor = feed.diagnostics.monitor;
              const targets = market === "CN" ? cnTargets : usTargets;
              const issue = market === "CN" ? cnIssue : usIssue;
              return <small key={market}>{marketName(market)} · {market === "US" ? "美东" : "北京"}{" "}
                {monitor ? `后台${monitor.finished ? "完成榜单" : "评分中"} · ${feed.diagnostics.analyzedCount} 只已评分 · ${marketStamp(market, monitor.startedAt)} 起 · 报价有效至 ${marketStamp(market, monitor.freshUntil)}` : `快照采集 ${marketStamp(market, feed.fetchedAt)}`}
                {market === "CN" && ` · 剔除封板股 ${feed.opportunities.filter(stock => stock.limitStatus?.state === "sealed").length} 只`}
                {targets && !issue && ` · 预筛 ${targets.opportunities.length} 只 · 行情核验通过 ${verified[market]} 只 · 计划有效 ${ideas.filter(idea => idea.market === market).length} 只`}
              </small>;
            })}
            {discoveryErrors.length ? <small>{discoveryErrors.join("；")}</small> : null}
          </div>
          {!discoveryLoading && discoveryHasError && <button type="button" onClick={() => retryDiscovery(true)}>重试失败市场</button>}
          {!discoveryLoading && (CN || US) && <button type="button" onClick={() => retryDiscovery(false)}>读取最新榜单</button>}
        </div>
        {invalid.map(item => <div key={`${item.market}:${item.symbol}`} className={styles.discoveryStatus}>
          <div>
            <strong>{item.name} · {item.symbol} · 计划失效，已移出当前候选</strong>
            <small>评分价 {formatUnitPrice(item.price, item.currency)} · {item.check?.firstStop?.date ?? item.check?.date} {item.check?.firstStop?.time ?? item.check?.time} 核验价 {formatUnitPrice(item.check?.firstStop?.price ?? item.check?.price, item.currency)} 已触及失效位 {formatUnitPrice(item.plan.stopPrice, item.currency)}</small>
          </div>
          <button type="button" onClick={() => onOpenStock(stockRouteKey({ code: item.symbol, market: item.market }))}>查看行情</button>
        </div>)}
        {ideas.length ? (
          <div className={styles.ideaGrid}>
            {ideas.map((idea) => (
              <div key={`${idea.market}:${idea.symbol}`} className={styles.ideaCard}>
                <header><span>{idea.market === "US" ? "美股 · 美东时间" : "A 股 · 北京时间"} · {idea.sector}</span><b>{idea.recommendation === "强烈关注" ? "A级候选" : "B级候选"}</b></header>
                <button type="button" onClick={() => onOpenStock(stockRouteKey({ code: idea.symbol, market: idea.market }))}><strong>{idea.name}</strong><small>{idea.symbol} · {idea.signal}</small></button>
                <p>评分价 {formatUnitPrice(idea.price, idea.currency)} · {idea.quoteEvidence?.tradeDate} {idea.quoteEvidence?.time || (idea.market === "US" ? "日 K" : "时点待核验")} · 采集 {marketStamp(idea.market, idea.quoteEvidence?.capturedAt)}<br />
                  核验价 {formatUnitPrice(idea.check?.price, idea.currency)} · {idea.check?.date} {idea.check?.time} · {idea.check?.source}
                </p>
                <div><span><small>评分 /100</small><b>{idea.score}</b></span><span><small>风险 /100 ↑</small><b>{idea.risk}</b></span><span><small>风险收益比</small><b>{idea.plan.rewardRisk.toFixed(1)}x</b></span><span><small>成交额</small><b>{idea.amount}</b></span></div>
                <p>模型研究候选，非买入建议。观察 {formatUnitPrice(idea.plan.watchLow, idea.currency)}–{formatUnitPrice(idea.plan.watchHigh, idea.currency)}；失效/止损参考 {formatUnitPrice(idea.plan.stopPrice, idea.currency)}。</p>
                <footer><span>模型 {idea.audit.modelVersion} · 完整度 {idea.audit.completeness}%</span><button type="button" onClick={() => onAddStock({ code: idea.symbol, name: idea.name, market: idea.market, currency: idea.currency, addedAt: new Date().toISOString() })}>＋ 加入自选</button></footer>
              </div>
            ))}
          </div>
        ) : discoveryLoading ? <div className={styles.discoveryLoading}>正在读取候选…</div>
          : discoveryHasError ? <EmptyCopy>部分榜单未取得。</EmptyCopy>
          : cnIssue && usIssue ? <EmptyCopy>当前两市均无可分级的实时快照，可继续查看收盘研究。</EmptyCopy>
          : <EmptyCopy>本批暂无通过报价、交易状态和模型门槛的候选。可在智能选股中查看未核验样本。</EmptyCopy>}
        {US && <div className={styles.discoveryFooter}>
          <div>
            <strong>美股收盘研究 · 评分截至 {US.tradeDate || "日期待核验"}</strong>
            <div>日 K 仅作评分参考。常规盘独立核验通过后才参与当前分级。</div>
            {usTargets?.opportunities.map(item => <div key={item.symbol}>
              {item.symbol} · {formatUnitPrice(item.price, item.currency)} · 评分 {item.score}
              {!usIssue && usChecks?.[item.symbol]?.reason ? ` · ${usChecks[item.symbol].reason}` : ""}
            </div>)}
          </div>
          <Link href="/screener?market=US">查看美股收盘研究 →</Link>
        </div>}
        <div className={styles.discoveryFooter}>
          <details>
            <summary>候选范围与使用限制</summary>
            <p>排除自选、ST、封板和停牌股。各市场预筛前三独立核验。A 股检查报价、卖盘和分时，美股核对两源同分钟同累计股数报价及前收。</p>
            <p>候选未考虑个人现金、行业敞口和风险预算，不提供建议仓位。</p>
          </details>
          <Link href="/screener">打开智能选股 <b aria-hidden="true">→</b></Link>
        </div>
      </article>
    </section>
  );
}

function SummaryKpi({ label, value, detail, tone = "neutral", controls, onClick }: {
  label: string; value: string; detail: string; tone?: "neutral" | "warning" | "risk"; controls: string; onClick: () => void;
}) {
  return <button type="button" aria-controls={controls} onClick={onClick} className={tone === "neutral" ? "" : tone === "risk" ? styles.riskKpi : styles.warningKpi}>
    <span>{label}<svg viewBox="0 0 20 20" aria-hidden="true" width="16" height="16" strokeWidth="1.75" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3v14m-6-6 6 6 6-6" /></svg></span>
    <strong>{value}</strong>
    <small>{detail}</small>
  </button>;
}

function PanelHeader({ title, meta }: { title: string; meta?: string }) {
  return <header className={styles.panelHeader}><h3>{title}</h3>{meta && <span>{meta}</span>}</header>;
}

function EmptyCopy({ children }: { children: React.ReactNode }) {
  return <p className={styles.empty}>{children}</p>;
}

function ReviewGroups<T extends { code: string; market: StockMarket; stockName: string }>({ items, label, pageSize, children }: {
  items: T[]; label: "信号" | "新闻" | "历史新闻"; pageSize: number; children: (item: T) => ReactNode;
}) {
  const id = useId();
  const [requestedPage, setPage] = useState(0);
  const [limits, setLimits] = useState<Record<string, number>>({});
  // The digest already ranks the evidence. Group by first appearance without
  // re-sorting it or mixing securities from different markets.
  const groups = useMemo(() => {
    const ordered = new Map<string, T[]>();
    for (const item of items) {
      const key = stockStorageKey(item);
      const existing = ordered.get(key);
      if (existing) existing.push(item);
      else ordered.set(key, [item]);
    }
    return [...ordered];
  }, [items]);
  const pages = Math.ceil(groups.length / pageSize);
  const page = Math.min(requestedPage, pages - 1);
  const start = page * pageSize;
  const visible = groups.slice(start, start + pageSize);
  return <>
    <div className={styles.groupPager} role="group" aria-label={`${label}分页`}>
      <span role="status">共 {items.length} 条 · {groups.length} 只证券{pages > 1 ? ` · 第 ${page + 1}/${pages} 页` : ""}</span>
      {pages > 1 && <>
        <button type="button" aria-label={`${label}上一页`} disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
        <button type="button" aria-label={`${label}下一页`} disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button>
      </>}
    </div>
    <div key={page} className={styles.groupList} role="region" aria-label={`按证券分组的${label}`} tabIndex={0}>
      {visible.map(([key, rows], index) => {
        const controls = `${id}-group-${start + index}`;
        const count = Math.min(limits[key] ?? 1, rows.length);
        const more = Math.min(3, rows.length - count);
        const name = `${rows[0].stockName} · ${key}`;
        return <section key={key} aria-label={name}>
          <button className={styles.groupTitle} type="button" aria-expanded={count > 0} aria-controls={controls}
            onClick={() => setLimits(current => ({ ...current, [key]: count ? 0 : 1 }))}>
            <b>{name}</b><span>{rows.length} 条</span><span>{count ? "收起" : "展开"}</span>
          </button>
          <div id={controls} hidden={!count}>
            {rows.slice(0, count).map(children)}
            {count > 0 && more > 0 && <button className={styles.listToggle} type="button"
              onClick={() => setLimits(current => ({ ...current, [key]: count + more }))}>
              再显示 {more} 条{label} · 已显示 {count}/{rows.length}
            </button>}
          </div>
        </section>;
      })}
    </div>
  </>;
}

function ActionBadge({ action }: { action: PortfolioWorkbenchActionName }) {
  const actionStyle = action === "集中度复核" || action === "模型信心不足" || action === "数据待核验" ? styles.dataReview
    : action === "止损候选" ? styles.stopLoss
      : action === "止盈候选" ? styles.takeProfit
        : action === "减仓候选" || action === "风险证据复核" ? styles.reduce
          : action === "加仓条件复核" ? styles.add
            : styles.hold;
  return <span className={`${styles.actionBadge} ${actionStyle}`}>{action}</span>;
}

function currencyTotalsText(byCurrency: PortfolioWorkbenchDigest["totals"]["byCurrency"]): string {
  const values = (["CNY", "USD"] as const).flatMap((currency) => {
    const { priced, missing, marketValue } = byCurrency[currency];
    if (!priced && !missing.length) return [];
    return [`${currency} ${missing.length ? `已估值 ${priced}/${priced + missing.length} · ` : ""}${priced ? money(marketValue, currency) : "待报价"}`];
  });
  return values.length ? values.join(" · ") : "待记录股数和成本价";
}

function newsKpiValue(
  coverage: PortfolioWorkbenchDigest["newsCoverage"],
  attentionCount: number,
  negativeCount: number,
): { value: string; detail: string } {
  if (!coverage.tracked) return { value: "待建立", detail: "添加自选后开始新闻扫描" };
  if (coverage.failed === coverage.tracked) return { value: "不可用", detail: `${coverage.failed} 只新闻扫描失败` };
  if (coverage.loading && !coverage.ready) return { value: "加载中", detail: `${coverage.loading} 只等待新闻结果` };
  if (coverage.failed || coverage.loading) return { value: "部分可用", detail: `${coverage.ready}/${coverage.tracked} 只完成 · ${coverage.failed} 只失败` };
  return attentionCount
    ? { value: `${attentionCount} 条重点`, detail: `${negativeCount} 条负面 · ${coverage.totalItems} 条已扫描` }
    : { value: "0 条重点", detail: coverage.totalItems ? `${coverage.totalItems} 条已扫描，近 14 日无重点` : "扫描完成，未发现可用新闻" };
}

function newsEmptyText(coverage: PortfolioWorkbenchDigest["newsCoverage"]): string {
  if (!coverage.tracked) return "添加自选股后会按股票汇总相关新闻。";
  if (coverage.failed) return "新闻覆盖不完整；请先重试失败股票，当前不能得出“无新闻风险”结论。";
  if (coverage.loading) return "新闻仍在加载，暂不形成风险结论。";
  return "扫描已完成，近 14 日未发现进入重点列表的新闻。";
}

function marketLoadText(status: MarketLoadState): string {
  if (status === "ready") return "已就绪";
  if (status === "error") return "失败";
  if (status === "loading") return "读取中";
  return "待读取";
}

function marketName(market: StockMarket): string {
  return market === "US" ? "美股" : "A股";
}

function money(value: number | null, currency: "CNY" | "USD"): string {
  return value == null ? "—" : formatCurrency(value, currency);
}

function percent(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "—" : `${value.toFixed(1)}%`;
}

function signedPercent(value: number | null): string {
  if (value != null && Math.abs(value) < .05) return holdingReturnPercent(value);
  return value == null || !Number.isFinite(value) ? "—" : `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
}

function toneClass(value: number | null): string {
  return value == null || value === 0 ? styles.neutral : value > 0 ? styles.positive : styles.negative;
}
