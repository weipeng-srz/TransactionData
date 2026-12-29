"use client";

import { formatNumber } from "../../lib/market";
import type { StockMarket } from "../../lib/security";
import { formatShares } from "./formatting";
import { useHoldingTurnover } from "./useHoldingTurnover";
import styles from "./HoldingTurnoverComparison.module.css";

export default function HoldingTurnoverMetric({ code, market, date }: { code: string; market: StockMarket; date: string }) {
  const { node, covered, reading, pending, error, retry, freshness } = useHoldingTurnover<HTMLDivElement>(code, market, date);
  const value = reading?.turnover;
  const profile = reading?.profile;
  const stale = error || value?.delayed || pending;
  return <div ref={node} className={styles.metric}>
    <dt>同刻量能</dt>
    <dd>
      {!covered ? <span>{market === "US" ? "美股暂无同刻量能，当前仅支持沪深 A 股" : "同刻量能未覆盖"}</span> : <>
        {!reading && !pending && !error && <span>等待自动更新</span>}
        {pending && <span>{reading ? "更新中" : "同刻量能加载中"}</span>}
        {error && <span role="status">{error}</span>}
        {value && <>
          {value.time && <small>{value.date} {value.time} 北京时间 · {reading.source}
            {freshness && ` · ${freshness}`}
            {value.lunchBreak ? " · 午休，沿用上午截点" : ""}
            {value.delayed ? " · 延迟" : ""}{stale ? "（旧值）" : ""}</small>}
          {!value.time && !error ? <span>{value.reason}</span> : null}
          {value.time ? <>
            <strong>额比 {multiple(value.ratio)}</strong><span>样本 {value.sampleCount}/20</span>
            <strong>量比 {multiple(value.volumeRatio)}</strong><span>样本 {value.volumeSampleCount}/20</span>
            {value.reason && <small>成交额 · {value.reason}</small>}
            {value.volumeReason && <small>成交量 · {value.volumeReason}</small>}
            <small>VWAP {value.vwap == null ? "待核验" : `¥${formatNumber(value.vwap, 3)}`} · 截点换手率 {value.turnoverPct == null ? "待核验" : `${formatNumber(value.turnoverPct, 2)}%`}</small>
          </> : null}
          {profile ? <small>腾讯 {profile.date} {profile.time} 流通 A 股 {profile.listedAShares.toLocaleString("zh-CN")} 股
            {profile.quotedTurnoverPct != null ? ` · 报价换手率 ${formatNumber(profile.quotedTurnoverPct, 2)}%` : ""}</small>
            : value.time && <small>{reading.profileError || "缺少同日可核验流通 A 股本"}，无法计算换手率</small>}
          {value.time && <details>
            <summary>累计量额、计算口径与同刻样本</summary>
            <p>累计 {value.volume == null ? "股数缺失" : formatShares(value.volume)} · {money(value.amount)}</p>
            <p>额比与量比分别用当日累计值除以前 20 个交易日的同刻中位数。</p>
            <p>VWAP 为累计成交额（元）÷ 累计股数。截点换手率为累计股数 ÷ 同日流通 A 股本。报价与五分钟线的来源、截止时间或统计范围可能不同。</p>
            <p>各交易日只累计到 {value.time}，缺根、重复或无成交不计入对应样本。未满 20 日不计算倍数。</p>
            <table aria-label="历史同刻成交量与成交额">
              <thead><tr><th>交易日</th><th>累计股数</th><th>累计成交额</th></tr></thead>
              <tbody>{value.samples?.map((row) => <tr key={row.date}>
                <td>{row.date}</td><td>{row.volume == null ? "缺失" : formatShares(row.volume)}</td><td>{money(row.amount)}</td>
              </tr>)}</tbody>
              <tfoot><tr><th>中位数</th><td>{value.volumeMedian == null ? "—" : formatShares(value.volumeMedian)}</td><td>{money(value.median)}</td></tr></tfoot>
            </table>
          </details>}
        </>}
        {!pending && (error || value?.delayed || reading?.profileError || reading?.freshness?.status === "partial")
          && <button type="button" onClick={retry}>重试量能</button>}
      </>}
    </dd>
  </div>;
}

function money(amount: number | null) {
  return amount == null ? "金额缺失" : amount >= 100_000_000 ? `${formatNumber(amount / 100_000_000, 2)} 亿元`
    : amount >= 10_000 ? `${formatNumber(amount / 10_000, 2)} 万元` : `${formatNumber(amount, 2)} 元`;
}

function multiple(value: number | null) {
  return value == null ? "待核验" : `${formatNumber(value, 2)} 倍`;
}
