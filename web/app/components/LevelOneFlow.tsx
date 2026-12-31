import { memo } from "react";
import { openTradePivot } from "../lib/tradePivotTransfer";
import type { FlowBucket, LevelOneFile, LevelOneFlowSummary } from "../lib/levelOneFlow";
import styles from "./LevelOneFlow.module.css";

const formatAmount = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function amount(value: number | null, signed = false) {
  if (value == null) return "—";
  if (value && Math.abs(value) < 50) return `${value > 0 ? "+" : "−"}<0.01`;
  return `${signed && value > 0 ? "+" : ""}${formatAmount.format(value / 10_000)}`;
}

function coverageLabel({ coverage, buy, sell, unknown }: FlowBucket, showUnknown = false) {
  if (coverage == null) return "—";
  const percent = ((showUnknown ? 1 - coverage : coverage) * 100).toFixed(1);
  // Rounding cannot turn a small but non-zero amount into all or nothing.
  if (percent === "100.0" && (showUnknown ? buy + sell : unknown) > 0) return "大于 99.9%";
  if (percent === "0.0" && (showUnknown ? unknown : buy + sell) > 0) return "小于 0.1%";
  return percent + "%";
}

function netCell(bucket: FlowBucket, previous?: FlowBucket) {
  const { net } = bucket;
  const change = net != null && previous?.net != null ? net - previous.net : null;
  const missing = !bucket.count ? "无样本" : bucket.coverage == null ? "无金额" : bucket.coverage ? "净差暂停" : "方向未知";
  return <td>
    <strong className={net ? net > 0 ? "is-up" : "is-down" : ""}>{amount(net, true)}</strong>
    {net == null ? <small>{missing}</small> : previous && <small>{change == null ? "前窗缺证据" : `较前窗 ${amount(change, true)}`}</small>}
  </td>;
}

