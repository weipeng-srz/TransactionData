"use client";

import { useMemo, useState } from "react";
import type { AccountDataEntry } from "../lib/accountData";
import { holdingsStorageKey } from "../lib/holdings";
import { monitorKey } from "../lib/priceMonitor";
import {
  diagnosePositionBook, previewPositionRecovery, savePositionRecovery,
  type PositionDiagnosis, type PositionEdits, type PositionPreview,
} from "../lib/positionRecovery";
import styles from "./Auth.module.css";

function downloadOriginal(entry: AccountDataEntry) {
  // Invalid JSON must stay invalid in the evidence file, without quoting it.
  const url = URL.createObjectURL(new Blob([entry.value!], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.download = `TrendSight-持仓原件-v${entry.revision}.txt`;
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Summary({ title, totals }: { title: string; totals: PositionDiagnosis["before"] }) {
  const format = (value: number) => value.toLocaleString("zh-CN", { maximumSignificantDigits: 17 });
  return <p><strong>{title}</strong> · {!totals ? "无法识别行边界，数量与成本未知" : <>
    活跃 {totals.active} 条（{totals.owned} 只） · 归档 {totals.closed} 条 · 不可读 {totals.unreadable} 条<br />
    活跃成本 CNY {format(totals.cost.CNY)} · USD {format(totals.cost.USD)}<br />
    持仓监控规则匹配 {totals.rules === undefined ? "未知" : `${totals.matched}/${totals.rules}`}
  </>}</p>;
}

type Result = { original: AccountDataEntry; receipt: AccountDataEntry; totals: PositionPreview["after"]; reopen: boolean };
type Props = { userId: string; pending: boolean; entries: AccountDataEntry[] };

export default function PositionRecovery({ userId, pending, entries }: Props) {
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState("");
  const base = entries.find(entry => entry.key === holdingsStorageKey);
  const rules = entries.find(entry => entry.key === monitorKey) ?? null;
  const saved = result?.receipt === base ? result : null;
  const original = saved?.original ?? base;
  const source = useMemo(() => original?.value == null ? null : diagnosePositionBook(original.value, rules?.value ?? null),
    [original, rules]);
  if (!base || !original || !source) return error ? <p role="alert">{error}</p> : null;
  return <section className={styles.recovery} aria-label="持仓账本修复">
    <div className={styles.syncTools}>
      <strong>{saved ? `已确认修复 · 版本 ${base.revision}` : `持仓账本异常 · 版本 ${base.revision}`}</strong>
      <button type="button" className={styles.secondaryButton} onClick={() => downloadOriginal(original)}>导出持仓原件 v{original.revision}</button>
    </div>
    <Summary title="原件逐行统计" totals={source.before} />
    <p>原件统计含重复行，不含不可读行。持仓监控规则按证券匹配，恢复后仍需核验行情。</p>
    {error && <p role="alert" className={styles.errorText}>{error}</p>}
    {saved && <>
      <Summary title="已保存" totals={saved.totals} />
      <p role="status">本次修复已保存。原件只在当前页面保留，请妥善备份。</p>
      {source.lines && <button type="button" className={styles.secondaryButton}
        onClick={() => setResult({ ...saved, reopen: !saved.reopen })}>{saved.reopen ? "取消重新核对" : "撤回选择并重新核对"}</button>}
    </>}
    {(!saved || saved.reopen) && <Editor key={`${base.revision}/${base.mutationId}/${rules?.revision ?? 0}/${rules?.mutationId}`} userId={userId}
      source={source} base={base} rules={rules} pending={pending} onError={setError}
      onSaved={(receipt, totals) => setResult({ original, receipt, totals, reopen: false })} />}
  </section>;
}

function Editor({ userId, source, base, rules, pending, onError, onSaved }: {
  userId: string; source: PositionDiagnosis; base: AccountDataEntry; rules: AccountDataEntry | null;
  pending: boolean; onError: (message: string) => void; onSaved: (receipt: AccountDataEntry, totals: PositionPreview["after"]) => void;
}) {
  const [edits, setEdits] = useState<PositionEdits>({});
  const [preview, setPreview] = useState<PositionPreview | null>(null);
  const [confirmed, setConfirmed] = useState(new Set<number>());
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(12);
  const issues = source.lines?.filter(line => line.issue);
  function edit(next: PositionEdits) {
    setEdits(next); setConfirmed(new Set()); setPreview(null); onError("");
  }
  function inspect() {
    edit(edits);
    try { setPreview(previewPositionRecovery(source, edits, rules?.value ?? null)); }
    catch (reason) { onError(reason instanceof Error ? reason.message : "无法校验修复结果"); }
  }
  async function save() {
    if (busy || pending || !preview || !window.confirm(`按服务器版本 ${base.revision} 保存已核对的持仓？请确认原件已备份。不会写入复盘或盯盘规则。`)) return;
    setBusy(true); onError("");
    try { onSaved(await savePositionRecovery(userId, base, rules, preview, confirmed), preview.after); }
    catch (reason) { onError(reason instanceof Error ? reason.message : "持仓恢复尚未确认"); }
    finally { setBusy(false); }
  }
  return <>
    <p>账本异常时盯盘暂停。请先导出原件，按券商对账记录核对。正常行保持原值，修改预览可撤销。</p>
    {issues ? <>
      {issues.slice(0, limit).map(line => <div className={styles.repairLine} key={line.number}>
        <strong>第 {line.number} 行 · {line.key} {line.closed ? "归档" : ""}</strong>
        <span>{line.issue}</span>
        {line.duplicate ? <>
          <pre>{line.raw}</pre>
          <label><input type="checkbox" disabled={busy} checked={edits[line.number] === null}
            onChange={event => edit({ ...edits, [line.number]: event.target.checked ? null : line.raw })} />
            排除第 {line.number} 行，保留同证券的另一条</label>
        </> : null}
        {(!line.duplicate || !line.holding) && edits[line.number] !== null && <label className={styles.field}>第 {line.number} 行修正内容（JSON）
          <textarea rows={4} disabled={busy} value={edits[line.number] ?? line.raw}
            onChange={event => edit({ ...edits, [line.number]: event.target.value })} />
        </label>}
      </div>)}
      {limit < issues.length && <button type="button" className={styles.secondaryButton}
        onClick={() => setLimit(limit + 12)}>继续核对其余 {issues.length - limit} 行</button>}
    </> : <label className={styles.field}>原件无法解析，请粘贴已独立核实的完整持仓与归档 JSON。保存将替换整份异常账本。
      <textarea rows={6} disabled={busy} value={edits[0] ?? ""}
        onChange={event => edit({ 0: event.target.value })} />
    </label>}
    <div className={styles.syncTools}>
      <button type="button" disabled={busy} className={styles.secondaryButton} onClick={() => edit({})}>撤销全部预览修改</button>
      <button type="button" disabled={busy} className={styles.secondaryButton} onClick={inspect}>预览修复结果</button>
    </div>
    {preview && <>
      <Summary title="修复预览" totals={preview.after} />
      {preview.review.slice(0, limit).map(row => <div className={styles.repairLine} key={row.number}>
        <div className={styles.diffColumns}>
          {row.before && <div>原件<pre>{row.before}</pre></div>}
          <div>修复结果<pre>{row.after ?? "排除这条重复记录"}</pre></div>
        </div>
        <label><input type="checkbox" disabled={busy} checked={confirmed.has(row.number)} onChange={event => {
          const next = new Set(confirmed);
          if (event.target.checked) next.add(row.number); else next.delete(row.number);
          setConfirmed(next);
        }} /> 已核对第 {row.number} 行</label>
      </div>)}
      {limit < preview.review.length && <button type="button" className={styles.secondaryButton}
        onClick={() => setLimit(limit + 12)}>继续查看修复结果</button>}
      {pending && <p role="status">账户仍有待确认的编辑，请先完成同步。</p>}
      <button type="button" disabled={busy || pending || confirmed.size !== preview.review.length}
        className={styles.primaryButton} onClick={() => void save()}>
        {busy ? "正在核对服务器…" : `确认并保存持仓（${confirmed.size}/${preview.review.length}）`}</button>
    </>}
  </>;
}
