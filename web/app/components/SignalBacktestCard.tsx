import { memo, useState, type ReactNode } from "react";
import type { Candle, GuidePoint } from "../lib/market";
import type { SignalBacktest } from "../lib/research";
import type { StockMarket } from "../lib/security";
import { liftPoints, sellRiskBasis, signalAuditSummary, type SignalPathAudit } from "../lib/signalAudit";
import { dailySignalSamples } from "../lib/signalPerformance";
import SignalPerformanceTable from "./SignalPerformanceTable";
import styles from "./SignalBacktestCard.module.css";

function SignalBacktestCard({ backtest, benchmarkName = "沪深300", benchmarkDetail, benchmarkStatus, stockStatus, trendStudy,
  market = "CN", priceBasis = "", onCostChange, dailyCandles, dailyGuides, children }: {
  children?: ReactNode;
  trendStudy?: ReactNode;
  benchmarkDetail?: string;
  benchmarkStatus?: string;
  stockStatus?: string;
  backtest: SignalBacktest;
  benchmarkName?: string;
  market?: StockMarket;
  priceBasis?: string;
  onCostChange?: (value: number) => void;
  dailyCandles: Candle[];
  dailyGuides: Array<GuidePoint | null>;
}) {
  const [invalidCost, setInvalidCost] = useState<string | null>(null);
  if (priceBasis.includes("待核验")) return <section className="rail-card backtest-card" id="signal-backtest">
    <h3>日 K 回测暂停</h3>
    <p className="method-note">{priceBasis}。复权证据不足，暂不计算历史收益和分组表现。</p>
  </section>;
  if (!backtest.throughDate && stockStatus) return <section className="rail-card backtest-card" id="signal-backtest">
    <h3>日 K 回测 · 暂无定稿数据</h3>
    <p className="method-note">{stockStatus}</p>
    {benchmarkStatus && <p className="method-note">{benchmarkStatus}</p>}
  </section>;
  const buyHorizons = backtest.directions?.buy.horizons ?? backtest.horizons;
  const sellHorizons = backtest.directions?.sell.horizons ?? [];
  const primary = buyHorizons.find((item) => item.periods === 10) ?? buyHorizons[0];
  const sellPrimary = sellHorizons.find((item) => item.periods === 10) ?? sellHorizons[0];
  const audit = backtest.pathAudit;
  const auditLines = signalAuditSummary(audit);
  return (
    <section className="rail-card backtest-card" id="signal-backtest">
      <div className="rail-heading">
        <div className={styles.headingControls}>
          <h3>日 K 回测 · {benchmarkName}</h3>
          <span className={`${styles.regimeBadge} ${styles[backtest.recent?.status ?? "insufficient"]}`}>{backtest.recent?.label ?? "近期样本不足"}</span>
        </div>
        <div>
          <label className={styles.costControl}>往返基础费率
            <input type="number" min="0" max="5" step="any" inputMode="decimal" required
              value={invalidCost ?? backtest.roundTripCostPct} aria-label="回测单次往返交易摩擦百分比"
              aria-invalid={invalidCost !== null}
              aria-describedby={invalidCost !== null ? "backtest-fee-error" : "backtest-fee-basis"}
              onBlur={() => setInvalidCost(null)}
              onKeyDown={event => {
                if (event.key === "Escape" || (event.key === "Enter" && invalidCost === null)) event.currentTarget.blur();
              }}
              onChange={event => {
                const { value, valueAsNumber: fee } = event.currentTarget;
                if (!Number.isFinite(fee) || fee < 0 || fee > 5) {
                  setInvalidCost(value);
                  return;
                }
                setInvalidCost(null);
                onCostChange?.(fee);
              }} />
            <span>%</span>
          </label>
          <span className="calc-badge">{backtest.totalSignals} 个信号</span>
        </div>
      </div>
      {invalidCost !== null && <p className={styles.costError} id="backtest-fee-error" role="status">
        请输入 0% 至 5% 的交易摩擦。本次输入未生效，仍按 {backtest.roundTripCostPct}% 回测。
      </p>}
      <p className={styles.basis} id="backtest-fee-basis">
        {backtest.costModel === "liquidity"
          ? "另计流动性成本，基础费率为 0% 仍可能扣费。"
          : "固定往返费率，设为 0% 时不扣费。"}
      </p>
      <p className={styles.statusLine}>
        {backtest.ruleVersion === "v3" ? "V3 分类研究版" : backtest.ruleVersion === "v2" ? "九转降权研究版" : "标准版"}
        {" · "}{backtest.throughDate ? `截至 ${backtest.throughDate}` : <strong>暂无定稿数据</strong>}
        {backtest.excludedDate && <strong> · 首根未定稿为 {backtest.excludedDate}，从该日起排除</strong>}
        {benchmarkDetail && <> · 基准 {benchmarkDetail}</>}
        {backtest.skippedSignals > 0 && <strong> · {backtest.skippedSignals} 个信号缺下一根开盘或不满足入场条件，已跳过</strong>}
        {!!audit?.watch.unverified && <strong> · {audit.watch.unverified} 次观察 b 缺少同期定稿基准</strong>}
      </p>
      <div className={styles.directionGrid}>
        <DirectionHero label="B 点 · 可交易方向" primary={primary} count={backtest.buySignals}
          unverified={backtest.ruleVersion === "v3" && !!audit?.watch.unverified} />
        <DirectionHero label="S 点 · 仅风险提示" primary={sellPrimary} count={backtest.sellSignals} warning />
      </div>
      <p className={styles.basis}>胜率仅计已完成模拟，小样本不宜外推。S 的反向收益只验证下跌方向，不代表做空收益。</p>
      {audit && auditLines.length > 0 && <details className={styles.breakdown}>
        <summary>收盘路径与次开模拟
          {audit.sell.complete > 0 && <span className={styles.summaryCount}>全部 S 中触及 −5% {audit.sell.touched} / {audit.sell.complete} 个完整窗口</span>}
        </summary>
        <ul className={styles.auditList}>
          {sellPrimary && audit.sell.total > 0 && <li><strong>S 模拟减仓</strong>　无次开 {sellPrimary.noNextOpen ?? "—"}，受阻 {sellPrimary.blockedEntries ?? "—"}，已完成 {sellPrimary.samples}（含延期 {sellPrimary.delayedExits ?? "—"}），未退出 {sellPrimary.pendingExits ?? "—"}。</li>}
          {auditLines.map(line => <li key={line}>{line}</li>)}
        </ul>
        {audit.risk?.rows.some(row => row.alerts) && <SellRiskStudy risk={audit.risk} />}
      </details>}
      <details className={styles.breakdown}>
        <summary>观察期与风险指标</summary>
        {backtest.recent && <RecentBuy recent={backtest.recent} />}
        <p className={styles.basis}>以次开价为起点。B 为退出涨跌幅减往返成本。S 将涨跌幅取反再扣费，正值表示跌幅超过成本。净超额为净收益减去同期基准同方向毛收益，仅计成交时点配对的样本。</p>
        <p className={styles.scrollHint}>左右滑动查看胜率、费用、基准配对与缺口</p>
        <div className={`backtest-table-wrap ${styles.horizons}`} role="region" aria-label="不同日 K 观察期表现，可左右滚动" tabIndex={0}>
          <table className="backtest-table">
            <thead><tr><th>方向与观察期</th><th>已完成</th><th>其中延迟退出</th><th>未退出</th><th>胜率</th><th>平均方向收益</th><th>Profit Factor</th><th>平均成本</th><th>尚未到期</th>
              <th>基准配对 / 完成</th><th>缺入场 / 退出基准</th><th>跨缺口</th><th>剔除后均值</th></tr></thead>
            <tbody>
              {buyHorizons.map((item) => <HorizonRow key={`buy-${item.periods}`} label="B" item={item} />)}
              {sellHorizons.map((item) => <HorizonRow key={`sell-${item.periods}`} label="S" item={item} warning />)}
            </tbody>
          </table>
        </div>
        <ul className={styles.auditList}>
          {primary && <ExecutionNotes label="B" item={primary} />}
          {sellPrimary && <ExecutionNotes label="S" item={sellPrimary} />}
        </ul>
        {primary ? (
          <section className={styles.risk} aria-labelledby="backtest-risk-title">
            <h4 id="backtest-risk-title">B 点 · {primary.periods} 根日 K · 扣费后表现</h4>
            <div className="backtest-risk-grid">
              <Metric label="期望收益" value={formatPercent(primary.expectancy)} tone={primary.expectancy} />
              <Metric label="盈亏比" value={formatRatio(primary.payoffRatio)} />
              <Metric label="Profit Factor" value={formatRatio(primary.profitFactor)} />
              <Metric label="信号序列回撤" value={formatPercent(primary.maxDrawdown)} tone={primary.maxDrawdown} />
              <Metric label="最大连亏" value={primary.samples ? `${primary.maxLossStreak} 次` : "—"} />
              <Metric label={`相对${benchmarkName}净超额`} value={formatPercent(primary.averageExcessReturn)} tone={primary.averageExcessReturn} />
            </div>
          </section>
        ) : null}
      </details>
      {backtest.ruleVersion === "v3" ? <SetupStudy horizon={backtest.horizons.find(item => item.periods === 10)} /> : null}
      <SignalPerformanceTable title="本股日 K · 后 10 根" buySignals={backtest.buySignals} samples={dailySignalSamples(dailyCandles, dailyGuides, market)}>
        <p>比较信号日与第 10 根定稿日 K 的收盘价。缺量或未到期不计完成。沿用图表价格，不另计现金分配。波动取截至信号日近 20 根日涨跌幅的标准差。</p>
      </SignalPerformanceTable>
      {trendStudy}
      {children}
      <details className={`research-method ${styles.breakdown}`}>
        <summary>数据来源、回测执行、费用与样本限制</summary>
        <ul>
          {stockStatus && <li>{stockStatus}</li>}
          {benchmarkStatus && <li>{benchmarkStatus}</li>}
          <li>{backtest.executionModel}。跳过无量{market === "CN" ? "或按板块与历史日期识别的单边涨跌停开盘" : "开盘"}入场。延迟退出计入已完成。</li>
          <li>单次往返交易摩擦基础值 {backtest.roundTripCostPct}%。{backtest.costModel === "liquidity" && "流动性模型的手续费、税费与滑点合计假设为基础值加 min(0.75, 1.5 × √成交额占比) 个百分点。名义金额或成交额无效时在基础值上加 0.75 个百分点。"}价格口径为{priceBasis || "未明确复权，需核对分红送转影响"}。</li>
          {backtest.positionValue != null && <li>单笔名义金额 {backtest.positionValue.toLocaleString("zh-CN")} {market === "US" ? "美元" : "元"}。
            {backtest.maxParticipationPct == null ? "未限制成交额占比。" : `上限为信号日成交额的 ${backtest.maxParticipationPct}%。`}
            估算成交额和滑点不能证明实际可成交。</li>}
          <li>尚未到期的样本计入未退出。跨缺口包含缺失交易日或无效量价，不含已确认的停牌。日历未维护时仅据同期基准识别缺日。基准两端均缺时计作缺入场。</li>
          <li>胜率采用 Wilson 95% 区间。持有期重叠可能让区间偏窄。信号序列回撤与资金曲线回撤的口径不同。</li>
          <li>分钟成交请查看持仓信号时间线与历史盘口回放。</li>
        </ul>
      </details>
    </section>
  );
}

