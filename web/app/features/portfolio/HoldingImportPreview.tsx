"use client";

import { useEffect, useRef, useState } from "react";
import { currencyOf, marketOf } from "../../lib/security";
import type { planHoldingImport } from "../../lib/watchlist";
import styles from "./HoldingSignals.module.css";

export default function HoldingImportPreview({ plan, pending, onCancel, onCommit }: {
  plan: ReturnType<typeof planHoldingImport>;
  pending: boolean;
  onCancel: () => void;
  onCommit: (watch: boolean) => void;
}) {
  const [alsoWatch, setAlsoWatch] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  return <section className={styles.panel} aria-label="持仓导入预览" onKeyDown={(event) => {
    if (event.key === "Escape") onCancel();
  }}>
    <h3 tabIndex={-1} ref={title}>持仓导入预览</h3>
    <p role="status">新增 {plan.additions} · 更新 {plan.rows.length - plan.additions} · 错误 {plan.rejected.length} · 尚未提交</p>
    <div className={styles.importRows}>
      {plan.rejected.map((message, index) => <p key={index}>{message}</p>)}
      {plan.rows.map(({ key, stock, previous, holding }) => <div key={key}>
        <strong>{previous ? "更新" : "新增"} · {key} {stock.name}</strong>
        <span>{marketOf(stock)} / {currencyOf(stock)} · {previous ? `${previous.shares} 股 × ${previous.cost} → ` : ""}
          {holding.shares} 股 × {holding.cost}</span>
      </div>)}
    </div>
    <label className={styles.alsoWatch}>
      <input type="checkbox" checked={alsoWatch} onChange={(event) => setAlsoWatch(event.target.checked)} />
      同时加入自选 · 剩余 {plan.available} 个名额
    </label>
    {alsoWatch ? <p>按文件顺序加入 {plan.watch.length} 只。原有自选保留。
      {plan.skipped.length ? `仅导入持仓 · ${plan.skipped.map(({ key }) => key).join("、")}` : ""}</p> : null}
    <div className={styles.controls}>
      <button type="button" disabled={!plan.rows.length || pending} onClick={() => onCommit(alsoWatch)}>确认导入 {plan.rows.length} 只</button>
      <button type="button" onClick={onCancel}>取消导入</button>
    </div>
  </section>;
}
