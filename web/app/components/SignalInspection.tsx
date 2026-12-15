import { signalLabel, signalStateLabels, type SignalRecord } from "../lib/signalEvidence";
import type { TimelineSignal } from "../lib/holdingSignalTimeline";
import type { StockCurrency } from "../lib/security";
import styles from "./SignalInspection.module.css";

export default function SignalInspection({ signal, currency, source, annotation }: {
  signal: SignalRecord | TimelineSignal;
  currency: StockCurrency;
  source: string;
  annotation?: string;
}) {
  const period = signal.period === "1m" ? "1 分钟" : "日 K";
  const zone = currency === "USD" ? "美东时间" : "北京时间";
  const clock = signal.time ? `${signal.date} ${signal.time}` : signal.date;
  const status = signalStateLabels[signal.state];
  const money = new Intl.NumberFormat("zh-CN", { style: "currency", currency, maximumFractionDigits: 3 });
  const price = signal.price != null && signal.price > 0 ? money.format(signal.price) : "未取得";
  const timestamp = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false, timeZone: currency === "USD" ? "America/New_York" : "Asia/Shanghai" });
  return <details className={styles.inspection}>
    <summary>
      <span className={styles.badge} data-state={signal.state}>{signalLabel(signal)} · {status}</span>
      <span>{clock} · {period}</span>
      {annotation ? <small>{annotation}</small> : null}
    </summary>
    <dl>
      <div><dt>触发 K 线</dt><dd>{clock} · {zone} · {period}</dd></div>
      <div><dt>{signal.state === "withdrawn" ? "撤销前触发价" : signal.state === "forming" ? "暂态触发价" : "触发价"}</dt><dd>{price}</dd></div>
      <div><dt>首次确认</dt><dd>{signal.firstConfirmedAt ? <time dateTime={signal.firstConfirmedAt}>{timestamp(signal.firstConfirmedAt)} · {zone}</time> : "未知"}</dd></div>
      <div><dt>最近复核</dt><dd>{signal.lastReviewedAt ? <time dateTime={signal.lastReviewedAt}>{timestamp(signal.lastReviewedAt)} · {zone}</time> : "未知"}</dd></div>
      {source ? <div><dt>K 线来源</dt><dd>{source}</dd></div> : null}
      <div><dt>得分依据</dt><dd>{signal.reasons.join("、")}</dd></div>
    </dl>
    {signal.changes.length ? <ol aria-label="观测到的状态变化">
      {signal.changes.map((change, index) => <li key={`${change.at}:${index}`}>
        <time dateTime={change.at}>{timestamp(change.at)}</time>
        <span>
          {change.from ? `${change.from} → ` : "首次记录 · "}{change.to}
          {change.atClose ? " · 收盘确认" : ""}
          {change.price == null ? "" : ` · ${money.format(change.price)}`}
          {change.reasons?.length ? ` · ${change.reasons.join("、")}` : ""}
        </span>
      </li>)}
    </ol> : <small>当前观测状态：{status}</small>}
  </details>;
}
