"use client";

import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { compactNumber, formatNumber, type Candle, type IntentAnalysis } from "../../lib/market";
import { calculateHoldingMetrics, type StockHolding, type StockHoldings } from "../../lib/holdings";
import { dayTradeContribution, positionDayEvidence } from "../../lib/holdingTrades";
import { currencyOf, marketOf, stockStorageKey, type StockCurrency } from "../../lib/security";
import type { PortfolioHoldingAnalysis } from "../../lib/portfolioWorkbench";
import type { WatchlistStock } from "../../lib/watchlist";
import type { NextDayPredictionReport } from "../../lib/nextDayPrediction";
import type { StockScoreReport } from "../../lib/stockScore";
import { buildPortfolioPredictionConclusion } from "../../lib/portfolioPrediction";
import { formatCapitalAmount } from "../../lib/portfolioPresentation";
import type { PortfolioQuote, QuoteStatus } from "./types";
import { attributeDay, describeQuote, exchangeClock, sessionHoldingProfit } from "../../lib/quoteEvidence";
import { currentExtendedQuote } from "../../lib/usMinuteSession";
import { describePortfolioFeeds, portfolioFeedAvailability, type PortfolioRetryTarget } from "./portfolioFeedStatus";
import type { HoldingRowEvidence } from "./holdingRowEvidence";
import HoldingDailyLevels from "./HoldingDailyLevels";
import PriceReviewNote from "../../components/PriceReviewNote";
import HoldingTurnoverComparison from "./HoldingTurnoverComparison";
import HoldingTurnoverMetric from "./HoldingTurnoverMetric";
import { formatCurrency, formatHoldingCost, formatUnitPrice, holdingReturnPercent, signedCurrency, signedPercent, probabilityPercent, formatShares, currencyName } from "./formatting";
import styles from "./PortfolioStockList.module.css";

type PortfolioStockListProps = {
  view: "watchlist" | "holdings";
  receiptFor?: (stock: WatchlistStock) => string;
  stocks: WatchlistStock[];
  quotes: Record<string, PortfolioQuote>;
  feedQuotes?: Record<string, PortfolioQuote>;
  holdings: StockHoldings;
  emptyQuote: PortfolioQuote;
  referenceDates?: { CN: string; US: string };
  evidenceByKey?: Record<string, HoldingRowEvidence>;
  reviews?: Map<string, PortfolioHoldingAnalysis>;
  expandedHoldings?: Record<string, boolean>;
  onToggleHolding?: (key: string, open: boolean) => void;
  onOpen: (stock: WatchlistStock) => void;
  onOpenPrediction: (stock: WatchlistStock) => void;
  onEdit: (stock: WatchlistStock) => void;
  onRemove: (stock: WatchlistStock) => void;
  onRetry: (stock: WatchlistStock, target: PortfolioRetryTarget) => void;
};

export default function PortfolioStockList({ view, stocks, quotes, feedQuotes = quotes, holdings, emptyQuote, referenceDates, evidenceByKey, reviews, receiptFor,
  expandedHoldings, onToggleHolding, onOpen, onOpenPrediction, onEdit, onRemove, onRetry }: PortfolioStockListProps) {
  return <div className={styles.stockList} data-view={view}>
    <div className={styles.columnHeader} aria-hidden="true">
      <span>股票</span><span>最新价 / 涨跌</span>
      {view === "watchlist" ? <><span>明日预测结论</span><span>近 60 日趋势</span><span>资金净流（本币）</span></> : <><span>持仓 / 市值</span><span>累计浮动盈亏</span><span>交易日浮动盈亏</span></>}
      <span>操作</span>
    </div>
    {stocks.map((stock) => <PortfolioRow
      key={stockStorageKey(stock)}
      stock={stock}
      receipt={view === "watchlist" ? receiptFor?.(stock) : undefined}
      quote={quotes[stockStorageKey(stock)] ?? emptyQuote}
      feedQuote={feedQuotes[stockStorageKey(stock)] ?? emptyQuote}
      holding={holdings[stockStorageKey(stock)] ?? null}
      newestDate={referenceDates?.[marketOf(stock)]}
      review={reviews?.get(stockStorageKey(stock))}
      holdingEvidence={evidenceByKey?.[stockStorageKey(stock)]}
      expanded={view === "holdings" && expandedHoldings ? !!expandedHoldings[stockStorageKey(stock)] : undefined}
      onToggle={view === "holdings" && onToggleHolding ? (open: boolean) => onToggleHolding(stockStorageKey(stock), open) : undefined}
      view={view}
      onOpen={() => onOpen(stock)}
      onOpenPrediction={() => onOpenPrediction(stock)}
      onEdit={() => onEdit(stock)}
      onRemove={view === "watchlist" ? () => onRemove(stock) : undefined}
      onRetry={target => onRetry(stock, target)}
    />)}
  </div>;
}

