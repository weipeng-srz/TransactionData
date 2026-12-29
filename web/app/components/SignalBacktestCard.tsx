import { memo, type ReactNode } from "react";
import type { Candle, GuidePoint } from "../lib/market";
import type { SignalBacktest } from "../lib/research";
import type { StockMarket } from "../lib/security";
import { dailySignalSamples } from "../lib/signalPerformance";
import SignalPerformanceTable from "./SignalPerformanceTable";
import styles from "./SignalBacktestCard.module.css";

function SignalBacktestCard({ backtest, benchmarkName = "沪深300", market = "CN", priceBasis = "", onCostChange, dailyCandles, dailyGuides, children }: {
  children?: ReactNode;
  backtest: SignalBacktest;
  benchmarkName?: string;
  market?: StockMarket;
  priceBasis?: string;
  onCostChange?: (value: number) => void;
  dailyCandles: Candle[];
  dailyGuides: Array<GuidePoint | null>;
}) {
  if (priceBasis.includes("待核验")) return <section className="rail-card backtest-card" id="signal-backtest">
    <h3>日 K 回测暂停</h3>
    <p className="method-note">{priceBasis}。复权证据不足，暂不计算历史收益和分组表现。</p>
  </section>;
  const buyHorizons = backtest.directions?.buy.horizons ?? backtest.horizons;
  const sellHorizons = backtest.directions?.sell.horizons ?? [];
  const primary = buyHorizons.find((item) => item.periods === 10) ?? buyHorizons[0];
  const sellPrimary = sellHorizons.find((item) => item.periods === 10) ?? sellHorizons[0];
  return (
    <section className="rail-card backtest-card" id="signal-backtest">
      <div className="rail-heading">
        <div className={styles.headingControls}>
          <p className="eyebrow">HISTORICAL VALIDATION</p>
          <h3>日 K · B 收益 / S 风险验证 · {benchmarkName}</h3>
          <span className={`${styles.regimeBadge} ${styles[backtest.recent?.status ?? "insufficient"]}`}>{backtest.recent?.label ?? "近期样本不足"}</span>
        </div>
        <div>
          <label className={styles.costControl}>交易摩擦
            <input type="number" min="0" max="5" step="0.05" value={backtest.roundTripCostPct} onChange={(event) => onCostChange?.(Math.max(0, Math.min(5, Number(event.target.value) || 0)))} aria-label="回测单次往返交易摩擦百分比" />
            <span>%</span>
          </label>
          <span className="calc-badge">{backtest.totalSignals} 个信号</span>
        </div>
      </div>
      <p className="method-note">
        {backtest.ruleVersion === "v3" ? "V3 分类研究版" : backtest.ruleVersion === "v2" ? "九转降权研究版" : "标准版"}
        {" · "}{backtest.throughDate ? `回测截至 ${backtest.throughDate}` : "暂无定稿数据"}
        {backtest.excludedDate ? ` · ${backtest.excludedDate} 未定稿，已排除` : ""}
        {backtest.skippedSignals > 0 ? ` · ${backtest.skippedSignals} 个信号缺下一根开盘或不满足入场条件，已跳过` : ""}
        {" · "}分钟成交请用持仓信号时间线与历史盘口回放。
      </p>
      <div className={styles.directionGrid}>
        <DirectionHero label="B 点 · 可交易方向" primary={primary} count={backtest.buySignals} />
        <DirectionHero label="S 点 · 仅风险提示" primary={sellPrimary} count={backtest.sellSignals} warning />
      </div>
      <p className={styles.basis}>胜率只统计已完成的样本。B 看扣费后的收益，S 用股价涨跌幅取反再扣费，正值表示跌幅超过成本。S 仅验证方向，不代表实际做空收益。</p>
      {children}
      <div className={`backtest-table-wrap ${styles.horizons}`} role="region" aria-label="不同日 K 观察期表现，可左右滚动" tabIndex={0}>
        <table className="backtest-table">
          <thead><tr><th>方向与观察期</th><th>已完成</th><th>其中延迟退出</th><th>未退出</th><th>胜率</th><th>平均方向收益</th><th>Profit Factor</th><th>平均成本</th></tr></thead>
          <tbody>
            {buyHorizons.map((item) => <HorizonRow key={`buy-${item.periods}`} label="B" item={item} />)}
            {sellHorizons.map((item) => <HorizonRow key={`sell-${item.periods}`} label="S" item={item} warning />)}
          </tbody>
        </table>
      </div>
      {backtest.ruleVersion === "v3" ? <SetupStudy horizon={backtest.horizons.find(item => item.periods === 10)} /> : null}
      <SignalPerformanceTable title="本股日 K · 后 10 根" samples={dailySignalSamples(dailyCandles, dailyGuides, market)}>
        <p>从信号日收盘观察到第 10 根定稿日 K 收盘，按收盘序列计算。缺量或未到期单列。沿用图表价格口径，不另计现金分配。波动为截至信号日近 20 根日涨跌幅的标准差。</p>
      </SignalPerformanceTable>
      {primary ? (
        <div className="backtest-risk-grid" aria-label={`${primary.periods}期回测风险指标`}>
          <Metric label="期望收益" value={formatPercent(primary.expectancy)} tone={primary.expectancy} />
          <Metric label="盈亏比" value={formatRatio(primary.payoffRatio)} />
          <Metric label="Profit Factor" value={formatRatio(primary.profitFactor)} />
          <Metric label="信号序列回撤" value={formatPercent(primary.maxDrawdown)} tone={primary.maxDrawdown} />
          <Metric label="最大连亏" value={primary.samples ? `${primary.maxLossStreak} 次` : "—"} />
          <Metric label={`相对${benchmarkName}`} value={formatPercent(primary.averageExcessReturn)} tone={primary.averageExcessReturn} />
        </div>
      ) : null}
      <details className="research-method">
        <summary>回测执行、费用与样本限制</summary>
        <ul>
          <li>{backtest.executionModel}。跳过无量{market === "CN" ? "或按板块与历史日期识别的单边涨跌停开盘" : "开盘"}入场。延迟退出计入已完成。</li>
          <li>单次往返交易摩擦基础值 {backtest.roundTripCostPct.toFixed(2)}%。{backtest.costModel === "liquidity" && "流动性模型会在其上估算手续费、税费与滑点合计假设。"}价格口径为{priceBasis || "未明确复权，需核对分红送转影响"}。</li>
          <li>胜率区间使用 Wilson 95% 估计。重叠持有期会让区间偏窄，少量样本不宜外推。信号序列回撤与资金曲线回撤的口径不同。</li>
        </ul>
      </details>
    </section>
  );
}

