"use client";

import { useState } from "react";
import type { AuditStatus, runVerifiedReplay } from "../../lib/minuteConsistency";
import styles from "./MinuteReplay.module.css";

const labels = { different: "有差异", unknown: "证据不足", matched: "相符", skipped: "不参与" };
const filters = ["all", "different", "unknown", "matched", "skipped"] as const;
const pageSize = 20;

export default function MinuteReplayCheck({ result, sample, stamp }: {
  result: ReturnType<typeof runVerifiedReplay>;
  sample: boolean;
  stamp: (key: string, ms: number) => string;
}) {
  const [filter, setFilter] = useState<AuditStatus | "all">("all");
  const [page, setPage] = useState(0);
  const { rows, counts, duplicates, blocked } = result.audit;
  const selection = filter === "all" ? rows : rows.filter(row => row.status === filter);
  const pages = Math.max(1, Math.ceil(selection.length / pageSize));
  const current = Math.min(page, pages - 1);
  if (!rows.length) return null;
  return <details className={styles.audit} open={sample || counts.different > 0}>
    <summary>实时记录与回放核对 · 相符 {counts.matched} · 有差异 {counts.different} · 证据不足 {counts.unknown} · 不参与 {counts.skipped}</summary>
    <p>按每根 K 线的接收顺序逐次处理，核对确认、撤回、分数、触发价与可用时刻，再检查最后一次变更是否与{sample ? "样例终态" : "账户入库终态"}相符。只核对留存证据，无法识别从未采集的信号。</p>
    <p>相同修订去重 {duplicates} 次 · 同批反向暂停 {result.opposite} 条确认。补录及无生效确认的记录不参与核对。</p>
    {blocked.size > 0 && <p className={styles.caution}>{sample ? "样例故意设置了分数差异。" : ""}有差异的 {blocked.size} 只证券已暂停本次模拟成交与样本统计，请查看差异原因。</p>}
    <div className={styles.filters} role="group" aria-label="按核对结果筛选">
      {filters.map(key => <button type="button" key={key} aria-pressed={filter === key}
        onClick={() => { setFilter(key); setPage(0); }}>
        {key === "all" ? "全部 " + rows.length : labels[key] + " " + counts[key]}
      </button>)}
    </div>
    {!selection.length ? <p>没有符合此条件的记录。</p> : <div className={styles.scroll} tabIndex={0} role="region" aria-label="核对明细">
      <table>
        <thead><tr><th>证券 · 触发 K</th><th>首次生效 · 最早可用</th><th>末次变更</th><th>{sample ? "样例终态" : "入库终态"}</th>
          <th>增量 / 回放事件数</th><th>核对结果与原因</th></tr></thead>
        <tbody>{selection.slice(current * pageSize, (current + 1) * pageSize).map(row =>
          <tr key={row.timelineKey}>
            <td>{row.stockKey}<br />{row.date} {row.time}</td>
            <td>{row.first}<br />{row.at == null ? "未取得" : stamp(row.stockKey, row.at)}</td>
            <td>{row.current}<br />{row.revision == null ? "修订未知" : "修订 " + row.revision}</td>
            <td>{row.stored}</td>
            <td>{row.status === "unknown" || row.status === "skipped" || row.status === "different" && !row.incremental
              ? "—" : row.incremental + " / " + row.replayed}</td>
            <td><strong className={row.status === "different" ? styles.caution : undefined}>{labels[row.status]}</strong> · {row.reason}</td>
          </tr>)}</tbody>
      </table>
    </div>}
    {pages > 1 && <div className={styles.filters}>
      <button type="button" disabled={current === 0} onClick={() => setPage(current - 1)}>上页核对</button>
      {current + 1} / {pages}
      <button type="button" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>下页核对</button>
    </div>}
  </details>;
}
