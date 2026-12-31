"use client";

import { useMemo } from "react";
import type { StockHoldings } from "../../lib/holdings";
import { minuteIssueText } from "../../lib/minuteQuality";
import { marketOf } from "../../lib/security";
import { buildRiskCoverage } from "./portfolioRisk";
import type { PortfolioQuote } from "./types";
import styles from "./PortfolioChecks.module.css";

const percent = (n: number) => (n * 100).toFixed(2) + "%";

export default function RiskCoverage({ holdings, quotes, feeds, paused, retry }: {
  holdings: StockHoldings; quotes: Record<string, PortfolioQuote>; feeds: Record<string, PortfolioQuote>;
  paused: boolean; retry: (key: string, target: "daily" | "realtime") => void;
}) {
  const groups = useMemo(() => paused ? [] : buildRiskCoverage(holdings, quotes, feeds),
    [paused, holdings, quotes, feeds]);
  if (paused) return <p className={styles.warn}>持仓变更尚未确认，组合风险暂停计算。</p>;
  const keys = Object.keys(holdings);
  const offline = keys.length > 0 && keys.every(key => feeds[key]?.realtimeFetch === "error" && feeds[key]?.dailyFetch === "error");
  return <>
    {offline && <p className={styles.warn} role="status">行情服务降级 · 全部持仓的报价和日 K 刷新失败。正在等待重试，请核对本机服务和网络。</p>}
    {groups.map(group => {
    const { excluded, coverage, unpriced, valuationOnly, market, total, priced, count } = group;
    const minutes = market !== "US" ? [] : keys.flatMap(key => {
      const minute = feeds[key]?.minuteFetch;
      if (marketOf(holdings[key]) !== market || !minute || minute.status === "ready") return [];
      return [{ key, label: minuteIssueText(minute.status, market), coverage: minute.coverage }];
    });
    if (!excluded.length && !minutes.length && !group.independent.length) return null;
    const largest = excluded[0];
    return <details className={styles.check} key={market}>
      <summary className={styles.coverage}>
        <strong>{market === "US" ? "美股" : "A 股"} · 60 日风险 <b>{count}/{total}</b></strong>
        {coverage !== null && <span className={styles.value}>
          <span>风险有效报价市值覆盖 <b>{percent(coverage)}</b></span>
          <span className={styles.meter} aria-hidden="true"><i style={{ width: percent(coverage) }} /></span>
        </span>}
        <span className={styles.issues}>
          {excluded.length > unpriced && coverage !== null && <b>未覆盖 {percent(1 - coverage)}</b>}
          {valuationOnly > 0 && <span>{valuationOnly} 只可估值，风险权重待核验</span>}
          {unpriced > valuationOnly && <span>{unpriced - valuationOnly} 只市值未知</span>}
          {!!minutes.length && <span>分钟待核 {minutes.length} 只</span>}
          {excluded.length > 0 && <b>全仓波动率不可用</b>}
          {!!group.independent.length && <span>{group.independent.join("、")} 按独立收盘计权</span>}
          {largest?.pricedWeight != null && <span>最大缺口 {largest.code} {percent(largest.pricedWeight)} · {largest.reason}</span>}
        </span>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path d="m3 6 5 5 5-5" stroke="currentColor" strokeWidth="1.7" /></svg>
      </summary>
      {!!group.independent.length && <p>风险权重采用独立收盘。持仓市值另核对股数和报价来源，交易日收益单独核验。</p>}
      {excluded.length > 0 && <p>这里固定展示 60 日覆盖。短历史持仓可在「持仓」的「组合风险贡献与相关性」切换到近 20 个交易日查看。</p>}
      {!!excluded.length && <>
        <p>风险有效报价 {priced}/{total}。未获有效报价 {unpriced} 只。纳入市值 {group.exposure.includedValue.toFixed(2)} /
          分母 {group.exposure.denominator?.toFixed(2) ?? "未知"}，已知排除 {group.exposure.knownExcludedValue.toFixed(2)}
          {" "}{market === "US" ? "USD" : "CNY"}。{unpriced > 0 && "全仓市值覆盖未知。"}覆盖率只以能用于风险计权的市值为分母。样本波动率与贡献仅适用于已纳入持仓。</p>
        {excluded.map(({ key, code, reason, pricedWeight, valuationOnly, quotedAt }) => <div className={styles.row} key={key}>
          <span><b>{code}</b>　{valuationOnly ? "可估值，风险权重待核验" : pricedWeight === null ? "市值未知" : percent(pricedWeight)}
            {quotedAt && ` · ${quotedAt} ${market === "US" ? "美东" : "北京"}时间`} · {reason}</span>
          <button type="button" aria-label={code + " 复核日 K 与权益"} disabled={feeds[key]?.dailyFetch === "loading"} onClick={() => retry(key, "daily")}>复核日 K 与权益</button>
          <button type="button" aria-label={code + " 重试报价"} disabled={feeds[key]?.realtimeFetch === "loading"} onClick={() => retry(key, "realtime")}>重试报价</button>
        </div>)}
      </>}
      {!!minutes.length && <>
        <p>常规盘分钟单独核对。分钟缺口不影响日线风险覆盖，补缺分钟不用于确认收盘或发出信号。</p>
        {minutes.map(({ key, label, coverage }) => <div className={styles.row} key={key}>
          <span>{holdings[key].code} · {label} {coverage}</span>
          <button type="button" aria-label={holdings[key].code + " 重试分钟"} disabled={feeds[key]?.realtimeFetch === "loading"} onClick={() => retry(key, "realtime")}>重试分钟</button>
        </div>)}
      </>}
    </details>;
  })}</>;
}