export default memo(SignalBacktestCard);

function SetupStudy({ horizon }: { horizon?: SignalBacktest["horizons"][number] }) {
  return <section className={styles.study} aria-label="V3 十日分类表现">
    <h4>V3 · 10 日分类表现</h4>
    {horizon?.setups?.length ? <>
      <div className="backtest-table-wrap">
        <table className="backtest-table">
          <thead><tr><th>类型</th><th>样本</th><th>盈利率 / 下跌率</th><th>平均表现</th><th>平均最低</th><th>平均最高</th><th>触及 −5%</th></tr></thead>
          <tbody>{horizon.setups.map(row => <tr key={row.name} className={row.direction === "sell" ? styles.warningRow : ""}>
            <th scope="row">{row.direction === "buy" ? "B" : "S"} · {row.name}</th>
            <td data-label="样本">{row.samples}</td><td data-label={row.direction === "buy" ? "盈利率" : "下跌率"}>{row.hitRate.toFixed(1)}%</td><td data-label="平均表现">{formatPercent(row.meanMove)}</td>
            <td data-label="平均最低">{formatPercent(row.averageLow)}</td><td data-label="平均最高">{formatPercent(row.averageHigh)}</td><td data-label="触及 −5%">{row.lossRisk.toFixed(1)}%</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="method-note">以次日开盘为起点。B 统计扣费后盈利率与净收益，S 统计股价下跌率与实际涨跌幅。最高、最低和触及 −5% 均按区间价格相对起点计算。仅统计已完成样本，少量样本不宜外推。</p>
    </> : <p className="method-note">暂无已完成的分类样本。</p>}
  </section>;
}

function DirectionHero({ label, primary, count, warning = false }: { label: string; primary: SignalBacktest["horizons"][number] | undefined; count: number; warning?: boolean }) {
  return (
    <div className={`${styles.directionHero} ${warning ? styles.warningHero : ""}`}>
      <span>{label}{primary && ` · ${primary.periods} 根日 K`}</span>
      <dl>
        <div><dt>{warning ? "平均反向收益" : "平均净收益"}</dt>
          <dd className={tone(primary?.averageReturn ?? null)}>{formatPercent(primary?.averageReturn ?? null)}</dd></div>
        <div><dt>胜率</dt><dd>{formatRate(primary?.winRate)}</dd></div>
        <div><dt>已完成 / 信号</dt><dd>{primary?.samples ?? "—"} / {count}</dd></div>
      </dl>
      <small>{primary?.samples
        ? `${primary.wins} 次胜出 · 胜率 95% 区间 ${formatRange(primary.winRateLow, primary.winRateHigh)}`
        : count ? "暂无已完成样本，无法估计胜率" : "区间内没有该方向信号"}</small>
    </div>
  );
}

function HorizonRow({ label, item, warning = false }: { label: "B" | "S"; item: SignalBacktest["horizons"][number]; warning?: boolean }) {
  return (
    <tr className={warning ? styles.warningRow : ""}>
      <th scope="row">{label} · {item.periods} 根日 K</th>
      <td>{item.samples}</td>
      <td>{item.delayedExits ?? "—"}</td>
      <td>{item.pendingExits ?? "—"}</td>
      <td>{formatRate(item.winRate)}</td>
      <td className={tone(item.averageReturn)}>{formatPercent(item.averageReturn)}</td>
      <td>{formatRatio(item.profitFactor)}</td>
      <td>{formatRate(item.averageCostPct)}</td>
    </tr>
  );
}

function formatRate(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "—" : `${value.toFixed(2)}%`;
}

function Metric({ label, value, tone: metricTone }: { label: string; value: string; tone?: number | null }) {
  return <div><span>{label}</span><strong className={metricTone == null ? "" : tone(metricTone)}>{value}</strong></div>;
}

function formatPercent(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function tone(value: number | null): string {
  return (value ?? 0) > 0 ? "is-up" : (value ?? 0) < 0 ? "is-down" : "";
}

function formatRatio(value: number | null): string { return value == null || !Number.isFinite(value) ? "—" : `${value.toFixed(2)}x`; }
function formatRange(low: number | null, high: number | null): string { return low == null || high == null ? "—" : `${low.toFixed(0)}–${high.toFixed(0)}%`; }
