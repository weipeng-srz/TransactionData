"use client";

import { useRef, useState } from "react";
import type { HoldingsSync } from "../../hooks/useHoldingsSync";
import { executionHeader, previewExecutions } from "../../lib/executionReconciliation";
import { submitExecutions } from "../../lib/holdingReconciliation";
import { currencyOf } from "../../lib/security";
import type { EarningsDay } from "../../lib/portfolioEarnings";
import styles from "./PortfolioChecks.module.css";
import layout from "./HoldingImportPreview.module.css";

type Plan = { rows: ReturnType<typeof previewExecutions>; base: string; revision: number };

export default function ExecutionPreview({ userId, sync, busy, selectedDay }: {
  userId: string; sync: HoldingsSync; busy: boolean; selectedDay?: Pick<EarningsDay, "date" | "currency">;
}) {
  const [text, setText] = useState(executionHeader + "\n");
  const [filename, setFilename] = useState("");
  const [plan, setPlan] = useState<Plan>();
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const request = useRef(0);
  const previewButton = useRef<HTMLButtonElement>(null);
  const stale = plan && (plan.revision !== sync.revision || plan.base !== JSON.stringify([sync.holdings, sync.closed]));
  const blocked = saving || busy || sync.pending || sync.undoPending || sync.invalidBook;
  function edit(value: string, source = "") {
    request.current++;
    setText(value);
    setFilename(source);
    setPlan(undefined);
    setMessage("");
    setSelected([]);
  }
  async function load(file: File) {
    edit("");
    const id = request.current;
    try {
      if (file.size > 512 * 1024) throw new Error();
      const value = await file.text();
      if (id === request.current) edit(value, file.name);
    } catch {
      if (id === request.current) setMessage("请选择不超过 512 KiB 的 UTF-8 成交 CSV。");
    }
  }
  function preview() {
    setMessage("");
    setPlan(undefined);
    setSelected([]);
    try {
      const base = JSON.stringify([sync.holdings, sync.closed]);
      const rows = previewExecutions(text, sync.holdings, sync.closed);
      setPlan({ rows, base, revision: sync.revision });
    } catch (error) { setMessage(error instanceof Error ? error.message : "请检查成交文件"); }
  }
  function cancelPreview() {
    setPlan(undefined);
    setSelected([]);
    setMessage("");
    previewButton.current?.focus();
  }
  async function confirm() {
    if (!plan || blocked || stale || !selected.length) return;
    setSaving(true);
    setMessage("");
    try {
      const updates = Object.fromEntries(plan.rows.filter(row => selected.includes(row.key)).map(row => [row.key, row.next]));
      const revision = await submitExecutions(updates, userId, plan.revision, plan.base, sync.commit);
      edit(executionHeader + "\n");
      setMessage(`服务器已确认 ${selected.length} 只持仓 · v${revision}。工作台与个人中心共用此账本。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "未确认保存，请检查持仓回执");
    } finally { setSaving(false); }
  }

  return <details className={styles.check} data-execution-preview="" onToggle={event => { if (!event.currentTarget.open) setSelected([]); }}
    onKeyDown={event => {
      if (event.key === "Escape" && plan && !saving && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        cancelPreview();
      }
    }}>
    <summary>成交对账 · 持仓 v{sync.revision}　{Object.keys(sync.holdings).length} 只</summary>
    {selectedDay && <p>正在核对 {selectedDay.date} · {selectedDay.currency}。预览包含文件内所有市场和日期，请逐只确认。</p>}
    <p>按成交顺序粘贴或选择 CSV，仅录入尚未记账的建仓、加仓和部分减仓。使用交易所当地日期 YYYY-MM-DD，市场填 CN / US，方向填买入或卖出，成本填每股成本。</p>
    <textarea aria-label="成交 CSV" rows={4} spellCheck={false} value={text} disabled={saving} onChange={event => edit(event.target.value)} />
    <div className={`${styles.actions} ${layout.executionControls}`}>
      <label className={layout.upload}>选择成交 CSV
        <input type="file" accept=".csv,text/csv" aria-label="选择成交 CSV" disabled={saving} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void load(file);
        }} />
      </label>
      <a download="成交对账模板.csv" href={`data:text/csv;charset=utf-8,${encodeURIComponent("\uFEFF" + executionHeader + "\r\n")}`}>下载成交模板</a>
      <button type="button" disabled={saving} onClick={() => edit(executionHeader + "\n")}>清空并恢复表头</button>
      <button type="button" disabled={blocked} ref={previewButton} onClick={preview}>预览成交差异</button>
    </div>
    {filename && <p>已载入 {filename}</p>}
    {blocked && !saving && <p role="status">{busy ? "请先完成或取消持仓导入，再核对成交。" : "请等待账户持仓同步完成后再核对成交。"}</p>}
    {plan && <>
      <div className={layout.executionRows} role="region" aria-label="逐只核对成交与成本" tabIndex={0} key={plan.revision}>
        {plan.rows.map(({ key, prior, next, details, caution }) => <label key={key}>
          <input type="checkbox" checked={selected.includes(key)} disabled={blocked || stale}
            aria-label={`同步 ${key} 的 ${details.length} 笔成交，余额 ${next.shares} 股，每股成本 ${next.cost} ${currencyOf(next)}${caution ? "，请核对提示" : ""}`}
            onChange={event =>
            setSelected(event.target.checked ? [...selected, key] : selected.filter(k => k !== key))} />
          <span>
            <span className={layout.identity}><b>{prior?.name} {key}</b> {currencyOf(next)} · {details.length} 笔</span>
            <span>{prior ? `${prior.shares} 股 × ${prior.cost}` : "新建仓"} → <b>{next.shares} 股 × {next.cost}</b></span>
            <span>股数差 {next.shares - (prior?.shares ?? 0)} 股{prior && ` · 每股成本差 ${Number((next.cost - prior.cost).toPrecision(10))}`}</span>
            {details.map(detail => <span key={detail} className={caution ? styles.warn : undefined}>{detail}</span>)}
          </span>
        </label>)}
      </div>
      <p><strong role="status">已选 {selected.length} / {plan.rows.length} 只</strong> · 按证券同步全部成交和成本调整。未勾选的持仓保持原样，交易费用不计入当日收益。</p>
      {stale && !saving && <p role="alert" className={styles.warn}>持仓已变化，请重新预览。</p>}
      <div className={`${styles.actions} ${layout.actions}`}>
        <button type="button" disabled={blocked || stale || !selected.length} onClick={() => void confirm()}>
          {saving ? "等待服务器回执…" : `确认同步 ${selected.length} 只持仓`}
        </button>
        <button type="button" disabled={saving} onClick={cancelPreview}>取消预览</button>
      </div>
    </>}
    {message && <p role="status">{message}</p>}
  </details>;
}
