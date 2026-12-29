import type { ReactNode } from "react";
import type { buildHoldingDailyLevels, HoldingDailyHistory } from "../../lib/holdingDailyLevels";
import { formatNumber } from "../../lib/market";
import type { StockMarket } from "../../lib/security";
import { formatUnitPrice, signedPercent } from "./formatting";
import type { describePortfolioFeeds } from "./portfolioFeedStatus";
import styles from "./HoldingDailyLevels.module.css";

export default function HoldingDailyLevels({ levels, market, turnover, history, daily, retained }: {
  levels: ReturnType<typeof buildHoldingDailyLevels>;
  market: StockMarket;
  turnover: ReactNode;
  history?: HoldingDailyHistory;
  daily: ReturnType<typeof describePortfolioFeeds>["daily"];
  retained?: boolean;
}) {
  const { session, closed, volume } = levels;
  const afterClose = session && (session.localDate > session.date || session.localTime >= session.closeTime);
  const currency = market === "CN" ? "CNY" : "USD";
  const zone = market === "CN" ? "北京时间" : "美东时间";
  const emptyLevel = daily.state === "loading" ? "等待日 K" : daily.state === "not-covered" ? "日 K 未覆盖"
    : daily.state === "failed" ? "本次未取得日 K" : !history?.observedAt || history.priceBasis !== "不复权" ? "待核验" : "样本不足";
  const entries = [
    { label: "前 10 日低点", level: levels.low10, closeLabel: "收盘跌破" },
    { label: "前 20 日高点", level: levels.high20, closeLabel: levels.highConclusion },
    { label: "前一交易日低点", level: levels.previousLow, closeLabel: "收盘跌破" },
  ];
  return <section className={styles.panel} aria-label="日线关键位与量能">
    <div className={styles.heading}>
      <strong>关键位与量能</strong>
      <span>{session ? `${session.date} · ${levels.levelBasis}` : "交易日历数据不足"}</span>
      {levels.priceIssue && <b>{levels.priceIssue}</b>}
      {afterClose && !closed && daily.state === "pending" && <b>日 K 未定稿或未通过独立核验</b>}
    </div>
    <dl className={styles.levels}>
      {entries.map(({ label, level, closeLabel }) => <div key={label} className={styles.level}>
        <dt>{label}</dt>
        <dd>
          {level ? <>
            <strong>{formatUnitPrice(level.price, currency)}</strong>
            <time dateTime={level.date}>形成于 {level.date}</time>
            {level.distancePct != null ? <span>距关键位 {signedPercent(level.distancePct)}</span> : <span>现价待核验</span>}
            {level.crossing ? <span className={styles.crossing}>
              {level.crossing === "confirmed" ? closeLabel : level.crossing === "recovered" ? "盘中过线后收回" : afterClose ? "价格过线，日 K 待定稿" : "盘中价格过线"}
            </span> : null}
          </> : <span>{emptyLevel}</span>}
        </dd>
      </div>)}
    </dl>
    <dl className={styles.volume}>
      {turnover}
      {afterClose ? <div>
        <dt>盘后全天成交量比</dt>
        <dd>
          {volume.ratio != null ? <strong>{formatNumber(volume.ratio, 2)} 倍</strong> : null}
          <span>{volume.state === "met" ? "量能达到规则" : volume.state === "below" ? "量能不足"
            : volume.state === "no-rule" ? "仅展示倍数" : "量能待核实"} · 样本 {volume.sampleCount}/20</span>
          {volume.reason && <small>{volume.reason}</small>}
          <details>
            <summary>成交量比口径</summary>
            <small>{session?.date} 全天成交股数 ÷ 前 20 个交易日平均成交股数</small>
          </details>
        </dd>
      </div> : null}
    </dl>
    {history?.observedAt ? <small>{history.source} · 采集 {history.observedAt} {zone}{daily.state === "failed" ? " · 拉取失败，保留历史" : retained ? " · 沿用已取得历史" : ""}</small> : null}
  </section>;
}