function Trend({ trend, minutes }: { trend: LevelOneFlowSummary["trend"]; minutes: number }) {
  const rows = trend.filter((row) => row.minutes === minutes).reverse();
  if (!rows.length) return null;
  const peak = Math.max(1, ...rows.map((row) => Math.abs(row.buckets[0].net ?? 0)));
  return <div className={styles.scroll} tabIndex={0} role="region" aria-label={`${minutes} 分钟趋势明细`}>
    <table aria-label={`${minutes} 分钟分段趋势`}>
      <thead><tr><th>{minutes} 分钟段末</th><th>全量净差</th><th>≥ 300 万</th><th>≥ 500 万</th><th>方向覆盖</th></tr></thead>
      <tbody>{rows.map(({ end, partial, buckets }) => {
        const { net, coverage } = buckets[0];
        const width = Math.abs(net ?? 0) / peak * 50;
        return <tr key={end}>
          <th scope="row">{end}{partial && " · 未满"}</th>
          <td>
            {net != null && <span aria-hidden="true" className={styles.bar}>
              <i className={net > 0 ? "is-up" : "is-down"} style={{ width: `${width}%`, left: `${net < 0 ? 50 - width : 50}%` }} />
            </span>}
            {amount(net, true)}
          </td>
          {netCell(buckets[1])}{netCell(buckets[2])}
          <td>{coverage == null ? "未覆盖" : coverageLabel(buckets[0])}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

function LevelOneFlow({ metadata, loading, stale, reload, message, code, csv }: {
  code?: string;
  csv?: string;
  metadata: LevelOneFile["metadata"] | null;
  loading: boolean;
  stale: boolean;
  reload: () => void;
  message: string;
}) {
  const flow = metadata?.flow;
  const audit = metadata?.audit;
  const paused = stale || metadata?.stale || audit?.mode === "暂停";
  const observing = audit?.mode === "仅观察";
  const total = flow?.totals[0];
  return <section className={styles.panel} aria-label="L1 资金切片" id="level1-flow" tabIndex={-1}>
    <header>
      <strong>L1 主动买卖差额 · 万元</strong>
      {flow && <span>常规窗口截至 {flow.windowEnd ?? "未覆盖"} · 累计含全部时段</span>}
      {message && <span className={stale ? styles.warning : ""} role="status">{message}</span>}
      <button type="button" onClick={reload} disabled={loading}>{loading ? "正在更新…" : "刷新 L1"}</button>
      <button type="button" onClick={() => openTradePivot(code, csv, stale)}>成交透视 ↗</button>
    </header>
    {metadata && flow && total && <>
      {audit ? <div className={styles.audit} data-paused={paused}>
        <div role="status">
          <strong>{paused ? "净差暂停 · 仅供核对原始切片" : observing ? "盘中观察 · 仅统计已收到的切片" : "常规段金额在容差内"}</strong>
          {audit.parts.map(part => <span key={part.name}>{part.name} {part.status}</span>)}
        </div>
        <p>{audit.reason}</p>
        <details>
          <summary>核对金额、容差与快照时间</summary>
          <p>{audit.source} · 北京时间 {audit.before} → {audit.end} · 序号 {audit.sequence}</p>
          {audit.clockRetry && <p>取数后首次快照 {audit.clockRetry.original.time} · 重试 {audit.clockRetry.retry?.time || "未取得"}
            {" · "}{audit.clockRetry.recovered ? "时点已对齐" : "时点未对齐"}</p>}
          {audit.parts.map(part => <p key={part.name}>{part.name} {part.count} 条 · 合计 {part.sum} 元
            {part.target && ` · 快照 ${part.target} 元 · 差额 ${part.diff} 元`}
            {part.tolerance && ` · 容差 ±${part.tolerance} 元`}</p>)}
          <p>按快照口径将截至 15:00:59 的金额和后续金额分开核对。切片的交易时段、方向仍按原始时间判断。金额相符无法排除等额错漏，也不确认收盘价。</p>
        </details>
      </div> : <p>{paused && "净差暂停 · "}旧版明细缺少完整性证据，仅展示已收到的切片。</p>}
      <p className={styles.scrollHint}>左右滑动表格查看买卖额与方向覆盖率</p>
      <div className={styles.scroll} tabIndex={0} role="region" aria-label="分档净差、买卖额与覆盖率">
        <table aria-label="分档主动买卖与相邻窗口趋势">
          <thead><tr>
            <th>切片金额</th><th>{observing ? "已取净差" : "累计净差"}</th>
            {flow.windows.map(({ minutes }) => <th key={minutes}>近 {minutes} 分钟净差</th>)}
            <th>主动买</th><th>主动卖</th><th>方向未知</th><th>方向覆盖</th>
          </tr></thead>
          <tbody>{flow.totals.map((bucket, i) => <tr key={bucket.threshold}>
            <th scope="row">{bucket.threshold ? `≥ ${bucket.threshold / 10_000} 万` : "全量"}<small>{bucket.count} 条</small></th>
            {netCell(bucket)}
            {netCell(flow.windows[0].latest[i], flow.windows[0].previous[i])}
            {netCell(flow.windows[1].latest[i], flow.windows[1].previous[i])}
            <td>{bucket.count ? amount(bucket.buy) : "—"}</td><td>{bucket.count ? amount(bucket.sell) : "—"}</td>
            <td>{bucket.count ? amount(bucket.unknown) : "—"}<small>{bucket.unknownCount} 条</small></td>
            <td>{coverageLabel(bucket)}<small>{bucket.coverage == null ? "无金额" : `未知 ${coverageLabel(bucket, true)}`}</small></td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>{metadata.source} · {metadata.recordKind} · {metadata.granularity} · {metadata.count} 条 · {flow.firstTime} 至 {flow.lastTime} · 上游提供成交笔数 {metadata.tradeCount} · {flow.amountBasis}，合计 {amount(total.buy + total.sell + total.unknown)} 万元</p>
      <p>净差为主动买减主动卖。300 万档包含 500 万档，两档不能相加。仅连续竞价按原始性质 2/B 买、1/S 卖，集合竞价、盘后和其他性质归入未知。覆盖按金额计算，不代表行情完整率。聚合切片不能证明机构身份。</p>
      <details>
        <summary>查看窗口买卖与方向覆盖</summary>
        <p>按北京时间从最后一条常规记录向前取自然分钟，不含左端点。前窗为紧邻的等长时段。无已知方向金额时不计算净差。金额档位按单条记录划分，包含更高档。</p>
        <div className={styles.scroll} tabIndex={0} role="region" aria-label="相邻窗口买卖与方向覆盖"><table>
          <thead><tr><th>窗口</th><th>切片金额</th><th>记录数</th><th>主动买</th><th>主动卖</th><th>方向未知</th><th>方向覆盖</th><th>净差</th></tr></thead>
          <tbody>{flow.windows.flatMap(({ minutes, latest, previous }) => [latest, previous].flatMap((group, index) => group.map((bucket) =>
            <tr key={`${minutes}-${index}-${bucket.threshold}`}>
              <th scope="row">{index ? "前窗" : "最近"} {minutes} 分钟</th>
              <td>{bucket.threshold ? `≥ ${bucket.threshold / 10_000} 万` : "全量"}</td>
              <td>{bucket.count}</td>
              {[bucket.buy, bucket.sell, bucket.unknown].map((value, col) => <td key={col}>{bucket.count ? amount(value) : "—"}</td>)}
              <td>{coverageLabel(bucket)}</td>{netCell(bucket)}
            </tr>)))}</tbody>
        </table></div>
      </details>
      {!paused && flow.trend.length > 0 && <details>
        <summary>查看 5 / 15 分钟分段趋势</summary>
        <p>按上午 09:30、下午 13:00 起算，段末时刻归入本段，午休跳过。首段包含起始时刻。各表用全量净差最大绝对值作刻度，空缺不补零。</p>
        <div className={styles.trend}>
          <Trend trend={flow.trend} minutes={5} />
          <Trend trend={flow.trend} minutes={15} />
        </div>
      </details>}
    </>}
    <details id="level1-after-close">
      <summary>收盘竞价与盘后记录{flow ? ` · 盘后 ${flow.afterCount} 条 · 时段待核验 ${flow.uncertainCount} 条` : " · 等待 L1"}</summary>
      <p>按原始北京时间划分，14:57–15:00 收盘集合竞价，15:05–15:30 盘后固定价格交易。两源未提供交易所时段标识，15:00 后至 15:05 前的切片单列待核验。</p>
      {flow?.closingRows.length ? <div className={styles.scroll} tabIndex={0} role="region" aria-label="收盘竞价与盘后成交记录"><table>
        <thead><tr>{["成交时间", "时段", "价格（元）", "股数", "成交笔数", "金额（万元）", "原始性质"].map((label) => <th key={label}>{label}</th>)}</tr></thead>
        <tbody>{flow.closingRows.map((row) => <tr key={row[2]}>
          <th scope="row">{row[1]}</th><td>{row[14]}</td><td>{row[5]}</td><td>{row[9]}</td><td>{row[10] || "未提供"}</td><td>{amount(Number(row[11]))}</td><td>{row[12]}（{row[13] || "未知"}）</td>
        </tr>)}</tbody>
      </table></div> : <p>{flow ? "当前明细尚未覆盖这些时段" : message || "等待 L1 明细"}</p>}
    </details>
  </section>;
}

export default memo(LevelOneFlow);
