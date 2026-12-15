import { useState } from "react";
import { nextReviewDate, type FollowUp, type ReviewEntry } from "../../lib/tradingJournal";
import styles from "./ReviewWorkspace.module.css";

const labels = { done: "已复核", postpone: "延期", observe: "需要再观察" };
export default function ReviewFollowUp({ entry, today, disabled, onSubmit }: {
  entry: ReviewEntry; today: string; disabled: boolean;
  onSubmit: (action: FollowUp["action"], result: string, next: string) => Promise<boolean>;
}) {
  const [action, setAction] = useState<FollowUp["action"] | null>(null);
  const [next, setNext] = useState("");
  const [result, setResult] = useState("");
  const due = nextReviewDate(entry);
  const history = entry.followUps ?? [];
  if (!entry.reviewDate) return null;
  return <section className={styles.followUp} aria-label="复核安排">
    <p>原计划 {entry.reviewDate}{due ? ` · ${due <= today ? "待复核" : "下次复核"} ${due}` : " · 已复核"}</p>
    {history.length > 0 && <details><summary>复核历史 · {history.length} 次</summary>
      {history.map((item) => <p key={item.plannedDate}>
        {item.reviewedDate} · {labels[item.action]} · 计划日 {item.plannedDate}{item.nextDate && ` → ${item.nextDate}`}<br />{item.result}
      </p>)}
    </details>}
    {due && due <= today && <>
      <div className={styles.actions}>{(Object.keys(labels) as FollowUp["action"][]).map((key) =>
        <button type="button" key={key} disabled={disabled} aria-pressed={action === key} onClick={() => setAction(key)}>{labels[key]}</button>)}</div>
      {action && <form onSubmit={async (event) => {
        event.preventDefault();
        if (await onSubmit(action, result, next)) { setAction(null); setNext(""); setResult(""); }
      }}>
        <label>核对结果或原因 · {today}（北京时间）<textarea required rows={2} maxLength={2000} value={result} onChange={(event) => setResult(event.target.value)} /></label>
        {action !== "done" && <label>下一次复核日期（晚于今天）<input required type="date" min={today} value={next} onChange={(event) => setNext(event.target.value)} /></label>}
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={disabled || !result.trim() || (action !== "done" && next <= today)}>确认{labels[action]}</button>
          <button type="button" disabled={disabled} onClick={() => setAction(null)}>取消</button>
        </div>
      </form>}
    </>}
  </section>;
}