function PortfolioRow({ stock, quote, feedQuote, holding, review, newestDate, view, holdingEvidence, expanded, onToggle, receipt,
  onOpen, onOpenPrediction, onEdit, onRemove, onRetry }: {
  stock: WatchlistStock; quote: PortfolioQuote; feedQuote: PortfolioQuote;
  receipt?: string;
  holding: StockHolding | null; newestDate?: string; view: "watchlist" | "holdings";
  review?: PortfolioHoldingAnalysis;
  holdingEvidence?: HoldingRowEvidence; expanded?: boolean; onToggle?: (open: boolean) => void;
  onOpen: () => void; onOpenPrediction: () => void; onEdit: () => void; onRemove?: () => void; onRetry: (target: PortfolioRetryTarget) => void;
}) {
  const currency = currencyOf(stock);
  const metrics = holding && quote.price != null && quote.price > 0 ? calculateHoldingMetrics(holding.shares, holding.cost, quote.price) : null;
  const unexplained = holding && quote.date && positionDayEvidence(holding, quote.date).issue;
  const dayQuote = quote.returnQuote ?? quote;
  const dayProfit = holding && !unexplained ? sessionHoldingProfit(holding, dayQuote) : null;
  const trades = holding?.trades && dayProfit != null && dayQuote.price != null && dayQuote.previousClose != null
    ? attributeDay(holding, dayQuote.date, dayQuote.price, dayQuote.previousClose, dayQuote.priceReview?.result?.change ?? dayQuote.price - dayQuote.previousClose) : null;
  const changed = holding?.updatedAt && quote.date && exchangeClock(marketOf(stock), new Date(holding.updatedAt)).date >= quote.date;
  // The reviewed price can be unavailable for valuation while the source quote is valid.
  const evidence = describeQuote(feedQuote, marketOf(stock), newestDate);
  const feeds = holdingEvidence && quote === feedQuote ? holdingEvidence.feeds : describePortfolioFeeds(feedQuote, marketOf(stock));
  const feedRows = [["报价", feeds.quote], ["分钟 K", feeds.minute], ["日 K", feeds.daily]] as const;
  const { retryDaily, retryRealtime } = portfolioFeedAvailability(feedQuote, feeds);
  const priceStamp = [feeds.quote.dataTime, feeds.quote.source].filter(Boolean).join(" · ");
  const extended = currency === "USD" ? currentExtendedQuote(feedQuote, !!feedQuote.quoteRefreshFailed) : null;
  const check = feedQuote.crossCheck;
  const blocked = quote.priceReview?.valuationBlocked;
  const valuationStatus = check?.status === "conflict" ? "报价冲突" : blocked ? (feeds.quote.state === "unavailable" ? "收盘价待核验" : "股数待核验") : "待报价";
  const sameDayFloat = quote.candles.findLast((bar) => bar.date === quote.date)?.listedAShares;
  const quoteTurnover = marketOf(stock) === "US" ? quote.turnoverPct
    : sameDayFloat && sameDayFloat > 0 && quote.volume != null && quote.volume > 0 ? quote.volume / sameDayFloat * 100 : null;
  const latest = holdingEvidence?.latest;
  const reversal = holdingEvidence?.reversal;
  const tone = toneClass(quote.changePct);
  const dataIssue = quote.status === "error" || quote.partial || evidence.kind === "stale" || evidence.kind === "missing";
  const reason = review?.action.actionable ? review.action.action === "集中度复核" ? "集中度高" : review.action.action
    : dataIssue ? "数据待核验" : quote.prediction && quote.prediction.signal.decisionConfidence < 65 ? "模型信心不足" : "";
  const predictionCell = (
    <WatchlistScoreBadge
        priority={reason}
        evidence={review?.action.actionable
          ? [review.action.reason, ...review.action.secondaryReasons,
            review.portfolioWeightPct == null ? "" : `折算后全仓权重 ${formatNumber(review.portfolioWeightPct, 1)}%`].filter(Boolean).join(" ")
          : dataIssue ? [feeds.quote.label, feeds.daily.label, quote.error].join(" · ") : "模型信心分低于 65/100，先核对预测样本。"}
        prediction={quote.prediction}
        predictionStatus={quote.predictionStatus}
        scoreReport={quote.score}
        stockName={stock.name}
        hasHolding={Boolean(holding)}
        onOpen={onOpenPrediction}
      />
  );
  const capitalCell = (
    <CapitalFlowCell intent={quote.intent} loading={quote.status === "loading"} currency={currency} />
  );
  const holdingCell = (
    <div className={styles.holdingCell}>
        <span className={styles.cellLabel}>持仓 / 市值</span>
        {holding ? <><strong title={`${holding.shares} 股`}>{formatShares(holding.shares)}</strong><span>市值 {metrics ? formatCurrency(metrics.marketValue, currency) : "—"}</span><small title={`${holding.cost} ${currency}`}>成本 {formatHoldingCost(holding.cost, currency)}</small></> : <><strong>未设置</strong><span>记录后显示盈亏</span></>}
      </div>
  );
  const profitCell = (
    <div className={styles.profitCell}>
        <span className={styles.cellLabel}>累计浮动盈亏{quote.priceReview?.action && "（不含派现）"}</span>
        <strong className={toneClass(metrics?.profit)}>{metrics ? signedCurrency(metrics.profit, currency) : "—"}</strong>
        <span className={toneClass(metrics?.profitPct)} title={metrics ? holdingReturnPercent(metrics.profitPct, true) : undefined}>{metrics ? holdingReturnPercent(metrics.profitPct) : holding ? valuationStatus : "暂无持仓"}</span>
      </div>
  );
  const chartCell = (
    <div className={styles.klineCell}>
        {quote.status === "loading" && !quote.candles.length ? <div className={styles.chartSkeleton} /> : <MiniKline candles={quote.candles.slice(-60)} />}
      </div>
  );
  return <article className={styles.stockRow} data-view={view} data-portfolio-key={stockStorageKey(stock)}
    aria-label={`${stock.name} ${stock.code}`}>
    <div className={styles.primaryRow}>
      <button className={styles.stockIdentity} type="button" aria-label={`打开 ${stock.name} ${stock.code} 的股票分析`} aria-describedby={receipt ? `watch-receipt-${stockStorageKey(stock)}` : undefined} onClick={onOpen}>
        <span className={styles.stockAvatar}>{stock.name.slice(0, 1)}</span>
        <span className={styles.stockIdentityText}><strong title={stock.name}>{stock.name}</strong><small>{stock.code} · {marketOf(stock) === "US" ? "美股" : "A股"}</small>
          {receipt && <small id={`watch-receipt-${stockStorageKey(stock)}`} className={styles.receipt} data-pending={receipt.includes("待同步")}>{receipt}</small>}
          <em className={styles.quoteStatus} data-kind={evidence.kind}>{feeds.quote.label}</em></span>
      </button>
      <div className={styles.priceCell}>
        <strong>{formatUnitPrice(feedQuote.price, currency)}</strong>
        <span className={tone}>{quote.valuationProof ? "独立收盘估值" : blocked ? "原始价，仅供核对" : quote.priceReview?.result ? `理论总回报 ${signedPercent(quote.priceReview.result.totalPct)}`
          : quote.change == null || quote.changePct == null ? "—" : `${quote.change >= 0 ? "+" : ""}${formatNumber(quote.change, currency === "USD" ? 4 : 3)}  ${signedPercent(quote.changePct)}`}</span>
        {feeds.quote.dataTime ? <small className={styles.quoteEvidence} title={priceStamp} aria-label={priceStamp}>
          {extended && (feedQuote.quoteKind === "daily-close" || feedQuote.quoteKind === "daily-bar" ? "日 K " : "常规盘 ")}{feeds.quote.dataTime}
        </small> : null}
        {extended && <small className={styles.quoteEvidence} title={extended.note}>
          {extended.session} {extended.price == null ? "暂无报价" : <>
            {formatUnitPrice(extended.price, currency)}{extended.stale && (extended.tradedAt ? " · 旧价" : " · 仅报价")}
            <br />{extended.tradedAt ? "成交" : "报价"} {extended.stamp}
          </>}
        </small>}
        {quote.error ? <small title={quote.error}>{quote.error}</small> : null}
        {(retryRealtime || retryDaily) && <div className={styles.retryGroup}>
          {retryRealtime && <button className={styles.retryLink} type="button" onClick={() => onRetry("realtime")}
            aria-label={`为 ${stock.code} 重试报价和分钟 K`}>重试报价与分钟</button>}
          {retryDaily && <button className={styles.retryLink} type="button" onClick={() => onRetry("daily")}
            aria-label={`为 ${stock.code} 重试日 K`}>重试日 K</button>}
        </div>}
      </div>
      {view === "watchlist" ? <>{predictionCell}{chartCell}{capitalCell}</> : <>{holdingCell}{profitCell}
        <div className={styles.dayProfitCell}>
          <span className={styles.cellLabel}>交易日浮动盈亏</span>
          <strong className={toneClass(dayProfit)}>{dayProfit == null ? "—" : `${dayQuote.profitPending ? "暂估 " : ""}${signedCurrency(dayProfit, currency)}`}</strong>
          <small>{quote.date || "交易日待核验"}{dayProfit != null && (quote.returnQuote
            ? quote.returnQuote.proof.kind === "regular-close" ? " · 独立收盘核验" : " · 独立前收核验"
            : quote.verifiedCloseDate ? " · 收盘已核验" : "")}</small>
          {dayProfit == null && unexplained && <small className={styles.provisional}>{unexplained}</small>}
          {dayProfit != null && dayQuote.profitPending && <small className={styles.provisional}>{dayQuote.profitPending}，未计入正式收益覆盖</small>}
          {trades && (trades.bought || trades.sold) ? <details>
            <summary>{trades.overnight ? "隔夜持仓及当日成交" : "当日新建仓"} · 税费前</summary>
            <small>隔夜 {trades.overnight} 股，买入 {trades.bought} 股 / {trades.purchases.toFixed(2)}，卖出 {trades.sold} 股 / {trades.proceeds.toFixed(2)} {currency}。</small>
            {dayQuote.price != null && <small>当日成交贡献 {signedCurrency(dayTradeContribution(trades, dayQuote.price), currency)}</small>}
            {trades.sold > 0 && <small>卖出相对平均成本已实现 {signedCurrency(trades.realized, currency)}，当日合计仅计当日变化。</small>}
          </details> : holding && dayProfit != null ? <details>
            <summary>{changed ? "假设上一交易日已持有当前股数" : "查看估算明细"}</summary>
            <small>{holding.shares} 股 ×（现价 {quote.price}{quote.priceReview?.action && ` + 派现 ${quote.priceReview.action.cash}`} − 前收 {quote.previousClose}）{currency}。</small>
            <small>{changed ? "持仓在报价当日或之后变更，无法还原前一日股数。变更日暂不计入收益日历。" : "按当前持股数量估算，收益日历另核对持仓变化和报价完整度。"}</small>
          </details> : null}
        </div>
      </>}
      <div className={styles.rowActions} role="group" aria-label={`${stock.name} ${stock.code} 操作`}>
        <button className={styles.editPosition} type="button" onClick={onEdit} aria-label={`${holding ? "编辑持仓" : "记持仓"} · ${stock.name} ${stock.code}`}>
          {holding ? "编辑持仓" : "记持仓"}
        </button>
        {onRemove ? <button type="button" aria-label={`移除 ${stock.name}`} title="移除自选" onClick={(event) => {
          const row = event.currentTarget.closest("article");
          const list = row?.closest("section");
          const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
          onRemove();
          // Only restore focus after the row was removed. Repeated Enter must not delete another stock.
          window.requestAnimationFrame(() => {
            if (row?.isConnected || !list?.isConnected || document.activeElement !== document.body) return;
            const next = adjacent?.isConnected ? adjacent.querySelector<HTMLButtonElement>(`.${styles.stockIdentity}`) : null;
            (next ?? list.querySelector<HTMLInputElement>('input[type="search"]') ?? list).focus();
          });
        }}><TrashIcon /></button> : null}
        <button type="button" className={styles.openStock} onClick={onOpen} aria-label={`查看 ${stock.name} 的个股详情`} title="查看个股详情">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
        </button>
      </div>
    </div>
    {quote.valuationProof ? <div className="study-note" role="note">
      市值和成本浮盈采用 {quote.valuationProof.date} 美东 {quote.valuationProof.marketTime} 的独立收盘价
      {" "}${quote.valuationProof.price.toFixed(4)} · {quote.valuationProof.source}。
      {quote.crossCheck?.status === "conflict" && "原盘中报价仍有分歧。"}
      {quote.returnQuote ? "交易日盈亏按独立收盘核算，信号仍待核验。" : "交易日收益和信号仍待核验。"}
    </div> : quote.returnQuote ? <div className="study-note" role="note">
      原始日 K 前收与报价基准不一致。交易日盈亏采用 {quote.returnQuote.proof.date} 独立前收
      {" "}${quote.returnQuote.proof.price.toFixed(4)} · {quote.returnQuote.proof.source}。信号仍按原始行情核验。
    </div> : quote.priceReview && <PriceReviewNote review={quote.priceReview} />}
    {view === "holdings" ? <>
      {holdingEvidence ? <div className={styles.holdingEvidence}>
        <section className={styles.signalEvidence} aria-label="分钟 B/S">
          <div>
            <span>历史方向反转</span>
            {reversal ? <strong className={styles.reversal}>{reversal.reversal} · {reversal.record.side}{reversal.record.score}</strong>
              : <strong>{feeds.minute.state === "not-covered" ? "分钟 K 未覆盖" : "暂无已存档反转"}</strong>}
            {reversal ? <small>{reversal.record.date} {reversal.record.time} {marketOf(stock) === "US" ? "美东时间" : "北京时间"}</small> : null}
          </div>
          <div>
            <span>当前有效分钟 B/S</span>
            {latest ? <small>{latest.side}{latest.score} · {latest.date} {latest.time} {marketOf(stock) === "US" ? "美东时间" : "北京时间"}</small>
              : <small>{holdingEvidence.reason}</small>}
            {!latest && holdingEvidence.history && <small>历史记录 · {holdingEvidence.history.date} {holdingEvidence.history.time} {holdingEvidence.history.side}{holdingEvidence.history.score}</small>}
            {latest && holdingEvidence.minuteReview ? <>
              <strong>{holdingEvidence.minuteReview.label} · {holdingEvidence.followUp || holdingEvidence.minuteReview.warning}</strong>
              <small>触发时机会 {holdingEvidence.minuteReview.opportunity} · 风险 {holdingEvidence.minuteReview.risk}（命中项 / 可核验项）</small>
            </> : null}
          </div>
        </section>
        <HoldingDailyLevels levels={holdingEvidence.levels} market={marketOf(stock)} history={quote.dailyHistory} daily={feeds.daily} retained={quote.dailyHistoryRetained}
          turnover={<HoldingTurnoverMetric code={stock.code} market={marketOf(stock)} date={holdingEvidence.levels.session?.date ?? ""} />} />
      </div> : null}
      <details className={styles.feedDetails}>
        <summary>行情来源与时间
          {feedRows.map(([label, feed]) => <span key={label} data-state={feed.state}>
            {label === "日 K" && quote.dailyFetch === "loading" ? "日 K 加载中" : feed.label}
          </span>)}
        </summary>
        <dl className={styles.feedStatus} aria-label={`${stock.name} 行情状态`}>
          {feedRows.map(([label, feed]) => (
            <div key={label}>
              <dt>{label}</dt>
              {label === "日 K" && quote.dailyError && <dd>{quote.dailyError}</dd>}
              <dd>数据时间 {feed.dataTime || "未知"} · 交易日 {feed.tradeDate || "未知"}</dd>
              <dd>{feed.session} · {feed.finality}</dd>
              <dd>来源 {feed.source || "未知"}{feed.updatedAt ? ` · 最近成功取得 ${new Date(feed.updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })} 北京时间` : ""}</dd>
            </div>
          ))}
        </dl>
      </details>
    </> : null}
    <details className={styles.rowDetails} open={expanded} onToggle={onToggle ? (event) => onToggle(event.currentTarget.open) : undefined}>
      <summary>{view === "watchlist" ? "持仓与报价明细" : "预测、趋势、报价明细与同行"}</summary>
      {check && <div className={styles.checkDetails} data-status={check.status}>
        <strong>报价交叉核验 · {check.detail}</strong>
        {[check.primary, check.secondary].map((q, i) => q && <span key={i}>
          {q.provider} {q.date} {q.time || "日 K"} {currency === "USD" ? "美东" : "北京"} · {q.price} {currency} · {q.volume.toLocaleString("zh-CN")} 股
        </span>)}
      </div>}
      <div className={styles.detailGrid}>
        {view === "watchlist" ? <>
          <section className={styles.detailItem}><h3>持仓 / 市值</h3>{holdingCell}</section>
          <section className={styles.detailItem}><h3>累计浮动盈亏</h3>{profitCell}</section>
        </> : <>
          <section className={styles.detailItem}><h3>明日预测结论</h3>{predictionCell}</section>
          <section className={styles.detailItem}><h3>近 60 日趋势</h3>{chartCell}</section>
          <section className={styles.detailItem}><h3>资金净流（本币）</h3>{capitalCell}</section>
        </>}
        <section className={styles.detailItem}><h3>报价明细</h3>
      <div className={styles.marketCell}>
        <div><span>高 / 低（{currency}）</span><strong>{formatUnitPrice(quote.high)} / {formatUnitPrice(quote.low)}</strong></div>
        <div><span>量 / 报价换手</span><strong>{quote.volume == null ? "—" : `${compactNumber(quote.volume)} / ${quoteTurnover == null ? "待核验" : `${formatNumber(quoteTurnover, 2)}%`}`}</strong>
          {marketOf(stock) === "CN" && <small>{!sameDayFloat ? "日 K 缺同日流通股本" : "报价累计股数 ÷ 同日流通 A 股本"}</small>}
        </div>
        {dayProfit != null ? <small className={toneClass(dayProfit)}>{quote.date} 浮动盈亏 {dayQuote.profitPending && "暂估 "}{signedCurrency(dayProfit, currency)}
          {dayQuote.profitPending && `（${dayQuote.profitPending}，未计入正式收益覆盖）`}</small> : null}
      </div>
        </section>
      </div>
      {view === "holdings" ? <HoldingTurnoverComparison code={stock.code} market={marketOf(stock)} quoteDate={quote.date} /> : null}
    </details>
  </article>;
}

