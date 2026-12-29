"use client";

import { useState, type ReactNode } from "react";
import { AppSelect, SelectOption } from "./AppSelect";
import { summarizeSignalPerformance, type Breakdown, type SignalSample } from "../lib/signalPerformance";
import styles from "./SignalPerformanceTable.module.css";

function percent(value: number | null) {
  return value == null ? "—" : value.toFixed(2) + "%";
}

export default function SignalPerformanceTable({ samples, title, children, horizon }: {
  samples: SignalSample[];
  title: string;
  children: ReactNode;
  horizon?: ReactNode;
}) {
  const [group, setGroup] = useState<Breakdown>("score");
  const rows = summarizeSignalPerformance(samples, group);
  const completed = rows.reduce((sum, row) => sum + row.all.count, 0);
  const validated = rows.reduce((sum, row) => sum + row.validation.count, 0);
  return <details className={styles.panel}>
    <summary>{title} · B3 / B4 / B5 · 已完成 {completed} / {samples.length} · 样本外 {validated}</summary>
    <div className={styles.controls}>
      {horizon}
      <label>分组
        <AppSelect value={group} onChange={event => setGroup(event.target.value as Breakdown)}>
          <SelectOption value="score">市场与分数</SelectOption>
          {horizon ? <SelectOption value="industry">按行业细分</SelectOption> : null}
          <SelectOption value="volatility">按波动状态细分</SelectOption>
        </AppSelect>
      </label>
    </div>
    {children}
    {rows.length ? <>
      <p>每格先列已完成样本，再列滚动样本外结果。涨幅大于零记胜。观察价格未扣费，不能当作成交收益。</p>
      <div className={styles.scroll}>
        <table>
          <thead><tr>
            <th>分组</th><th>完成 / 信号</th><th>样本外</th><th>平均涨跌</th><th>胜率</th><th>最大回撤</th><th>样本外 Brier</th>
          </tr></thead>
          <tbody>{rows.map(({ name, total, all, validation, brier }) => <tr key={name}>
            <th scope="row">{name}</th><td>{all.count} / {total}</td><td>{validation.count}</td>
            {(["mean", "winRate", "worstDrawdown"] as const).map(metric =>
              <td key={metric}>{percent(all[metric])} <strong>/ {percent(validation[metric])}</strong></td>)}
            <td>{brier == null ? "—" : brier.toFixed(3)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>逐日向前检验。用该组此前已结束的最近 20 个样本胜率预测当天，少于 5 个则不预测。Brier 是预测概率与实际结果的均方误差，越低越好，恒猜 50% 为 0.25。</p>
      <p>最大回撤取单个观察期内从峰到谷的最大跌幅。观察期可能重叠，缺样本与小样本都会影响结论。</p>
    </> : <p>没有可核验的 B3、B4 或 B5，无法估计表现。</p>}
  </details>;
}
