"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { holdingReturnPercent } from "../features/portfolio/formatting";
import { workspaceNavigationEvent } from "../lib/workspaceNavigation";
import type { EarningsCheck } from "../features/portfolio/earningsChecks";
import type { EarningsRecorderState } from "../hooks/usePortfolioEarningsRecorder";
import type { StockHoldings } from "../lib/holdings";
import { currencyOf, type StockCurrency } from "../lib/security";
import {
  earningsCalendar, earningsDayReturn, earningsMarketDate, isFinalEarningsDay, isRetainedEarningsDay, summarizeEarnings,
  type EarningsDay,
} from "../lib/portfolioEarnings";
import styles from "./PortfolioEarnings.module.css";

function subscribeLocation(notify: () => void) {
  window.addEventListener("popstate", notify);
  window.addEventListener(workspaceNavigationEvent, notify);
  return () => {
    window.removeEventListener("popstate", notify);
    window.removeEventListener(workspaceNavigationEvent, notify);
  };
}

function locationHref() {
  return typeof window !== "undefined" ? window.location?.href ?? "" : "";
}

function validMonth(month: string, currentMonth: string) {
  return /^\d{4}-(?:0[1-9]|1[0-2])$/.test(month) && month >= "0001-01" && month <= currentMonth;
}

