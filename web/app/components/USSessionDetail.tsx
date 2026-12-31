import { sessionNames, type USSessionBar } from "../lib/usSessionTypes";
import styles from "./USSessionDetail.module.css";

const usd = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 8 });
const shares = new Intl.NumberFormat("en-US");

export default function USSessionDetail({ bar }: { bar: USSessionBar }) {
  const tone = bar.close > bar.open ? styles.rise : bar.close < bar.open ? styles.fall : undefined;
  return <div className={styles.detail} role="group" aria-label="所选 K 线详情">
    <div className={styles.stamp}>
      <strong>{sessionNames[bar.session]}</strong>
      <time dateTime={bar.at}>美东 {bar.date} <b>{bar.time}</b> 起</time>
      <span>{bar.minutes} 分钟</span>
    </div>
    <dl className={styles.values}>
      <div><dt>开</dt><dd>{usd.format(bar.open)}</dd></div>
      <div><dt>高</dt><dd>{usd.format(bar.high)}</dd></div>
      <div><dt>低</dt><dd>{usd.format(bar.low)}</dd></div>
      <div><dt>收</dt><dd className={tone}>{usd.format(bar.close)}</dd></div>
      <div className={styles.volume}><dt>成交量</dt><dd>{shares.format(bar.volume)} 股</dd></div>
    </dl>
    <div className={styles.source}>USD · 来源 {bar.source}</div>
  </div>;
}
