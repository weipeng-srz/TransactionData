"use client";

import Link from "next/link";
import { stockRouteKey } from "../../lib/security";
import { isBeijingListing } from "../../lib/screenerAssessment";
import type { ScreenerFeed, ScreenerOpportunity } from "../../lib/screenerTypes";
import { capturePoolEvidence, poolEvidenceDetails, poolEvidenceLabel, poolReviewContext, poolScoreChange, type PoolScoreEvidence } from "./researchPoolEvidence";
import ReviewEvents from "../review/ReviewEvents";
import styles from "../../screener/screener.module.css";

export type ResearchPoolEntry = Pick<ScreenerOpportunity, "market" | "symbol" | "name" | "sector" | "risk" | "score"> & {
  addedAt: string;
  scoreEvidence?: PoolScoreEvidence;
  renewedAt?: string;
  hypothesis?: string;
  invalidation?: string;
  reviewDate?: string;
  outcome?: string;
};

/** Stored observations remain usable even when the latest market feed fails. */
export default function ResearchPoolView({ entries, averageRisk, sector, dateLabel, onOpen, onEdit, onRemove, onRenew, onDiscover, onReview, latest, previous, feed, scope }: {
  entries: ResearchPoolEntry[];
  averageRisk: number;
  sector: string;
  dateLabel: (value: string) => string;
  onOpen: (entry: ResearchPoolEntry) => boolean;
  onEdit?: (entry: ResearchPoolEntry) => void;
  onRemove?: (entry: ResearchPoolEntry) => void;
  onRenew?: (entry: ResearchPoolEntry) => void;
  onDiscover?: () => void;
  onReview?: (entry: ResearchPoolEntry, trigger: HTMLAnchorElement) => void;
  latest?: Map<string, ScreenerOpportunity>;
  feed?: ScreenerFeed;
  scope?: string;
  previous?: boolean;
}) {
  const scored = entries.filter(item => Number.isFinite(latest?.get(item.symbol)?.score)).length;
  const snapshot = previous ? "旧快照" : "本批";
  return <section className={styles.researchPoolCard} id="research-pool" tabIndex={-1} aria-labelledby="research-pool-title">
    <header><h2 id="research-pool-title">研究观察池</h2><strong>{entries.length}</strong></header>
    {entries.length ? <>
      <dl>
        <div><dt>{snapshot}有评分</dt><dd>{scored} / {entries.length} 只</dd></div>
        <div><dt>入池平均风险</dt><dd>{Number.isFinite(averageRisk) && entries.every(item => Number.isFinite(item.risk)) ? averageRisk : "—"}</dd></div>
        <div><dt>集中方向</dt><dd>{sector}</dd></div>
      </dl>
      <p className={styles.poolRetention}>线索保留 30 天，续期不改变入池评分。仅比较日期可核验、模型和来源一致的机会分。{entries.some(isBeijingListing) && "北交所仅支持观察记录和已有评分详情。"}</p>
    </> : null}
    <div className={styles.researchPoolList}>
      {entries.map((item) => {
        const routeKey = stockRouteKey({ code: item.symbol, market: item.market });
        const researchOnly = isBeijingListing(item);
        const stock = latest?.get(item.symbol);
        const current = stock && capturePoolEvidence(stock, feed, scope);
        const change = poolScoreChange(item, stock, current);
        const expires = Date.parse(item.renewedAt || item.addedAt) + 30 * 86_400_000;
        const title = <>
            <span><strong>{item.name}</strong><small>{item.symbol} · {researchOnly && "北交所 · "}{item.sector} · {dateLabel(item.addedAt)} 入池</small></span>
            <em>入池 {Number.isFinite(item.score) ? item.score : "—"} · {snapshot} {Number.isFinite(stock?.score) ? stock?.score : "—"}
              <small>{change}</small>
            </em>
        </>;
        return <article key={routeKey} className={styles.poolEntry} data-pool-key={`${item.market}:${item.symbol}`}>
          {researchOnly ? stock
            ? <button type="button" className={styles.poolIdentity} aria-label={`查看${item.name}机会详情`} onClick={() => onOpen(item)}>{title}</button>
            : <span className={styles.poolIdentity}>{title}</span>
            : <Link className={styles.poolIdentity} href={`/?stock=${encodeURIComponent(routeKey)}`} onClick={(event) => {
              if (onOpen(item)) event.preventDefault();
            }}>{title}</Link>}
          <details className={styles.poolEvidence}>
            <summary>入池{poolEvidenceLabel(item.scoreEvidence)}{!item.scoreEvidence && " · 来源未知"}
              {typeof item.scoreEvidence?.quoteStatus === "string" && item.scoreEvidence.quoteStatus.includes("滞后") && " · 日 K 滞后"}</summary>
            <p>{poolReviewContext(item)}</p>
            {current && <p>{snapshot}{poolEvidenceLabel(current)} · {poolEvidenceDetails(current)}</p>}
          </details>
          <dl className={styles.observationNotes}>
            <div><dt>风险</dt><dd>入池 {Number.isFinite(item.risk) ? item.risk : "—"}</dd></div>
            <div><dt>假设</dt><dd>{item.hypothesis || "未填写"}</dd></div>
            <div><dt>失效</dt><dd>{item.invalidation || "未填写"}</dd></div>
            {item.outcome && <div><dt>回看</dt><dd>{item.outcome}</dd></div>}
          </dl>
          <small>复核 {item.reviewDate || "未安排"} · {dateLabel(new Date(expires).toISOString())} 到期</small>
          {!researchOnly && <ReviewEvents code={item.symbol} market={item.market} sector={item.sector} />}
          {onEdit ? <div>
            <button type="button" onClick={() => onEdit(item)}>编辑记录</button>
            {!researchOnly && <Link data-pool-review="" href={`/review?compose=1&from=pool&stock=${encodeURIComponent(routeKey)}&name=${encodeURIComponent(item.name)}`}
              onClick={event => {
                if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) onReview?.(item, event.currentTarget);
              }}>转复盘</Link>}
            <button type="button" onClick={() => onRenew?.(item)}>续期 30 天</button>
            <button className={styles.destructive} type="button" onClick={() => onRemove?.(item)}>移出</button>
          </div> : null}
        </article>;
      })}
      {!entries.length ? <div className={styles.emptyPool}>
        <div><strong>当前市场还没有观察记录</strong><p>从候选卡片或机会详情加入，保留 30 天，不影响持仓和自选。</p></div>
        {onDiscover ? <button type="button" onClick={onDiscover}>查看候选</button> : null}
      </div> : null}
    </div>
  </section>;
}
