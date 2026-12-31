import {
  evaluatedCheck, formatReviewMetric, journalStats, reviewComplete, reviewInPerformance, ruleStats, tradeMetrics, tradeGroup, tradeGroupLabels, type JournalMarket, type ReviewEntry, type TradeGroup, type TradingRule,
} from "../../lib/tradingJournal";
import styles from "./ReviewWorkspace.module.css";

export type SampleFilter = { label: string; matches: (entry: ReviewEntry) => boolean };
type ShowSample = (filter: SampleFilter) => void;
const rate = (value: number | null) => value == null ? "—" : `${value.toFixed(1)}%`;

export function evaluationFilter(rule?: TradingRule, version?: number): SampleFilter {
  return {
    label: rule ? `${rule.title} · ${version ? `v${version}` : "全部版本"} · 已评价` : "含已评价规则的已完成复盘",
    matches: (entry) => reviewComplete(entry) && reviewInPerformance(entry) && entry.ruleChecks.some((check) => evaluatedCheck(check, rule?.id, version, rule)),
  };
}

export function RuleScores({ rule, entries, onShow }: { rule: TradingRule; entries: ReviewEntry[]; onShow: ShowSample }) {
  return <div className={styles.ruleScore}>
    {[rule.version, undefined].map((version) => {
      const stats = ruleStats(rule.id, entries, version, rule);
      return <div key={version ?? "all"}>
        <span>{version ? `当前版本 v${version}` : "全部版本"}</span>
        {stats.sampleCount ? <button type="button" onClick={() => onShow(evaluationFilter(rule, version))}>
          {stats.followed}/{stats.sampleCount} · 执行率 {rate(stats.executionRate)}
        </button> : <p>0 次，暂无执行率</p>}
        <span>遵守 {stats.followed} · 违反 {stats.broken}</span>
      </div>;
    })}
  </div>;
}

export function MarketSamples({ entries, market, onShow, onEdit }: {
  entries: ReviewEntry[]; market: JournalMarket; onShow: ShowSample; onEdit: (entry: ReviewEntry) => void;
}) {
  const stats = journalStats(entries, market);
  const label = market === "CN" ? "A 股 · CNY" : "美股 · USD";
  const groups = new Map<TradeGroup, ReviewEntry[]>();
  for (const item of entries) {
    if (item.market !== market) continue;
    const group = tradeGroup(item);
    if (!group) continue;
    const rows = groups.get(group) ?? [];
    rows.push(item);
    groups.set(group, rows);
  }
  function show(group: TradeGroup) {
    const rows = groups.get(group);
    if (!rows?.length) return;
    if (group !== "closed" && rows.length === 1) { onEdit(rows[0]); return; }
    onShow({ label: `${label} · ${tradeGroupLabels[group]}`, matches: (item) => item.market === market && tradeGroup(item) === group });
  }
  const trades = [...groups].reduce((count, [key, rows]) => key === "simulation" || key === "adjustment" ? count : count + rows.length, 0);
  const outcomes = [
    { label: "盈利", sign: 1, tone: "up" },
    { label: "持平", sign: 0, tone: "flat" },
    { label: "亏损", sign: -1, tone: "down" },
  ];
  const signs = (groups.get("closed") ?? []).map(item => Math.sign(tradeMetrics(item).netPnl!));
  const breakdown = outcomes.map(outcome => ({ ...outcome, count: signs.filter(sign => sign === outcome.sign).length }));
  const net = stats.netPnl === null ? "—" : (market === "CN" ? "¥" : "$") + formatReviewMetric(stats.netPnl, 2, false, 2);
  return <section className={styles.ruleCard}>
    <h3>{label}</h3>
    <div className={styles.insightNumbers}>
      <div><span>已实现净盈亏</span><strong data-direction={stats.netPnl == null ? "" : stats.netPnl > 0 ? "up" : stats.netPnl < 0 ? "down" : ""}>{net}</strong>
        {stats.netPnl !== null && Math.abs(stats.netPnl) > 0 && Math.abs(stats.netPnl) < 0.01 &&
          <details><summary>精确值</summary>{stats.netPnl} {market === "CN" ? "CNY" : "USD"}</details>}
      </div>
      <div><span>盈利比例</span>
        <button type="button" disabled={!stats.closedTrades} onClick={() => show("closed")}>
          {stats.closedTrades ? `${stats.wins}/${stats.closedTrades} · ${rate(stats.winRate)}` : "暂无样本"}
        </button>
      </div>
      <div><span>完整平仓样本</span><button type="button" disabled={!stats.closedTrades} onClick={() => show("closed")}>{stats.closedTrades} 笔</button></div>
    </div>
    {stats.closedTrades > 0 && <div className={styles.pnlOutcomes} role="group" aria-label={`${label} 按净盈亏查看平仓记录`}>
      <div aria-hidden="true">{breakdown.map(({ tone, count }) =>
        <span key={tone} data-outcome={tone} style={{ flexGrow: count }} />)}</div>
      {breakdown.map(({ label: result, sign, tone, count }) =>
        <button key={tone} type="button" data-outcome={tone} disabled={!count} onClick={() =>
          onShow({ label: `${label} · 已平仓 · ${result}`, matches: item =>
            item.market === market && tradeGroup(item) === "closed" && Math.sign(tradeMetrics(item).netPnl!) === sign })}>
          {result} {count} 笔
        </button>)}
    </div>}
    {trades > 0 && <div className={styles.tradeCoverage}>
      <span>计入净盈亏 {stats.closedTrades} / {trades} 笔</span>
      <progress aria-label={`${label} 净盈亏样本覆盖`} value={stats.closedTrades} max={trades} />
    </div>}
    {trades > stats.closedTrades && <p className={styles.scope}>未计入的 {trades - stats.closedTrades} 笔交易按首要原因归类，点击可补充记录。</p>}
    {trades > stats.closedTrades && <div className={styles.actions}>
      {(Object.keys(tradeGroupLabels) as TradeGroup[]).filter((key) => key !== "closed" && key !== "simulation" && key !== "adjustment").map((key) =>
        <button type="button" key={key} disabled={!groups.has(key)} onClick={() => show(key)}>
          {tradeGroupLabels[key]} {groups.get(key)?.length ?? 0}
        </button>)}
    </div>}
    {(groups.has("simulation") || groups.has("adjustment")) && <div className={styles.actions}>
      <span>单独记录，不计入实盘样本和规则执行率</span>
      {(["simulation", "adjustment"] as const).map(key => groups.has(key) &&
        <button type="button" key={key} onClick={() => show(key)}>{tradeGroupLabels[key]} {groups.get(key)!.length}</button>)}
    </div>}
    <p className={styles.scope}>{trades ? "观察记录不参与统计。样本较少时，单笔交易对盈利比例影响较大。" : "尚无交易记录。观察记录不参与统计。"}</p>
  </section>;
}
