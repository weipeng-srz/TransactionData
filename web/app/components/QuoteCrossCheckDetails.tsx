import type { QuoteCrossCheck } from "../lib/quoteCrossCheck";
import styles from "./QuoteCrossCheckDetails.module.css";

const titles = { matched: "两源相符", conflict: "多源报价冲突", unavailable: "对照源未取得", incomparable: "暂不可比" };

export default function QuoteCrossCheckDetails({ check, market, stale }: {
  check: QuoteCrossCheck; market: "CN" | "US"; stale?: boolean;
}) {
  const unit = market === "US" ? "美元" : "元";
  const fmt = (n: number | null) => n == null ? "—" : n.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
  const proof = market === "US" ? check.settlement : undefined;
  const title = check.status === "matched" && proof?.ohlc === "rounding-candidate" ? "收盘价一致" : titles[check.status];
  return <details className={styles.proof} data-state={check.status}>
    <summary>
      <strong>{stale && check.status !== "conflict" ? "上次核验 · " : ""}{title}</strong>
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
    {proof && <p>腾讯 {proof.listing} 报价更新于 {proof.updatedAt} 美东时间，日 K 仅标交易日。</p>}
    {proof?.rounding.map(({ field, regular, daily, quote }) => <p key={field}>
      {{ open: "开盘价", high: "最高价", low: "最低价" }[field]}舍入候选 · 新浪 {regular} · 腾讯报价 {quote} · 腾讯日 K {daily} 美元
    </p>)}
    <p>按来源时点比对原始行情。收盘定稿、当日盈亏和信号仍需各自核验。</p>
  </details>;
}
