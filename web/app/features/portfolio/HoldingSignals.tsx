"use client";

import { useEffect, useRef, useState } from "react";
import { build, briefSchema, qualitySchema } from "../../lib/monitorContract";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import SignalInspection from "../../components/SignalInspection";
import { reviewHoldingMinute } from "./holdingRowEvidence";
import { groupRepeatedSignals, selectTimelineCategory, signalArrival, timelineCategories, type TimelineCategory, type SignalTimelineFilters, type SignalTimelinePage, type TimelineRecord } from "../../lib/holdingSignalTimeline";
import { describeQuote, exchangeClock } from "../../lib/quoteEvidence";
import { confirmationDelivery, minuteTimingLabel, summarizeMinuteLatency } from "../../lib/holdingSignalLatency";
import { currencyOf, marketOf, stockRouteKey, stockStorageKey, type StockMarket } from "../../lib/security";
import type { WatchlistStock } from "../../lib/watchlist";
import { formatUnitPrice } from "./formatting";
import AnnouncementAlignment from "./AnnouncementAlignment";
import TimelineReplay from "./TimelineReplay";
import { exportHoldingSignalCsv, signalCoverageLabels } from "./holdingSignalCsv";
import type { PortfolioQuote } from "./types";
import { readSignalPages, useSignalTimelinePages, type useHoldingSignalTimeline } from "./useHoldingSignalTimeline";
import styles from "./HoldingSignals.module.css";

const defaultFilters: SignalTimelineFilters = { scope: "today", market: "", stockKey: "", period: "", side: "", state: "", view: "all" };

function historicalStock(stockKey: string): WatchlistStock {
  const market = stockKey.startsWith("US:") ? "US" : "CN";
  const code = market === "US" ? stockKey.slice(3) : stockKey;
  return { code, name: code, market, addedAt: "" };
}

function signalExportName(filters: SignalTimelineFilters, dates: SignalTimelinePage["tradeDates"]) {
  if (filters.scope === "all") return "持仓信号-全部日期.csv";
  const market = filters.market || (filters.stockKey && marketOf(historicalStock(filters.stockKey)));
  const markets: StockMarket[] = market ? [market] : ["CN", "US"];
  const period = markets.map(item => `${item}-${dates[item] || "交易日待核验"}`).join("_");
  return `持仓信号-${period}.csv`;
}

function marketTime(market: StockMarket, stamp: string) {
  const { date, time } = exchangeClock(market, new Date(stamp));
  return `${date} ${time} ${market === "US" ? "美东时间" : "北京时间"}`;
}

function delayText(ms: number | null) {
  if (ms == null) return "未知";
  if (ms < 1000) return `${ms} 毫秒`;
  return ms < 60_000 ? `${+(ms / 1000).toFixed(1)} 秒` : `${+(ms / 60_000).toFixed(1)} 分`;
}

// A viewport observation is local to this mounted account timeline. It is
// neither a human read receipt nor proof of visibility on another device.
function TimelineVisibility({ id, market, visible, notifiedAt }: {
  id: string; market: StockMarket; visible: Map<string, string>; notifiedAt?: string | null;
}) {
  const target = useRef<HTMLElement>(null);
  const [stamp, setStamp] = useState(() => visible.get(id));
  useEffect(() => {
    const node = target.current;
    if (stamp || !node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (document.visibilityState !== "visible" || !entries.some(entry => entry.isIntersecting && entry.intersectionRatio > 0)) return;
      const time = visible.get(id) ?? new Date().toISOString();
      visible.set(id, time);
      setStamp(time);
      observer.disconnect();
    });
    const observe = () => {
      observer.disconnect();
      if (document.visibilityState === "visible") observer.observe(node);
    };
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => { observer.disconnect(); document.removeEventListener("visibilitychange", observe); };
  }, [id, stamp, visible]);
  return <small ref={target}>本页时间线首次可见 {stamp ? marketTime(market, stamp) : "未记录"} · 通知送达 {notifiedAt ? marketTime(market, notifiedAt) : "未知"}</small>;
}

