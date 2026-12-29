"use client";

import { useHoldingTurnover } from "./useHoldingTurnover";
import { formatNumber } from "../../lib/market";
import type { StockMarket } from "../../lib/security";
import { signedPercent } from "./formatting";
import styles from "./HoldingTurnoverComparison.module.css";

export default function HoldingTurnoverComparison({ code, market, quoteDate }: {
  code: string;
  market: StockMarket;
  quoteDate: string;
}) {
  const { node, report, pending, covered, error, retry, freshness } = useHoldingTurnover<HTMLElement>(code, market, quoteDate, true);
  const current = report?.turnover;
  return <section className={styles.panel} ref={node} aria-label="同刻量能与同行">
    <h4>同刻量能与同行</h4>
    {!covered ? <p>该市场的同刻量能与同行数据未覆盖</p>
      : <>
        {!report && !pending && !error && <p>等待自动更新</p>}
        {pending && <p>正在更新同刻行情与同行</p>}
        {error && <p role="status">{error}</p>}
        {!pending && (error || current?.delayed || report?.industryFailed)
          && <button type="button" onClick={retry}>重试量能与同行</button>}
        {current?.time ? <>
            <p>{current.date} {current.time} 北京时间 · 5 分钟 K 截点
              {freshness && ` · 个股量能${freshness}`}
              {current.lunchBreak && " · 午休，沿用上午截点"}{current.delayed && " · 行情延迟"}
              {(pending || error || current.delayed) ? "（旧值）" : ""}</p>
            <div className={styles.comparisons}>
              <div>
                <strong>当日累计 ÷ 前 20 个交易日同刻中位数</strong>
                <p>额比 {current.ratio == null ? current.reason : `${formatNumber(current.ratio, 2)} 倍`} · 样本 {current.sampleCount}/20</p>
                <p>量比 {current.volumeRatio == null ? current.volumeReason : `${formatNumber(current.volumeRatio, 2)} 倍`} · 样本 {current.volumeSampleCount}/20</p>
                {current.amount != null && <p>当日累计 {formatNumber(current.amount / 100_000_000, 2)} 亿元
                  {current.median != null ? ` · 历史中位数 ${formatNumber(current.median / 100_000_000, 2)} 亿元` : ""}</p>}
              </div>
              <div>
                <strong>行业指数与同行 · 较上一交易日收盘</strong>
                {report?.peerBasis ? <p>同行分类 {report.peerBasis} · 比较时点 {current.date} {current.time || "待核验"} 北京时间</p> : null}
                <ul>
                  <li>{report?.industry
                    ? `${report.industry.name}指数（${report.industry.code}） ${signedPercent(report.industry.changePct)}`
                    : `${report?.industryName || "行业"}指数 · ${report?.industryFailed ? "拉取失败" : "同刻数据不足"}`}</li>
                  {report?.peers.map((peer) => <li key={peer.code}>{peer.name}（{peer.code}） {signedPercent(peer.changePct)}</li>)}
                  {(report?.peers.length ?? 0) < 2 && <li>同刻同行样本不足</li>}
                </ul>
              </div>
            </div>
            <p className={styles.source}>东方财富行业分类与指数分时 · 新浪个股五分钟量额和不复权价格</p>
          </> : !error && current ? <p>{current.reason}</p> : null}
      </>}
  </section>;
}