export default memo(SignalBacktestCard);

function RecentBuy({ recent }: { recent: NonNullable<SignalBacktest["recent"]> }) {
  const item = recent.buy.horizons.find(row => row.periods === 10) ?? recent.buy.horizons[0];
  if (!item || !recent.fromDate) return null;
  return <p className={styles.basis}>
    <strong>近 {recent.windowPeriods} 根日 K · B 点观察 {item.periods} 根</strong>　自 {recent.fromDate} 起完成 {item.samples} / {recent.buy.signalCount} 笔，
    {item.samples ? <>独立信号日 {item.signalDays ?? "—"} 天，净均 {formatPercent(item.averageReturn)}，中位数 {formatPercent(item.medianReturn)}，
      去掉最好一笔后均值 {formatPercent(item.averageReturnExBest ?? null)}，胜率 95% 区间 {formatRange(item.winRateLow, item.winRateHigh)}。
    </> : "暂无已完成样本。"}
    {(item.signalDays ?? item.samples) < 8 && "独立信号日不足 8 天，不评估近期表现。"}
  </p>;
}

function SellRiskStudy({ risk }: { risk: NonNullable<SignalPathAudit["risk"]> }) {
  return <>
    <h4>V3 · S 预警与冷却期升级</h4>
    <div className={`backtest-table-wrap ${styles.horizons}`} role="region" aria-label="全部 S 预警的次开路径，可左右滚动" tabIndex={0}>
      <table className="backtest-table">
        <thead><tr><th>类型</th><th>完整 / 提示</th><th>每百根次数</th><th>触跌率</th><th>触跌增量</th><th>反向上涨率</th><th>上涨增量</th></tr></thead>
        <tbody>{risk.rows.map(row => <tr key={row.label}>
          <th scope="row">{row.label}</th>
          <td>{row.samples} / {row.alerts}</td><td>{row.per100Bars?.toFixed(2) ?? "—"}</td>
          <td>{formatRate(row.touchRate)}</td><td>{liftPoints(row.touchLift)}</td>
          <td>{formatRate(row.riseRate)}</td><td>{liftPoints(row.riseLift)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <p className={styles.basis}>{sellRiskBasis(risk)}</p>
  </>;
}

function ExecutionNotes({ label, item }: { label: "B" | "S"; item: SignalBacktest["horizons"][number] }) {
  if (item.blockedEntries == null) return null;
  return <li>
    <strong>{label} · {item.periods} 根</strong>　无次开 {item.noNextOpen}，受阻 {item.blockedEntries}
    {item.blockedEntries > 0 && `（近限 ${item.limitBlockedEntries}，容量 ${item.capacityBlockedEntries}，停牌 ${item.suspendedEntries}，量价无效 ${item.invalidEntries}）`}。
    {item.samples > 0 && <>已完成 {item.samples} 笔中，日历未覆盖 {item.unknownCalendarSamples}，基准有记录而个股缺日 {item.benchmarkGapSamples}，
      量价异常 {item.invalidSamples}，跨停牌 {item.suspendedSamples}，
      成交额估算或越界 {item.amountProxySamples}（其中越界 {item.amountOutOfRangeSamples}）。</>}
  </li>;
}

function SetupStudy({ horizon }: { horizon?: SignalBacktest["horizons"][number] }) {
  return <section className={styles.study} aria-label="V3 十日分类表现">
    <h4>V3 · 10 日分类表现</h4>
    {horizon?.setups?.length ? <details className={styles.breakdown}>
      <summary>查看 {horizon.setups.length} 类信号的收益与风险</summary>
      <div className="backtest-table-wrap" role="region" aria-label="V3 分类表现明细" tabIndex={0}>
        <table className="backtest-table">
          <thead><tr><th>类型</th><th>样本</th><th>盈利率 / 下跌率</th><th>平均表现</th><th>平均最低</th><th>平均最高</th><th>触及 −5%</th></tr></thead>
          <tbody>{horizon.setups.map(row => <tr key={row.name} className={row.direction === "sell" ? styles.warningRow : ""}>
            <th scope="row">{row.direction === "buy" ? "B" : "S"} · {row.name}</th>
            <td data-label="样本">{row.samples}</td><td data-label={row.direction === "buy" ? "盈利率" : "下跌率"}>{row.hitRate.toFixed(1)}%</td><td data-label="平均表现">{formatPercent(row.meanMove)}</td>
            <td data-label="平均最低">{formatPercent(row.averageLow)}</td><td data-label="平均最高">{formatPercent(row.averageHigh)}</td><td data-label="触及 −5%">{row.lossRisk.toFixed(1)}%</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="method-note">仅计已完成样本。B 看扣费后盈利率与净收益，S 看下跌率与实际涨跌幅。最高、最低和触及 −5% 均相对次日开盘价计算。</p>
    </details> : <p className="method-note">暂无已完成的分类样本。</p>}
  </section>;
}

function DirectionHero({ label, primary, count, warning = false, unverified = false }: {
  label: string; primary: SignalBacktest["horizons"][number] | undefined;
  count: number; warning?: boolean; unverified?: boolean;
}) {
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
        : count ? "暂无已完成样本，无法估计胜率"
          : unverified ? "存在缺同期定稿基准的观察 b，暂无可验证的 B" : "区间内没有该方向信号"}</small>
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
      <td>{item.immatureExits ?? "—"}</td>
      <td>{item.benchmarkSamples ?? "—"} / {item.samples}</td>
      <td>{item.missingBenchmarkEntry ?? "—"} / {item.missingBenchmarkExit ?? "—"}</td>
      <td>{item.gapSamples ?? "—"}</td>
      <td>{formatPercent(item.averageReturnExGaps ?? null)}</td>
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