export default function PortfolioEarnings({ holdings, recorder, review }: {
  holdings: StockHoldings;
  recorder: EarningsRecorderState;
  review?: {
    checksFor: (day: EarningsDay) => EarningsCheck[];
    openHolding: (key: string) => void;
    openPrice: (key: string) => void;
    executions: (day: EarningsDay) => ReactNode;
  };
}) {
  const { history: observed, now, storageError } = recorder;
  const href = useSyncExternalStore(subscribeLocation, locationHref, () => "");
  const params = href ? new URL(href).searchParams : null;
  const [localPeriod, setLocalPeriod] = useState<{ currency: StockCurrency; month: string }>();
  const [selection, setSelection] = useState<{ currency: StockCurrency; date: string; focusSnapshot: boolean } | null>(null);
  const snapshot = useRef<HTMLDivElement>(null);
  const [downloadFailed, setDownloadFailed] = useState(false);

  // Only an explicit selection should move the page. Quote refreshes can update the same snapshot.
  useEffect(() => {
    if (!selection || !snapshot.current) return;
    if (selection.focusSnapshot) snapshot.current.focus({ preventScroll: true });
    snapshot.current.scrollIntoView({ block: selection.focusSnapshot ? "center" : "nearest" });
  }, [selection]);

  const availableCurrencies = (["CNY", "USD"] as StockCurrency[]).filter((currency) =>
    Object.values(holdings).some((holding) => currencyOf(holding) === currency)
    || observed.days.some((day) => day.currency === currency));
  const market = params?.get("earningsMarket");
  const preferred = params ? market === "US" ? "USD" : market === "CN" ? "CNY" : null : localPeriod?.currency;
  const currency = preferred ?? availableCurrencies[0] ?? "CNY";
  const today = now ? earningsMarketDate(currency, now) : "";
  const currentMonth = today.slice(0, 7);
  const selectedMonth = (params ? params.get("earningsMonth") : localPeriod?.month) ?? "";
  const month = validMonth(selectedMonth, currentMonth) ? selectedMonth : currentMonth;
  const summary = summarizeEarnings(observed.days, currency, month);
  const lifetime = summarizeEarnings(observed.days, currency);
  const todayRow = observed.days.find((row) => row.currency === currency && row.date === today);
  const current = recorder.current[currency];
  const retained = todayRow && isRetainedEarningsDay(todayRow, current);
  const positions = Object.values(holdings).filter((holding) => currencyOf(holding) === currency).length;
  const latest = lifetime.rows.at(-1);
  const dailyPct = earningsDayReturn(latest);
  const closeThrough = lifetime.rows.findLast(row => isFinalEarningsDay(row))?.date;
  const months = [...new Set(lifetime.rows.map(row => row.date.slice(0, 7)))].reverse().slice(0, 12)
    .map(item => ({ item, ...summarizeEarnings(lifetime.rows, currency, item) }));
  const magnitude = Math.max(0, ...months.map(item => Math.abs(item.profit ?? 0)));
  const rows = new Map(summary.rows.map((row) => [row.date, row]));
  const selected = rows.get(selection?.currency === currency ? selection.date : "") ?? rows.get(today) ?? summary.rows.at(-1);
  const selectedReturn = earningsDayReturn(selected);
  const checks = review && selected?.profit === null ? review.checksFor(selected) : [];
  const latestIssue = observed.days.reduce<EarningsDay | undefined>((latest, row) =>
    row.priceIssue && (!latest || Date.parse(row.observedAt) >= Date.parse(latest.observedAt)) ? row : latest, undefined);

  function downloadSnapshot() {
    if (!observed.days.length) return;
    setDownloadFailed(false);
    try {
      const link = document.createElement("a");
      const blob = new Blob([JSON.stringify(observed)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.download = `TrendSight-页面收益快照-${new Date().toISOString().slice(0, 10)}.json`;
      try { link.click(); }
      finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
    } catch { setDownloadFailed(true); }
  }

  function changePeriod(unit: StockCurrency, next: string) {
    if (!now) return;
    const localMonth = earningsMarketDate(unit, now).slice(0, 7);
    if (next && !validMonth(next, localMonth)) return;
    const period = next || localMonth;
    setSelection(null);
    if (!href) return setLocalPeriod({ currency: unit, month: period });
    const url = new URL(href);
    url.searchParams.set("earningsMarket", unit === "USD" ? "US" : "CN");
    url.searchParams.set("earningsMonth", period);
    if (url.href === href) return;
    window.history.pushState(window.history.state, "", url);
    window.dispatchEvent(new Event(workspaceNavigationEvent));
  }

  function chooseMonth(next: string) {
    changePeriod(currency, next);
  }

  return (
    <section className={styles.card} aria-labelledby="portfolio-earnings-title">
      <header className={styles.header}>
        <div>
          <h2 id="portfolio-earnings-title">持仓收益日历</h2>
          <p>{currency === "CNY" ? "北京时间 · 人民币" : "美东时间 · 美元"} · 税费前<button type="button" aria-label="每日收益口径" data-help="按交易日统计，正式收盘与盘中估算分列。收益以当前账本为准，缺少记录的日期不补零。" /></p>
        </div>
        <div className={styles.currencyTabs} role="group" aria-label="收益统计币种">
          {(["CNY", "USD"] as StockCurrency[]).map((item) => <button type="button" key={item} aria-pressed={currency === item} onClick={() => {
            if (currency === item) return;
            const localMonth = now ? earningsMarketDate(item, now).slice(0, 7) : "";
            changePeriod(item, month !== currentMonth && month < localMonth ? month : "");
          }}>{item === "CNY" ? "A 股 · CNY" : "美股 · USD"}</button>)}
        </div>
      </header>
      <div className={styles.metrics}>
        <Metric label={latest ? `最新快照 · ${latest.date}` : "最新快照"} value={money(latest?.profit ?? null, currency)} tone={tone(latest?.profit)}
          detail={latest && dailyPct !== null ? `${holdingReturnPercent(dailyPct)} · ${retained ? "沿用今日完整快照" : earningsStage(latest)} · ${snapshotTime(latest)}` : dayStatus(latest)} />
        <Metric label={`${month || "本月"} 正式收盘`} value={money(summary.closeProfit, currency)} tone={tone(summary.closeProfit)}
          detail={`${summary.closeDays} 日 · 仅统计所选月份`} />
        <Metric label={`${month || "本月"} 估算及待核`} value={money(summary.estimateProfit, currency)} tone={tone(summary.estimateProfit)}
          detail={`${summary.estimateDays} 日估算 · ${summary.unavailableDays} 日不完整，未计入`} />
        <Metric label="所选月盈利 / 亏损日（含估算）" value={summary.recordedDays ? `${summary.winningDays} / ${summary.losingDays}` : "—"} detail={summary.recordedDays ? `盈利日占比 ${(summary.winningDays / summary.recordedDays * 100).toFixed(0)}% · 持平 ${summary.flatDays} 日` : "等待有效日收益"} />
      </div>
      {today && (positions > 0 || todayRow) && <div className={styles.coverage} role="status">
        <strong>{today} 本轮{current ? `${current.status === "holdings_changed" ? "行情覆盖" : "计入"} ${current.priced}/${current.positions}` : "暂无同日记录"}</strong>
        <span>当前持仓版本 {recorder.holdingsRevision ?? "待确认"}</span>
        {current?.provisional && (retained || current.status !== "incomplete_quotes" || current.priceIssue || current.unrecordedExit)
          ? <span>{current.provisional} 只暂估未计入</span> : null}
        {current?.retainedCloses ? <span>含 {current.retainedCloses} 只沿用同日核验收盘</span> : null}
        {retained && <span className={styles.caution}>本轮未复核完整快照，保留原金额及观察时间</span>}
        {current && current.status !== "estimated" && !retained && <span className={styles.caution}>{dayStatus(current)}，当日不计入合计</span>}
      </div>}
      {latestIssue && <div className={styles.warning} role="status">
        <strong>最近待核验的记录 · <span>{latestIssue.date} {latestIssue.currency} 收益已失效</span></strong>
        <button type="button" onClick={() => {
          changePeriod(latestIssue.currency, latestIssue.date.slice(0, 7));
          setSelection({ currency: latestIssue.currency, date: latestIssue.date, focusSnapshot: true });
        }}>查看冲突日快照</button>
        <p>{latestIssue.priceIssueReason ?? "价格或权益口径未通过核验，该日暂不计入合计。"}</p>
      </div>}
      {(storageError || recorder.capacityWarning) && <div className={styles.warning} role="status">
        <strong>{storageError ? recorder.storageWarning ?? "收益历史暂未保存，请查看账户同步状态并重试。" : recorder.capacityWarning}</strong>
        {observed.days.length > 0 && <>
          <button type="button" onClick={downloadSnapshot}>导出页面收益快照</button>
          <p>仅下载本页已加载的两市场记录（共 {observed.days.length} 条），可能包含未保存估算及持仓信息。账户已确认的原始记录请在账户页另行备份。</p>
        </>}
        {downloadFailed && <p>下载失败，请检查浏览器下载权限后重试。</p>}
      </div>}
      <div className={styles.content}>
        <div className={styles.calendarPanel}>
          <div className={styles.calendarHeader}>
            <h3>每日收益</h3>
            <div className={styles.monthControls} role="group" aria-label="切换收益月份">
              <button type="button" disabled={!month || month === "0001-01"} onClick={() => chooseMonth(adjacentMonth(month, -1))} aria-label="上个月">‹</button>
              <input aria-label="收益日历月份" type="month" value={month} min="0001-01" max={currentMonth} onChange={event => chooseMonth(event.target.value)} />
              <button type="button" disabled={!month || month >= currentMonth} onClick={() => chooseMonth(adjacentMonth(month, 1))} aria-label="下个月">›</button>
              <button type="button" disabled={month === currentMonth} onClick={() => chooseMonth("")}>本月</button>
            </div>
          </div>
          {month && !summary.rows.length && <div className={styles.noEntries} role="status">
            <span>{currency === "USD" ? "美股" : "A 股"} {month} 暂无收益记录</span>
            {months.length > 0 && <button type="button" onClick={() => chooseMonth(months[0].item)}>
              查看最近有记录的月份 · {months[0].item}
            </button>}
          </div>}
          <div className={styles.calendar} role="list" aria-label={`${month}每日持仓收益估算`}>
            {["一", "二", "三", "四", "五", "六", "日"].map((day) => <span key={day} className={styles.weekday} aria-hidden="true">{day}</span>)}
            {earningsCalendar(month).map((cell, index) => {
              if (!cell) return <span key={`empty-${index}`} aria-hidden="true" />;
              const row = rows.get(cell.date);
              const future = cell.date > today;
              const kept = cell.date === today && retained;
              const label = `${cell.date}，${row ? `${money(row.profit, currency)}，${kept ? "沿用快照，" : ""}${snapshotDetails(row)}` : future ? "尚未到来" : "未记录"}`;
              return <div key={cell.date} role="listitem">
                <button type="button" className={`${styles.day} ${styles[tone(row?.profit)]}`} disabled={!row}
                  data-stage={kept ? "kept" : row?.profit != null ? (isFinalEarningsDay(row) ? "final" : "estimate") : undefined}
                  data-pending={!!row && row.profit == null} aria-current={cell.date === today ? "date" : undefined}
                  data-today={cell.date === today} data-future={future} title={label} aria-label={label}
                  aria-pressed={selected?.date === cell.date} onClick={() => setSelection({ currency, date: cell.date, focusSnapshot: false })}>
                  <span>{cell.day}{kept ? " 留" : row?.profit != null ? (isFinalEarningsDay(row) ? " ✓" : " 估") : ""}</span>
                  {row && <strong>{row.profit != null ? calendarMoney(row.profit) : "待核验"}</strong>}
                </button>
              </div>;
            })}
          </div>
          {selected && <div className={styles.snapshot} ref={snapshot} tabIndex={-1} aria-live="polite">
            <strong>{selected.date} · {money(selected.profit, currency)}{selected.date === today && retained && " · 沿用快照"}</strong>
            <span>{snapshotDetails(selected)}</span>
            {selectedReturn != null && <details><summary>当日收益率 {holdingReturnPercent(selectedReturn)}</summary>
              按当日计算基数 {money(selected.openingValue, currency)} 计算，收益率 {holdingReturnPercent(selectedReturn, true)}。
            </details>}
            {selected.attribution && selected.attribution !== "balance" && selected.profit !== null &&
              <span>隔夜仓（含理论派现）{money(selected.profit - selected.attribution.tradeProfit, currency)} · 当日成交贡献 {money(selected.attribution.tradeProfit, currency)}
                （{selected.attribution.fills} 笔，买 {selected.attribution.bought} 股，卖 {selected.attribution.sold} 股）</span>}
            {selected.priceIssueReason && <span className={styles.caution}>核验原因 · {selected.priceIssueReason}</span>}
          </div>}
          {review && selected?.profit === null && <section className={styles.checks} aria-label={`${selected.date} 收益待核事项`}>
            {checks.length > 0 && <ul>
              {checks.map(({ key, kind, reason }) => <li key={`${key}-${kind}`}>
                <span><b>{key}</b> · {kind === "price" && "核价待确认 · "}{reason}</span>
                {kind !== "exit" && <button type="button"
                  onClick={() => kind === "price" ? review.openPrice(key) : review.openHolding(key)}>
                  {kind === "price" ? "查看行情" : "核对持仓"}
                </button>}
              </li>)}
            </ul>}
            {selected.date !== today && <p>历史快照仅供核对，不用当前持仓回填当日收益。</p>}
            {selected.status === "holdings_changed" && <>
              <p>余额已含的成交请在持仓中核对。只有尚未记账的成交才需导入。</p>
              {review.executions(selected)}
            </>}
          </section>}
          <p className={styles.caption}>选择有记录的日期查看快照。空白表示未记录，✓ 表示已记录持仓版本、收益归因和全部收盘核验，估表示盘中或待核，留表示沿用完整快照。正式收盘仍为税费前账本收益，未核对券商结算。</p>
        </div>
        <div className={styles.monthPanel}>
          <section className={styles.lifetime} aria-label="全历史累计">
            <h3>全历史累计 · {currency}</h3>
            <p>正式收盘 {money(lifetime.closeProfit, currency)} · {lifetime.closeDays} 日{closeThrough && ` · 截至 ${closeThrough}`}</p>
            <p>含估算合计 {money(lifetime.profit, currency)} · {lifetime.recordedDays} 日{latest && ` · 截至 ${latest.date}`}</p>
          </section>
          <h3>月度收益 · 含估算</h3>
          {months.length ? <>
            <p className={styles.scale}>最近 {months.length} 个有记录月份 · 同一金额刻度，左亏右盈</p>
            <div className={styles.monthList}>{months.map(({ item, profit, recordedDays, unavailableDays, closeProfit, estimateProfit }) =>
              <button type="button" key={item} aria-pressed={month === item} onClick={() => chooseMonth(item)}>
                <strong>{item}</strong><b className={styles[tone(profit)]}>{money(profit, currency)}</b>
                {profit != null && <span className={styles.axis} aria-hidden="true">
                  <i className={styles[tone(profit)]} style={{ width: `${magnitude ? Math.abs(profit) / magnitude * 50 : 0}%` }} />
                </span>}
                <small>收盘 {money(closeProfit, currency)} · 估算 {money(estimateProfit, currency)} · {recordedDays} 个有效日{unavailableDays ? ` / ${unavailableDays} 日待核验` : ""}</small>
              </button>
            )}</div>
          </> : <p className={styles.empty}>{positions ? "等待本市场当日有效行情。未观察的历史交易日不会回填。" : "添加本市场持仓后，将在有效行情到达时开始记录。"}</p>}
          {summary.recordedDays > 0 ? (
            <section className={styles.distribution} aria-label="所选月盈亏分布">
              <h3>{month} · {summary.recordedDays} 个有效日（含估算）</h3>
              <div className={styles.segments} aria-hidden="true">
                <span className={styles.positive} style={{ flex: summary.winningDays }} />
                <span className={styles.flat} style={{ flex: summary.flatDays }} />
                <span className={styles.negative} style={{ flex: summary.losingDays }} />
              </div>
              <div className={styles.legend}>
                <span className={styles.positive}>盈利 {summary.winningDays} 日</span>
                <span>持平 {summary.flatDays} 日</span>
                <span className={styles.negative}>亏损 {summary.losingDays} 日</span>
              </div>
              <div className={styles.extremes}>
                <span>所选月最佳日 <strong className={styles[tone(summary.best?.profit)]}>{money(summary.best?.profit ?? null, currency)}</strong><small>{summary.best?.date ?? "暂无记录"}</small></span>
                <span>所选月最弱日 <strong className={styles[tone(summary.worst?.profit)]}>{money(summary.worst?.profit ?? null, currency)}</strong><small>{summary.worst?.date ?? "暂无记录"}</small></span>
              </div>
            </section>
          ) : months.length > 0 && (
            <p className={styles.empty}>{month} 暂无完整收益记录。{summary.unavailableDays ? "选择待核验的日期，可查看未计入的原因。" : "可在上方选择有记录的月份。"}</p>
          )}
        </div>
      </div>
      <details className={styles.method}>
        <summary>统计口径与记录范围</summary>
        <dl>
          <div>
            <dt>日收益与计算基数</dt>
            <dd>日收益 = 隔夜股数 ×（最新价 + 每股派现 − 原始昨收价）+ 买入股数 × 最新价 − 买入额 + 卖出额 − 卖出股数 × 最新价。以昨收市值加当日买入额为基数。</dd>
          </div>
          <div>
            <dt>记录与汇总</dt>
            <dd>同日更新，历史日保留最后一次完整观察值，可能是盘中估算。月度与全部合计仅相加完整记录日。缺少观察的日期不回填。按上海和纽约交易日期分账，不进行汇率换算。记录按账户保存，清仓后保留历史。</dd>
          </div>
          <div>
            <dt>暂估与核验</dt>
            <dd>日 K 缺失、延迟或收盘待核验时，持仓页的暂估金额不计入收益日历。刷新失败时保留上次完整观察及其报价时间。同一持仓的历史收盘若发现价格或权益冲突，会撤销当日金额并保留修订记录，重新核验通过后才能恢复。</dd>
          </div>
          <div>
            <dt>持仓变动与税费</dt>
            <dd>拆合日、权益口径冲突或无流水的持仓变动不计入合计。含当日减仓影响，不重复加计相对成本的已实现盈亏，未扣手续费和税费，现金分配按除息日税前理论值估算，实际到账以券商为准。</dd>
          </div>
        </dl>
      </details>
    </section>
  );
}

function adjacentMonth(month: string, offset: -1 | 1) {
  const first = new Date(`${month}-01T00:00:00Z`);
  if (!Number.isFinite(first.getTime())) return "";
  first.setUTCMonth(first.getUTCMonth() + offset);
  return first.toISOString().slice(0, 7);
}

function Metric({ label, value, detail, tone: valueTone = "neutral" }: { label: string; value: string; detail: string; tone?: "positive" | "negative" | "neutral" }) {
  return <div className={styles.metric}><span>{label}</span><strong className={styles[valueTone]}>{value}</strong><small>{detail}</small></div>;
}
function tone(value: number | null | undefined): "positive" | "negative" | "neutral" { return value == null || value === 0 ? "neutral" : value > 0 ? "positive" : "negative"; }
function money(value: number | null, currency: StockCurrency): string {
  return value === null ? "—" : `${value > 0 ? "+" : value < 0 ? "−" : ""}${currency === "USD" ? "$" : "¥"}${Math.abs(value).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function calendarMoney(value: number): string {
  const absolute = Math.abs(value);
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${absolute >= 10_000 ? `${(absolute / 10_000).toFixed(1)}万` : absolute.toFixed(absolute < 100 ? 2 : 0)}`;
}
function dayStatus(row: EarningsDay | undefined): string {
  if (row?.unrecordedExit) return "当日移除持仓，缺少卖出流水";
  if (row?.status === "holdings_changed") return "当日持仓变更，缺少完整流水";
  if (row?.priceIssue) return "价格或权益口径未通过核验，收益已失效";
  if (row?.status === "incomplete_quotes") return `行情不完整（${row.priced}/${row.positions}）${row.provisional ? ` · ${row.provisional} 只暂估未计入` : ""}`;
  return "暂无当日记录";
}

function snapshotTime(row: EarningsDay) {
  const timeZone = row.currency === "USD" ? "America/New_York" : "Asia/Shanghai";
  return new Date(row.observedAt).toLocaleTimeString("zh-CN", { timeZone, hourCycle: "h23" })
    + (row.currency === "USD" ? " 美东" : " 北京");
}

function earningsStage(row: EarningsDay) {
  if (row.status !== "estimated") return dayStatus(row);
  if (isFinalEarningsDay(row)) return "正式收盘 · 税费前";
  return row.closeVerified ? "收盘已核验 · 账本依据待核" : "盘中估算 · 收盘待核";
}

function snapshotDetails(row: EarningsDay) {
  const evidence = row.status !== "estimated" ? `${dayStatus(row)}，不计入合计`
    : earningsStage(row) + (row.attribution === "balance" ? " · 沿用隔夜余额，当日无已录成交"
      : row.attribution ? " · 按成交归因" : " · 旧快照未记录归因");
  return [
    `${snapshotTime(row)} 快照`, `持仓版本 ${row.holdingsRevision ?? "未记录"}`,
    `快照覆盖 ${row.priced}/${row.positions}`, row.retainedCloses && `含 ${row.retainedCloses} 只沿用同日核验收盘`,
    row.closeVerified && `核验收盘版本 ${row.closeVersion ?? "未知"}`,
    row.corrections?.map(c => `补正前 v${c.version} ${money(c.profit, row.currency)}（${c.observedAt}）`).join("、"),
    row.quoteTime && `最早报价 ${row.quoteTime}`, evidence,
    row.priced && (row.quoteSources ? "报价来源 " + row.quoteSources.map(item => `${item.name} ${item.count} 只`).join("、") : "报价来源未记录"),
  ].filter(Boolean).join(" · ");
}
