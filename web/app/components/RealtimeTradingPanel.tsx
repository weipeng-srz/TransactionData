"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import KlineViewportControls from "./KlineViewportControls";
import {
  bindKlineWheelGuard,
  cancelKlineDrag,
  getKlineWheelIntent,
  klineRangeLength,
  normalizeKlineRange,
  normalizeWheelDelta,
  panKlineRange,
  rangeForLatest,
  resolveKlineDragIntent,
  wheelDeltaToKlinePan,
  zoomKlineRange,
  type KlineDragIntent,
  type KlineRange,
} from "../lib/klineViewport";
import type { RealtimeMinuteCandle, RealtimeSnapshot } from "../lib/realtimeMarket";
import type { RealtimeGuidePoint } from "../lib/realtimeSignals";
import { calculateMacd, formatGuide, guideSymbol } from "../lib/market";
import { minuteGuideGroups, minuteGuideState } from "../lib/chartPresentation";
import { inspectMinuteSignals, type MinuteSignalSeries } from "../lib/signalEvidence";
import { describeUSMinuteCoverage, minuteIssueText, realtimePollDelay, type MinuteIssue } from "../lib/minuteQuality";
import { describeQuote, exchangeClock } from "../lib/quoteEvidence";
import { currentExtendedQuote, usDataAge } from "../lib/usMinuteSession";
import type { reviewDailyClose } from "../lib/dailyCloseReview";
import type { HoldingDailyHistory } from "../lib/holdingDailyLevels";
import USSessionQuotes from "./USSessionQuotes";
import { loadLevelOneFile, staleLevelOneFile, type LevelOneFile } from "../lib/levelOneFlow";
import { hasNewTradeEvidence } from "../lib/tradeIntegrity";
import LevelOneFlow from "./LevelOneFlow";
import QuoteCrossCheckDetails from "./QuoteCrossCheckDetails";
import StockFlowEvidence from "./StockFlowEvidence";
import { useArchivedSignals } from "../features/portfolio/useArchivedSignals";
import SignalInspection from "./SignalInspection";
import { latestMinuteEvidence, minuteDecision, reviewMinuteSignal, type MinuteDailyInput } from "../lib/minuteSignalContext";
import type { StockMarket } from "../lib/security";
import {
  CN_CLOSING_AUCTION_START_MINUTE,
  CN_TRADING_MINUTES,
  clockMinuteOfDay,
  cnClosingAuction,
  cnTradingMinuteOffset,
  cnTradingMinutePhase,
  describeCnMinuteBar,
  type CnMinuteReview,
} from "../lib/cnTradingSession";

type LoadState = { phase: "idle" | "loading" | "success" | "error"; detail: string };
type USDailyReview = {
  close: ReturnType<typeof reviewDailyClose>;
  history?: Pick<HoldingDailyHistory, "source" | "observedAt" | "covered">;
  retained: boolean;
};
type HoverPoint = { time: string; pointerY?: number };
type DownloadState = { phase: "idle" | "loading" | "ready" | "success" | "error"; detail: string; requestKey: string; csv?: string };
type RealtimeChartQuote = {
  price: number;
  change: number;
  changePct: number;
  time: string;
  marketStatus: string;
};
type MinuteChartEntry = {
  candle: RealtimeMinuteCandle;
  index: number;
  minuteOffset: number;
  dif: number;
  dea: number;
  hist: number;
};

