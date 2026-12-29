import { useId, useRef, useState } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import { nextReviewDate, type FollowUp, type ReviewEntry, type ReviewDecision } from "../../lib/tradingJournal";
import { maxReviewCitations, reviewCitationId, type ReviewCitation } from "../../lib/reviewCitation";
import ReviewEvents, { CitationLink } from "./ReviewEvents";
import styles from "./ReviewWorkspace.module.css";

const labels = { done: "已复核", postpone: "延期", observe: "需要再观察" };
const verdicts = { confirmed: "已兑现", refuted: "已证伪", undetermined: "尚无定论" };
export default function ReviewFollowUp({ entry, today, disabled, onSubmit }: {
  entry: ReviewEntry; today: string; disabled: boolean;
  onSubmit: (action: FollowUp["action"], result: string, next: string, decision: ReviewDecision) => Promise<boolean>;
}) {
  const [action, setAction] = useState<FollowUp["action"] | null>(null);
  const formId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [next, setNext] = useState("");
  const [result, setResult] = useState("");
  const [verdict, setVerdict] = useState<ReviewDecision["verdict"]>("undetermined");
  const [citations, setCitations] = useState<ReviewCitation[]>([]);
  const due = nextReviewDate(entry);
  const ready = Boolean(due && due <= today);
  const industry = entry.tags.find(tag => tag.startsWith("行业·"))?.slice(3);
  const history = entry.followUps ?? [];
  if (!entry.reviewDate) return null;
  return <section className={styles.followUp} aria-label="复核安排">
    <p>原计划 {entry.reviewDate}{due ? ` · ${due <= today ? "待复核" : "下次复核"} ${due}` : " · 已复核"}</p>
    {history.length > 0 && <details className={styles.history}><summary>复核历史 · {history.length} 次</summary>
      {history.map(({ plannedDate, reviewedDate, action, nextDate, result, assessment }) => <div key={plannedDate}>
        <p><strong>{reviewedDate} · {labels[action]}{assessment && action === "done" && ` · ${verdicts[assessment.verdict]}`}</strong>
          {" · "}计划日 {plannedDate}{nextDate && ` → ${nextDate}`}<br />{result}</p>
        {assessment && <>
          {assessment.thesis && <p>当时的假设 · {assessment.thesis}</p>}
          {assessment.nextAction && <p>当时的下一步 · {assessment.nextAction}</p>}
          {assessment.citations.map(item => <CitationLink key={reviewCitationId(item)} item={item} />)}
        </>}
      </div>)}
    </details>}
    {entry.code && due && <ReviewEvents code={entry.code} market={entry.market} sector={industry}
      disabled={disabled} selected={citations} onSelect={ready ? setCitations : undefined} />}
    {ready && <>
      {citations.length > 0 && <div>
        <strong>本次引用 · {citations.length} / {maxReviewCitations}</strong>
        {citations.map(item => <div key={reviewCitationId(item)}>
          <CitationLink item={item} />
          <button type="button" disabled={disabled} onClick={() => setCitations(citations.filter(c => c !== item))}>移除引用</button>
        </div>)}
      </div>}
      <div className={styles.actions} role="group" aria-label="选择复核操作">{(Object.keys(labels) as FollowUp["action"][]).map((key) =>
        <button type="button" key={key} ref={action === key ? trigger : undefined} disabled={disabled}
          aria-controls={formId} aria-expanded={action === key} onClick={() => setAction(action === key ? null : key)}>{labels[key]}</button>)}</div>
      <div id={formId} hidden={!action}>
      {action && <form aria-label={labels[action]} onSubmit={async (event) => {
        event.preventDefault();
        const decision = { verdict: action === "done" ? verdict : "undetermined" as const, citations };
        if (await onSubmit(action, result, next, decision)) {
          setAction(null); setNext(""); setResult(""); setVerdict("undetermined"); setCitations([]);
        }
      }}>
        {entry.thesis.trim() && action === "done" && <>
          {entry.thesis.length > 120 || entry.thesis.includes("\n")
            ? <details className={styles.thesis}><summary>回看当时的假设</summary><p>{entry.thesis}</p></details>
            : <p>当时的假设 · {entry.thesis}</p>}
          <label>假设判定
            <AppSelect value={verdict} onChange={event => setVerdict(event.target.value as ReviewDecision["verdict"])}>
              {(Object.keys(verdicts) as ReviewDecision["verdict"][]).map(key => <SelectOption key={key} value={key}>{verdicts[key]}</SelectOption>)}
            </AppSelect>
          </label>
        </>}
        <label>核对结果或原因 · {today}（北京时间）<textarea required rows={2} maxLength={2000} value={result} onChange={(event) => setResult(event.target.value)} /></label>
        {action !== "done" && <label>下一次复核日期（晚于今天）<input required type="date" min={today} value={next} onChange={(event) => setNext(event.target.value)} /></label>}
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={disabled || !result.trim() || (action !== "done" && next <= today)}>确认{labels[action]}</button>
          <button type="button" disabled={disabled} onClick={() => { trigger.current?.focus(); setAction(null); }}>取消</button>
        </div>
      </form>}
      </div>
    </>}
  </section>;
}
