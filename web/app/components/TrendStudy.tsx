"use client";

import { memo, useMemo, useState } from "react";
import type { Candle } from "../lib/market";
import type { StockMarket } from "../lib/security";
import { compareDailyTrends } from "../lib/trendStudy";
import { dailyStudyExecution, dailyStudyPeriods } from "../lib/researchVersions";
import styles from "./TrendStudy.module.css";

type Props = {
  candles: Candle[];
  benchmark: Candle[];
  benchmarkCode?: string;
  market: StockMarket;
  code: string;
  name: string;
  fee: number;
};

function percentage(value?: number | null) {
  return value == null ? "—" : (value > 0 ? "+" : "") + value.toFixed(2) + "%";
}

type Selection = { period: number; capacity: boolean };

function Results({ candles, benchmark, benchmarkCode, market, code, name, fee, period, capacity, onChange }:
  Props & Selection & { onChange: (selection: Selection) => void }) {
  const result = useMemo(() => compareDailyTrends(candles, benchmark, {
    ...dailyStudyExecution, market, code, name, roundTripCostPct: fee, maxParticipationPct: capacity ? 0.1 : undefined,
  }, period), [candles, benchmark, market, code, name, fee, period, capacity]);
  const { reading } = result;
  if (!reading || !result.start) return <p>需要 60 根有效的定稿日线预热和至少一根观察日线。</p>;
  const settings = {
    format: "trendsight-trend-settings-v1",
    description: "趋势筛选实验参数摘要，仅供查阅。未附行情、持仓或回测结果，无法导入日 K 版本复算。",
    market, code, benchmarkCode: benchmarkCode || null, benchmarkAvailable: !result.missing,
    start: result.start, through: result.date, warmupBars: 60,
    period, roundTripCostPct: fee, maxParticipationPct: capacity ? 0.1 : null,
    ...dailyStudyExecution, currency: market === "US" ? "USD" : "CNY",
    rules: result.rows.map(row => row.name),
    filters: { minimumBuyScore: 4, kama: [10, 2, 30], adxPeriod: 14, minimumAdx: 25,
      strongDown: "ADX ≥ 25、−DI 高于 +DI、KAMA 回落且收盘低于 KAMA" },
  };
  return <>
    <p className={styles.description}>{result.date} · {reading.strongDown ? "符合强下行条件" : "未满足强下行全部条件"}</p>
    <dl className={styles.values}>
      <div><dt>KAMA</dt><dd>{reading.kama.toFixed(3)}</dd></div>
      <div><dt>ADX</dt><dd>{reading.adx.toFixed(1)}</dd></div>
      <div><dt>+DI</dt><dd>{reading.plusDI.toFixed(1)}</dd></div>
      <div><dt>−DI</dt><dd>{reading.minusDI.toFixed(1)}</dd></div>
    </dl>
    <div className={styles.controls}>
      <div className={styles.periods} role="group" aria-label="观察期">
        {dailyStudyPeriods.map(n => <button key={n} type="button" aria-pressed={period === n}
          onClick={() => onChange({ period: n, capacity })}>{n} 根</button>)}
      </div>
      <label><input type="checkbox" checked={capacity} onChange={event => onChange({ period, capacity: event.target.checked })} />
        限制名义仓位 ≤ 信号日成交额的 0.1%
      </label>
      <a download={`${market}-${code}-${result.date}-trend-${period}-${capacity ? "capped" : "uncapped"}.json`}
        href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(settings, null, 2))}`}>
        导出实验参数摘要
      </a>
    </div>
    <p className={styles.description}>收起后保留选择。切股或刷新前可下载参数，供查阅，不能作为日 K 版本导入。</p>
    {result.missing && <p role="status">未取得同期基准，V3 无法确认 B。标准版仍可单独核对。</p>}
    <div className={styles.scroll} role="region" aria-label="研究筛选前后表现" tabIndex={0}>
      <table className="backtest-table">
        <thead><tr><th>规则</th><th>B 完成</th><th>B 净均</th><th>超额 / 配对</th><th>S 完成</th><th>S 股价均值</th><th>跳过 / 待退</th></tr></thead>
        <tbody>{result.rows.map(({rule, name: label, buy, sell, skipped}) =>
          <tr key={rule}>
            <th scope="row">{label}</th>
            <td>{buy.samples}</td><td>{percentage(buy.averageReturn)}</td>
            <td>{percentage(buy.averageExcessReturn)} / {buy.benchmarkSamples ?? 0}</td>
            <td>{sell.samples}</td><td>{percentage(sell.averageReturn == null || sell.averageCostPct == null
              ? null : -(sell.averageReturn + sell.averageCostPct))}</td>
            <td>{skipped} / {(buy.pendingExits ?? 0) + (sell.pendingExits ?? 0)}</td>
          </tr>)}</tbody>
      </table>
    </div>
    <p className={styles.description}>从 {result.start} 起，次开入场、固定窗口退出。名义 8 万{market === "US" ? "美元" : "元"}，基础往返 {fee}% 加流动性成本。跳过和待退合计 B、S 两个方向。未配对的样本不计超额。</p>
    <p className={styles.description}>B4+ 只保留 V3 至少 4 分的正式 B。趋势筛选在强下行时排除 B，仅保留此时的 S。强下行要求 ADX(14) ≥ 25、−DI 高于 +DI、KAMA(10, 2, 30) 回落且收盘低于该线。</p>
    <p className={styles.description}>此处独立比较历史分组。主图信号、持仓提醒和版本存档沿用原规则。样本少或持有期重叠时，均值容易受个别行情影响。</p>
  </>;
}

function TrendStudy(props: Props) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<Selection>({ period: 10, capacity: false });
  return <details className={styles.study} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>趋势筛选实验 · B4+、KAMA 与 ADX{!open && ` · ${selection.period} 根 · ${selection.capacity ? "限仓 0.1%" : "不限仓"}`}</summary>
    {open && <Results {...props} {...selection} onChange={setSelection} />}
  </details>;
}

export default memo(TrendStudy);