export default function RealtimeTradingPanel({
  appearance,
  userId, snapshot,
  load,
  market = "CN",
  minuteSignals,
  minutesStale = false,
  minuteIssue,
  signalPauseReason,
  usDailyReview,
  minuteDaily,
  priceReview,
  lastDailyDate,
  onRefresh,
}: {
  appearance?: "light" | "dark";
  userId?: string;
  snapshot: RealtimeSnapshot | null;
  load: LoadState;
  market?: StockMarket;
  minuteSignals?: MinuteSignalSeries | null;
  minutesStale?: boolean;
  minuteIssue?: MinuteIssue;
  signalPauseReason?: string;
  usDailyReview?: USDailyReview;
  minuteDaily?: MinuteDailyInput;
  priceReview?: import("../lib/corporateActions").PriceReview;
  lastDailyDate?: string;
  onRefresh: () => void;
}) {
  const [download, setDownload] = useState<DownloadState & Partial<LevelOneFile>>({ phase: "idle", detail: "", requestKey: "" });
  const [refreshId, setRefreshId] = useState(0);
  const reloadTrades = useCallback(() => setRefreshId((value) => value + 1), []);
  const series = useMemo(
    () => minuteSignals !== undefined ? minuteSignals : snapshot ? inspectMinuteSignals(snapshot, market, undefined, minutesStale || Boolean(signalPauseReason)) : null,
    [market, minuteSignals, snapshot, minutesStale, signalPauseReason],
  );
  const quote = snapshot ? describeQuote(snapshot, market) : null;
  const coverage = market !== "US" ? "分钟数据暂不可用" : snapshot?.minuteStatus === "error" ? "美股分钟源请求失败"
    : snapshot?.noTradeMinutes?.length ? "本次未取得有量分钟 K" : "暂无与报价同日的常规盘分钟 K";
  const issue = minuteIssue ?? series?.minuteIssue;
  const quoteStale = load.phase === "error";
  const sourcePaused = Boolean(quoteStale || minutesStale || issue || signalPauseReason);
  const dailyFallback = snapshot?.quoteKind === "daily-bar" || snapshot?.quoteKind === "daily-close";
  const unavailable = sourcePaused || !quote || !["close", "available", "delayed"].includes(quote.kind) || dailyFallback;
  const history = series?.retainedRecords ?? series?.records ?? [];
  const archived = useArchivedSignals(userId, market, snapshot?.code, series?.date, Boolean(series?.count));
  const recent = series?.records?.find(row => row.state === "confirmed" || row.state === "withdrawn");
  const { candidate, paused } = latestMinuteEvidence(recent, archived.latest, series?.date, unavailable);
  const decision = minuteDecision(candidate, series ?? undefined, market,
    candidate && series && !paused ? reviewMinuteSignal(candidate, series, market, minuteDaily) : null, paused);
  const minuteCoverage = useMemo(() => snapshot && !quoteStale && issue
    ? market === "US" ? describeUSMinuteCoverage(snapshot) : snapshot.minuteBackupNote : undefined, [market, snapshot, quoteStale, issue]);
  const delay = realtimePollDelay(market, snapshot?.marketStatus, quoteStale, minutesStale);
  const pauseNotice = paused && <p role="status" className="realtime-export-info">{[
    !sourcePaused && (dailyFallback ? "日 K 备用价" : quote?.label),
    issue && minuteIssueText(issue, market),
    (minutesStale || issue) && series?.count && !(minuteCoverage && series.minuteIssue) ? "分时快照已过期" : "",
    signalPauseReason,
    minutesStale && delay === 3_000 ? "暂停分钟 B/S 判断，正在重试" : "暂停分钟 B/S 判断",
  ].filter(Boolean).join(" · ")}{minuteCoverage && <><br /><strong>{minuteCoverage}</strong></>}</p>;
  const lastMinute = series?.candles.at(-1);
  // A verified historical auction remains readable when it is no longer a live signal.
  const closed = Boolean(series?.closed && !sourcePaused && lastMinute && lastMinute.volume > 0);
  const usEvidence = market === "US" && <USMinuteEvidence daily={usDailyReview} snapshot={snapshot} series={series}
    regular={dailyFallback ? "未覆盖，使用日 K 备用价" : quoteStale && snapshot ? "过期" : quote?.label ?? "未取得"}
    issue={issue} paused={paused} closed={closed} stale={quoteStale} />;
  const minuteStamp = series?.minuteFetchedAt || snapshot?.minuteFetchedAt || snapshot?.fetchedAt;
  const clock = minuteStamp && Number.isFinite(Date.parse(minuteStamp))
    ? exchangeClock(market, new Date(minuteStamp)) : undefined;
  const cnReview: CnMinuteReview = {
    closed, stale: Boolean(minutesStale || issue),
    observedTime: clock && clock.date === series?.date ? clock.time : undefined,
  };
  const lastCnBar = market === "CN" && lastMinute ? describeCnMinuteBar(lastMinute, false, cnReview) : "";
  const quoteStatus = snapshot?.crossCheck?.status === "conflict" ? "多源报价冲突" : quoteStale ? "过期快照" : dailyFallback ? "日 K 备用价"
    : quote?.kind === "previous" || quote?.kind === "stale" || quote?.kind === "unverified" ? quote.label : snapshot?.marketStatus;
  const chartStatus = quoteStale ? "过期快照" : signalPauseReason ? "待核验报价"
    : market === "US" && quote?.kind === "delayed" && !dailyFallback ? "常规盘" : quoteStatus;
  const live = quoteStatus === "交易中";
  const refreshLabel = delay === 3_000 ? "按交易时段自动重试" : "按交易时段更新报价";
  const { code, name, date, previousClose, marketStatus } = snapshot ?? {};
  const snapshotKey = market === "CN" && snapshot ? `${snapshot.code}:${snapshot.date}` : "";
  const sameExport = download.requestKey === snapshotKey;
  const exportLoading = sameExport && download.phase === "loading";
  const exportMetadata = sameExport ? download.metadata ?? null : null;
  const exportStale = Boolean(exportMetadata?.stale);

  useEffect(() => {
    if (!snapshotKey || !code || !date) return;
    const request = { code, date, name: name || code, previousClose: previousClose ?? null };
    const controller = new AbortController();
    const { signal } = controller;
    const failed = (current: typeof download, detail: string): typeof download => ({
      ...current,
      ...(current.csv && !current.metadata?.stale ? staleLevelOneFile(current.csv, request, detail) : {}),
      phase: "error", detail,
    });
    const refresh = async () => {
      setDownload((current) => ({
        ...(current.requestKey === snapshotKey ? current : {}),
        requestKey: snapshotKey, phase: "loading", detail: "正在准备 L1 成交明细…",
      }));
      try {
        const file = await loadLevelOneFile("/api/local-stock-trades", request, signal);
        if (signal.aborted) return;
        setDownload((current) => {
          if (current.requestKey !== snapshotKey) return current;
          if (current.metadata && current.metadata.flow.lastTime > file.metadata.flow.lastTime) {
            return failed(current, "新明细截止时间倒退");
          }
          if (current.metadata && (Date.parse(file.metadata.captured) < Date.parse(current.metadata.captured)
              || (current.metadata.stale && !hasNewTradeEvidence(current.metadata, file.metadata)))) {
            return failed(current, "尚未取得更新的 L1 核验快照");
          }
          return { ...file, phase: "ready", detail: "", requestKey: snapshotKey };
        });
      } catch (reason) {
        if (signal.aborted) return;
        const detail = reason instanceof Error ? reason.message : "L1 加载失败";
        setDownload((current) => current.requestKey === snapshotKey ? failed(current, detail) : current);
      }
      const now = exchangeClock("CN");
      if (now.date === date && (marketStatus === "交易中" || (now.time >= "15:00:00" && now.time <= "15:31:00"))) {
        timer = window.setTimeout(tick, 60_000);
      }
    };
    const tick = () => {
      if (document.hidden) timer = window.setTimeout(tick, 15_000);
      else void refresh();
    };
    let timer = window.setTimeout(tick, 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [snapshotKey, code, date, name, previousClose, marketStatus, refreshId]);

  const downloadDailyTrades = () => {
    if (!snapshot || market !== "CN" || exportLoading) return;
    if (!sameExport || !download.csv) return reloadTrades();
    const url = URL.createObjectURL(new Blob([download.csv], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${snapshot.code}-${snapshot.date}-level1-trades.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
    if (!exportStale) setDownload({ ...download, phase: "success", detail: `已下载 ${snapshot.date} 成交明细` });
  };

  return (
    <section className={`realtime-panel ${snapshot ? "has-data" : "is-empty"}`} id="realtime-trading" aria-label="分时行情">
      <header className="realtime-header">
        <div>
          <h3>{market === "US" ? "美股分时与时段报价" : "分钟 K 线与五档盘口"}</h3>
          {quote && <p>{quote.stamp}{quoteStatus !== quote.label && !quoteStale && ` · ${quote.label}`}</p>}
        </div>
        <div className="realtime-header-meta">
          {snapshot ? (
            <>
              <span className={`market-status ${live ? "is-live" : ""}`} role="status"><i />{quoteStatus}</span>
              <span className={`realtime-auto-refresh ${live ? "is-live" : ""}`}><i />{refreshLabel}</span>
              {quoteStale && <span role="status">{load.detail}</span>}
            </>
          ) : null}
          {market === "CN" && snapshot ? (
            <button
              className="realtime-export-button"
              type="button"
              onClick={() => void downloadDailyTrades()}
              disabled={exportLoading}
              aria-busy={exportLoading}
            >
              {exportLoading ? "正在准备…" : exportStale ? "下载过期 L1 快照" : exportMetadata?.audit?.mode === "暂停" ? "下载待核验明细" : exportMetadata?.label ?? "准备 L1 成交明细"}
            </button>
          ) : null}
          <button type="button" onClick={onRefresh} disabled={load.phase === "loading"}>{load.phase === "loading" ? "刷新中…" : "立即刷新"}</button>
          {download.phase === "success" && sameExport ? <span role="status">{download.detail}</span> : null}
        </div>
      </header>
      {snapshot?.crossCheck && <QuoteCrossCheckDetails check={snapshot.crossCheck} market={market} stale={quoteStale} />}
      {snapshot && market === "CN" && <div className="realtime-source-row">
        <span>分钟 K 按结束时间标记 · {lastCnBar || "未覆盖"}</span>
        <span>L1 {exportMetadata?.cutoff || (sameExport && download.phase === "error" ? "获取失败" : "准备后显示截止时刻")}{exportStale && " · 过期快照"}</span>
        <button className="quote-jump" type="button" aria-controls="level1-flow" onClick={() => {
          const target = document.getElementById("level1-flow");
          target?.focus({ preventScroll: true });
          target?.scrollIntoView({ block: "start" });
        }}>查看 L1 资金切片</button>
      </div>}
      {snapshot ? (
        <div className="realtime-layout">
          <section className="realtime-chart-card">
            <div className="realtime-quote-strip">
              <RealtimeMetric label="今开" value={quotePrice(snapshot.open, market)} />
              <RealtimeMetric label="最高" value={quotePrice(snapshot.high, market)} />
              <RealtimeMetric label="最低" value={quotePrice(snapshot.low, market)} />
              <RealtimeMetric label="成交量" unit="股" value={compact(snapshot.volume)} />
              <RealtimeMetric label="成交额" unit={market === "US" ? "美元" : "元"} value={(snapshot.amountEstimated ? "估算 " : "") + compact(snapshot.amount)} />
            </div>
            {pauseNotice}
            {usEvidence}
            {series?.count ? <>
              <div className="realtime-signal-bar">
                <span>分钟信号 · {series.date} {series.lastTime}</span>
                {market === "US" ? <small>{series.source} · {usDataAge(series.date, series.lastTime, series.minuteFetchedAt || series.observedAt || snapshot.fetchedAt)}
                  {paused ? " · 仅供查看" : closed ? " · 收盘已核对" : " · 下一根确认，末根待核对收盘价"}</small>
                  : closed ? <small>15:00 收盘 K 线已核对</small> : <small>下一根有效 K 线确认前一根。15:00 末根需有成交量，且收盘后报价与分钟收价一致。</small>}
              </div>
              <p className="realtime-export-info">当前有效 B/S · {decision.active
                ? `${decision.active.side}${decision.active.score} · ${decision.active.time}` : decision.reason}
                {candidate?.recoveredAt && !paused && " · 数据恢复，沿用原事件"}</p>
              {history.length ? <details>
                <summary>信号历史与形成中记录（{history.length}）{paused && " · 暂停复核"}</summary>
                {history.map((signal) => <SignalInspection key={signal.key} signal={archived.resolve(signal)} source={series.source} currency={market === "US" ? "USD" : "CNY"}
                  minuteSeries={paused ? undefined : series} minuteReview={paused ? null : reviewMinuteSignal(signal, series, market, minuteDaily)} />)}
              </details> : paused ? null : <p>{(series.evaluatedBars?.length ?? 0) > 1 ? "已覆盖的分钟 K 线尚无规则触发" : "分钟 K 线不足，等待后续数据"}</p>}
              <MinuteCandlestickChart
                key={`${snapshot.code}-${snapshot.date}`}
                appearance={appearance}
                paused={paused}
                candles={series.candles}
                cnReview={cnReview}
                previousClose={priceReview?.result?.reference ?? snapshot.previousClose}
                priceReview={priceReview}
                guidePoints={paused ? [] : series.analysis.guidePoints}
                market={market}
                quote={{ price: snapshot.price, change: snapshot.change, changePct: snapshot.changePct, time: snapshot.time, marketStatus: chartStatus || snapshot.marketStatus }}
              />
            </> : <div className="realtime-empty">
              <strong>{coverage}</strong>
              <p>{market === "US" ? `${snapshot.minuteSource || "分钟源未覆盖"} · 最近有效日 K ${lastDailyDate || "待取得"} · ${dailyFallback ? "日 K 备用价" : "延时报价"}` : "上游未返回有效分钟 K 线，等待刷新。"}</p>
            </div>}
            <div className="realtime-chart-footer">
              {series?.count ? <span>1 分钟 K 线 · {series.count} 根{market === "CN" && series.source ? ` · ${series.source}` : ""}</span> : null}
              {series?.count ? <span>{market === "CN" ? "固定四小时交易轴 · 悬停、点按、横滑或方向键定位" : "普通滚轮滚页面 · Ctrl/⌘ + 滚轮缩放 · Shift + 滚轮/横拖平移"}</span> : null}
              {series?.count && clock && (minutesStale || issue || minuteStamp !== snapshot.fetchedAt)
                ? <span>分钟采集 {clock.date} {clock.time} {market === "US" ? "美东时间" : "北京时间"}</span> : null}
              <span>{snapshot.source} · 报价获取 {formatFetchedAt(snapshot.fetchedAt, market)}</span>
            </div>
          </section>

          {market === "US" ? <USSessionQuotes quote={snapshot} stale={quoteStale} />
            : <OrderBook snapshot={snapshot} status={quoteStatus} />}
        </div>
      ) : (
        <div className={`realtime-empty is-${load.phase}`} role="status">
          <strong>{load.phase === "loading" ? "正在获取当前交易日实时行情" : load.phase === "error" ? "实时行情暂不可用" : "查询股票后显示实时行情"}</strong>
          <p>{load.detail}</p>
          {pauseNotice}
          {usEvidence}
          {series?.count ? <p>{minutesStale ? "过期分时快照" : "已单独取得分钟 K"} · {series.source} · 截至 {series.date} {series.lastTime}
            · {series.count} 根 · 末根收价 {quotePrice(lastMinute?.close ?? 0, market)}，独立报价待核验</p> : null}
          {market === "US" ? <p>{!series?.count && coverage + " · "}最后一根有效日 K {lastDailyDate || "待取得"}</p> : null}
        </div>
      )}
      {snapshot && market === "CN" && <LevelOneFlow
        key={snapshotKey} metadata={exportMetadata} loading={exportLoading} stale={exportStale}
        code={snapshot.code} csv={sameExport ? download.csv : undefined}
        reload={reloadTrades}
        message={sameExport && (download.phase === "error" || exportStale)
          ? `${exportStale ? "过期快照 · " : ""}${download.detail}` : ""}
      />}
      {snapshot && market === "CN" && <StockFlowEvidence
        key={`flow-${snapshotKey}`} code={snapshot.code} date={snapshot.date}
        candles={series?.date === snapshot.date ? series.candles : []} stale={Boolean(minutesStale || issue)}
        flow={exportMetadata?.audit?.mode === "常规段金额相符" ? exportMetadata.flow : undefined} staleFlow={exportStale}
      />}
    </section>
  );
}

function USMinuteEvidence({ daily, snapshot, series, regular, issue, paused, closed, stale }: {
  daily?: USDailyReview;
  snapshot: RealtimeSnapshot | null;
  series: MinuteSignalSeries | null;
  regular: string;
  issue?: MinuteIssue;
  paused: boolean;
  closed: boolean;
  stale: boolean;
}) {
  const { close, history } = daily ?? {};
  const day = close?.conflict ? "收盘冲突" : !history?.covered || !close?.date ? "待核验"
    : close.verified ? "已定稿" : close.postClose ? "未定稿" : "待收盘";
  const differs = close?.evidence?.minuteDiffers && close.evidence.date === series?.date && !series.closed;
  const minutes = issue === "gap" ? "有缺口" : !series?.count ? "未取得" : differs ? "末根异价"
    : paused || issue ? "仅供查看" : closed ? "收盘已核对" : "末根待确认";
  const extended = currentExtendedQuote(snapshot ?? {}, stale);
  const extension = !extended ? "扩展时段仅观察" : extended.session + (extended.price == null ? "未覆盖" : "仅观察");
  return <details className="realtime-export-info">
    <summary>常规报价（{regular}） · 日 K {day} · 1 分钟{minutes} · {extension}</summary>
    <p>四时段图按起点标注。5 分钟 K 仅供观察，不能补齐常规盘 1 分钟 K 或确认 B/S。</p>
    {snapshot && <p>{snapshot.source} · {snapshot.date} {snapshot.time} 美东 · 采集于 {formatFetchedAt(snapshot.fetchedAt, "US")}</p>}
    {close && <p>{daily?.retained && "沿用上次核验 · "}{close.date} 日 K · {history?.source || "来源待取得"}
      {history?.observedAt && " · " + history.observedAt + " 美东"} · {close.reason}</p>}
    {series?.count ? <p>{series.source} · 截至 {series.date} {series.lastTime} 美东 · {series.count} 根
      {differs && " · 末分钟与收盘价不同，末根未确认"}</p> : null}
    {extended && <p>{extended.session} · {extended.stamp} {extended.note}</p>}
    <p>分钟信号需当日常规报价和从美东 09:31 起连续的单源分钟 K。收盘后还需核验日 K。
      末根须有成交，收盘后取得的常规收盘报价与末分钟收价须按美元四位小数一致。</p>
  </details>;
}

function MinuteCandlestickChart({
  appearance,
  paused,
  candles,
  cnReview,
  previousClose,
  priceReview,
  guidePoints,
  quote: rawQuote,
  market,
}: {
  appearance?: "light" | "dark";
  paused: boolean;
  candles: RealtimeMinuteCandle[];
  cnReview: CnMinuteReview;
  previousClose: number;
  priceReview?: import("../lib/corporateActions").PriceReview;
  guidePoints: Array<RealtimeGuidePoint | null>;
  quote: RealtimeChartQuote;
  market: StockMarket;
}) {
  const quote = priceReview?.result ? {
    ...rawQuote, change: rawQuote.price - previousClose, changePct: priceReview.result.adjustedPct,
  } : rawQuote;
  const referenceLabel = priceReview?.result ? "复权参考" : "昨收";
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{
    x: number;
    y: number;
    range: KlineRange;
    pointerId: number;
    pointerType: string;
    intent: KlineDragIntent;
  } | null>(null);
  const previousTotalRef = useRef(candles.length);
  const [size, setSize] = useState({ width: 960, height: 580 });
  const [selection, setHover] = useState<HoverPoint | null>(null);
  const [range, setRange] = useState(() => rangeForLatest(candles.length, 120));
  const [isDragging, setIsDragging] = useState(false);
  const fixedCnSession = market === "CN";
  useEffect(() => fixedCnSession ? undefined : bindKlineWheelGuard(canvasRef.current), [fixedCnSession]);
  const priceDigits = fixedCnSession ? 3 : 4;
  // Seed EMA once from today's observed closes, before applying the US
  // viewport. Display-only observations must never feed the B/S analysis.
  const sessionEntries = useMemo<MinuteChartEntry[]>(() => {
    const entries = candles.flatMap((candle, index) => {
      const minuteOffset = fixedCnSession ? cnTradingMinuteOffset(candle.time) : clockMinuteOfDay(candle.time);
      return minuteOffset == null || !Number.isFinite(candle.close) || candle.close <= 0
        ? [] : [{ candle, index, minuteOffset }];
    });
    const { macdDif, macdDea, macdHist } = calculateMacd(entries.map(({ candle }) => candle.close));
    return entries.map((entry, i) => ({ ...entry, dif: macdDif[i], dea: macdDea[i], hist: macdHist[i] }));
  }, [candles, fixedCnSession]);
  const visibleEntries = useMemo(() => fixedCnSession ? sessionEntries :
    sessionEntries.filter(({ index }) => index >= range.from && index <= range.to),
  [fixedCnSession, range.from, range.to, sessionEntries]);
  const visibleCandles = useMemo(() => visibleEntries.map((entry) => entry.candle), [visibleEntries]);
  const sessionMinuteOffsets = useMemo(
    () => ({ fixedCnSession, offsets: visibleEntries.map((entry) => entry.minuteOffset) }),
    [fixedCnSession, visibleEntries],
  );
  const plot = useMemo(
    () => calculatePlot(visibleCandles, previousClose, quote.price, size, sessionMinuteOffsets),
    [previousClose, quote.price, sessionMinuteOffsets, size, visibleCandles],
  );
  // A missing minute can arrive on the next poll. Keep inspection on its timestamp.
  // Keyboard inspection follows the latest close, while a pointer fixes the screen row.
  const guideGroups = useMemo(() => paused ? [] : minuteGuideGroups(visibleEntries, guidePoints, plot),
    [guidePoints, paused, plot, visibleEntries]);
  const [guideTime, setGuideTime] = useState("");
  const guideDialog = useRef<HTMLDialogElement>(null);
  const openGuides = guideGroups.find(group => group.items[0].time === guideTime);
  useEffect(() => {
    const dialog = guideDialog.current;
    if (openGuides && !dialog?.open) dialog?.showModal();
    else if (!openGuides && dialog?.open) dialog.close();
  }, [openGuides]);
  const hover = useMemo(() => {
    if (!selection) return null;
    const localIndex = visibleEntries.findIndex(entry => entry.candle.time === selection.time);
    if (localIndex < 0) return null;
    const { index, candle } = visibleEntries[localIndex];
    const y = selection.pointerY == null ? plot.y(candle.close)
      : Math.max(plot.top, Math.min(plot.priceBottom, selection.pointerY));
    const price = selection.pointerY == null ? candle.close
      : plot.max - ((y - plot.top) / Math.max(plot.priceBottom - plot.top, 1)) * (plot.max - plot.min);
    return { index, localIndex, x: plot.x(localIndex), y, price };
  }, [plot, selection, visibleEntries]);
  const hoveredCandle = hover ? candles[hover.index] : null;
  const hoveredGuide = hover && !paused ? guidePoints[hover.index] : null;
  const macdEntry = hover ? visibleEntries[hover.localIndex] : selection ? undefined : visibleEntries.at(-1);
  const closingAuction = useMemo(
    () => cnClosingAuction(fixedCnSession ? candles : [], cnReview.closed, cnReview.stale),
    [candles, cnReview.closed, cnReview.stale, fixedCnSession],
  );
  const postMarketCandles = useMemo(
    () => fixedCnSession ? candles.filter((candle) => cnTradingMinutePhase(candle.time) === "post-market") : [],
    [candles, fixedCnSession],
  );
  const postMarket = useMemo(() => summarizeMinuteWindow(postMarketCandles), [postMarketCandles]);

  useEffect(() => {
    if (fixedCnSession) return;
    const previousTotal = previousTotalRef.current;
    setRange((current) => {
      if (!candles.length) return { from: 0, to: 0 };
      if (!previousTotal || candles.length < previousTotal) return rangeForLatest(candles.length, 120);
      const visibleCount = Math.max(12, klineRangeLength(current));
      return current.to >= previousTotal - 1
        ? rangeForLatest(candles.length, visibleCount)
        : normalizeKlineRange(current, candles.length);
    });
    previousTotalRef.current = candles.length;
  }, [candles.length, fixedCnSession]);

  useEffect(() => {
    const node = wrapRef.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setSize({
      width: Math.max(1, entry.contentRect.width),
      height: Math.max(320, entry.contentRect.height),
    }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(size.width * dpr);
    canvas.height = Math.round(size.height * dpr);
    canvas.style.width = `${size.width}px`;
    canvas.style.height = `${size.height}px`;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, size.width, size.height);

    const styles = getComputedStyle(document.documentElement);
    const up = styles.getPropertyValue("--apple-rise").trim() || "#f04444";
    const down = styles.getPropertyValue("--apple-fall").trim() || "#1a9c5b";
    const text = styles.getPropertyValue("--apple-tertiary").trim() || "#86868b";
    const grid = styles.getPropertyValue("--apple-border").trim() || "rgba(0,0,0,.08)";
    const surface = styles.getPropertyValue("--apple-elevated").trim() || "#fff";
    const accent = styles.getPropertyValue("--apple-accent").trim() || "#0071e3";
    if (!visibleCandles.length) {
      context.fillStyle = text;
      context.font = "13px system-ui";
      context.fillText("当前交易日尚无分钟成交数据", 24, 42);
      return;
    }

    const { left, right, top, priceBottom, volumeTop, volumeBottom, bottom, plotWidth, min, max, x, y } = plot;
    const plotRight = left + plotWidth;
    if (fixedCnSession) {
      context.save();
      context.globalAlpha = 0.035;
      context.fillStyle = accent;
      context.fillRect(left, top, plotWidth / 2, bottom - top);
      context.globalAlpha = 0.018;
      context.fillStyle = text;
      context.fillRect(left + plotWidth / 2, top, plotWidth / 2, bottom - top);
      const auctionX = left + (CN_CLOSING_AUCTION_START_MINUTE / CN_TRADING_MINUTES) * plotWidth;
      context.globalAlpha = 0.12;
      context.fillStyle = "#e28a18";
      context.fillRect(auctionX, top, plotRight - auctionX, bottom - top);
      context.restore();

      context.save();
      context.strokeStyle = grid;
      context.setLineDash([4, 5]);
      context.beginPath();
      context.moveTo(left + plotWidth / 2, top);
      context.lineTo(left + plotWidth / 2, bottom);
      context.stroke();
      context.setLineDash([]);
      context.fillStyle = text;
      context.globalAlpha = 0.72;
      context.font = "600 9px system-ui";
      context.textAlign = "center";
      context.fillText("上午盘", left + plotWidth * 0.25, top + 12);
      context.fillText("下午盘", left + plotWidth * 0.75, top + 12);
      context.fillStyle = "#a96100";
      context.textAlign = "right";
      context.fillText(size.width <= 520 ? "竞价" : "尾盘竞价", plotRight - 4, top + 12);
      context.restore();
    }
    context.font = "11px ui-monospace, Menlo, monospace";
    context.fillStyle = text;
    context.strokeStyle = grid;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(left - 0.5, top);
    context.lineTo(left - 0.5, priceBottom);
    context.moveTo(plotRight + 0.5, top);
    context.lineTo(plotRight + 0.5, priceBottom);
    context.stroke();
    const quoteY = Math.max(top + 10, Math.min(priceBottom - 10, y(quote.price)));
    const showQuoteBadge = !hover || Math.abs(hover.y - quoteY) >= 22;
    for (let step = 0; step <= 4; step += 1) {
      const lineY = top + ((priceBottom - top) / 4) * step;
      const tickPrice = max - ((max - min) / 4) * step;
      const tickChangePct = previousClose > 0 ? ((tickPrice - previousClose) / previousClose) * 100 : 0;
      context.beginPath();
      context.moveTo(left, lineY + 0.5);
      context.lineTo(left + plotWidth, lineY + 0.5);
      context.stroke();
      if ((showQuoteBadge && Math.abs(lineY - quoteY) < 18) || (hover && Math.abs(lineY - hover.y) < 18)) continue;
      context.fillStyle = text;
      context.textAlign = "right";
      context.fillText(tickPrice.toFixed(priceDigits), left - 13, lineY + 4);
      context.fillStyle = Math.abs(tickChangePct) < 0.005 ? text : tickChangePct > 0 ? up : down;
      context.textAlign = "left";
      context.fillText(`${tickChangePct > 0 ? "+" : ""}${tickChangePct.toFixed(2)}%`, plotRight + 13, lineY + 4);
    }

    const previousY = y(previousClose);
    context.strokeStyle = accent;
    context.globalAlpha = 0.42;
    context.setLineDash([5, 5]);
    context.beginPath();
    context.moveTo(left, previousY);
    context.lineTo(plotRight, previousY);
    context.stroke();
    context.setLineDash([]);
    context.globalAlpha = 1;
    context.fillStyle = text;
    context.textAlign = "right";
    context.font = "600 9px system-ui";
    context.fillText(referenceLabel + " · 0.00%", plotRight - 8, previousY - 6);

    const quoteColor = quote.change === 0 ? text : quote.change > 0 ? up : down;
    context.strokeStyle = quoteColor;
    context.globalAlpha = 0.5;
    context.setLineDash([2, 4]);
    context.beginPath();
    context.moveTo(left, quoteY);
    context.lineTo(plotRight, quoteY);
    context.stroke();
    context.setLineDash([]);
    context.globalAlpha = 1;

    if (showQuoteBadge) {
      const quoteLeftBadgeX = 7;
      const quoteLeftBadgeWidth = left - 17;
      const quoteRightBadgeX = plotRight + 8;
      const quoteRightBadgeWidth = right - 16;
      context.fillStyle = surface;
      context.fillRect(quoteLeftBadgeX, quoteY - 10, quoteLeftBadgeWidth, 20);
      context.fillRect(quoteRightBadgeX, quoteY - 10, quoteRightBadgeWidth, 20);
      context.strokeStyle = quoteColor;
      context.globalAlpha = 0.62;
      context.strokeRect(quoteLeftBadgeX + 0.5, quoteY - 9.5, quoteLeftBadgeWidth - 1, 19);
      context.strokeRect(quoteRightBadgeX + 0.5, quoteY - 9.5, quoteRightBadgeWidth - 1, 19);
      context.globalAlpha = 1;
      context.fillStyle = quoteColor;
      context.font = "700 10px ui-monospace, Menlo, monospace";
      context.textAlign = "right";
      context.fillText(quote.price.toFixed(priceDigits), quoteLeftBadgeX + quoteLeftBadgeWidth - 7, quoteY + 4);
      context.textAlign = "left";
      context.fillText(`${quote.changePct > 0 ? "+" : ""}${quote.changePct.toFixed(2)}%`, quoteRightBadgeX + 7, quoteY + 4);
    }

    const candleStep = plot.minuteWidth;
    const candleWidth = Math.min(candleStep, 9, Math.max(0.72, candleStep * (fixedCnSession ? 0.74 : 0.64)));
    visibleCandles.forEach((item, index) => {
      const color = item.close >= item.open ? up : down;
      const candleX = x(index);
      context.strokeStyle = color;
      context.fillStyle = color;
      context.beginPath();
      context.moveTo(candleX, y(item.high));
      context.lineTo(candleX, y(item.low));
      context.stroke();
      const bodyTop = Math.min(y(item.open), y(item.close));
      const bodyHeight = Math.max(1, Math.abs(y(item.open) - y(item.close)));
      if (item.close >= item.open) context.fillRect(candleX - candleWidth / 2, bodyTop, candleWidth, bodyHeight);
      else context.strokeRect(candleX - candleWidth / 2, bodyTop, candleWidth, bodyHeight);
    });

    if (fixedCnSession && visibleCandles.length > 1) {
      context.save();
      context.strokeStyle = accent;
      context.globalAlpha = size.width <= 520 ? 0.64 : 0.42;
      context.lineWidth = size.width <= 520 ? 1.15 : 0.9;
      context.beginPath();
      visibleCandles.forEach((item, index) => {
        // Keep missing minute intervals blank even when the remaining data is displayed.
        if (index && visibleEntries[index].minuteOffset === visibleEntries[index - 1].minuteOffset + 1) context.lineTo(x(index), y(item.close));
        else context.moveTo(x(index), y(item.close));
      });
      context.stroke();
      context.restore();
    }

    const maxVolume = Math.max(...visibleCandles.map((item) => item.volume), 1);
    visibleCandles.forEach((item, index) => {
      const height = (item.volume / maxVolume) * (volumeBottom - volumeTop);
      context.fillStyle = item.close >= item.open ? `${up}99` : `${down}99`;
      context.fillRect(x(index) - candleWidth / 2, volumeBottom - height, candleWidth, height);
    });
    drawMinuteMacd(context, visibleEntries, plot, candleWidth, {
      text, grid, up, down, dif: appearance === "dark" ? "#ffc162" : "#af6900", dea: appearance === "dark" ? "#85b0ff" : "#2454d6",
    });

    context.fillStyle = text;
    context.textAlign = "center";
    context.font = "11px ui-monospace, Menlo, monospace";
    if (fixedCnSession) {
      [
        { ratio: 0, label: "09:30", align: "left" as CanvasTextAlign },
        { ratio: 0.25, label: "10:30", align: "center" as CanvasTextAlign },
        { ratio: 0.5, label: size.width <= 420 ? "午休" : "11:30 / 13:00", align: "center" as CanvasTextAlign },
        { ratio: 0.75, label: "14:00", align: "center" as CanvasTextAlign },
        { ratio: 1, label: "15:00", align: "right" as CanvasTextAlign },
      ].forEach(({ ratio, label, align }) => {
        if (plotWidth < 230 && (ratio === 0.25 || ratio === 0.75)) return;
        context.textAlign = align;
        context.fillText(label, left + plotWidth * ratio, size.height - 6);
      });
    } else {
      const labelCount = Math.min(5, visibleCandles.length, Math.max(1, Math.floor(plotWidth / 45)));
      let previousLabel = -Infinity;
      for (let tick = 0; tick < labelCount; tick++) {
        const index = Math.round(tick * (visibleCandles.length - 1) / Math.max(1, labelCount - 1));
        if (x(index) - previousLabel < 44) continue;
        context.fillText(visibleCandles[index].time, x(index), size.height - 6);
        previousLabel = x(index);
      }
    }

    if (hover) {
      context.strokeStyle = accent;
      context.lineWidth = 1;
      context.setLineDash([3, 4]);
      context.beginPath();
      context.moveTo(hover.x, top);
      context.lineTo(hover.x, volumeBottom);
      context.moveTo(hover.x, plot.macdTop);
      context.lineTo(hover.x, bottom);
      context.moveTo(left, hover.y);
      context.lineTo(left + plotWidth, hover.y);
      context.stroke();
      context.setLineDash([]);
      const hoverChangePct = previousClose > 0 ? ((hover.price - previousClose) / previousClose) * 100 : 0;
      const leftBadgeX = 7;
      const leftBadgeWidth = left - 17;
      const rightBadgeX = plotRight + 8;
      const rightBadgeWidth = right - 16;
      context.fillStyle = surface;
      context.fillRect(leftBadgeX, hover.y - 10, leftBadgeWidth, 20);
      context.fillRect(rightBadgeX, hover.y - 10, rightBadgeWidth, 20);
      context.strokeStyle = accent;
      context.globalAlpha = 0.55;
      context.strokeRect(leftBadgeX + 0.5, hover.y - 9.5, leftBadgeWidth - 1, 19);
      context.strokeRect(rightBadgeX + 0.5, hover.y - 9.5, rightBadgeWidth - 1, 19);
      context.globalAlpha = 1;
      context.fillStyle = accent;
      context.textAlign = "right";
      context.font = "700 10px ui-monospace, Menlo, monospace";
      context.fillText(quotePrice(hover.price, market), leftBadgeX + leftBadgeWidth - 7, hover.y + 4);
      context.textAlign = "left";
      context.fillText(`${hoverChangePct > 0 ? "+" : ""}${hoverChangePct.toFixed(2)}%`, rightBadgeX + 7, hover.y + 4);
    }
  }, [appearance, fixedCnSession, hover, market, plot, previousClose, priceDigits, quote.change, quote.changePct, quote.price, referenceLabel, size, visibleCandles, visibleEntries]);

  const pointFromIndex = (index: number): HoverPoint => {
    return { time: candles[index].time };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>, scrub = false) => {
    if (!visibleCandles.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const pointerX = (event.clientX - rect.left) * (size.width / Math.max(rect.width, 1));
    if (scrub) {
      // Follow the fixed time axis, including gaps, and read the bar's close under the finger.
      const time = plot.timeAt(Math.max(plot.left, Math.min(pointerX, plot.left + plot.plotWidth)));
      setHover(current => current?.time === time && current.pointerY == null ? current : { time });
      return;
    }
    const pointerY = (event.clientY - rect.top) * (size.height / Math.max(rect.height, 1));
    const localIndex = visibleEntries.reduce((closest, _entry, index) =>
      Math.abs(plot.x(index) - pointerX) < Math.abs(plot.x(closest) - pointerX) ? index : closest, 0);
    if (pointerX < plot.left || pointerX > plot.left + plot.plotWidth) {
      setHover(null);
      return;
    }
    if (Math.abs(plot.x(localIndex) - pointerX) > plot.minuteWidth / 2 + 0.001) {
      setHover({ time: plot.timeAt(pointerX) });
      return;
    }
    setHover({ time: visibleEntries[localIndex].candle.time, pointerY: pointerY <= plot.priceBottom ? pointerY : undefined });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!visibleEntries.length) return;
    if (event.key === "Escape") {
      setHover(null);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setHover(pointFromIndex(visibleEntries[event.key === "Home" ? 0 : visibleEntries.length - 1].index));
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const currentLocal = hover?.localIndex ?? visibleEntries.length - 1;
      const localIndex = Math.max(0, Math.min(visibleEntries.length - 1, currentLocal + (event.key === "ArrowRight" ? 1 : -1)));
      setHover(pointFromIndex(visibleEntries[localIndex].index));
    } else if (!fixedCnSession && ["+", "=", "-", "0"].includes(event.key)) {
      event.preventDefault();
      setHover(null);
      setRange(event.key === "0" ? rangeForLatest(candles.length, 120)
        : zoomKlineRange({ range, total: candles.length, deltaY: event.key === "-" ? 120 : -120, anchorRatio: 1, minVisible: 12 }));
    }
  };

  const previous = hover && hoveredCandle && hover.index > 0 ? candles[hover.index - 1].close : previousClose;
  const hoveredChange = hoveredCandle ? hoveredCandle.close - previous : 0;
  const hoveredChangePct = hoveredCandle && previous > 0 ? (hoveredChange / previous) * 100 : 0;
  const quoteDirection = quote.change === 0 ? "" : quote.change > 0 ? "is-up" : "is-down";
  const widePrices = hoveredCandle && [hoveredCandle.open, hoveredCandle.high, hoveredCandle.low, hoveredCandle.close]
    .some(price => quotePrice(price, market).length >= 8);

  return (
    <div className="realtime-chart-frame">
      <div
        className="realtime-chart-quote"
        aria-label={`最新价 ${quote.price.toFixed(priceDigits)}，涨跌 ${quote.change >= 0 ? "+" : ""}${quote.change.toFixed(priceDigits)}，涨跌幅 ${quote.changePct >= 0 ? "+" : ""}${quote.changePct.toFixed(2)}%`}
      >
        <span>{quote.marketStatus}{quote.time && ` · ${quote.time}`}{priceReview?.result ? " · 复权" : priceReview?.issue ? " · 原始" : ""}</span>
        <strong className={quoteDirection}>{quote.price.toFixed(priceDigits)}</strong>
        <em className={quoteDirection}>{quote.change >= 0 ? "+" : ""}{quote.change.toFixed(priceDigits)} · {quote.changePct >= 0 ? "+" : ""}{quote.changePct.toFixed(2)}%</em>
      </div>
      {guideGroups.length > 0 && <p className="minute-marker-key">实心 已确认 · 空心 观察 · 虚线 形成中 · 双框 混合<br />点按 B / S 查看各分钟，× 后为条数</p>}
      <div className="realtime-chart-inspection">
        <div className={`realtime-canvas-wrap ${fixedCnSession ? "is-fixed-session" : ""} ${isDragging ? "is-dragging" : ""}`} ref={wrapRef}>
        <canvas
        ref={canvasRef}
        role="img"
        tabIndex={0}
        aria-label={fixedCnSession
          ? `A股当前交易日固定四小时1分钟K线，09:30至11:30、13:00至15:00，最新价${quote.price.toFixed(priceDigits)}，涨跌幅${quote.changePct >= 0 ? "+" : ""}${quote.changePct.toFixed(2)}%，交易时段共${visibleCandles.length}根；尾盘竞价${closingAuction.status}，15点至16点盘后${postMarket.count}根；可悬停、点按、横滑或用左右方向键查看`
          : `当前交易日1分钟K线，最新价${quote.price.toFixed(priceDigits)}，涨跌幅${quote.changePct >= 0 ? "+" : ""}${quote.changePct.toFixed(2)}%，共${candles.length}根，当前显示第${range.from + 1}至${range.to + 1}根；按住 Ctrl 或 Command 并滚轮缩放，Shift 加滚轮或横向拖动平移，也可用键盘操作`}
        style={{ touchAction: "pan-y pinch-zoom" }}
        onPointerDown={(event) => {
          if (event.isPrimary === false || dragRef.current) return;
          if (event.pointerType === "mouse" && event.button !== 0) return;
          if (fixedCnSession) {
            if (event.pointerType === "touch") {
              dragRef.current = {
                x: event.clientX,
                y: event.clientY,
                range,
                pointerId: event.pointerId,
                pointerType: event.pointerType,
                intent: "pending",
              };
            }
            return;
          }
          const intent = event.pointerType === "touch" ? "pending" : "horizontal";
          dragRef.current = {
            x: event.clientX,
            y: event.clientY,
            range,
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            intent,
          };
          if (intent === "horizontal") {
            event.currentTarget.setPointerCapture(event.pointerId);
            setIsDragging(true);
            setHover(null);
          }
        }}
        onPointerMove={(event) => {
          if (dragRef.current ? dragRef.current.pointerId !== event.pointerId : event.pointerType === "touch") return;
          if (fixedCnSession) {
            if (dragRef.current?.pointerId === event.pointerId && dragRef.current.intent === "pending") {
              dragRef.current.intent = resolveKlineDragIntent(
                event.clientX - dragRef.current.x,
                event.clientY - dragRef.current.y,
              );
              return;
            }
            if (dragRef.current?.intent === "horizontal") handlePointerMove(event, true);
            else if (event.pointerType !== "touch") handlePointerMove(event);
            return;
          }
          if (!dragRef.current || !visibleCandles.length) return handlePointerMove(event);
          if (dragRef.current.intent === "pending") {
            dragRef.current.intent = resolveKlineDragIntent(
              event.clientX - dragRef.current.x,
              event.clientY - dragRef.current.y,
            );
            if (dragRef.current.intent === "horizontal") {
              event.currentTarget.setPointerCapture(event.pointerId);
              setIsDragging(true);
              setHover(null);
            }
          }
          if (dragRef.current.intent !== "horizontal") return;
          const rect = event.currentTarget.getBoundingClientRect();
          const candleWidth = (plot.plotWidth / visibleCandles.length) * (rect.width / Math.max(size.width, 1));
          const delta = Math.round((dragRef.current.x - event.clientX) / Math.max(candleWidth, 1));
          setRange(panKlineRange(dragRef.current.range, candles.length, delta));
        }}
        onPointerUp={(event) => {
          if (fixedCnSession && !dragRef.current && event.pointerType !== "touch") return handlePointerMove(event);
          if (dragRef.current?.pointerId !== event.pointerId) return;
          if (fixedCnSession) {
            const gesture = dragRef.current;
            dragRef.current = null;
            if (gesture.intent !== "vertical") handlePointerMove(event, gesture.intent === "horizontal");
            return;
          }
          const gesture = dragRef.current;
          dragRef.current = null;
          setIsDragging(false);
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
          if (event.pointerType !== "touch" || gesture?.intent === "pending") handlePointerMove(event);
        }}
        onPointerCancel={(event) => cancelKlineDrag(event.pointerId, dragRef, setIsDragging)}
        onLostPointerCapture={(event) => cancelKlineDrag(event.pointerId, dragRef, setIsDragging)}
        onPointerLeave={(event) => { if (event.pointerType !== "touch" && !dragRef.current) setHover(null); }}
        onBlur={() => setHover(null)}
        onWheel={(event) => {
          if (fixedCnSession) return;
          const wheelIntent = getKlineWheelIntent(event);
          if (wheelIntent === "page") return;
          if (!event.defaultPrevented) return;
          const wheelDelta = wheelIntent === "pan" && Math.abs(event.deltaX) > Math.abs(event.deltaY)
            ? event.deltaX
            : event.deltaY;
          const delta = normalizeWheelDelta(wheelDelta, event.deltaMode, size.height);
          if (wheelIntent === "pan") {
            const candleDelta = wheelDeltaToKlinePan(delta, visibleCandles.length);
            if (candleDelta) setRange(panKlineRange(range, candles.length, candleDelta));
            setHover(null);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const pointerX = (event.clientX - rect.left) * (size.width / Math.max(rect.width, 1));
          setRange(zoomKlineRange({
            range,
            total: candles.length,
            deltaY: delta,
            anchorRatio: (pointerX - plot.left) / Math.max(plot.plotWidth, 1),
            minVisible: 12,
          }));
          setHover(null);
        }}
        onDoubleClick={() => { if (!fixedCnSession) setRange(rangeForLatest(candles.length, 120)); setHover(null); }}
        onFocus={() => { if (!hover && visibleEntries.length) setHover(pointFromIndex(visibleEntries.at(-1)?.index ?? 0)); }}
        onKeyDown={handleKeyDown}
        />
        {guideGroups.map(({ x, y, items, side, state }) => {
          const { guide, time } = items[0];
          const label = items.length === 1 ? guideSymbol(guide) : (side === "buy" ? "B" : "S") + "×" + items.length;
          return <button type="button" key={time} className="minute-signal-marker" style={{ left: x, top: y }}
            data-side={side} data-status={state} aria-haspopup="dialog" onClick={() => setGuideTime(time)}
            aria-label={`${time} 起 ${side === "buy" ? "买" : "卖"}点 ${items.length} 条 · ${state}`}>{label}</button>;
        })}
        <dialog className="chart-marker-list" ref={guideDialog} aria-label="分钟信号明细" onClose={() => setGuideTime("")}>
          <header>分钟信号 · {openGuides?.items.length} 条
            <button type="button" onClick={() => guideDialog.current?.close()}>关闭</button>
          </header>
          {openGuides?.items.map(({ guide, index, state, time }) => (
            <button key={time} type="button" onClick={() => {
              guideDialog.current?.close();
              canvasRef.current?.focus({ preventScroll: true });
              setHover(pointFromIndex(index));
            }}>
              <strong>{time} · {formatGuide(guide)} · {state}</strong>
              <span>{guide.reasons.join(" · ")}</span>
            </button>
          ))}
        </dialog>
        {visibleEntries.length > 0 && (
          <div className="minute-macd-legend" data-compact={size.width < 620} data-tight={size.width < 390}
            style={{ top: plot.volumeBottom + 6, height: plot.macdTop - plot.volumeBottom - 12 }}>
            <div><strong>MACD (12,26,9)</strong><span>当日初始化{paused ? " · 仅供查看" : ""}</span></div>
            <div role="status" aria-label="分钟 MACD" aria-atomic="true">
              <time>{macdEntry?.candle.time ?? selection?.time}</time>
              <span className="minute-dif">DIF <b>{macdNumber(macdEntry?.dif)}</b></span>
              <span className="minute-dea">DEA <b>{macdNumber(macdEntry?.dea)}</b></span>
              <span className={macdEntry && macdEntry.hist > 0 ? "is-up" : macdEntry && macdEntry.hist < 0 ? "is-down" : ""}>柱 <b>{macdNumber(macdEntry?.hist)}</b></span>
            </div>
          </div>
        )}
        </div>
        {hover && hoveredCandle ? (
          <div
            className="realtime-hover-card"
            data-wide-prices={widePrices}
            role="status"
            style={plot.plotWidth < 540 ? { position: "static", margin: "8px auto", boxShadow: "none" } : {
              ...(hover.x < plot.left + plot.plotWidth / 2 ? { right: plot.right + 8 } : { left: plot.left + 8 }),
              top: Math.max(plot.top + 8, Math.min(plot.volumeBottom - 274, hover.y - 48)),
            }}
          >
            <header><strong>{hoveredCandle.time}</strong><span className={hoveredChange ? hoveredChange > 0 ? "is-up" : "is-down" : ""}>较{hover.index > 0 ? "前根" : referenceLabel} {hoveredChange > 0 ? "+" : ""}{hoveredChange.toFixed(priceDigits)} · {hoveredChangePct > 0 ? "+" : ""}{hoveredChangePct.toFixed(2)}%</span></header>
            {fixedCnSession && <p>{describeCnMinuteBar(hoveredCandle, hover.index < candles.length - 1, cnReview)}</p>}
            <div><span>开 <b>{quotePrice(hoveredCandle.open, market)}</b></span><span>高 <b>{quotePrice(hoveredCandle.high, market)}</b></span><span>低 <b>{quotePrice(hoveredCandle.low, market)}</b></span><span>收 <b>{quotePrice(hoveredCandle.close, market)}</b></span></div>
            <footer><span>量 {compact(hoveredCandle.volume)}</span><span>额 {market === "US" && !hoveredCandle.amount ? "未提供" : compact(hoveredCandle.amount)}</span></footer>
            {hoveredGuide ? <p className={hoveredGuide.confidence === "watch" ? "" : hoveredGuide.type === "buy" ? "is-up" : "is-down"} style={hoveredGuide.confidence === "watch" ? { color: "var(--apple-warning)" } : undefined}><b>{formatGuide(hoveredGuide)}</b> {hoveredGuide.reasons.join(" · ")} · {minuteGuideState(hoveredGuide)}</p> : null}
          </div>
        ) : null}
      </div>
      {fixedCnSession ? (
        <>
          <div className="realtime-chart-control-dock is-session-fixed">
            <div className="realtime-session-dock" aria-label="A股固定四小时交易轴">
              <span><i className="is-morning" />上午 09:30–11:30</span>
              <span><i className="is-afternoon" />下午连续竞价 13:00–14:57</span>
              <span><i className="is-auction" />尾盘竞价 14:57–15:00</span>
              <strong>固定 240 分钟 · 不缩放</strong>
            </div>
          </div>
          <div className="realtime-session-summary" aria-label="尾盘竞价和15点至16点盘后交易情况">
            <article className="is-auction">
              <span>尾盘竞价 · 14:57–15:00</span>
              <strong>{closingAuction.price != null && `${closingAuction.price.toFixed(3)} · `}{closingAuction.status}</strong>
              <small>{closingAuction.volume != null
                ? `${closingAuction.count} 根有量 K · 量 ${compact(closingAuction.volume)} · 额 ${closingAuction.amount == null ? "未提供" : compact(closingAuction.amount)}`
                : candles.at(-1)?.time === "14:57"
                  ? describeCnMinuteBar(candles[candles.length - 1], false, cnReview)
                  : "14:57 栏属连续竞价，15:00 核验后统计"}</small>
            </article>
            <article className="is-post-market">
              <span>盘后观察 · 15:00–16:00</span>
              <strong>{postMarket.last ? postMarket.last.close.toFixed(3) : "分钟源未覆盖该段"}</strong>
              <button type="button" aria-controls="level1-after-close" onClick={() => {
                const records = document.querySelector<HTMLDetailsElement>("#level1-after-close");
                if (!records) return;
                records.open = true;
                records.querySelector("summary")?.focus({ preventScroll: true });
                records.scrollIntoView({ block: "center" });
              }}>查看盘后记录与待核验切片</button>
              <small>{postMarket.count ? `${postMarket.count} 根真实分钟 K · 量 ${compact(postMarket.volume)}` : "不补齐虚拟 K 线；仅展示数据源实际返回成交"}</small>
            </article>
          </div>
        </>
      ) : (
        <div className="realtime-chart-control-dock">
          <span>视窗缩放</span>
          <KlineViewportControls className="is-inline is-apple realtime-kline-controls" range={range} total={candles.length} minVisible={12} resetVisible={120} onRangeChange={(next) => { setRange(next); setHover(null); }} />
        </div>
      )}
    </div>
  );
}

function calculatePlot(
  candles: RealtimeMinuteCandle[],
  previousClose: number,
  currentPrice: number,
  size: { width: number; height: number },
  sessionMinuteOffsets: { fixedCnSession: boolean; offsets: number[] },
) {
  const mobileWidth = size.width <= 520;
  const { fixedCnSession, offsets } = sessionMinuteOffsets;
  const high = Math.max(previousClose, currentPrice, ...candles.map((item) => item.high));
  const left = Math.max(mobileWidth ? 58 : 72, high.toFixed(3).length * 6 + 28);
  const right = mobileWidth ? 64 : 82;
  const top = 20;
  const bottom = size.height - 28;
  const macdTop = bottom - Math.min(148, Math.round(size.height * 0.2));
  const volumeBottom = macdTop - (size.width < 390 ? 88 : size.width < 620 ? 66 : 44);
  const volumeTop = volumeBottom - Math.round(size.height * 0.11);
  const priceBottom = volumeTop - 22;
  const plotWidth = Math.max(1, size.width - left - right);
  let min = Math.min(previousClose, currentPrice, ...candles.map((item) => item.low));
  let max = high;
  if (!Number.isFinite(min) || !Number.isFinite(max)) { min = previousClose * 0.99; max = previousClose * 1.01; }
  const padding = Math.max((max - min) * 0.1, max * 0.002);
  min -= padding;
  max += padding;
  // A minute is an interval ending at its timestamp. CN has a fixed trading
  // day; US zoom changes the endpoints but must not compress missing minutes.
  const first = fixedCnSession ? 1 : offsets[0] ?? 0;
  const slots = fixedCnSession ? CN_TRADING_MINUTES : Math.max(1, (offsets.at(-1) ?? first) - first + 1);
  const minuteWidth = plotWidth / slots;
  const x = (index: number) => left + Math.max(0.5, Math.min(slots - 0.5, offsets[index] - first + 0.5)) * minuteWidth;
  const timeAt = (coordinate: number) => {
    const slot = first + Math.min(slots - 1, Math.floor((coordinate - left) / minuteWidth));
    const minute = fixedCnSession ? slot + 570 + (slot > 120 ? 90 : 0) : slot;
    return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
  };
  const y = (price: number) => top + ((max - price) / Math.max(max - min, 0.0001)) * (priceBottom - top);
  return { left, right, top, priceBottom, volumeTop, volumeBottom, macdTop, bottom, plotWidth, minuteWidth, min, max, x, y, timeAt };
}

function macdNumber(value?: number) {
  if (value == null || !Number.isFinite(value)) return "—";
  const absolute = Math.abs(value);
  return absolute > 0 && absolute < 0.001 ? value.toPrecision(3) : value.toFixed(4);
}

function drawMinuteMacd(
  context: CanvasRenderingContext2D,
  entries: MinuteChartEntry[],
  { x, left, plotWidth, macdTop, bottom }: ReturnType<typeof calculatePlot>,
  barWidth: number,
  colors: { up: string; down: string; text: string; grid: string; dif: string; dea: string },
) {
  const peak = Math.max(...entries.flatMap(({ dif, dea, hist }) => [Math.abs(dif), Math.abs(dea), Math.abs(hist)]));
  const zero = (macdTop + bottom) / 2;
  const y = (value: number) => zero - (value / (peak || 1)) * (zero - macdTop - 5);
  context.save();
  context.font = "11px ui-monospace, Menlo, monospace";
  context.textAlign = "right";
  context.fillStyle = colors.text;
  context.fillText("0", left - 12, zero + 4);
  context.strokeStyle = colors.grid;
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(left, zero);
  context.lineTo(left + plotWidth, zero);
  context.stroke();
  if (Number.isFinite(peak) && peak > 0) {
    for (const value of [peak, -peak]) {
      context.fillText(macdNumber(value), left - 12, y(value) + 4, left - 16);
    }
    context.globalAlpha = 0.68;
    entries.forEach(({ hist }, index) => {
      if (hist === 0) return;
      const end = y(hist);
      context.fillStyle = hist > 0 ? colors.up : colors.down;
      context.fillRect(x(index) - barWidth / 2, Math.min(zero, end), barWidth, Math.abs(end - zero));
    });
    context.globalAlpha = 1;
    for (const line of ["dif", "dea"] as const) {
      context.strokeStyle = colors[line];
      context.lineWidth = 1.5;
      context.beginPath();
      entries.forEach((entry, index) => {
        const value = y(entry[line]);
        if (index && entry.minuteOffset === entries[index - 1].minuteOffset + 1) context.lineTo(x(index), value);
        else {
          context.moveTo(x(index), value);
          if (entries[index + 1]?.minuteOffset !== entry.minuteOffset + 1) {
            // A lone observed minute still has a value, but no line across the gap.
            context.arc(x(index), value, 0.75, 0, Math.PI * 2);
          }
        }
      });
      context.stroke();
    }
  }
  context.restore();
}

function summarizeMinuteWindow(candles: RealtimeMinuteCandle[]) {
  return {
    count: candles.length,
    last: candles.at(-1) ?? null,
    volume: candles.reduce((sum, candle) => sum + candle.volume, 0),
    amount: candles.reduce((sum, candle) => sum + candle.amount, 0),
  };
}

function quotePrice(value: number, market: StockMarket) {
  return Number.isFinite(value) && value > 0 ? value.toFixed(market === "US" && (value < 1 || Number(value.toFixed(3)) !== value) ? 4 : 3) : "—";
}

function RealtimeMetric({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return <div className="realtime-metric"><span>{label}{unit && `（${unit}）`}</span><strong>{value}</strong></div>;
}

function orderTotal(levels: RealtimeSnapshot["bids"]) {
  // A truncated side cannot establish a five-level total or imbalance.
  return levels.length === 5 ? levels.reduce((sum, item) => sum + item.volume, 0) : null;
}

function OrderBook({ snapshot, status }: { snapshot: RealtimeSnapshot; status?: string }) {
  const { bids, asks, price, previousClose, change } = snapshot;
  const usable = [bids, asks].every(levels => Array.isArray(levels) && levels.length <= 5
    && levels.every((item, index) => Number.isInteger(item?.level) && item.level > (levels[index - 1]?.level ?? 0)
      && item.level <= 5 && Number.isFinite(item.price) && item.price >= 0 && Number.isSafeInteger(item.volume)
      && item.volume >= 0 && (item.price > 0 || !item.volume)));
  const peak = usable ? Math.max(0, ...[...bids, ...asks].map(item => item.volume)) : 0;
  if (!peak) return <aside className="orderbook-card"><div className="realtime-empty">
    <strong>五档盘口暂不可用</strong><p>{usable ? "本次快照未返回有效挂单量。" : "盘口档位或挂单量异常，等待刷新。"}</p>
  </div></aside>;
  const bid = orderTotal(bids);
  const ask = orderTotal(asks);
  const imbalance = bid != null && ask != null && bid + ask > 0 ? (bid - ask) / (bid + ask) * 100 : null;
  return <aside className="orderbook-card" aria-label="五档买卖盘">
    <div className="orderbook-heading">
      <div><strong>五档买卖盘</strong><span>{status} · {snapshot.time || "时间未提供"}</span></div>
      <span className={imbalance ? imbalance > 0 ? "is-up" : "is-down" : ""}>委比 {imbalance == null ? "—" : `${imbalance > 0 ? "+" : ""}${imbalance.toFixed(1)}%`}</span>
    </div>
    <div className="orderbook-columns"><span>档位</span><span>价格（元）</span><span>挂单量（股）</span></div>
    <div className="orderbook-levels asks">
      {[...asks].reverse().map(item => <OrderLevel key={item.level} side="卖" {...item} peak={peak} />)}
    </div>
    <div className="orderbook-mid">
      <strong className={change ? change > 0 ? "is-up" : "is-down" : ""}>{price.toFixed(3)}</strong>
      <span>昨收 {previousClose.toFixed(3)}</span>
    </div>
    <div className="orderbook-levels bids">
      {bids.map(item => <OrderLevel key={item.level} side="买" {...item} peak={peak} />)}
    </div>
    <div className="orderbook-totals">
      <div><span>买五合计</span><strong>{bid == null ? "—" : compact(bid)}</strong></div>
      <div><span>卖五合计</span><strong>{ask == null ? "—" : compact(ask)}</strong></div>
    </div>
    <p className="orderbook-caption">{imbalance == null && "档位不完整，委比待核验。"}条长按买卖盘最大单档挂单量对比，挂单尚未成交。</p>
  </aside>;
}

function OrderLevel({ side, level, price, volume, peak }: { side: "买" | "卖"; level: number; price: number; volume: number; peak: number }) {
  const valid = price > 0 && Number.isFinite(volume) && volume > 0;
  return <div>
    <span className={side === "买" ? "is-up" : "is-down"}>{side}{level}</span>
    <strong>{quotePrice(price, "CN")}</strong>
    <em title={valid ? `${volume.toLocaleString("zh-CN")} 股` : undefined}>
      {valid && <i aria-hidden="true" style={{ width: `${volume / peak * 100}%` }} />}
      {valid ? compact(volume) : "—"}
    </em>
  </div>;
}

function compact(value: number) {
  return new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 2 }).format(value);
}

function formatFetchedAt(value: string, market: StockMarket) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "时间未核验";
  const { date: day, time } = exchangeClock(market, date);
  return `${day} ${time} ${market === "US" ? "美东时间" : "北京时间"}`;
}
