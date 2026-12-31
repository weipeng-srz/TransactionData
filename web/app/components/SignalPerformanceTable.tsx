"use client";

import { useState, type ReactNode } from "react";
import { AppSelect, SelectOption } from "./AppSelect";
import { summarizeSignalPerformance, type Breakdown, type SignalSample } from "../lib/signalPerformance";
import styles from "./SignalPerformanceTable.module.css";

function percent(value: number | null) {
  return value == null ? "—" : value.toFixed(2) + "%";
}

function missingReasons(missing: ReturnType<typeof summarizeSignalPerformance>[number]["missing"]) {
  return [
    missing.unfinished && `未满 10 根 ${missing.unfinished}`,
    missing.provisional && `未定稿截断 ${missing.provisional}`,
    missing.volume && `成交量无效 ${missing.volume}`,
    missing.close && `收盘价无效 ${missing.close}`,
    missing.date && `日期倒序 ${missing.date}`,
  ].filter(Boolean).join(" · ") || "—";
}

export default function SignalPerformanceTable({ samples, title, children, horizon, buySignals }: {
  samples: SignalSample[];
  title: string;
  children: ReactNode;
  horizon?: ReactNode;
  buySignals?: number;
}) {
  const [group, setGroup] = useState<Breakdown>("score");
  const rows = summarizeSignalPerformance(samples, group);
  const completed = rows.reduce((sum, row) => sum + row.all.count, 0);
  const validated = rows.reduce((sum, row) => sum + row.validation.count, 0);
  const showMissing = !horizon && completed < samples.length;
  return <details className={styles.panel}>
    <summary>
      {title} · B3 / B4 / B5{!horizon && " / B6+"}
      <span className={styles.counts}>已完成 {completed} / {samples.length} · 样本外 {validated} / {completed}</span>
    </summary>
    <div className={styles.controls}>
      {horizon}
      <label>分组
        <AppSelect aria-label="信号表现分组" value={group} onChange={event => setGroup(event.target.value as Breakdown)}>
          <SelectOption value="score">市场与分数</SelectOption>
          {horizon ? <SelectOption value="industry">按行业细分</SelectOption> : null}
          <SelectOption value="volatility">按波动状态细分</SelectOption>
        </AppSelect>
      </label>
    </div>
    {children}
    {!horizon && buySignals != null && <p>
      正式 B 共 {buySignals} 个，按分数分组 {samples.length} 个，完成收盘观察 {completed} 个。
      {buySignals > samples.length && `其中 ${buySignals - samples.length} 个分数不足 3 或无效，未入组。`}
    </p>}
    {rows.length ? <>
      <p>涨幅大于零记胜。观察价格未扣费，不能当作成交收益。
        {validated > 0
          ? <> 涨跌、胜率和回撤上行为全部完成样本，下行为<strong>滚动样本外</strong>。</>
          : " 当前分组无已完成的样本外观测。"}
      </p>
      <div className={styles.scroll} role="region" aria-label={`${title}分组表现，可左右滚动`} tabIndex={0}>
        <table aria-label={`${title}分组表现`}>
          <thead><tr>
            <th scope="col">分组</th><th scope="col">完成 / 信号</th>
            {showMissing && <th scope="col">未完成原因与数量</th>}
            <th scope="col">平均涨跌</th><th scope="col">胜率</th><th scope="col">最大回撤</th>
            {validated > 0 && <><th scope="col">样本外数</th><th scope="col">样本外 Brier</th></>}
          </tr></thead>
          <tbody>{rows.map(({ name, total, missing, all, validation, brier }) => <tr key={name}>
            <th scope="row">{name}</th><td>{all.count} / {total}</td>
            {showMissing && <td className={styles.missing}>{missingReasons(missing)}</td>}
            {(["mean", "winRate", "worstDrawdown"] as const).map(metric =>
              <td key={metric}>{percent(all[metric])}
                {validated > 0 && <strong><span className="sr-only">样本外</span>{percent(validation[metric])}</strong>}
              </td>)}
            {validated > 0 && <><td>{validation.count}</td><td>{brier == null ? "—" : brier.toFixed(3)}</td></>}
          </tr>)}</tbody>
        </table>
      </div>
      <p>逐日向前检验。用同组此前交易日已结束的最近 20 个样本胜率预测当天，少于 5 个则不预测。
        若第 20 个样本处有同日并列，该日全部样本均分剩余权重。
        {validated > 0 && "Brier 是预测概率与实际结果的均方误差，越低越好，恒猜 50% 为 0.25。"}
      </p>
      <p>最大回撤取单个观察期内从峰到谷的最大跌幅。观察期可能重叠，缺样本与小样本都会影响结论。</p>
    </> : <p>{horizon ? "没有可核验的 B3、B4 或 B5" : "没有可核验的 3 分及以上正式 B"}，无法估计表现。</p>}
  </details>;
}
