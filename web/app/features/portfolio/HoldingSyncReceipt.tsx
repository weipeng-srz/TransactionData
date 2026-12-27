import type { HoldingsSync } from "../../hooks/useHoldingsSync";
import { currencyOf, stockStorageKey } from "../../lib/security";
import styles from "./HoldingSignals.module.css";

export default function HoldingSyncReceipt({ sync }: { sync: HoldingsSync }) {
  const additions = sync.rows.filter((row) => row.status === "confirmed" && row.action === "新增").length;
  const updates = sync.rows.filter((row) => row.status === "confirmed" && row.action === "更新").length;
  const deleted = sync.rows.filter((row) => row.status === "confirmed" && row.action === "删除").length;
  const rejected = sync.rejected.length + sync.rows.filter((row) => row.status === "failed").length;
  const time = sync.syncedAt && !Number.isNaN(Date.parse(sync.syncedAt))
    ? new Date(sync.syncedAt).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" }) : "";
  return <div className={styles.receipt}>
    <div role="status">
      <strong>{sync.invalidBook ? `账户持仓异常，当前仅可读取 ${Object.keys(sync.holdings).length} 只，已阻止覆盖`
        : `服务端已确认 ${sync.confirmedCount} 只持仓`}</strong>
      <small>{time ? `最后同步 ${time} 北京时间 · 版本 ${sync.revision}` : "尚无持仓同步时间"}</small>
      {sync.pending ? <span>{sync.error ? `未保存 · ${sync.error}` : "正在等待服务器确认"}</span> : null}
      {sync.verifyMessage ? <span>{sync.verifyMessage}</span> : null}
    </div>
    <div className={styles.controls}>
      <button type="button" disabled={sync.pending} onClick={() => void sync.verify(true)}>核对服务器</button>
      {sync.error ? <button type="button" onClick={() => void sync.retry().catch(() => {})}>重试保存</button> : null}
    </div>
    {sync.removed ? <div className={styles.undo}>
      <span>最近清空 · {sync.removed.name} {stockStorageKey(sync.removed)} · {sync.removed.shares} 股 × {sync.removed.cost} {currencyOf(sync.removed)}</span>
      <button type="button" className={styles.more} disabled={sync.invalidBook || sync.pending || sync.undoPending} onClick={() => void sync.undoRemoval()}>
        {sync.undoPending ? "核对中…" : "撤销清空持仓"}
      </button>
      {sync.undoMessage ? <span role="status">{sync.undoMessage}</span> : null}
    </div> : null}
    {sync.rows.length || rejected ? <details open={rejected > 0 ? true : undefined}>
      <summary>录入明细 · 新增 {additions} · 更新 {updates}{deleted ? ` · 删除 ${deleted}` : ""} · 未保存 {rejected}</summary>
      <ul>{sync.rows.map((row) => <li key={row.key}>{row.name} {row.key} · {row.action} · {row.status === "confirmed" ? "已确认" : row.status === "saving" ? "待确认" : "未保存"}</li>)}
        {sync.rejected.map((reason, index) => <li key={index}>未保存 · {reason}</li>)}</ul>
    </details> : null}
  </div>;
}