function TimelineLatency({ records, historical }: { records: TimelineRecord[]; historical: TimelineRecord[] }) {
  const { minutes, confirmed, initial, rows, stages, timing, events, audit } = summarizeMinuteLatency(records);
  if (!minutes) return null;
  const { counts, lateStage } = timing;
  const historicalConfirmed = historical.filter(({ record }) => record.period === "1m" && record.firstConfirmedAt).length;
  return <details className={styles.latency}>
    <summary>已加载 · 分钟时效与撤回 · 首次确认 {confirmed}/{minutes} 条，其中补录或晚到 {historicalConfirmed} 条</summary>
    <p>按已加载且符合筛选的分钟记录统计，每根只取首次确认，含随后撤回的记录。
      初始化补录 {initial} 条，缺口补采、重传或撤回 {events.length} 次。同一条记录可发生多次变更。
      上游未提供信号生成时间，以触发 K 线结束时刻为起点。本机可用指进入同步队列，账户接收指服务器收到请求。旧记录缺时间或时钟顺序异常时，该段不计。</p>
    <p>同一证券同秒接收双向首次确认 {audit.mixed} 条 · 无独立首次确认 {audit.missingConfirmation} 条 ·
      缺规则版本 {audit.missingRule} 条 · 确认后撤销 {audit.withdrawn} 条。双向按账户接收秒统计，不能据此推断成交顺序。</p>
    <p>触发 K 结束后 120 秒内账户接收首确 {counts["on-time"]} 条 · 超时 {counts.late} 条 · 时效未知 {counts.unknown} 条 ·
      历史补录 {counts.initial + counts.gap} 条。首确经重传 {timing.retried} 条，单独标记。</p>
    {counts.late > 0 && <p>首次超窗环节 · 首现 {lateStage.firstSeen} · 确认快照 {lateStage.confirmation} ·
      计算完成 {lateStage.calculation} · 入队 {lateStage.enqueue} · 账户接收 {lateStage.receipt} ·
      确认至入队间缺计算时刻 {lateStage.unsplit}。确认快照至计算完成包括等待其他数据的时间。</p>}
    <div className={styles.latencyTable} role="region" aria-label="分钟信号各环节时延" tabIndex={0}>
      <table>
        <thead><tr><th>环节</th><th>样本</th><th>未知</th><th>中位数</th><th>P95</th><th>最长</th></tr></thead>
        <tbody>{[...rows, ...stages].map((row) => <tr key={row.label}>
          <th scope="row">{row.label}</th><td>{row.count}</td><td>{row.missing}</td>
          <td>{delayText(row.p50)}</td><td>{delayText(row.p95)}</td><td>{delayText(row.max)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    {events.length ? <ol aria-label="缺口补采、同步重传与撤回记录">{events.map(({ entry, change }) => {
      const market = marketOf(historicalStock(entry.stockKey));
      return <li key={`${entry.timelineKey}:${change.at}`}>
        {entry.stockKey} · {entry.record.date} {entry.record.time} · {change.backfill === "gap" ? "缺口补采 · " : ""}{change.retried ? "同步重传 · " : ""}
        {change.from || "首次记录"} → {change.to} · 观测 {marketTime(market, change.at)} · 接收 {change.receivedAt ? marketTime(market, change.receivedAt) : "未知"}
      </li>;
    })}</ol> : null}
  </details>;
}

export default function HoldingSignals({ userId, stocks, quotes, sync, active, onOpen }: {
  userId?: string;
  stocks: WatchlistStock[];
  quotes: Record<string, PortfolioQuote>;
  sync: ReturnType<typeof useHoldingSignalTimeline>;
  active: boolean;
  onOpen: (code: string, order: string[], minute: boolean) => void;
}) {
  const { overview, syncError, overviewFailed, delivery, busy, act } = sync;
  const [filters, setFilters] = useState(defaultFilters);
  const [category, setCategory] = useState<TimelineCategory>("");
  const [visible] = useState(() => new Map<string, string>());
  const [showHistorical, setShowHistorical] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [exportState, setExportState] = useState<"idle" | "loading" | "error">("idle");
  const exportRequest = useRef<AbortController | null>(null);
  const { page, loading, failed, older, retry } = useSignalTimelinePages(userId, filters, timelineOpen && active, overview);

  useEffect(() => () => exportRequest.current?.abort(), []);
  useEffect(() => {
    if (!active) return;
    const revealTimeline = () => {
      if (window.location.hash === "#holding-signals") setTimelineOpen(true);
    };
    const frame = requestAnimationFrame(revealTimeline);
    window.addEventListener("hashchange", revealTimeline);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", revealTimeline);
    };
  }, [active]);

  const byKey = new Map(stocks.map((stock) => [stockStorageKey(stock), stock]));
  const catalog = [...new Set([...byKey.keys(), ...(page?.stockKeys ?? []), ...(page?.coverage.map(item => item.stockKey) ?? [])])].sort();
  const order = stocks.map(stockRouteKey);
  const { counts, recent, historical, selected } = selectTimelineCategory(page?.records ?? [], category);
  // While the next snapshot loads, keep the counters and the rows on one read watermark.
  const status = timelineOpen && page ? page : overview;
  const dates = status?.tradeDates;
  const updating = !!page && !!overview && page.version !== overview.version;
  const historicalUnread = historical.filter(entry => entry.revision > (page?.readThrough ?? 0)).length;

  function filter<K extends keyof SignalTimelineFilters>(key: K, value: SignalTimelineFilters[K]) {
    setFilters((previous) => ({ ...previous, [key]: value }));
  }

  async function download() {
    if (!userId || exportRequest.current) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExportState("loading");
    try {
      const { page: entireSelection } = await readSignalPages(userId, filters, controller.signal, Infinity);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(new Blob([exportHoldingSignalCsv(entireSelection, filters, category, new Date(), visible)], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = signalExportName(filters, entireSelection.tradeDates);
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportState("idle");
    } catch {
      if (!controller.signal.aborted) setExportState("error");
    } finally {
      exportRequest.current = null;
    }
  }

  function renderEntry(entry: TimelineRecord) {
    const { stockKey, record, source, reversal, sameDirection, atClose, revision } = entry;
    const { firstSeen, historical } = signalArrival(entry);
    const delivery = confirmationDelivery(entry);
    const stock = byKey.get(stockKey) ?? historicalStock(stockKey);
    const key = stockRouteKey(stock);
    const quote = quotes[stockKey];
    const latestQuote = describeQuote(quote, marketOf(stock));
    const annotation = [
      historical ? "补录或迟到，仅供复盘" : record.period === "1m" && record.state === "confirmed"
        && (!delivery.receivedAt || !delivery.availableAt || !record.ruleVersion) ? "时钟或版本证据不足，仅供复盘" : "",
      revision > (page?.readThrough ?? 0) ? "未读" : "", record.recoveredAt ? "曾恢复" : "", reversal, sameDirection ? "同方向续发" : "",
      record.changes[0]?.backfill === "initial" ? "初始化补录" : record.changes[0]?.backfill === "gap" ? "缺口补采" : "",
      atClose ? (record.period === "1d" ? "日 K 收盘确认" : "分钟末根确认") : "",
    ].filter(Boolean).join(" · ");
    return <div className={styles.timelineEntry} data-portfolio-key={entry.timelineKey}>
      <button type="button" className={styles.ticker} onClick={() => onOpen(key, order.includes(key) ? order : [...order, key], record.period === "1m")}>
        {stock.name}{stock.name !== stock.code ? ` ${stock.code}` : ""}
      </button>
      <div className={styles.evidence}>
        <small>触发 K 线 {record.date} {record.time} {marketOf(stock) === "US" ? "美东时间" : "北京时间"} · 首次观测 {firstSeen ? marketTime(marketOf(stock), firstSeen) : "未知"}</small>
        {record.period === "1m" && <small>首次计算完成 {delivery.timing.firstEvaluatedAt
          ? marketTime(marketOf(stock), delivery.timing.firstEvaluatedAt) : "未知"}</small>}
        {record.period === "1m" && record.firstConfirmedAt ? <>
          <dl className={styles.eventTimes}>
            <div><dt>首次确认快照{record.confirmationSource === "derived" && "（推算）"}</dt><dd>{marketTime(marketOf(stock), record.firstConfirmedAt)}</dd></div>
            <div><dt>首次确认后本机可用</dt><dd>{delivery.availableAt ? marketTime(marketOf(stock), delivery.availableAt) : "未知"}</dd></div>
            <div><dt>账户接收</dt><dd>{delivery.receivedAt ? marketTime(marketOf(stock), delivery.receivedAt) : "未知"}</dd></div>
            <div><dt>最近复核</dt><dd>{record.lastReviewedAt ? marketTime(marketOf(stock), record.lastReviewedAt) : "未知"}</dd></div>
          </dl>
          <small>{delivery.deliveryStatus} · 距触发 {delayText(delivery.arrivalMs)} · {minuteTimingLabel(delivery.timing)}
            {delivery.retried ? " · 同步重传" : ""}{delivery.timing.noticeLate ? " · 系统通知超窗送达" : ""}
            {" · "}首确计算完成 {delivery.evaluatedAt ? marketTime(marketOf(stock), delivery.evaluatedAt) : "未知"}</small>
        </> : null}
        {record.period === "1m" && record.firstConfirmedAt && <TimelineVisibility key={entry.timelineKey + record.firstConfirmedAt}
          id={entry.timelineKey + "|" + record.firstConfirmedAt} market={marketOf(stock)} visible={visible} notifiedAt={entry.notifiedAt} />}
        <SignalInspection signal={record} currency={currencyOf(stock)} source={source} annotation={annotation}
          minuteSeries={quote?.minuteSignals} minuteReview={reviewHoldingMinute(record, quote, marketOf(stock))} />
        <small>最新报价 {quote?.price != null && quote.price > 0
          ? `${formatUnitPrice(quote.price, currencyOf(stock))} · ${latestQuote.label} · ${latestQuote.stamp} · ${latestQuote.source || "来源未知"}` : "暂未取得"}</small>
        <AnnouncementAlignment stockKey={stockKey} date={record.date} time={record.time} />
      </div>
    </div>;
  }

  function signalList(records: TimelineRecord[]) {
    const groups = groupRepeatedSignals(records);
    return <ol className={styles.groups}>
        {groups.map(({ first, repeats }) => <li key={first.timelineKey} data-reversal={first.reversal || undefined}>
          {renderEntry(first)}
          {repeats.length ? <details className={styles.repeated} open={expanded[first.timelineKey] ?? expandAll}
            onToggle={(event) => {
              const open = event.currentTarget.open;
              if (open !== (expanded[first.timelineKey] ?? expandAll)) setExpanded((current) => ({ ...current, [first.timelineKey]: open }));
            }}>
            <summary>{repeats.length} 条同方向续发</summary>
            {repeats.map((entry) => <div key={entry.timelineKey}>{renderEntry(entry)}</div>)}
          </details> : null}
        </li>)}
      </ol>;
  }

  return <section className={styles.panel} aria-label="持仓信号时间线" id="holding-signals">
    <details className={styles.timeline} open={timelineOpen} onToggle={(event) => {
      const timeline = event.currentTarget;
      setTimelineOpen(timeline.open);
      // A jump to the collapsed timeline can leave its first controls below the fold.
      if (timeline.open && window.matchMedia("(min-width: 821px)").matches
        && timeline.getBoundingClientRect().top > window.innerHeight / 2) {
        timeline.scrollIntoView({ block: "start" });
      }
    }}>
      <summary>持仓信号时间线 · 含自选观察记录
        {syncError && <strong role="status"> · 采集同步失败{delivery?.pending ? `，${delivery.pending} 批待确认` : ""}</strong>}
        {delivery?.storageUnavailable && <strong> · 本地暂存不可用</strong>}
        {failed && <strong> · 时间线读取失败</strong>}
        {status?.unreadByKind && ` · 全账户未读 ${status.unread} 条，实时新增 ${status.unreadByKind.fresh} 条`}
      </summary>
      {(syncError || delivery?.storageUnavailable) && <p role="status">
        {overviewFailed && "账户概览刷新失败，已显示的计数可能过期。"}
        {delivery?.sessionChanged && "登录状态已变化，请重新登录原账户。"}
        {delivery?.storageUnavailable && "浏览器无法可靠暂存，关闭本页可能丢失未送达的观察。"}
        {delivery?.temporary && "部分观察暂未确认，会自动重试。"}
        {!!delivery?.unconfirmed && `${delivery.unconfirmed} 批回执不匹配。`}
        {!!delivery?.unreadable && `${delivery.unreadable} 批密文无法读取，已保留，请核对账户密钥。`}
        {!!delivery?.rejected && `${delivery.rejected} 批被拒绝，已暂停自动重发。修正原因后请手动重试。`}
        {!!delivery?.pending && <>待确认 {delivery.pending} 批
          {delivery.oldest && `，最早入队 ${marketTime("CN", delivery.oldest)}`}，涉及 {delivery.stocks.join("、")}。
        </>}
        {syncError && <button type="button" className={styles.more} disabled={busy} onClick={() => void act("retry")}>重试同步</button>}
      </p>}
      {status?.unreadByKind && <div className={styles.overview}>
        <div><strong>全账户 {status.accountTotal} 条</strong> · 未读 {status.unread} 条</div>
        <div><strong>当日 {status.todayTotal} 条</strong> · 未读 {status.todayUnread} 条</div>
        {dates && <span>A 股 {dates.CN || "交易日待核验"} · 美股 {dates.US || "交易日待核验"}</span>}
        <details>
          <summary>全账户未读分类 · 不受筛选影响</summary>
          <p>按以下顺序归类，每条只计一次。撤销 {status.unreadByKind.withdrawn} · 失效 {status.unreadByKind.invalid} · 恢复 {status.unreadByKind.recovery}
            {" · "}补录或晚到 {status.unreadByKind.history} · 实时新增 {status.unreadByKind.fresh} · 其他或证据不足 {status.unreadByKind.other}</p>
        </details>
      </div>}
      {updating && <p role="status">账户与列表版本不同，当前显示列表快照。同步后可标记已读。</p>}
      <details className={styles.latency}>
        <summary>本机盯盘质量 · 按市场日核对覆盖与送达</summary>
        <p>页面版本 {build.commit?.slice(0, 10) ?? "未知"}{build.dirty && "（含本地变更）"} · 构建 {build.builtAt ?? "未知"}
          <br />{briefSchema} · {qualitySchema} · 调度 {build.scheduler ?? "未知"}</p>
        <p>运行 <code>node web/scripts/monitor.mjs --version</code> 对照 Worker 启动时间、调度版本和心跳。</p>
        <p>已配置本机盯盘的用户可在项目根目录运行 <code>node web/scripts/monitor.mjs --quality</code>。
          只读概览按北京和美东日期统计，隐藏证券与金额，不改变已读状态。</p>
        <p>分钟覆盖按当前持仓核对，含页面与后台采集。送达按全账户当天分钟记录核对，含自选，不受这里的筛选和分页影响。
          账户接收和系统通知分别计时，缺回执时送达未知。展开下方采集覆盖和分钟时效可核对明细。</p>
      </details>
      {timelineOpen && userId ? <TimelineReplay key={userId} userId={userId} /> : null}
      <div className={styles.controls} role="group" aria-label="时间线范围">
        <button type="button" aria-pressed={filters.scope === "today"} onClick={() => filter("scope", "today")}>仅看当日</button>
        <button type="button" aria-pressed={filters.scope === "all"} onClick={() => filter("scope", filters.scope === "all" ? "today" : "all")}>含历史交易日</button>
        <button type="button" aria-pressed={filters.view === "unread"} onClick={() => filter("view", filters.view === "unread" ? "all" : "unread")}>只看未读</button>
        <button type="button" aria-pressed={filters.view === "important"} onClick={() => filter("view", filters.view === "important" ? "all" : "important")}>只看反转／收盘确认</button>
      </div>
      <div className={`${styles.controls} ${styles.filters}`} role="group" aria-label="筛选信号">
        <label>市场<AppSelect value={filters.market} onChange={(event) => setFilters((current) => ({ ...current, market: event.target.value as SignalTimelineFilters["market"], stockKey: "" }))}>
          <SelectOption value="">全部市场</SelectOption><SelectOption value="CN">A 股</SelectOption><SelectOption value="US">美股</SelectOption>
        </AppSelect></label>
        <label>股票<AppSelect value={filters.stockKey} onChange={(event) => filter("stockKey", event.target.value)}>
          <SelectOption value="">全部股票</SelectOption>
          {catalog.filter((key) => !filters.market || marketOf(historicalStock(key)) === filters.market).map((key) =>
            <SelectOption key={key} value={key}>{byKey.get(key)?.name ?? ""} {key}</SelectOption>)}
        </AppSelect></label>
        <label>方向<AppSelect value={filters.side} onChange={(event) => filter("side", event.target.value as SignalTimelineFilters["side"])}>
          <SelectOption value="">全部方向</SelectOption><SelectOption value="B">B 买入信号</SelectOption><SelectOption value="S">S 卖出信号</SelectOption><SelectOption value="b">b 观察</SelectOption>
        </AppSelect></label>
        <label>周期<AppSelect value={filters.period} onChange={(event) => filter("period", event.target.value as SignalTimelineFilters["period"])}>
          <SelectOption value="">全部周期</SelectOption><SelectOption value="1m">分钟 K</SelectOption><SelectOption value="1d">日 K</SelectOption>
        </AppSelect></label>
        <label>确认状态<AppSelect value={filters.state} onChange={(event) => filter("state", event.target.value as SignalTimelineFilters["state"])}>
          <SelectOption value="">全部状态</SelectOption><SelectOption value="confirmed">已确认</SelectOption><SelectOption value="forming">形成中</SelectOption><SelectOption value="watch">观察</SelectOption><SelectOption value="withdrawn">已撤销</SelectOption>
        </AppSelect></label>
      </div>
      {page && <p role="status" className={styles.resultCount}>当前筛选（{filters.scope === "today" ? "当日" : "全部交易日"}）共 {page.total} 条，未读 {page.matchingUnread} 条
        {" · "}<strong>已加载 {page.records.length}/{page.total} 条</strong>{page.next ? " · 还有记录未加载" : ""}</p>}
      {timelineOpen && page && !selected.length && !failed && !loading && <p className={styles.empty}>
        {page.next ? "已加载记录中暂无匹配，可加载更早记录。"
          : !page.accountTotal ? "账户尚未留存信号。可在上方分钟回放中查看独立样例。"
            : !page.todayTotal && filters.scope === "today" ? "当日暂无留存信号，选择“含历史交易日”可查看以往记录。"
              : "没有符合当前筛选的信号，可清空筛选后重试。"}
      </p>}
      <div className={styles.controls} role="group" aria-label="已加载信号分类">
        {(category || !!page?.records.length) && (Object.keys(timelineCategories) as (keyof typeof timelineCategories)[]).map((key) =>
          <button key={key} type="button" aria-pressed={category === key} onClick={() => {
            setCategory(category === key ? "" : key);
            setShowHistorical(category !== key);
          }} disabled={!page}>{timelineCategories[key]} {page ? counts[key] : "—"}</button>)}
        <button type="button" onClick={() => { setFilters(defaultFilters); setCategory(""); setShowHistorical(false); }}>清空筛选</button>
      </div>
      {!!page?.records.length && <p>已加载 · {category ? timelineCategories[category] : "全部分类"} {selected.length} 条 · 补录或晚到 {historical.length} 条
        （已读 {historical.length - historicalUnread}，未读 {historicalUnread}）。分类可重叠，导出包含全部匹配页。</p>}
      <details className={styles.coverage}>
        <summary>哪些记录属于补录或晚到？</summary>
        <p>包括初始化补录、缺口补采及首次确认到达晚于触发 K 线超过 2 分钟的记录。未确认看首次到达，旧数据缺接收时间时按观测估算，时间未知不计新增。</p>
      </details>
      {timelineOpen ? <TimelineLatency records={selected} historical={historical} /> : null}
      {page && filters.scope === "today" ? <TimelineCoverage page={page} keys={catalog} stocks={byKey} filters={filters} /> : null}
      {filters.scope === "all" ? <p>历史记录来自账号留存。早期时段缺少逐段采集证据时，覆盖未知。</p> : null}
      {failed ? <p role="status">时间线读取失败。<button type="button" className={styles.more} onClick={retry}>重试读取</button></p> : null}
      <div className={styles.controls}>
        {selected.length > 0 && <button type="button" aria-pressed={expandAll} onClick={() => { setExpandAll((open) => !open); setExpanded({}); }}>{expandAll ? "折叠同方向续发" : "展开全部"}</button>}
        {userId && <a download href={`/api/holding-signals?archive=1&userId=${encodeURIComponent(userId)}`}>下载全部原始信号与校验清单</a>}
        <button type="button" disabled={!page || exportState === "loading"} onClick={() => void download()}>{exportState === "loading" ? "正在导出…" : "导出筛选结果 CSV"}</button>
        <button type="button" disabled={!overview?.unread || busy || updating} onClick={() => void act("mark")}>全账户标记已读</button>
      </div>
      {exportState === "error" ? <p role="status">CSV 导出失败，请重试。</p> : null}
      {timelineOpen && recent.length ? signalList(recent) : null}
      {timelineOpen && historical.length ? <details className={styles.coverage} open={showHistorical}
        onToggle={(event) => setShowHistorical(event.currentTarget.open)}>
        <summary>已加载 · 补录或晚到 {historical.length} 条，未读 {historicalUnread} 条</summary>
        {showHistorical ? signalList(historical) : null}
      </details> : null}
      {loading && timelineOpen ? <p role="status">{page ? "正在加载更早记录…" : "正在读取已保存记录…"}</p> : null}
      {page?.next && timelineOpen ? <button className={styles.more} type="button" disabled={loading || failed} onClick={older}>加载更早记录</button> : null}
    </details>
  </section>;
}

function TimelineCoverage({ page, keys, stocks, filters }: {
  page: SignalTimelinePage;
  keys: string[];
  stocks: Map<string, WatchlistStock>;
  filters: SignalTimelineFilters;
}) {
  const coverage = new Map(page.coverage.map((entry) => [`${entry.stockKey}:${entry.period}`, entry]));
  const periods = filters.period ? [filters.period] : ["1m", "1d"];
  const selectedKeys = filters.stockKey ? [filters.stockKey] : keys;
  const summaryMarket = filters.market || (filters.stockKey && marketOf(historicalStock(filters.stockKey))) || "CN";
  const subjects = selectedKeys.filter((key) => !filters.market || marketOf(historicalStock(key)) === filters.market);
  const observed = subjects.flatMap(key => periods.flatMap(period => coverage.get(`${key}:${period}`) ?? []));
  const newest = observed.reduce((latest, entry) => entry.updatedAt > latest ? entry.updatedAt : latest, "");
  const counts = observed.flatMap((entry) => entry.spans);
  const hasGap = counts.some((span) => span.state === "missing");
  const supportedSeries = subjects.length * periods.length;
  const hasUnknown = observed.length < supportedSeries || observed.some(entry => !entry.spans.length) || counts.some(span => span.state === "unknown");
  return <details className={styles.coverage}>
    <summary>采集覆盖{newest ? ` · 最近更新 ${marketTime(summaryMarket, newest)}` : ""}
      {hasGap ? " · 有未采集时段" : ""}{hasUnknown ? " · 存在覆盖未知" : ""}</summary>
    <p>按证券和周期核验，{observed.length}/{supportedSeries} 组有采集记录。缺少采集记录时无法判断有无信号。</p>
    {subjects.length ? <ul>{subjects.flatMap((key) => {
      const stock = stocks.get(key) ?? historicalStock(key);
      const market = marketOf(stock);
      return periods.map((period) => {
        const series = coverage.get(`${key}:${period}`);
        return <li key={`${key}:${period}`}>
          <strong>{stock.name} {stock.code} · {period === "1m" ? "分钟 K" : "日 K"}</strong>
          {series ? <>
            <small>{series.date} · {series.from ? `已评估 ${series.from}–${series.through}` : "覆盖未知"} · 更新 {marketTime(market, series.updatedAt)}</small>
            {series.spans.length ? <ul className={styles.coverageSpans}>{series.spans.map((span) => <li key={span.from} data-state={span.state}>
              {span.from}{span.from !== span.through ? `–${span.through}` : ""} · {signalCoverageLabels[span.state]}
            </li>)}</ul> : null}
          </> : <small>覆盖未知 · 未取得采集记录</small>}
        </li>;
      });
    })}</ul> : <p>暂无可核验的证券采集记录。</p>}
  </details>;
}
