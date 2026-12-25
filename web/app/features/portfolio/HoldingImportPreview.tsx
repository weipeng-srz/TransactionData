"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { defaultSelection, reconcileHoldings, type HoldingChanges } from "../../lib/holdingReconciliation";
import { holdingProvenance, type HoldingsCsvImport, type StockHoldings } from "../../lib/holdings";
import { currencyOf, marketOf } from "../../lib/security";
import type { WatchlistStock } from "../../lib/watchlist";
import styles from "./HoldingSignals.module.css";
import preview from "./HoldingImportPreview.module.css";

export default function HoldingImportPreview({ csv, filename, holdings, watchlist, revision, pending, busy, onCancel, onCommit }: {
  csv: HoldingsCsvImport;
  filename: string;
  holdings: StockHoldings;
  watchlist: WatchlistStock[];
  revision: number;
  pending: boolean;
  busy: boolean;
  onCancel: () => void;
  onCommit: (changes: HoldingChanges) => Promise<void>;
}) {
  const [selection, setSelection] = useState(defaultSelection);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState("");
  const watchSnapshot = JSON.stringify(watchlist);
  const [base, setBase] = useState({ revision, watchSnapshot });
  const stale = base.revision !== revision || base.watchSnapshot !== watchSnapshot;
  const plan = useMemo(() => reconcileHoldings(csv, holdings, watchlist, selection), [csv, holdings, watchlist, selection]);
  const { changes } = plan;
  const replaced = Object.keys(changes.updates).filter(key => holdings[key]?.trades && !changes.updates[key].trades);
  const overwrites = plan.rows.filter(row => row.action === "更新").map(row => row.key);
  const closing = plan.closed.length > 0 || overwrites.length > 0;
  const unchanged = !plan.changeCount && !changes.watch.length;
  const locked = pending || busy || stale;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);

  function toggle(group: "skipped" | "transfers" | "closeOnly", key: string) {
    const keys = selection[group];
    setSelection({ ...selection, [group]: keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key] });
    setAcknowledged(false);
  }

  return <section className={styles.panel} aria-label="持仓导入预览" onKeyDown={(event) => {
    if (!busy && event.key === "Escape") onCancel();
  }}>
    <h3 tabIndex={-1} ref={title}>持仓导入预览</h3>
    <p className={preview.source}>{filename} · 有效 {csv.stocks.length} 只 · 账户版本 {revision} · 持仓 {plan.before} → {plan.after} 只</p>
    <p>文件内 A 股 {csv.stocks.filter(stock => marketOf(stock) === "CN").length} 只 · 美股 {csv.stocks.filter(stock => marketOf(stock) === "US").length} 只。
      确认前，盈亏和风险仍按账户记录估算。请先核对差异。</p>
    <p role="status">新增 {plan.additions} · 更新 {plan.changeCount - plan.additions - plan.closed.length} · 一致 {plan.rows.filter(({ action }) => action === "一致").length}
      {" · "}跳过 {selection.skipped.length} · 未在有效行中 {plan.absent.length} · 错误 {plan.rejected.length}</p>
    <div className={styles.importRows}>
      {plan.rejected.map((message, index) => <p key={index}>{message}</p>)}
      {plan.rows.map(({ key, stock, previous, holding, action }) => <div key={key} className={preview.row} data-action={action}>
        <label>
          <input type="checkbox" checked={action !== "跳过"} disabled={locked} onChange={() => toggle("skipped", key)} />
          <strong>{action} · {key} {previous?.name && previous.name !== stock.name ? previous.name + " → " : ""}{stock.name}</strong>
        </label>
        <span>{marketOf(stock)} / {currencyOf(stock)} · {previous && action !== "一致" ? `${previous.shares} 股 × ${previous.cost} → ` : ""}
          {holding.shares} 股 × {holding.cost}
          {previous && <small> · 站内 {holdingProvenance(previous)} · 差额 {holding.shares - previous.shares} 股，成本 {Number((holding.cost - previous.cost).toFixed(6))}</small>}</span>
      </div>)}
      {plan.absent.length ? <>
        <h4>账户中另有 {plan.absent.length} 只，默认保留</h4>
        <p>{plan.canTransfer ? "仅勾选已核实清仓的证券。清仓归档不会录入卖出成交。" : "文件有无效记录，请先修正后再核对清仓项。"}</p>
        {plan.absent.map(({ key, stock, holding, watched }) => <div key={key} className={preview.row}>
          <label><input type="checkbox" disabled={locked || !plan.canTransfer || selection.closeOnly.includes(key)}
            checked={changes.transfers.includes(key)} onChange={() => toggle("transfers", key)} />
            <strong>{watched ? "清仓并保留自选" : "清仓转自选"} · {key} {stock.name}</strong>
          </label>
          {!watched && <label>
            <input type="checkbox" disabled={locked || !plan.canTransfer || changes.transfers.includes(key)}
              checked={selection.closeOnly.includes(key)} onChange={() => toggle("closeOnly", key)} />
            仅清仓，不加入自选 · {key}
          </label>}
          <span>{holding.shares} 股 × {holding.cost} {currencyOf(holding)} · {holdingProvenance(holding)}</span>
        </div>)}
      </> : null}
    </div>
    <label className={styles.alsoWatch}>
      <input type="checkbox" disabled={locked} checked={selection.alsoWatch} onChange={(event) => {
        setSelection({ ...selection, alsoWatch: event.target.checked });
        setAcknowledged(false);
      }} />
      将勾选的文件记录同时加入自选 · 清仓转入后剩余 {plan.available} 个名额
    </label>
    {selection.alsoWatch ? <p>按文件顺序加入 {plan.watch.length} 只。原有自选保留。
      {plan.skipped.length ? `仅导入持仓 · ${plan.skipped.map(({ key }) => key).join("、")}` : ""}</p> : null}
    {plan.overCapacity ? <p role="alert">自选名额不足，请减少转入数量或先腾出名额。原持仓保留。</p>
      : closing ? <label className={styles.alsoWatch}>
        <input type="checkbox" disabled={locked} checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
        {overwrites.length > 0 && <span>已逐项核对，确认更新 {overwrites.join("、")} 的账户记录。</span>}
        {plan.closed.length > 0 && <span>我已核实清仓 {plan.closed.length} 只，确认归档持仓及其流水（{plan.closed.join("、")}）</span>}
        {replaced.length > 0 && <span>确认用 CSV 余额替换 {replaced.join("、")} 的持仓，原成交流水将移除。要保留流水，请取消勾选并在编辑持仓中录入成交。</span>}
      </label> : null}
    {changes.watch.length ? <p>自选与持仓分别保存。自选新增 {changes.watch.length} 只，服务器确认后才提交持仓。持仓冲突时保留已保存的自选。</p> : null}
    {error && !busy ? <p role="alert">{error}</p> : null}
    {stale && !busy ? <p role="alert">账户持仓或自选已更新。请重新预览，之前的勾选将重置。</p> : null}
    <div className={`${styles.controls} ${preview.actions}`}>
      {stale && !busy ? <button type="button" disabled={pending} onClick={() => {
        setSelection(defaultSelection);
        setAcknowledged(false);
        setError("");
        setBase({ revision, watchSnapshot });
        title.current?.focus();
      }}>重新预览</button> :
        <button type="button" disabled={unchanged || locked || plan.overCapacity || (closing && !acknowledged)}
          onClick={() => { setError(""); void onCommit(changes).catch((reason) => setError(reason instanceof Error ? reason.message : "无法提交，请重新核对。")); }}>
          {busy ? "正在核对服务器…" : pending ? "等待持仓同步" : unchanged ? "无待提交变更" :
            `确认导入 · 持仓变更 ${plan.changeCount} 只 · 自选新增 ${changes.watch.length} 只`}
        </button>}
      <button type="button" disabled={busy} onClick={onCancel}>取消导入</button>
    </div>
  </section>;
}