function CapitalFlowCell({ intent, loading, currency }: { intent: IntentAnalysis | null; loading: boolean; currency: StockCurrency }) {
  if (!intent || !Number.isFinite(intent.activeNetAmount)) {
    return <div className={styles.capitalCell}><span>资金净额</span><strong>—</strong><small>{loading ? "估算中" : "暂无可用数据"}</small></div>;
  }
  const direction = intent.activeNetAmount > 0 ? "流入" : intent.activeNetAmount < 0 ? "流出" : "持平";
  const basisLabel = intent.basis === "level1" ? "主动买卖估算" : "量价模型估算";
  return (
    <div className={styles.capitalCell} title={`${basisLabel} · 置信度 ${intent.confidence}% · ${intent.label}`}>
      <span>{intent.date || "日期待核验"} · {intent.basis === "level1" ? "主动净额" : "量价净额"}</span>
      <strong className={toneClass(intent.activeNetAmount)}>{direction} {formatCapitalAmount(intent.activeNetAmount, currency)}</strong>
      <small>{currencyName(currency)}口径 · {basisLabel} · 置信 {intent.confidence}%</small>
    </div>
  );
}

function WatchlistScoreBadge({
  priority,
  evidence,
  prediction,
  predictionStatus,
  scoreReport,
  stockName,
  hasHolding,
  onOpen,
}: {
  priority?: string;
  evidence?: string;
  prediction: NextDayPredictionReport | null;
  predictionStatus: QuoteStatus;
  scoreReport: StockScoreReport | null;
  stockName: string;
  hasHolding: boolean;
  onOpen: () => void;
}) {
  const [detailsVisible, setDetailsVisible] = useState(false);
  const [popoverPosition, setPopoverPosition] = useState<{ left: number; top: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();
  const isMobilePopover = () => window.matchMedia("(max-width: 820px)").matches;
  const closeMobilePopover = () => {
    setDetailsVisible(false);
    anchorRef.current?.querySelector("button")?.focus({ preventScroll: true });
  };
  const conclusion = prediction ? buildPortfolioPredictionConclusion(prediction) : null;
  const label = priority ? `需复核 · ${priority}` : hasHolding ? conclusion?.action
    : conclusion?.tone === "hold" ? "继续观察" : "风险观察";
  const predictionToneClass = conclusion ? {
    hold: styles.predictionHold,
    reduce: styles.predictionReduce,
    takeProfit: styles.predictionTakeProfit,
    stopLoss: styles.predictionStopLoss,
  }[conclusion.tone] : styles.predictionHold;

  const showDetails = () => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (rect) {
      // Open beside the row so the tooltip never covers its own trigger.
      const width = Math.min(360, window.innerWidth - 24);
      const right = rect.left + rect.width;
      const left = right + width + 12 <= window.innerWidth ? right : Math.max(12, rect.left - width);
      const top = Math.max(12, Math.min(rect.top, window.innerHeight - 472));
      setPopoverPosition({ left, top });
    }
    setDetailsVisible(true);
  };

  return (
    <div
      ref={anchorRef}
      className={styles.scoreCell}
      onMouseEnter={() => { if (!isMobilePopover()) showDetails(); }}
      onMouseLeave={() => { if (!isMobilePopover()) setDetailsVisible(false); }}
      onFocusCapture={() => { if (!isMobilePopover()) showDetails(); }}
      onBlurCapture={() => { if (!isMobilePopover()) setDetailsVisible(false); }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && detailsVisible) {
          event.stopPropagation();
          if (isMobilePopover()) closeMobilePopover();
          else setDetailsVisible(false);
        }
      }}
      onClick={(event) => event.stopPropagation()}
    >
      {priority ? <details className={styles.reviewEvidence}>
        <summary>{label}</summary>
        <small>{evidence}</small>
      </details> : prediction && conclusion ? (
        <button
          className={`${styles.scoreBadge} ${predictionToneClass}`}
          type="button"
          aria-describedby={detailsVisible ? popoverId : undefined}
          aria-expanded={detailsVisible}
          aria-label={`${stockName} 明日预测结论：${label}，上涨概率 ${probabilityPercent(prediction.prediction.upProbability)}，决策可信度 ${prediction.signal.decisionConfidence}%`}
          onClick={() => {
            if (!isMobilePopover()) return;
            if (detailsVisible) setDetailsVisible(false);
            else showDetails();
          }}
          onPointerUp={(event) => {
            if (event.pointerType !== "touch" || isMobilePopover()) return;
            if (detailsVisible) setDetailsVisible(false);
            else showDetails();
          }}
        >
          <b className={styles.signalMark} aria-hidden="true">{hasHolding ? conclusion.mark : "观"}</b>
          <span><strong>{label}</strong><small>上涨 {probabilityPercent(prediction.prediction.upProbability)} · 可信 {prediction.signal.decisionConfidence}%</small></span>
        </button>
      ) : (
        <div className={`${styles.scoreSkeleton} ${predictionStatus === "error" ? styles.predictionUnavailable : ""}`}>
          <i />
          <span>{predictionStatus === "error" ? "预测暂不可用" : "预测计算中"}</span>
        </div>
      )}
      <div className={styles.signalActions}>
        <button type="button" onClick={onOpen} aria-label={`查看 ${stockName} 的完整明日预测依据`}>完整预测</button>
      </div>
      {!priority && detailsVisible && prediction && conclusion && popoverPosition ? createPortal((
        <div className={styles.scorePopover} id={popoverId} role={isMobilePopover() ? "region" : "tooltip"}
          aria-label={isMobilePopover() ? `${stockName} 预测说明` : undefined} style={popoverPosition}
          ref={(popover) => {
            // A hover-triggered tooltip can open while focus stays elsewhere.
            if (!popover || isMobilePopover()) return;
            const owner = popover.ownerDocument;
            const dismiss = (event: KeyboardEvent) => {
              if (event.key === "Escape") setDetailsVisible(false);
            };
            owner.addEventListener("keydown", dismiss);
            return () => owner.removeEventListener("keydown", dismiss);
          }}>
          <button className={styles.scorePopoverClose} type="button" onClick={closeMobilePopover}>关闭预测说明</button>
          <header><div><span>明日预测</span><strong>{stockName} · {prediction.target.label}</strong></div><b>{label}</b></header>
          <p>{hasHolding ? prediction.decisionSupport.summary : "尚无持仓，以下为模型观察数据。"}</p>
          <div className={styles.predictionMetrics}>
            <div><span>上涨概率</span><strong>{probabilityPercent(prediction.prediction.upProbability)}</strong></div>
            <div><span>预期收盘</span><strong>{signedPercent(prediction.prediction.expectedCloseReturn * 100)}</strong></div>
            <div><span>决策可信度</span><strong>{prediction.signal.decisionConfidence}%</strong></div>
            <div><span>模型一致度</span><strong>{probabilityPercent(prediction.signal.ensembleAgreement)}</strong></div>
          </div>
          <div className={styles.predictionLevels}>
            <span>止盈观察 <strong>{formatNumber(prediction.decisionSupport.takeProfitReference, 2)}</strong></span>
            <span>风险观察 <strong>{formatNumber(prediction.decisionSupport.riskReference, 2)}</strong></span>
          </div>
          <ul className={styles.predictionChecks}>{prediction.decisionSupport.checks.map((check) => <li key={check}>{check}</li>)}</ul>
          <footer>
            截至 {prediction.asOf} {prediction.asOfTime} · {prediction.externalContext.market.available ? "大盘已覆盖" : "大盘缺失"} · {prediction.externalContext.news.itemCount ? `${prediction.externalContext.news.itemCount} 条消息` : "消息缺失"} · {prediction.modelValidation.panelEnabled ? "面板 ML" : prediction.modelValidation.mlEnabled ? "个股 ML" : "统计模型"} · 综合研究 {scoreReport?.score ?? "—"} 分
          </footer>
        </div>
      ), document.body) : null}
    </div>
  );
}

