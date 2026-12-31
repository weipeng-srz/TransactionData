import { useState } from "react";
import type { Candle } from "../lib/market";
import type { StockMarket } from "../lib/security";
import { exchangeClock } from "../lib/quoteEvidence";
import { compareShareVolume, volumeAuditFields } from "../lib/volumeAudit";
import styles from "./VolumeAudit.module.css";

type Props = {
  code: string;
  market: StockMarket;
  bars: Candle[];
  date: string;
  basis?: string;
  provider?: string;
  observedAt: string;
  liveDate: string;
  liveSource?: string;
  liveAt?: string;
};

export default function VolumeAudit(props: Props) {
  const [picked, setPicked] = useState<string | null>(null);
  const [external, setExternal] = useState("");
  const date = picked ?? props.date;
  const bar = props.bars.find(item => item.date === date);
  const live = date === props.liveDate;
  const [, source, , session, venues] = volumeAuditFields(props.code, "1d", props.provider,
    live ? props.liveSource || "实时快照" : undefined);
  const stamp = props.liveAt && Date.parse(props.liveAt);
  const clock = live && stamp && Number.isFinite(stamp) ? exchangeClock(props.market, new Date(stamp)) : null;
  const observed = live ? clock && [clock.date, clock.time].join(" ") : props.observedAt;
  const zone = props.market === "US" ? "美东" : "北京";
  const result = bar && compareShareVolume(bar.volume, external);
  const valid = bar && Number.isSafeInteger(bar.volume) && bar.volume >= 0;
  return (
    <details className={styles.audit} onToggle={event => {
      if (!event.currentTarget.open) { setPicked(null); setExternal(""); }
      else if (picked === null) setPicked(props.date);
    }}>
      <summary>核对日 K 成交量</summary>
      <div className={styles.form}>
        <label>{props.code} · {zone}交易日
          <input type="date" min={props.bars[0]?.date} max={props.bars.at(-1)?.date}
            value={date} onChange={e => { setPicked(e.currentTarget.value); setExternal(""); }} />
        </label>
        {!valid ? <span role="status">该日没有可核对的成交量。</span> : <>
          <strong>{bar.volume.toLocaleString("zh-CN")} 股 · {bar.provisional ? "未定稿" : "已定稿"}</strong>
          <span>{props.basis?.startsWith(source) ? props.basis : `${source} · ${props.basis || "复权口径未知"}`}<br />{session} · 成交场所范围{venues}<br />
            采集于{zone}时间 {observed || "未知"}</span>
          <label>同日外部成交量（股）
            <input inputMode="numeric" autoComplete="off" value={external} placeholder="输入或粘贴股数"
              onChange={e => setExternal(e.currentTarget.value)} aria-invalid={!!external && !result} />
          </label>
          <output aria-live="polite">{!external ? "仅在本页比较，请核对统计时段和场所。"
            : result ? `平台减外部 = ${result.difference.toLocaleString("zh-CN", { signDisplay: "exceptZero" })} 股`
            : "请输入非负整数，单位为股。"}</output>
        </>}
      </div>
    </details>
  );
}
