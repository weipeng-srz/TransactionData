"use client";

import { useMemo, useState } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import type { StockHoldings } from "../../lib/holdings";
import { buildPortfolioRisk, riskCorrelation } from "./portfolioRisk";
import type { PortfolioQuote } from "./types";
import styles from "./PortfolioRiskPanel.module.css";

type Group = ReturnType<typeof buildPortfolioRisk>[number];
type OpenStock = (key: string) => void;

function percent(value: number | null) {
  return value === null ? "—" : (value * 100).toFixed(2) + "%";
}

export function PortfolioRiskGroup({ group, open }: { group: Group; open: OpenStock }) {
  const [referenceKey, setReference] = useState(group.rows[0]?.key ?? "");
  const { rows, currency, total, priced, coverage, excluded } = group;
  const reference = rows.find(row => row.key === referenceKey) ?? rows[0];
  const label = currency === "USD" ? "美股 · USD" : "A 股 · CNY";
  return <section className={styles.group} aria-label={label + " 组合风险"}>
    <header>
      <h3>{label}</h3>
      <span>有效报价 {priced}/{total} 只</span>
      <span>纳入 {rows.length}/{total} 只</span>
      <span>占有效报价市值 {percent(coverage)}</span>
    </header>
    {group.warning && <p><strong className={styles.caution}>{group.warning}</strong></p>}
    {excluded.length > 0 && <details className={styles.issues}>
      <summary>未纳入 {excluded.length} 只 · 按市值查看原因</summary>
      <ul>{excluded.map(row => <li key={row.key}>
        <button type="button" onClick={() => open(row.key)}>{row.name}{row.code !== row.name && " · " + row.code}</button>
        <span>{row.pricedWeight === null ? "市值未知" : "占有效报价市值 " + percent(row.pricedWeight)}</span>
        <span>{row.reason}</span>
      </li>)}</ul>
    </details>}
    {reference && <>
      <p>按 {group.quoteDate} 报价和当前股数计算权重 · 收盘区间 {group.first} 至 {group.last} · 共同日收益 {group.days} 组
        {group.sampleDailyVolatility !== null
          ? (excluded.length ? " · 样本日波动率 " : " · 日波动率 ") + percent(group.sampleDailyVolatility)
          : " · 样本方差为零或无法估计，贡献无定义"}
      </p>
      {rows.length > 1 && <label>相关性对照
        <AppSelect aria-label={currency + " 相关性对照"} value={reference.key} onChange={event => setReference(event.target.value)}>
          {rows.map(row => <SelectOption key={row.key} value={row.key}>{row.name}{row.name !== row.code && " · " + row.code}</SelectOption>)}
        </AppSelect>
      </label>}
      {rows.length > 1 && <p className={styles.scrollHint}>左右滑动表格查看风险贡献和相关性</p>}
      <div className={styles.scroll} role="region" aria-label={label + " 风险明细"} tabIndex={0}>
        <table aria-label={label + " 持仓风险贡献"}>
          <thead><tr>
            <th scope="col">证券</th><th scope="col">{excluded.length ? "样本内资金占比" : "资金占比"}</th>
            <th scope="col">{excluded.length ? "样本内风险贡献" : "风险贡献"}</th>
            {rows.length > 1 && <th scope="col">与 {reference.code} 相关性</th>}
          </tr></thead>
          <tbody>{rows.map(row => {
            const correlation = riskCorrelation(reference.deviations, row.deviations);
            return <tr key={row.key}>
              <th scope="row"><button type="button" onClick={() => open(row.key)}>{row.name}</button>
                {row.code !== row.name && <small>{row.code}</small>}{row.retained && <small>沿用已核验收盘</small>}
              </th>
              <td>{percent(row.weight)}</td>
              <td><b>{percent(row.varianceShare)}</b>
                {row.varianceShare != null && row.varianceShare < 0 && <small>抵消波动</small>}
              </td>
              {rows.length > 1 && <td>{correlation?.toFixed(3) ?? "—"}</td>}
            </tr>;
          })}</tbody>
        </table>
      </div>
      {rows.length === 1 && <p>仅 1 只可计算，无法比较证券间相关性。</p>}
    </>}
  </section>;
}

export default function PortfolioRiskPanel({ holdings, quotes, feedQuotes, open, paused }: {
  holdings: StockHoldings; quotes: Record<string, PortfolioQuote>; feedQuotes: Record<string, PortfolioQuote>;
  open: OpenStock; paused: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [days, setDays] = useState<60 | 120>(60);
  const groups = useMemo(() => expanded && !paused ? buildPortfolioRisk(holdings, quotes, feedQuotes, days) : [],
    [expanded, paused, holdings, quotes, feedQuotes, days]);
  return <details className={styles.panel} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>组合风险贡献与相关性 <span>按币种看每只持仓对波动的影响</span></summary>
    {paused ? <p>持仓变动确认中，暂不计算风险。</p> : <>
      <label>日收益样本
        <AppSelect value={days} onChange={event => setDays(event.target.value === "120" ? 120 : 60)}>
          <SelectOption value="60">近 60 个交易日</SelectOption>
          <SelectOption value="120">近 120 个交易日</SelectOption>
        </AppSelect>
      </label>
      <p>只使用连续 {days + 1} 个交易日的前复权收盘价，盘中截至上一交易日，缺价不补。权重仅按同币种已纳入的持仓计算，不受列表筛选影响。</p>
      {groups.map(group => <PortfolioRiskGroup key={group.market} group={group} open={open} />)}
      <p>风险贡献是按当前固定权重估算的组合方差份额，可为负或超过 100%。相关系数越接近 1，同向波动越明显，接近 −1 则多为反向。无波动时相关性留空。结果仅描述历史样本，不计入账户盈亏。</p>
    </>}
  </details>;
}
