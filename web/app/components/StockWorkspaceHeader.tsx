"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { saveWatchlistStock, useWatchlistPosition, useWatchlistReceipt } from "../hooks/useWatchlistPosition";
import { stockStorageKey, type StockIdentity } from "../lib/security";
import ViewModeSwitch from "./ViewModeSwitch";
import type { ViewMode } from "../lib/viewMode";
import type { currentExtendedQuote } from "../lib/usMinuteSession";
import styles from "./StockWorkspace.module.css";

type QuoteStat = { label: string; value: string; title?: string; unit?: string };
type WatchlistTarget = { stock: StockIdentity; loginHref?: string };

function StockWatchlistAction({ stock, loginHref }: WatchlistTarget) {
  const position = useWatchlistPosition(loginHref ? undefined : stock);
  const receiptFor = useWatchlistReceipt();
  const [error, setError] = useState("");
  const save = () => {
    try {
      saveWatchlistStock({ ...stock, addedAt: new Date().toISOString() }, position > 0 ? "pin" : "add");
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "自选保存失败，请重试。");
    }
  };
  return <>
    <div className={styles.watchlist}>
      {loginHref ? <Link href={loginHref}>登录后加入自选</Link> : <>
        <span role="status">{position >= 0 && ["已自选", receiptFor(stock)].filter(Boolean).join(" · ")}</span>
        {position !== 0 && <button type="button" onClick={save}>{position > 0 ? "置顶" : "加入自选"}</button>}
      </>}
    </div>
    {error && <small className={styles.watchlistError} role="alert">{error}</small>}
  </>;
}

export default function StockWorkspaceHeader({ name: securityName, code, market, status, quoteStamp, quoteUnavailable, navigation, price, change, direction, extended, dayRange, stats, viewMode, onViewModeChange, onBack, backLabel, onRefresh, onShare, busy, selection, watchlist }: {
  watchlist?: WatchlistTarget;
  extended?: ReturnType<typeof currentExtendedQuote>;
  quoteUnavailable?: boolean;
  name: string; code: string; market: string; status: string; price: string; change: string; direction: string;
  dayRange?: { low: number; high: number; price: number } | null;
  stats: QuoteStat[]; viewMode: ViewMode;
  onViewModeChange: (value: ViewMode) => void; onBack: () => void; onRefresh: () => void; onShare: () => void;
  busy: boolean; selection?: ReactNode; navigation?: ReactNode; quoteStamp?: string; backLabel: string;
}) {
  const name = securityName && securityName !== code ? `${securityName} · ${code}` : code;
  const position = dayRange && dayRange.low > 0 && dayRange.high > dayRange.low
    && dayRange.price >= dayRange.low && dayRange.price <= dayRange.high
    && [dayRange.price, dayRange.low, dayRange.high].every(Number.isFinite)
    ? (dayRange.price - dayRange.low) / (dayRange.high - dayRange.low) * 100 : null;
  return <header className={styles.header}>
    <div className={styles.contextRow}>
      <nav className={styles.breadcrumb} aria-label="面包屑"><button type="button" onClick={onBack}>‹ {backLabel}</button><span aria-hidden="true">/</span><span>个股研究</span></nav>
      {navigation}
    </div>
    <div className={styles.heading}>
      <div className={styles.identity}>
        <h1>{name}</h1><span>{market}</span>{selection}
        {watchlist && <StockWatchlistAction key={stockStorageKey(watchlist.stock)} {...watchlist} />}
        <small>{status}</small>
      </div>
      <div className={styles.prices} aria-label="个股实时汇总">
        <div className={styles.primaryQuote}>
          <div className={styles.price}>
            {extended && <small>常规盘</small>}<strong className={price === "—" ? undefined : direction}>{price}</strong>
            <span className={price === "—" ? undefined : direction}>{change}</span>
          </div>
          {(quoteUnavailable || quoteStamp) && <small>
            {quoteUnavailable && <span className={styles.missingQuote}>实时报价暂缺</span>}
            {quoteStamp}
          </small>}
        </div>
        {extended && <div className={styles.extended} aria-label="美股扩展时段报价">
          <div><span>{extended.session}</span><strong>{extended.price == null ? "—" : "$" + extended.price.toFixed(extended.price < 1 ? 4 : 3)}</strong>
            {extended.price != null && !extended.tradedAt && <small>仅报价</small>}
          </div>
          <small>{extended.stamp} {extended.note.replace("仅报价，成交时刻未核验", "成交时刻未核验")}</small>
        </div>}
      </div>
      {position != null && <div className={styles.dayRange} title="（报价 − 当日最低价）÷（当日最高价 − 当日最低价）">
        <span>日内位置 <strong>{position.toFixed(1)}%</strong></span>
        <div aria-hidden="true"><span>低</span><i><b style={{ left: position + "%" }} /></i><span>高</span></div>
      </div>}
      <div className={styles.actions}>
        <button type="button" onClick={onRefresh} disabled={busy} aria-busy={busy}>
          <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
            <path d="M20 10a8.25 8.25 0 1 0-.7 6M20 4v6h-6" />
          </svg>{busy ? "更新中" : "刷新"}
        </button>
        <button type="button" data-study-share onClick={onShare}>
          <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
            <path d="M12 15V3m-5 5 5-5 5 5M6 11H4v10h16V11h-2" />
          </svg>分享研究
        </button>
        <ViewModeSwitch value={viewMode} onChange={onViewModeChange} />
      </div>
    </div>
    <dl className={styles.quoteStats} aria-label="个股日内行情摘要">{stats.map((item) => (
      <div key={item.label}>
        <dt>{item.label}{item.unit && <small>（{item.unit}）</small>}</dt>
        <dd title={item.title} className={item.value === "—" ? styles.missing : undefined}>{item.value}</dd>
      </div>
    ))}</dl>
  </header>;
}
