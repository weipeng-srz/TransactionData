"use client";

import Link from "next/link";
import { stockRouteKey } from "../../lib/security";
import type { ScreenerOpportunity } from "../../lib/screenerTypes";
import styles from "../../screener/screener.module.css";

export type ResearchPoolEntry = Pick<ScreenerOpportunity, "market" | "symbol" | "name" | "sector" | "risk" | "score"> & {
  addedAt: string;
  renewedAt?: string;
  hypothesis?: string;
  invalidation?: string;
  reviewDate?: string;
  outcome?: string;
};

/** Stored observations remain usable even when the latest market feed fails. */
export default function ResearchPoolView({ entries, averageRisk, sector, dateLabel, onOpen, onEdit, onRemove, onRenew, onDiscover, latest, previous }: {
  entries: ResearchPoolEntry[];
  averageRisk: number;
  sector: string;
  dateLabel: (value: string) => string;
  onOpen: (entry: ResearchPoolEntry) => boolean;
  onEdit?: (entry: ResearchPoolEntry) => void;
  onRemove?: (entry: ResearchPoolEntry) => void;
  onRenew?: (entry: ResearchPoolEntry) => void;
  onDiscover?: () => void;
  latest?: Map<string, ScreenerOpportunity>;
  previous?: boolean;
}) {
  return <section className={styles.researchPoolCard} id="research-pool" tabIndex={-1} aria-labelledby="research-pool-title">
    <header><div><span>RESEARCH POOL</span><h2 id="research-pool-title">研究观察池</h2></div><strong>{entries.length}</strong></header>
    {entries.length ? <p className={styles.poolRetention}>线索保留 30 天，续期从当天起重算。机会分缺失时显示 —，仍可管理记录或进入个股研究。</p> : null}
    <div className={styles.researchPoolList}>
      {entries.map((item) => {
        const routeKey = stockRouteKey({ code: item.symbol, market: item.market });
        const stock = latest?.get(item.symbol);
        const expires = Date.parse(item.renewedAt || item.addedAt) + 30 * 86_400_000;
        return <article key={routeKey} className={styles.poolEntry}>
          <Link href={`/?stock=${encodeURIComponent(routeKey)}`} onClick={(event) => {
            if (onOpen(item)) event.preventDefault();
          }}><span><strong>{item.name}</strong><small>{item.symbol} · {item.sector} · {dateLabel(item.addedAt)} 入池</small></span>
            <em>入池 {item.score} → {previous ? "旧快照" : "最新"} {stock?.score ?? "—"}<small>入池风险 {item.risk}</small></em>
          </Link>
          <p>假设 · {item.hypothesis || "未填写"}<br />失效 · {item.invalidation || "未填写"}</p>
          <small>复核 {item.reviewDate || "未安排"} · {dateLabel(new Date(expires).toISOString())} 到期</small>
          {item.outcome ? <p>回看 · {item.outcome}</p> : null}
          {onEdit ? <div>
            <button type="button" onClick={() => onEdit(item)}>编辑记录</button>
            <Link href={`/review?compose=1&from=pool&stock=${encodeURIComponent(routeKey)}&name=${encodeURIComponent(item.name)}`}>转复盘</Link>
            <button type="button" onClick={() => onRenew?.(item)}>续期 30 天</button>
            <button type="button" onClick={() => onRemove?.(item)}>移出</button>
          </div> : null}
        </article>;
      })}
      {!entries.length ? <div className={styles.emptyPool}>
        <p>当前市场还没有观察记录。可以从候选卡片或机会详情加入，保留 30 天，不影响持仓和自选。</p>
        {onDiscover ? <button type="button" onClick={onDiscover}>查看候选</button> : null}
      </div> : null}
    </div>
    {entries.length ? <dl><div><dt>入池平均风险</dt><dd>{averageRisk}</dd></div><div><dt>集中方向</dt><dd>{sector}</dd></div></dl> : null}
  </section>;
}
