"use client";

import type { ScreenerMarket, ScreenerStrategyEvidence } from "../../lib/screenerTypes";
import styles from "../../screener/screener.module.css";

export default function StrategyEvidenceView({ items, onMethod, formatReturn, returnClass, market, source, historical, emptyMessage }: {
  items: ScreenerStrategyEvidence[];
  onMethod: (item: ScreenerStrategyEvidence) => void;
  formatReturn: (value: number) => string;
  returnClass: (value: number) => string;
  market: ScreenerMarket;
  source?: string;
  historical?: boolean;
  emptyMessage?: string;
}) {
  return <section className={styles.evidenceSection} aria-labelledby="evidence-title">
    <header>
      <h2 id="evidence-title" tabIndex={-1}>策略历史表现</h2>
      <p>按触发次数统计 · 同一证券可重复计入</p>
    </header>
    {source && <p className={styles.evidenceSummary} role="status"><strong>{historical ? "历史证据快照" : "本批证据"}</strong> · {source}</p>}
    {historical && <p className={styles.evidenceSummary}>仅供回看，不能用于判断当前行情或最新排名。</p>}
    {items.length > 0 && <p className={styles.evidenceSummary}>仅回看入围证券 · 历史当日股票池未验证 · 未扣佣金与滑点</p>}
    <details className={styles.evidenceSummary}>
      <summary>查看{market === "CN" ? " A 股" : "美股"}策略与样本方法</summary>
      <ul>
        <li>{market === "CN" ? "A 股覆盖趋势突破、放量上涨。" : "美股涨幅榜样本覆盖 Momentum、突破新高、Gap Up、放量上涨与强势股。"}</li>
        <li>触发日前至少 20 根日 K，触发日后至少 3 根日 K。重复触发按多次事件计，窗口可重叠。</li>
        <li>以触发日收盘价为基准，比较次日和第 3 日收盘及随后 3 日最大有利、不利变化。单次涨跌按 ±50% 截断。</li>
      </ul>
    </details>
    <div className={styles.evidenceGrid}>
      {items.map((item) => <article key={item.strategy}>
        <div><strong>{item.strategy}</strong><span>{item.sampleSize} 次样本</span></div>
        <p className={styles.sampleNote}>{historical ? "快照入围者回看" : "当前入围者回看"} · {item.securityCount ?? "未知"} 只独立证券<br />
          {item.firstEvent && item.lastEvent ? `触发日 ${item.firstEvent} 至 ${item.lastEvent}` : "触发日期范围未知"}</p>
        <dl>
          <div><dt>次日上涨占比</dt><dd>{item.winRate1D.toFixed(1)}%</dd></div>
          <div><dt>次日涨跌中位数</dt><dd className={returnClass(item.medianReturn1D)}>{formatReturn(item.medianReturn1D)}</dd></div>
          <div><dt>3 日平均涨跌</dt><dd className={returnClass(item.averageReturn3D)}>{formatReturn(item.averageReturn3D)}</dd></div>
          <div><dt>3 日最大有利 / 不利变化均值</dt><dd>{formatReturn(item.averageMfe3D)} / {formatReturn(item.averageMae3D)}</dd></div>
        </dl>
        <button className={styles.methodButton} type="button" onClick={() => onMethod(item)}>{item.window} · 查看方法</button>
      </article>)}
      {!items.length ? <div className={styles.evidenceEmpty} role="status">{emptyMessage ?? "当前候选日K中没有足够的历史信号样本，系统不会生成模拟胜率。"}</div> : null}
    </div>
  </section>;
}
