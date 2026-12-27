"use client";

import type { ReactNode } from "react";
import ViewModeSwitch from "./ViewModeSwitch";
import type { ViewMode } from "../lib/viewMode";
import type { currentExtendedQuote } from "../lib/usMinuteSession";
import styles from "./StockWorkspace.module.css";

type QuoteStat = { label: string; value: string; title?: string; unit?: string };

export default function StockWorkspaceHeader({ name, code, market, status, quoteStamp, navigation, price, change, direction, extended, source, dataLevel, dateRange, stats, viewMode, onViewModeChange, onBack, backLabel, onRefresh, onShare, busy, selection }: {
  extended?: ReturnType<typeof currentExtendedQuote>;
  name: string; code: string; market: string; status: string; price: string; change: string; direction: string;
  source: string; dataLevel: string; dateRange: string; stats: QuoteStat[]; viewMode: ViewMode;
  onViewModeChange: (value: ViewMode) => void; onBack: () => void; onRefresh: () => void; onShare: () => void;
  busy: boolean; selection?: ReactNode; navigation?: ReactNode; quoteStamp?: string; backLabel: string;
}) {
  return <header className={styles.header}>
    <div className={styles.contextRow}>
      <nav className={styles.breadcrumb} aria-label="面包屑"><button type="button" onClick={onBack}>‹ {backLabel}</button><span aria-hidden="true">/</span><span>个股研究</span><span aria-hidden="true">/</span><span>{name}</span></nav>
      {navigation}
    </div>
    <div className={styles.heading}>
      <div className={styles.identity}>
        <h1>{name}</h1><span>{code} · {market}</span>{selection}
        <small>{status}</small>
      </div>
      <div className={styles.prices} aria-label="个股实时汇总">
        <div className={styles.primaryQuote}>
          <div className={styles.price}>
            {extended && <small>常规盘</small>}<strong className={price === "—" ? undefined : direction}>{price}</strong>
            <span className={price === "—" ? undefined : direction}>{change}</span>
          </div>
          {quoteStamp && <small>{quoteStamp}</small>}
        </div>
        {extended && <div className={styles.extended} aria-label="美股扩展时段报价">
          <div><span>{extended.session}</span><strong>{extended.price == null ? "—" : "$" + extended.price.toFixed(extended.price < 1 ? 4 : 3)}</strong></div>
          <small>{extended.stamp} {extended.note}</small>
        </div>}
      </div>
      <div className={styles.actions}><button type="button" onClick={onRefresh} disabled={busy}>{busy ? "更新中" : "刷新"}</button><button type="button" data-study-share onClick={onShare}>分享研究</button><ViewModeSwitch value={viewMode} onChange={onViewModeChange} /></div>
    </div>
    <dl className={styles.quoteStats} aria-label="个股日内行情摘要">{stats.map((item) => (
      <div key={item.label}>
        <dt>{item.label}{item.unit && <small>（{item.unit}）</small>}</dt>
        <dd title={item.title} className={item.value === "—" ? styles.missing : undefined}>{item.value}</dd>
      </div>
    ))}</dl>
    <div className={styles.metadata}><span>来源 · {source}</span><span>{dataLevel}</span><span>历史区间 · {dateRange}</span></div>
  </header>;
}
