import type { QuoteCrossCheck } from "../lib/quoteCrossCheck";
import styles from "./QuoteCrossCheckDetails.module.css";

const titles = { matched: "两源相符", conflict: "多源报价冲突", unavailable: "对照源未取得", incomparable: "暂不可比" };

export default function QuoteCrossCheckDetails({ check, market, stale }: {
  check: QuoteCrossCheck; market: "CN" | "US"; stale?: boolean;
}) {
  const unit = market === "US" ? "美元" : "元";
  const fmt = (n: number | null) => n == null ? "—" : n.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
  return <details className={styles.proof} data-state={check.status}>
    <summary>
      <strong>{stale && check.status !== "conflict" ? "上次核验 · " : ""}{titles[check.status]}</strong>
      <span>{check.detail}</span>
    </summary>
    <div className={styles.cards}>
      {[check.primary, check.secondary].map((q, i) => q && <div key={i}>
        <strong>{q.provider} · {q.code}</strong>
        <p>{q.date} {q.time || "日 K"} · {market === "US" ? "美东" : "北京"} · {unit}</p>
        <p>现价 {fmt(q.price)}　前收 {fmt(q.previousClose)}　开 {fmt(q.open)}　高 {fmt(q.high)}　低 {fmt(q.low)}</p>
        <p>量 {fmt(q.volume)} 股{q.volumeStep === 100 ? "（整手换算）" : ""}　额 {fmt(q.amount)}{q.amount != null && unit}{q.amountStep === 10000 ? "（万元取整）" : ""}</p>
        <p>采集于 {new Date(q.fetchedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })} 北京时间</p>
      </div>)}
    </div>
    <p>按来源时点比对原始行情。收盘定稿、当日盈亏和信号仍需各自核验。</p>
  </details>;
}