function MiniKline({ candles }: { candles: Candle[] }) {
  const width = 176;
  const height = 56;
  const padding = 3;
  const entries = candles.flatMap((candle, index) => {
    const { open, high, low, close } = candle;
    if (![open, high, low, close].every(value => Number.isFinite(value) && value > 0)
      || low > Math.min(open, close) || high < Math.max(open, close)) return [];
    return [{ candle, index }];
  });
  if (!entries.length) return <span className={styles.noChart}>K 线待更新</span>;
  const minimum = Math.min(...entries.map(({ candle }) => candle.low));
  const maximum = Math.max(...entries.map(({ candle }) => candle.high));
  const range = maximum - minimum;
  const step = (width - padding * 2) / Math.max(candles.length, 1);
  const y = (value: number) => range ? padding + ((maximum - value) / range) * (height - padding * 2) : height / 2;
  const caption = entries.length === candles.length ? `近 ${candles.length} 日` : `有效 ${entries.length}/${candles.length} 日`;
  const bodyWidth = Math.max(1, Math.min(2.4, step * 0.62));
  return (
    <><svg className={styles.miniKline} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${caption} K 线`} preserveAspectRatio="none">
      <line className={styles.midline} x1="0" y1={height / 2} x2={width} y2={height / 2} />
      {entries.map(({ candle, index }) => {
        const x = padding + step * index + step / 2;
        const up = candle.close >= candle.open;
        const bodyY = Math.min(y(candle.open), y(candle.close));
        const bodyHeight = Math.max(1, Math.abs(y(candle.open) - y(candle.close)));
        return (
          <g key={candle.key || candle.date || index} className={up ? styles.candleUp : styles.candleDown}>
            <line x1={x} y1={y(candle.high)} x2={x} y2={y(candle.low)} />
            <rect x={x - bodyWidth / 2} y={bodyY} width={bodyWidth} height={bodyHeight} rx="0.4" />
          </g>
        );
      })}
    </svg><small>{caption}</small></>
  );
}

function toneClass(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return styles.neutral;
  return value > 0 ? styles.positive : styles.negative;
}

function TrashIcon() {
  return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 6.2h11M8 3.7h4M6.2 6.2l.6 9.1c0 .6.5 1 1.1 1h4.2c.6 0 1.1-.4 1.1-1l.6-9.1M8.4 8.7v4.8m3.2-4.8v4.8" /></svg>;
}
