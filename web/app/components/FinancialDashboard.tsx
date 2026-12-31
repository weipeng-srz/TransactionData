"use client";

import { alignedPeriods, numericFinancialRows, revenueDetails } from "../lib/financialComparison";
import { validMarketDay } from "../lib/cnMarketValidation";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createRequestDeadline } from "../lib/requestDeadline";
import type { FinancialDataset } from "../lib/financials";
import type {
  FinancialAnalysisPeriod,
  FinancialBalanceMetrics,
  FinancialMetrics,
  FinancialViewMode,
} from "../lib/financialAnalysis";
import FinancialChart, { type FinancialChartSeries } from "./FinancialChart";
import type { StockCurrency } from "../lib/security";

import { useWorkspaceView } from "../hooks/useWorkspaceView";
import { workspaceAnchor } from "../lib/workspaceNavigation";
import { WorkspaceTabs, WorkspacePanel } from "./WorkspaceTabs";
import { financialViews, financialAnchors, financialContext } from "../lib/financialNavigation";
import styles from "./FinancialDashboard.module.css";

type LoadState = { phase: "idle" | "loading" | "success" | "error"; detail: string };
type RangeKey = "8q" | "12q" | "5y" | "10y";
type DisplayMode = "absolute" | "yoy" | "qoq" | "ratio";
type ProfitKey = "parentNetProfit" | "deductNetProfit";
type MetricKey = keyof FinancialMetrics | keyof FinancialBalanceMetrics;
type MetricSelection = { key: MetricKey; rowTop: number };

type TableRow = {
  key: MetricKey;
  label: string;
  group: string;
  source: "flow" | "balance";
  format: "amount" | "percent" | "ratio" | "days";
  formula: string;
};

const tableRows: TableRow[] = [
  { key: "revenue", label: "营业收入", group: "经营规模", source: "flow", format: "amount", formula: "SEC 申报收入" },
  { key: "operatingCost", label: "营业成本", group: "经营规模", source: "flow", format: "amount", formula: "利润表营业成本" },
  { key: "grossProfit", label: "毛利润", group: "经营规模", source: "flow", format: "amount", formula: "营收基准 - 营业成本" },
  { key: "operatingProfit", label: "营业利润", group: "经营规模", source: "flow", format: "amount", formula: "利润表营业利润" },
  { key: "parentNetProfit", label: "归母净利润", group: "经营规模", source: "flow", format: "amount", formula: "归属于母公司股东净利润" },
  { key: "deductNetProfit", label: "扣非归母净利润", group: "经营规模", source: "flow", format: "amount", formula: "扣除非经常性损益后的归母净利润" },
  { key: "nonRecurringProfit", label: "非经常性损益差额", group: "经营规模", source: "flow", format: "amount", formula: "归母净利润 - 扣非归母净利润" },
  { key: "grossMargin", label: "毛利率", group: "盈利能力", source: "flow", format: "percent", formula: "(营收基准 - 营业成本) ÷ 营收基准" },
  { key: "netMargin", label: "归母净利率", group: "盈利能力", source: "flow", format: "percent", formula: "归母净利润 ÷ 营收基准" },
  { key: "deductMargin", label: "扣非净利率", group: "盈利能力", source: "flow", format: "percent", formula: "扣非归母净利润 ÷ 营收基准" },
  { key: "roe", label: "ROE", group: "盈利能力", source: "flow", format: "percent", formula: "累计采用披露值，TTM 为滚动归母净利润 ÷ 期初期末平均归母净资产" },
  { key: "roic", label: "ROIC", group: "盈利能力", source: "flow", format: "percent", formula: "公开财务指标中的投入资本回报率" },
  { key: "researchExpense", label: "研发费用", group: "盈利能力", source: "flow", format: "amount", formula: "利润表研发费用" },
  { key: "researchExpenseRatio", label: "研发费用率", group: "盈利能力", source: "flow", format: "percent", formula: "研发费用 ÷ 营收基准" },
  { key: "operatingCashFlow", label: "经营活动现金流净额", group: "现金流", source: "flow", format: "amount", formula: "现金流量表经营活动现金流量净额" },
  { key: "investingCashFlow", label: "投资活动现金流净额", group: "现金流", source: "flow", format: "amount", formula: "现金流量表投资活动现金流量净额" },
  { key: "financingCashFlow", label: "筹资活动现金流净额", group: "现金流", source: "flow", format: "amount", formula: "现金流量表筹资活动现金流量净额" },
  { key: "capex", label: "资本性支出", group: "现金流", source: "flow", format: "amount", formula: "购建固定资产、无形资产和其他长期资产支付的现金" },
  { key: "freeCashFlow", label: "自由现金流", group: "现金流", source: "flow", format: "amount", formula: "经营活动现金流净额 - 资本性支出" },
  { key: "cashCoverage", label: "经营现金流／净利润", group: "现金流", source: "flow", format: "ratio", formula: "经营活动现金流净额 ÷ 归母净利润；仅在归母净利润为正时解释该倍数" },
  { key: "accountsReceivable", label: "应收账款", group: "资产质量", source: "balance", format: "amount", formula: "资产负债表期末应收账款" },
  { key: "receivableDays", label: "应收账款周转天数", group: "资产质量", source: "balance", format: "days", formula: "公开财务指标中的应收账款周转天数" },
  { key: "inventory", label: "存货", group: "资产质量", source: "balance", format: "amount", formula: "资产负债表期末存货" },
  { key: "inventoryDays", label: "存货周转天数", group: "资产质量", source: "balance", format: "days", formula: "公开财务指标中的存货周转天数" },
  { key: "contractLiabilities", label: "合同负债", group: "资产质量", source: "balance", format: "amount", formula: "资产负债表期末合同负债" },
  { key: "goodwill", label: "商誉", group: "资产质量", source: "balance", format: "amount", formula: "资产负债表期末商誉" },
  { key: "fixedAssets", label: "固定资产", group: "资产质量", source: "balance", format: "amount", formula: "资产负债表期末固定资产" },
  { key: "constructionInProgress", label: "在建工程", group: "资产质量", source: "balance", format: "amount", formula: "资产负债表期末在建工程" },
  { key: "cash", label: "货币资金", group: "偿债能力", source: "balance", format: "amount", formula: "资产负债表期末货币资金" },
  { key: "interestBearingDebt", label: "有息负债", group: "偿债能力", source: "balance", format: "amount", formula: "A 股按短期借款、长期借款、应付债券、一年内到期非流动负债和租赁负债合计。美股按短期借款、长期债务流动与非流动部分和融资租赁负债合计。缺项时留空。" },
  { key: "netDebt", label: "净负债", group: "偿债能力", source: "balance", format: "amount", formula: "有息负债 - 货币资金" },
  { key: "currentRatio", label: "流动比率", group: "偿债能力", source: "balance", format: "ratio", formula: "流动资产 ÷ 流动负债" },
  { key: "quickRatio", label: "速动比率", group: "偿债能力", source: "balance", format: "ratio", formula: "速动资产 ÷ 流动负债" },
  { key: "debtAssetRatio", label: "资产负债率", group: "偿债能力", source: "balance", format: "percent", formula: "总负债 ÷ 总资产" },
  { key: "interestCoverage", label: "利息保障倍数", group: "偿债能力", source: "balance", format: "ratio", formula: "息税前利润 ÷ 利息费用" },
];

const cnRows: TableRow[] = [
  { ...tableRows[0], key: "totalRevenue", label: "营业总收入", formula: "利润表 TOTAL_OPERATE_INCOME，缺失时取主指标 TOTALOPERATEREVE" },
  { ...tableRows[0], key: "operatingRevenue", label: "营业收入", formula: "利润表 OPERATE_INCOME，不用营业总收入补缺" },
  ...tableRows.slice(1),
];

function matrixRows(currency: StockCurrency, periods: FinancialAnalysisPeriod[], mode: FinancialViewMode): TableRow[] {
  if (currency === "USD") return tableRows;
  if (!periods.some(period => !period.revenueBasis && period[mode].revenue != null)) return cnRows;
  const historical: TableRow = { ...tableRows[0], label: "营收（原字段未记录）", formula: "旧版财报未记录原字段，请刷新核对" };
  return periods.every(period => !period.revenueBasis)
    ? [historical, ...tableRows.slice(1)] : [{ ...historical, label: "营收（含未核实口径）" }, ...cnRows];
}

function FinancialDashboard({ dataset, load, currency = "CNY" }: { dataset: FinancialDataset; load: LoadState; currency?: StockCurrency }) {
  const [range, setRange] = useState<RangeKey>("8q");
  const [mode, setMode] = useState<FinancialViewMode>("single");
  const [preferredProfit, setProfitKey] = useState<ProfitKey>("deductNetProfit");
  const [displayMode, setDisplayMode] = useState<DisplayMode>("absolute");
  const [expandedMetric, setExpandedMetric] = useState<MetricSelection | null>(null);
  const [detailExpanded, setDetailExpanded] = useState(false);
  const [evidenceTarget, setEvidenceTarget] = useState<ConclusionTarget | null>(null);
  const [financialView, setFinancialView] = useWorkspaceView(financialViews, "summary", "finance", financialAnchors, financialContext);
  const hasAnalysis = dataset.analysis.periods.length > 0;
  useEffect(() => {
    if (!hasAnalysis) return;
    const anchor = workspaceAnchor(window.location.hash);
    if (!anchor.startsWith("finance-")) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(anchor)?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [hasAnalysis, financialView]);

  const periods = useMemo(() => dataset.analysis.periods.map(checkDebtCoverage), [dataset.analysis.periods]);
  const visiblePeriods = useMemo(() => {
    if (range === "8q") return periods.slice(0, 8).reverse();
    if (range === "12q") return periods.slice(0, 12).reverse();
    const years = range === "5y" ? 5 : 10;
    return periods.filter((period) => period.quarter === 4).slice(0, years).reverse();
  }, [periods, range]);
  const latest = visiblePeriods.at(-1);
  const annual = range.endsWith("y");
  const effectiveMode: FinancialViewMode = annual ? "cumulative" : mode;
  const showRangeHelp = annual || (latest && (displayMode === "ratio" || effectiveMode === "cumulative"));
  const diagnosticPeriods = useMemo(() => latest
    ? periods.slice(periods.indexOf(latest)) : [], [periods, latest]);
  const signals = useMemo(() => buildSignals(diagnosticPeriods), [diagnosticPeriods]);
  const labels = visiblePeriods.map(shortPeriodLabel);
  const deductAvailable = visiblePeriods.some((period) => period[effectiveMode].deductNetProfit != null);
  const profitKey = deductAvailable ? preferredProfit : "parentNetProfit";
  const conclusions = latest ? buildConclusions(latest, dataset, diagnosticPeriods, effectiveMode, profitKey) : [];
  const evidence = conclusions.find(item => item.target === evidenceTarget);
  const showSupportingView = (item: { target: ConclusionTarget }) => {
    if (item.target === "finance-income") setDisplayMode("yoy");
    setFinancialView(item.target === "finance-valuation" ? "summary" : "trends");
    focusFinancialEvidence(item.target);
  };
  const missingProfit = load.phase === "error" ? "加载失败，请刷新" : currency === "USD" ? "SEC 来源不提供 A 股扣非口径" : "所选期间尚无扣非披露";
  const selectedProfitLabel = profitKey === "parentNetProfit" ? "归母净利润" : "扣非净利润";
  const advancedQuality = latest ? calculateAdvancedQuality(latest, dataset) : null;
  const amountUnit = currency === "USD" ? "USD" : "元";
  const comparisonLabel = { absolute: "绝对值", yoy: "同比", qoq: "环比", ratio: "占营收" }[displayMode];
  const rows = matrixRows(currency, visiblePeriods, effectiveMode);
  const revenues = visiblePeriods.map(period => revenueDetails(period, effectiveMode, currency));
  const basis = revenues.at(-1);
  const incomeLabel = revenues.some(item => item.label !== basis?.label) ? "营收（见逐期基准）" : basis?.label ?? "营收";
  const selectedRow = rows.find(row => row.key === expandedMetric?.key);
  const selectedSeries = selectedRow && expandedSeries(selectedRow, visiblePeriods, effectiveMode, displayMode);
  const activeMetric = selectedSeries?.values.some(value => value != null) ? selectedRow : undefined;

  const metricValues = (key: keyof FinancialMetrics) => visiblePeriods.map((period) => displayValue(period, effectiveMode, displayMode, key));
  const absoluteValues = (key: keyof FinancialMetrics) => visiblePeriods.map((period) => period[effectiveMode][key]);
  const balanceValues = (key: keyof FinancialBalanceMetrics) => visiblePeriods.map((period) => period.balance[key]);
  const incomeSeries: FinancialChartSeries[] = displayMode === "absolute" ? [
    { key: "revenue", label: incomeLabel, values: absoluteValues("revenue"), color: "#63c7ff", kind: "bar" },
    { key: "revenue-yoy", label: "营收同比", values: visiblePeriods.map((period) => comparisonFor(period, effectiveMode, "yoy").revenue), color: "#f3b760", kind: "line", axis: "right" },
  ] : [{ key: "revenue", label: displayLabel(displayMode, incomeLabel), values: metricValues("revenue"), color: "#63c7ff", kind: "bar" }];
  const profitSeries: FinancialChartSeries[] = displayMode === "absolute" ? [
    { key: profitKey, label: selectedProfitLabel, values: absoluteValues(profitKey), color: "#c38cff", kind: "bar" },
    { key: `${profitKey}-yoy`, label: "利润同比", values: visiblePeriods.map((period) => comparisonFor(period, effectiveMode, "yoy")[profitKey]), color: "#f3b760", kind: "line", axis: "right" },
  ] : [{ key: profitKey, label: displayLabel(displayMode, selectedProfitLabel), values: metricValues(profitKey), color: "#c38cff", kind: "bar" }];
  const profitabilitySeries: FinancialChartSeries[] = [
    { key: "gross-margin", label: "毛利率", values: absoluteValues("grossMargin"), color: "#63c7ff", kind: "line" },
    { key: "net-margin", label: "归母净利率", values: absoluteValues("netMargin"), color: "#f3b760", kind: "line" },
    { key: "deduct-margin", label: "扣非净利率", values: absoluteValues("deductMargin"), color: "#c38cff", kind: "line", dashed: true },
    { key: "roe", label: "ROE TTM", values: visiblePeriods.map((period) => period.ttm.roe), color: "#ff8f70", kind: "line" },
  ];
  const cashSeries: FinancialChartSeries[] = [
    { key: "profit", label: selectedProfitLabel, values: metricValues(profitKey), color: "#c38cff", kind: "bar" },
    { key: "cfo", label: "经营现金流", values: metricValues("operatingCashFlow"), color: "#63c7ff", kind: "bar" },
    { key: "fcf", label: "自由现金流", values: metricValues("freeCashFlow"), color: "#f3b760", kind: "bar" },
  ];
  const indexedQualitySeries = [
    indexedSeries("receivable", "应收", balanceValues("accountsReceivable"), "#63c7ff"),
    indexedSeries("inventory", "存货", balanceValues("inventory"), "#f3b760"),
    indexedSeries("contract", "合同负债", balanceValues("contractLiabilities"), "#c38cff"),
    indexedSeries("debt", "有息负债", balanceValues("interestBearingDebt"), "#ff8f70"),
  ];

  return (
    <section className={`finance-dashboard ${styles.dashboard}`} id="stock-financials">
      <header className="finance-dashboard-header">
        <div>
          <h3>财报对比</h3>
          <p>{dataset.name ? `${dataset.name} · ${dataset.code}` : "增长、质量、风险与估值"}</p>
        </div>
        <div className="finance-header-meta">
          {dataset.snapshot.industry ? <span className="industry-pill">{dataset.snapshot.industry}</span> : null}
          <span>{dataset.analysis.sourceScope}</span>
          <span className={`load-badge is-${load.phase}`}>{load.phase === "loading" ? "加载中" : load.phase === "success" ? "已就绪" : load.phase === "error" ? "失败" : "等待"}</span>
        </div>
      </header>

      {hasAnalysis ? (
        <div className="finance-filter-bar" aria-label="财报筛选" aria-describedby={showRangeHelp ? "finance-range-help" : undefined}>
          <FilterGroup label="周期" value={range} options={[
            ["8q", "最近8季度"], ["12q", "最近12季度"], ["5y", "近5年"], ["10y", "近10年"],
          ]} onChange={(value) => setRange(value as RangeKey)} />
          <FilterGroup label="口径" value={effectiveMode} options={[
            ["single", "单季度"], ["cumulative", "累计"], ["ttm", "TTM"],
          ]} onChange={(value) => setMode(value as FinancialViewMode)} disabled={annual} />
          <FilterGroup label="图表利润" value={profitKey} options={[
            ["parentNetProfit", "归母净利"], ["deductNetProfit", "扣非净利", deductAvailable ? "" : missingProfit],
          ]} onChange={(value) => setProfitKey(value as ProfitKey)} />
          <FilterGroup label="图表与明细" value={displayMode} options={[
            ["absolute", "绝对值"], ["yoy", "同比"], ["qoq", "环比"], ["ratio", "占比"],
          ]} onChange={(value) => setDisplayMode(value as DisplayMode)} />
        </div>
      ) : null}

      {latest && <dl className={styles.reportingDates} aria-label="财务数据口径">
        <div><dt>报告期</dt><dd>{latest.periodLabel} · {modeLabel(effectiveMode)}</dd></div>
        <div><dt>期末</dt><dd>{latest.reportDate}</dd></div>
        <div><dt>披露</dt><dd>{latest.noticeDate || "未提供"}</dd></div>
        <div><dt>估值快照</dt><dd>{dataset.snapshot.asOfDate || "未取得"}</dd></div>
        <div><dt>范围</dt><dd>{visiblePeriods.length} 期 · {currency}</dd></div>
      </dl>}
      {latest && basis && currency === "CNY" && <details className={styles.revenueBasis}>
        <summary>本期营收基准 · {basis.label}{basis.totalField.includes("TOTALOPERATEREVE") ? "（总收入含主指标补充）" : ""} · 查看逐期来源</summary>
        <p>{dataset.source || "来源未提供"} · 采集 {dataset.fetchedAt || "时间未提供"} · {modeLabel(effectiveMode)} · 人民币元</p>
        <p>营收趋势、毛利、利润率、研发费用率、资产周转和流量占比按相应期间的基准计算。单季和 TTM 各按同一字段差分、合计，基准变更时暂停相关同比和环比。</p>
        <p>合并利润表营业总收入（TOTAL_OPERATE_INCOME）和营业收入（OPERATE_INCOME）分别列示。营业总收入缺失时可用主指标 TOTALOPERATEREVE 补充，分析优先使用利润表。</p>
        <ul>{visiblePeriods.map((period, index) => {
          const item = revenues[index];
          return <li key={period.reportDate}>{period.reportDate} · 基准 {item.label} · 营业总收入 {item.totalField || "未取得"} · 营业收入 {item.operatingField || "未取得"}</li>;
        })}</ul>
      </details>}
      {latest && !deductAvailable && <p className="study-note">{missingProfit}。改用归母净利，缺失值不计为零。</p>}
      {hasAnalysis && showRangeHelp && <p id="finance-range-help" className="finance-range-help">
        {annual && "年度视图仅显示年报累计值，切换到季度可选单季度或 TTM。"}
        {latest && effectiveMode === "cumulative" && (latest.quarter === 4
          ? "年报环比对照同年三季报，跨年请看同比。"
          : "环比对照上一季累计值，累计时长不同。")}
        {latest && displayMode === "ratio" && "利润表和现金流量表金额占营收，资产负债表金额占总资产。比率和天数保留原单位。"}
      </p>}

      {latest ? <WorkspaceTabs id="finance" label="财务信息分组" sticky={false} value={financialView} onChange={setFinancialView} tabs={[
        { id: "summary", label: "关键指标" }, { id: "trends", label: "趋势图表" }, { id: "details", label: "明细与结论" },
      ]} /> : null}

      {!hasAnalysis ? (
        <div className={`finance-dashboard-empty ${load.phase === "loading" ? "is-loading" : ""}`} role="status">
          <span className="finance-empty-mark">FIN</span>
          <div>
            <strong>{load.phase === "loading" ? "正在统一三张报表口径" : load.phase === "error" ? "详细财报暂时未加载" : load.phase === "success" ? "暂无可比较的财报期" : "输入股票查看最近 8 个单季度"}</strong>
            <p>{load.detail}</p>
          </div>
        </div>
      ) : latest ? (
        <>
          <WorkspacePanel id="finance" view="summary" active={financialView}>
            <div className="finance-kpi-grid">
            <FinanceKpi label={basis?.label ?? "营收"} value={latest[effectiveMode].revenue} format="amount" currency={currency} yoy={comparisonFor(latest, effectiveMode, "yoy").revenue} qoq={comparisonFor(latest, effectiveMode, "qoq").revenue} trend={visiblePeriods.map((period) => period[effectiveMode].revenue)}
              note={currency === "USD" ? undefined : !latest.revenueBasis ? "旧版数据未记录原字段，请刷新核对" : basis?.operatingField && basis.label === "营业收入"
                ? `营业总收入 ${formatAmount(latest[effectiveMode].totalRevenue, currency)}`
                : `营业收入 ${formatAmount(latest[effectiveMode].operatingRevenue, currency)}`} />
            <FinanceKpi label="归母净利润" value={latest[effectiveMode].parentNetProfit} format="amount" currency={currency} yoy={comparisonFor(latest, effectiveMode, "yoy").parentNetProfit} qoq={comparisonFor(latest, effectiveMode, "qoq").parentNetProfit} trend={visiblePeriods.map((period) => period[effectiveMode].parentNetProfit)} />
            {deductAvailable && <FinanceKpi label="扣非净利润" value={latest[effectiveMode].deductNetProfit} format="amount" currency={currency} yoy={comparisonFor(latest, effectiveMode, "yoy").deductNetProfit} qoq={comparisonFor(latest, effectiveMode, "qoq").deductNetProfit} trend={visiblePeriods.map((period) => period[effectiveMode].deductNetProfit)} note={`与归母差额 ${formatAmount(latest[effectiveMode].nonRecurringProfit, currency)}`}>
              {profitDifference(latest, effectiveMode, currency)}
            </FinanceKpi>}
            <FinanceKpi label="毛利率" value={latest[effectiveMode].grossMargin} format="percent" yoy={comparisonFor(latest, effectiveMode, "yoy").grossMargin} qoq={comparisonFor(latest, effectiveMode, "qoq").grossMargin} trend={visiblePeriods.map((period) => period[effectiveMode].grossMargin)} deltaUnit="个百分点" />
            <FinanceKpi label="经营现金流" value={latest[effectiveMode].operatingCashFlow} format="amount" currency={currency} yoy={comparisonFor(latest, effectiveMode, "yoy").operatingCashFlow} qoq={comparisonFor(latest, effectiveMode, "qoq").operatingCashFlow} trend={visiblePeriods.map((period) => period[effectiveMode].operatingCashFlow)} />
            <FinanceKpi label="现金含量（净利>0）" value={latest[effectiveMode].cashCoverage} format="ratio" yoy={comparisonFor(latest, effectiveMode, "yoy").cashCoverage} qoq={comparisonFor(latest, effectiveMode, "qoq").cashCoverage} trend={visiblePeriods.map((period) => period[effectiveMode].cashCoverage)} note={cashCoverageNote(latest[effectiveMode].cashCoverage, latest[effectiveMode].parentNetProfit)} deltaUnit="倍" />
            <FinanceKpi label="ROE TTM" value={latest.ttm.roe} format="percent" yoy={latest.ttmYoY.roe} qoq={latest.ttmQoQ.roe} trend={visiblePeriods.map((period) => period.ttm.roe)} note={roeQualityNote(latest)} deltaUnit="个百分点" />
            <FinanceKpi label="资产负债率" value={latest.balance.debtAssetRatio} format="percent" yoy={latest.balanceYoY.debtAssetRatio} qoq={latest.balanceQoQ.debtAssetRatio} trend={visiblePeriods.map((period) => period.balance.debtAssetRatio)} deltaUnit="个百分点" />
            </div>

            <div className="valuation-support-strip" id="finance-valuation">
            <div className="valuation-support-copy">
              <span>业绩与估值匹配</span>
              <small>{valuationDates(latest, dataset)}</small>
              <strong>{valuationVerdict(latest, dataset)}</strong>
              <small>{dataset.snapshot.valuationHistoryCount >= 20 ? `分位基于 ${dataset.snapshot.valuationHistoryFrom} 至今 ${dataset.snapshot.valuationHistoryCount} 个交易日` : "仅作历史财务与当前估值对照，不构成目标价判断"}</small>
            </div>
            <ValuationMetric label="估值参考价" value={formatPrice(dataset.snapshot.closePrice, currency)} />
            <ValuationMetric label="PE TTM" value={formatMultiple(dataset.snapshot.peTtm)} />
            <ValuationMetric label="PE历史分位" value={formatPercentile(dataset.snapshot.peTtmPercentile)} tone={dataset.snapshot.peTtmPercentile == null ? null : 50 - dataset.snapshot.peTtmPercentile} />
            <ValuationMetric label="PB MRQ" value={formatMultiple(dataset.snapshot.pb)} />
            <ValuationMetric label="PB历史分位" value={formatPercentile(dataset.snapshot.pbPercentile)} tone={dataset.snapshot.pbPercentile == null ? null : 50 - dataset.snapshot.pbPercentile} />
            <ValuationMetric label="PS TTM" value={formatMultiple(dataset.snapshot.psTtm)} />
            <ValuationMetric label="TTM利润同比" value={formatPercent(latest.ttmYoY.parentNetProfit)} tone={latest.ttmYoY.parentNetProfit} />
            <ValuationMetric label="股息率 TTM" value={formatPercent(dataset.snapshot.dividendYieldTtm, false)} />
            <ValuationMetric label="FCF收益率" value={formatPercent(advancedQuality?.freeCashFlowYield ?? null, false)} tone={advancedQuality?.freeCashFlowYield ?? null} />
            <ValuationMetric label="应计利润率" value={formatPercent(advancedQuality?.accrualRatio ?? null, false)} tone={advancedQuality?.accrualRatio == null ? null : -advancedQuality.accrualRatio} />
            <ValuationMetric label="杜邦ROE" value={formatPercent(advancedQuality?.dupontRoe ?? null, false)} tone={advancedQuality?.dupontRoe ?? null} />
            </div>

            <PeerComparisonPanel key={`${currency}:${dataset.code}`} dataset={dataset} currency={currency} />
          </WorkspacePanel>

          <WorkspacePanel id="finance" view="trends" active={financialView} className="finance-chart-grid">
            <FinanceChartCard id="finance-income" title="收入趋势" subtitle={`${rangeLabel(range)} · ${modeLabel(effectiveMode)} · ${displayMode === "absolute" ? "左轴收入，右轴同比" : comparisonLabel}`}>
              <FinancialChart labels={labels} series={incomeSeries} leftUnit={displayMode === "absolute" ? amountUnit : "%"} rightUnit="%" ariaLabel={displayMode === "absolute" ? incomeLabel + "及同比趋势" : incomeSeries[0].label} />
            </FinanceChartCard>
            <FinanceChartCard id="finance-profit" title="利润趋势" subtitle={`${modeLabel(effectiveMode)} · ${displayMode === "absolute" ? "左轴利润，右轴同比" : comparisonLabel}`}>
              <FinancialChart labels={labels} series={profitSeries} leftUnit={displayMode === "absolute" ? amountUnit : "%"} rightUnit="%" ariaLabel={displayMode === "absolute" ? `${selectedProfitLabel}及同比趋势` : profitSeries[0].label} />
            </FinanceChartCard>
            <FinanceChartCard id="finance-margin" title="盈利能力趋势" subtitle="利润率与 ROE 按原值展示 · 单位 %">
              <FinancialChart labels={labels} series={profitabilitySeries} leftUnit="%" ariaLabel="盈利能力指标趋势" />
            </FinanceChartCard>
            <FinanceChartCard id="finance-cash" title="现金流与利润匹配度" subtitle={`${modeLabel(effectiveMode)} · ${comparisonLabel} · 同轴比较`}>
              <FinancialChart labels={labels} series={cashSeries} leftUnit={displayMode === "absolute" ? amountUnit : "%"} ariaLabel="净利润、经营现金流与自由现金流对比" />
            </FinanceChartCard>
            <FinanceChartCard id="finance-assets" title="资产负债与经营质量" subtitle="各项首个非零期末值设为 100，原值见明细">
              <FinancialChart labels={labels} series={indexedQualitySeries} leftUnit="指数" ariaLabel="应收账款、存货、合同负债和有息负债指数趋势" />
              {renderDebtCoverage(visiblePeriods, currency)}
            </FinanceChartCard>
            <section className="finance-signal-card" id="finance-signals">
              <header><div><p className="eyebrow">单季度 · {latest.reportDate}</p><h4>异常与改善信号</h4></div><span>{signals.length} 条</span></header>
              <div className="finance-signal-list">
                {signals.map((signal) => (
                  <article className={`finance-signal is-${signal.tone}`} key={signal.title}>
                    <i aria-hidden="true">{signal.tone === "risk" ? "!" : signal.tone === "positive" ? "+" : "·"}</i>
                    <div><strong><span className={styles.signalTone}>{signal.tone === "risk" ? "风险" : signal.tone === "positive" ? "改善" : "观察"}</span> · {signal.title}</strong><p>{signal.evidence}</p></div>
                  </article>
                ))}
              </div>
              <p className="finance-rule-note">信号仅供核查，不构成造假认定或投资建议。</p>
              <p className="finance-rule-note">杜邦分解采用 TTM，资产与权益取本期末和上年同期末均值。缺一期则留空。</p>
              {advancedQuality ? <dl className="dupont-readout"><div><dt>净利率</dt><dd>{formatPercent(advancedQuality.netMargin, false)}</dd></div><div><dt>资产周转</dt><dd>{formatRatio(advancedQuality.assetTurnover)}</dd></div><div><dt>权益乘数</dt><dd>{formatRatio(advancedQuality.equityMultiplier)}</dd></div></dl> : null}
            </section>
          </WorkspacePanel>

          <WorkspacePanel id="finance" view="details" active={financialView}>
            <section className={`finance-detail-card ${detailExpanded ? "is-expanded" : "is-collapsed"}`} id="finance-detail">
            <header>
              <div>
                <h4>详细财务指标对比</h4>
                <p className={styles.exportBasis} id="finance-export-basis">
                  {rows.length} 项指标 · {visiblePeriods.length} 个报告期 · {matrixBasisLabel(effectiveMode, displayMode, currency)}
                </p>
              </div>
              <div>
                <button
                  type="button"
                  aria-expanded={detailExpanded}
                  aria-controls="finance-detail-content"
                  onClick={() => {
                    if (detailExpanded) setExpandedMetric(null);
                    setDetailExpanded(!detailExpanded);
                  }}
                >
                  {detailExpanded ? "收起矩阵" : "展开矩阵"}
                </button>
                <button type="button" aria-describedby="finance-export-basis" onClick={() => exportFinancialCsv(dataset, visiblePeriods, effectiveMode, currency, displayMode)}>导出所见表格 CSV</button>
                <button type="button" aria-describedby="finance-raw-basis" onClick={() => exportFinancialCsv(dataset, visiblePeriods, effectiveMode, currency, "raw")}>导出原始数值 CSV</button>
              </div>
            </header>
            <p className={styles.exportHint} id="finance-raw-basis">
              原始数值按{modeLabel(effectiveMode)}和期末值导出，含单位与披露日，不套用同比、环比或占比。
              {detailExpanded && "选择指标查看趋势和公式。"}
            </p>
            {detailExpanded ? (
              <div id="finance-detail-content">
                {activeMetric && selectedSeries ? (
                  <div id="finance-metric-trend" className="expanded-metric-chart" role="group" aria-label={`${selectedSeries.label}趋势`} tabIndex={-1}>
                    <div>
                      <strong>{selectedSeries.label}</strong>
                      <small>{activeMetric.formula}</small>
                      <button type="button" onClick={() => {
                        setExpandedMetric(null);
                        // Wait for the chart to leave the layout before restoring
                        // the row. Focusing sooner scrolls by the removed height.
                        requestAnimationFrame(() => {
                          const button = document.getElementById(`finance-metric-${activeMetric.key}`);
                          if (!button?.getClientRects().length) return;
                          button.focus({ preventScroll: true });
                          button.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
                          const previousTop = expandedMetric?.rowTop;
                          if (previousTop != null && previousTop >= 0 && previousTop + button.offsetHeight <= window.innerHeight) {
                            window.scrollBy({ top: button.getBoundingClientRect().top - previousTop, behavior: "instant" });
                          }
                        });
                      }}>收起</button>
                    </div>
                    <FinancialChart labels={labels} series={[selectedSeries]} leftUnit={metricUnit(activeMetric, displayMode, currency)} height={190} ariaLabel={`${selectedSeries.label}趋势`} />
                  </div>
                ) : null}
                <FinancialMatrix key={`${currency}:${dataset.code}:${range}:${latest.reportDate}`} first={labels[0]} last={labels[labels.length - 1]}>
                  <table className="finance-table" aria-label={`财务明细 · ${modeLabel(effectiveMode)} · ${displayMode === "ratio" ? "占比" : comparisonLabel}`}>
                    <thead><tr><th>指标</th>{visiblePeriods.map((period) => <th key={period.reportDate} title={`${period.periodLabel} · 截至 ${period.reportDate}`}>{shortPeriodLabel(period)}</th>)}</tr></thead>
                    <tbody>{renderTableRows(rows, visiblePeriods, effectiveMode, displayMode, activeMetric?.key ?? null, setExpandedMetric, currency)}</tbody>
                  </table>
                </FinancialMatrix>
                {renderDebtCoverage(visiblePeriods, currency)}
              </div>
            ) : <div id="finance-detail-content" hidden />}
            </section>

            <section className="finance-conclusion-card" id="finance-conclusion">
            <header>
              <h4>财报结论与后续关注 <span className={styles.quarterBadge}>{modeLabel(effectiveMode)}</span></h4>
              <span>{latest.reportDate} · 资产负债看期末，估值看 TTM</span>
            </header>
            <div className="finance-conclusion-grid">
              {conclusions.map((item, index) => (
                <article key={item.title}><span>{index + 1}</span><div>
                  <strong>{item.title}</strong>
                  {item.target === "finance-valuation" && <p>{valuationDates(latest, dataset)}</p>}
                  <p>{item.body}</p>
                  <button type="button" id={`${item.target}-proof`} aria-expanded={evidenceTarget === item.target}
                    aria-controls="finance-conclusion-evidence" onClick={() => {
                      setEvidenceTarget(item.target);
                      focusFinancialEvidence("finance-conclusion-evidence");
                    }}>查看依据</button>
                </div></article>
              ))}
            </div>
            <section id="finance-conclusion-evidence" className={styles.evidence} hidden={!evidence}
              tabIndex={-1} aria-label={evidence && `${evidence.title}依据`}>
              {evidence && <>
                <h5>{evidence.title}依据</h5>
                {renderConclusionEvidence(evidence.target, latest, dataset, diagnosticPeriods, effectiveMode, profitKey, currency)}
                <div className={styles.evidenceActions}>
                  <button type="button" onClick={() => showSupportingView(evidence)}>
                    {evidence.target === "finance-valuation" ? "查看估值快照" : "查看趋势图"}
                  </button>
                  <button type="button" onClick={() => {
                    setEvidenceTarget(null);
                    focusFinancialEvidence(`${evidence.target}-proof`);
                  }}>收起依据</button>
                </div>
              </>}
            </section>
            </section>
          </WorkspacePanel>
          <details className={styles.basisNotes}>
            <summary>财报口径{currency === "USD" && "（公司财年 FY）"} · {dataset.source || "未提供来源"}</summary>
            <p>{currency === "USD"
              ? "单季优先用 SEC 单季披露值，缺失时按同一财年累计值差分。TTM 须连续四季齐全，财年末优先用年报累计值。"
              : "单季流量按同一年度累计值差分，第四季度为年报减三季报。TTM 须连续四季齐全。"}</p>
            <p>资产负债指标取期末值。公开合并报表修订后，数值可能变化。</p>
          </details>
        </>
      ) : (
        <div className="finance-dashboard-empty" role="status">
          <div>
            <strong>当前财报未覆盖完整年报</strong>
            <p>切换到最近 8 季度或 12 季度，查看已披露的季度数据。</p>
          </div>
        </div>
      )}
    </section>
  );
}

export default memo(FinancialDashboard);

function FinancialMatrix({ first, last, children }: { first: string; last: string; children: React.ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<"first" | "middle" | "last" | null>(null);
  useEffect(() => {
    const pane = viewport.current;
    if (!pane) return;
    // Keep the latest report visible as columns resize, until the reader scrolls back.
    let followLatest = true;
    const readPosition = () => {
      if (!pane.clientWidth) return;
      const limit = pane.scrollWidth - pane.clientWidth;
      followLatest = limit - pane.scrollLeft <= 1;
      setPosition(limit <= 1 ? null : followLatest ? "last" : pane.scrollLeft <= 1 ? "first" : "middle");
    };
    const observer = new ResizeObserver(() => {
      if (!pane.clientWidth) return;
      if (followLatest) pane.scrollLeft = pane.scrollWidth;
      readPosition();
    });
    observer.observe(pane);
    if (pane.firstElementChild) observer.observe(pane.firstElementChild);
    pane.addEventListener("scroll", readPosition, { passive: true });
    return () => {
      observer.disconnect();
      pane.removeEventListener("scroll", readPosition);
    };
  }, []);

  return <>
    {position && first !== last && (
      <div className={styles.periodJumps} role="group" aria-label="定位财报列">
        <button type="button" aria-label={`最早报告期 ${first}`} aria-controls="finance-matrix" aria-disabled={position === "first"}
          onClick={() => { if (viewport.current && position !== "first") viewport.current.scrollLeft = 0; }}>← 最早 {first}</button>
        <button type="button" aria-label={`最新报告期 ${last}`} aria-controls="finance-matrix" aria-disabled={position === "last"}
          onClick={() => { if (viewport.current && position !== "last") viewport.current.scrollLeft = viewport.current.scrollWidth; }}>最新 {last} →</button>
      </div>
    )}
    <div ref={viewport} id="finance-matrix" className="finance-table-wrap" role="region" aria-label="财务明细，可左右滚动" tabIndex={0}>
      {children}
    </div>
  </>;
}

function validPeerComparison(dataset: FinancialDataset): boolean {
  const numeric = (value: unknown) => value === null || Number.isFinite(value);
  return typeof dataset.name === "string" && !!dataset.snapshot
    && [dataset.snapshot.peTtm, dataset.snapshot.pb].every(numeric)
    && (!dataset.snapshot.asOfDate || validMarketDay(dataset.snapshot.asOfDate))
    && dataset.analysis.periods.every((period, index, periods) =>
      validMarketDay(period?.reportDate) && typeof period.periodLabel === "string"
      && (!period.noticeDate || (validMarketDay(period.noticeDate) && period.noticeDate >= period.reportDate))
      && (!index || periods[index - 1].reportDate > period.reportDate)
      && [period.singleYoY?.revenue, period.ttmYoY?.parentNetProfit, period.ttm?.netMargin,
        period.ttm?.roe, period.ttm?.cashCoverage, period.balance?.debtAssetRatio].every(numeric));
}

function PeerComparisonPanel({
  dataset,
  currency,
}: {
  dataset: FinancialDataset;
  currency: StockCurrency;
}) {
  const [peerCode, setPeerCode] = useState("");
  const [peer, setPeer] = useState<FinancialDataset | null>(null);
  const [peerLoad, setPeerLoad] = useState<LoadState>({ phase: "idle", detail: "" });
  const pending = useRef<ReturnType<typeof createRequestDeadline> | null>(null);
  const [common, setCommon] = useState(false);
  useEffect(() => () => {
    pending.current?.cancel();
    pending.current = null;
  }, []);

  const loadPeer = async () => {
    if (pending.current) return;
    const code = peerCode.trim().toUpperCase();
    const valid = currency === "USD" ? /^[A-Z][A-Z0-9.-]{0,9}$/.test(code) : /^\d{6}$/.test(code);
    if (!valid) {
      setPeerLoad({ phase: "error", detail: currency === "USD" ? "请输入同一市场的美股代码，例如 MSFT" : "请输入 6 位 A 股代码，例如 600519" });
      return;
    }
    if (code === dataset.code.toUpperCase()) {
      setPeerLoad({ phase: "error", detail: "对比对象不能与当前股票相同" });
      return;
    }
    const deadline = createRequestDeadline(undefined, 15_000);
    pending.current = deadline;
    setPeerLoad({ phase: "loading", detail: `正在读取 ${code} 的财报` });
    setPeer(null);
    try {
      const result = await deadline.run(async () => {
        const response = await fetch(currency === "USD" ? "/api/us-stock-financials" : "/api/local-stock-financials", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code }),
          signal: deadline.signal,
        });
        const body = await response.json() as FinancialDataset & { error?: string };
        if (!response.ok) throw new Error(body?.error || "同业财报加载失败");
        if (body?.code !== code) throw new Error("返回的股票代码不匹配，请重新查询");
        if (!Array.isArray(body.analysis?.periods) || !body.analysis.periods.length) {
          throw new Error("该股票没有可比较的标准化财报期");
        }
        if (!validPeerComparison(body)) {
          throw new Error("同业财报结构不完整，请重新查询");
        }
        return body;
      });
      if (pending.current !== deadline) return;
      setPeer(result);
      setPeerLoad({ phase: "success", detail: `${result.name || code} 已就绪` });
    } catch (reason) {
      if (pending.current !== deadline) return;
      const message = reason instanceof Error ? reason.message : "同业财报加载失败";
      setPeerLoad({ phase: "error", detail: deadline.signal.aborted ? "同业财报请求超时，请稍后重试" : message });
    } finally {
      deadline.dispose();
      if (pending.current === deadline) pending.current = null;
    }
  };
  const { left: latest, right: peerLatest, gap } = alignedPeriods(dataset.analysis.periods, peer?.analysis.periods ?? [], common);
  const rows = latest && peerLatest && peer ? [
    { label: "单季营收同比", left: latest.singleYoY.revenue, right: peerLatest.singleYoY.revenue, kind: "percent" as const },
    { label: "TTM 利润同比", left: latest.ttmYoY.parentNetProfit, right: peerLatest.ttmYoY.parentNetProfit, kind: "percent" as const },
    { label: "TTM 净利率", left: latest.ttm.netMargin, right: peerLatest.ttm.netMargin, kind: "percent" as const },
    { label: "ROE TTM", left: latest.ttm.roe, right: peerLatest.ttm.roe, kind: "percent" as const },
    { label: "资产负债率", left: latest.balance.debtAssetRatio, right: peerLatest.balance.debtAssetRatio, kind: "percent" as const },
    { label: "经营现金流／净利", left: latest.ttm.cashCoverage, right: peerLatest.ttm.cashCoverage, kind: "ratio" as const },
    ...common ? [] : [
    { label: "PE TTM（当前）", left: dataset.snapshot.peTtm, right: peer.snapshot.peTtm, kind: "ratio" as const },
    { label: "PB MRQ（当前）", left: dataset.snapshot.pb, right: peer.snapshot.pb, kind: "ratio" as const }],
  ] : [];
  const recentFilings = dataset.reports.slice(0, 4);

  return (
    <section className="finance-peer-card" id="finance-peer">
      <header>
        <div><h4>同业横比与披露时间线</h4></div>
        <form className="finance-peer-search" onSubmit={(event) => { event.preventDefault(); void loadPeer(); }}>
          <input
            aria-label="同业股票代码"
            value={peerCode}
            onChange={(event) => {
              pending.current?.cancel();
              pending.current = null;
              setPeerCode(event.target.value);
              setPeer(null);
              setPeerLoad({ phase: "idle", detail: "" });
            }}
            autoCapitalize="characters"
            inputMode={currency === "USD" ? "text" : "numeric"}
            placeholder={currency === "USD" ? "美股代码，如 MSFT" : "A股代码，如 600519"}
          />
          <button type="submit" disabled={peerLoad.phase === "loading"}>{peerLoad.phase === "loading" ? "加载中" : "加入对比"}</button>
        </form>
      </header>
      {peerLoad.detail ? <p className={`finance-peer-status is-${peerLoad.phase}`} role="status">{peerLoad.detail}</p> : null}
      {peer && <div className="study-actions" role="group" aria-label="财报对齐">
        <button type="button" aria-pressed={!common} onClick={() => setCommon(false)}>各自最新期</button>
        <button type="button" aria-pressed={common} onClick={() => setCommon(true)}>共同期末日</button>
        <span>{gap == null ? "暂无共同期末日，无法直接比较" : `期末相差 ${gap} 天${gap ? " · 期间未对齐" : ""}`}</span>
      </div>}
      {peer && peerLatest && latest ? (
        <div className="finance-peer-table-wrap" role="region" tabIndex={0} aria-label="同业横比，可左右滚动">
          <table className="finance-peer-table">
            <thead><tr>
              <th>标准化指标</th>
              {[{ stock: dataset, report: latest }, { stock: peer, report: peerLatest }].map(({ stock, report }) => (
                <th key={stock.code}>{stock.name || stock.code}
                  <small>{report.periodLabel} · {currency}<br />期末 {report.reportDate}<br />披露 {report.noticeDate || "未提供"}
                    {!common && <><br />估值 {stock.snapshot.asOfDate || "未取得"}</>}
                  </small>
                </th>
              ))}
              <th>本股 - 同业</th>
            </tr></thead>
            <tbody>{rows.map((row) => <tr key={row.label}><th>{row.label}</th><td>{formatPeerValue(row.left, row.kind)}</td><td>{formatPeerValue(row.right, row.kind)}</td><td>{formatPeerDelta(row.left, row.right, row.kind)}</td></tr>)}</tbody>
          </table>
          <p>仅比较同一市场的增长率、利润率、资本结构与估值倍数，不比较跨币种绝对金额。</p>
        </div>
      ) : (
        <div className="finance-filing-timeline">
          <div><strong>最近披露</strong>{recentFilings.length ? recentFilings.map((report) => <span key={report.reportDate}>{report.periodLabel}<small>{report.noticeDate || "披露日期未提供"}</small></span>) : <span>当前数据源未返回独立公告日期</span>}</div>
          <p>下次披露日与分析师一致预期修正缺少稳定来源，明确留空。缺失不代表预期不变。</p>
        </div>
      )}
    </section>
  );
}

function formatPeerValue(value: number | null, kind: "percent" | "ratio"): string {
  return kind === "percent" ? formatPercent(value, false) : formatRatio(value);
}

function formatPeerDelta(left: number | null, right: number | null, kind: "percent" | "ratio"): string {
  if (left == null || right == null) return "—";
  return formatDelta(left - right, kind === "percent" ? "个百分点" : "倍");
}

function calculateAdvancedQuality(latest: FinancialAnalysisPeriod, dataset: FinancialDataset) {
  const previous = dataset.analysis.periods.find(period =>
    period.fiscalYear === latest.fiscalYear - 1 && period.quarter === latest.quarter);
  const rawAverageAssets = averageAvailable(latest.balance.totalAssets, previous?.balance.totalAssets ?? null);
  const averageAssets = rawAverageAssets != null && rawAverageAssets > 0 ? rawAverageAssets : null;
  const rawAverageEquity = averageAvailable(latest.balance.parentEquity, previous?.balance.parentEquity ?? null);
  const averageEquity = rawAverageEquity != null && rawAverageEquity > 0 ? rawAverageEquity : null;
  const revenue = latest.ttm.revenue;
  const profit = latest.ttm.parentNetProfit;
  const cashFlow = latest.ttm.operatingCashFlow;
  const assetTurnover = ratio(revenue, averageAssets);
  const equityMultiplier = ratio(averageAssets, averageEquity);
  const netMargin = ratio(profit, revenue);
  const dupontRoe = latest.ttm.roe == null || netMargin == null || assetTurnover == null || equityMultiplier == null
    ? null : netMargin * assetTurnover * equityMultiplier * 100;
  const accrualRatio = profit == null || cashFlow == null || !averageAssets ? null : ((profit - cashFlow) / averageAssets) * 100;
  const freeCashFlowYield = latest.ttm.freeCashFlow == null || !dataset.snapshot.totalMarketCap ? null : (latest.ttm.freeCashFlow / dataset.snapshot.totalMarketCap) * 100;
  return { assetTurnover, equityMultiplier, netMargin: netMargin == null ? null : netMargin * 100, dupontRoe, accrualRatio, freeCashFlowYield };
}

function averageAvailable(left: number | null, right: number | null): number | null {
  return left != null && right != null && Number.isFinite(left) && Number.isFinite(right) ? (left + right) / 2 : null;
}

function FilterGroup({ label, value, options, onChange, disabled = false }: { label: string; value: string; options: string[][]; onChange: (value: string) => void; disabled?: boolean }) {
  return <div className={`finance-filter-group ${disabled ? "is-disabled" : ""}`} role="group" aria-label={label}>
    <span>{label}</span>
    <div>{options.map(([key, text, reason]) => (
      <button key={key} type="button" className={value === key ? "active" : ""} aria-pressed={value === key} disabled={disabled || Boolean(reason)} title={reason || undefined} onClick={() => onChange(key)}>{text}</button>
    ))}</div>
  </div>;
}

function profitDifference(period: FinancialAnalysisPeriod, mode: FinancialViewMode, currency: StockCurrency) {
  const { parentNetProfit, deductNetProfit } = period[mode];
  const unit = currency === "CNY" ? "万元" : "万美元";
  return <details className={styles.profitProof}>
    <summary>核对差额</summary>
    <div>{period.reportDate} · {modeLabel(mode)} · {unit}</div>
    {parentNetProfit == null || deductNetProfit == null ? <div>缺少同口径利润，无法核对。</div> : <>
      <div>归母净利润 {formatNumber(parentNetProfit / 10_000, 6)}</div>
      <div>− 扣非净利润 {formatNumber(deductNetProfit / 10_000, 6)}</div>
      <div>= {formatNumber((parentNetProfit - deductNetProfit) / 10_000, 2)} {unit}</div>
      <div>卡片缩写大数时会有尾差。按原值相减，结果保留两位小数。</div>
    </>}
  </details>;
}

function FinanceKpi({ label, value, format, yoy, qoq, trend, note, children, deltaUnit = "%", currency = "CNY" }: { label: string; value: number | null; format: "amount" | "percent" | "ratio"; yoy: number | null; qoq: number | null; trend: Array<number | null>; note?: string; children?: React.ReactNode; deltaUnit?: string; currency?: StockCurrency }) {
  return (
    <article className="finance-kpi">
      <span>{label}</span><strong>{formatValue(value, format, currency)}</strong>
      <div><small className={toneClass(yoy)}>同比 {formatDelta(yoy, deltaUnit)}</small><small className={toneClass(qoq)}>环比 {formatDelta(qoq, deltaUnit)}</small></div>
      <MiniTrend values={trend} />
      {note ? <p>{note}</p> : null}
      {children}
    </article>
  );
}

function MiniTrend({ values }: { values: Array<number | null> }) {
  const finite = values.filter((value): value is number => value != null && Number.isFinite(value));
  if (!finite.length) return null;
  const min = Math.min(0, ...finite);
  const max = Math.max(0, ...finite);
  const span = max - min || 1;
  return <div className="finance-mini-trend" aria-hidden="true">{values.map((value, index) =>
    value == null || !Number.isFinite(value) ? <i key={index} style={{ visibility: "hidden" }} /> :
      <i key={index} style={{
        top: `${(max - Math.max(value, 0)) / span * 100}%`,
        height: value === 0 ? "1px" : `${Math.abs(value) / span * 100}%`,
        background: value < 0 ? "var(--apple-fall)" : value === 0 ? "var(--apple-secondary)" : undefined,
      }} />
  )}</div>;
}

function ValuationMetric({ label, value, tone }: { label: string; value: string; tone?: number | null }) {
  return <div className="valuation-support-metric"><span>{label}</span><strong className={toneClass(tone ?? null)}>{value}</strong></div>;
}

function FinanceChartCard({ id, title, subtitle, children }: { id: string; title: string; subtitle: string; children: React.ReactNode }) {
  return <section className="finance-chart-card" id={id}><header><div><h4>{title}</h4><p>{subtitle}</p></div></header>{children}</section>;
}

function comparisonFor(period: FinancialAnalysisPeriod, mode: FinancialViewMode, comparison: "yoy" | "qoq"): FinancialMetrics {
  const suffix = comparison === "yoy" ? "YoY" : "QoQ";
  return period[`${mode}${suffix}` as "singleYoY" | "singleQoQ" | "cumulativeYoY" | "cumulativeQoQ" | "ttmYoY" | "ttmQoQ"];
}

function displayValue(period: FinancialAnalysisPeriod, mode: FinancialViewMode, display: DisplayMode, key: keyof FinancialMetrics): number | null {
  if (display === "yoy") return comparisonFor(period, mode, "yoy")[key];
  if (display === "qoq") return comparisonFor(period, mode, "qoq")[key];
  if (display === "ratio") {
    const revenue = period[mode].revenue;
    if (revenue == null || revenue === 0) return null;
    if (key === "revenue") return 100;
    if (key === "parentNetProfit") return period[mode].netMargin;
    if (key === "deductNetProfit") return period[mode].deductMargin;
    const value = period[mode][key];
    return value == null ? null : (value / revenue) * 100;
  }
  return period[mode][key];
}

function indexedSeries(key: string, label: string, values: Array<number | null>, color: string): FinancialChartSeries {
  const base = values.find((value) => value != null && value !== 0) ?? null;
  return { key, label, values: values.map((value) => value == null || base == null ? null : (value / base) * 100), color, kind: "line" };
}

function tableValue(row: TableRow, period: FinancialAnalysisPeriod, mode: FinancialViewMode, display: DisplayMode): number | null {
  if (row.source === "balance") {
    const key = row.key as keyof FinancialBalanceMetrics;
    if (display === "yoy") return period.balanceYoY[key];
    if (display === "qoq") return period.balanceQoQ[key];
    const value = period.balance[key];
    if (display !== "ratio" || row.format !== "amount") return value;
    const denominator = period.balance.totalAssets;
    return value == null || denominator == null || denominator === 0 ? null : (value / denominator) * 100;
  }
  const transform = display === "ratio" && row.format !== "amount" ? "absolute" : display;
  return displayValue(period, mode, transform, row.key as keyof FinancialMetrics);
}

function expandedSeries(row: TableRow, periods: FinancialAnalysisPeriod[], mode: FinancialViewMode, display: DisplayMode): FinancialChartSeries {
  const label = display !== "ratio" ? displayLabel(display, row.label) : row.format !== "amount" ? row.label
    : `${row.label}占${row.source === "balance" ? "总资产" : "营收"}`;
  const values = periods.map(period => tableValue(row, period, mode, display));
  return { key: row.key, label, values, color: "#63c7ff", kind: "line" };
}

function renderTableRows(rows: TableRow[], periods: FinancialAnalysisPeriod[], mode: FinancialViewMode, display: DisplayMode, expanded: MetricKey | null, setExpanded: (selection: MetricSelection | null) => void, currency: StockCurrency) {
  let group = "";
  return rows.flatMap((row) => {
    const output: React.ReactNode[] = [];
    if (row.group !== group) {
      group = row.group;
      output.push(<tr className="finance-table-group" key={`group-${group}`}><th colSpan={periods.length + 1}><span>{group}</span></th></tr>);
    }
    const available = periods.some(period => tableValue(row, period, mode, display) != null);
    const open = expanded === row.key;
    output.push(<tr className={open ? "is-expanded" : ""} key={row.key}>
      <th scope="row" title={row.formula}>
        <button id={`finance-metric-${row.key}`} type="button" disabled={!available} aria-expanded={open}
          aria-controls={open ? "finance-metric-trend" : undefined} title={available ? row.formula : "所选口径暂无可比数据"}
          onClick={(event) => {
            setExpanded(open ? null : { key: row.key, rowTop: event.currentTarget.getBoundingClientRect().top });
            if (!open) requestAnimationFrame(() => {
              const chart = document.getElementById("finance-metric-trend");
              chart?.focus({ preventScroll: true });
              chart?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
            });
          }}>
          {row.label}<i>{available ? open ? "收起" : "↗" : "暂无"}</i>
        </button>
      </th>
      {periods.map((period) => <td key={period.reportDate}>{formatTableValue(row, period, mode, display, currency)}</td>)}
    </tr>);
    return output;
  });
}

function formatTableValue(row: TableRow, period: FinancialAnalysisPeriod, mode: FinancialViewMode, display: DisplayMode, currency: StockCurrency): string {
  const value = tableValue(row, period, mode, display);
  if (display === "yoy" || display === "qoq") {
    return row.format === "amount" ? formatPercent(value) : formatDelta(value, metricUnit(row, display, currency));
  }
  if (display === "ratio" && row.format === "amount") return formatPercent(value, false);
  return formatByKind(value, row.format, currency);
}

function metricUnit(row: TableRow, display: DisplayMode, currency: StockCurrency): string {
  if (row.format === "amount") return display === "absolute" ? currency === "USD" ? "USD" : "元" : "%";
  if (row.format === "percent") return display === "yoy" || display === "qoq" ? "个百分点" : "%";
  return row.format === "days" ? "天" : "倍";
}

function followsQuarter(current: FinancialAnalysisPeriod, previous: FinancialAnalysisPeriod): boolean {
  return (current.fiscalYear - previous.fiscalYear) * 4 + current.quarter - previous.quarter === 1;
}

function checkDebtCoverage(period: FinancialAnalysisPeriod): FinancialAnalysisPeriod {
  // Older cached responses may contain partial totals and comparisons without any evidence.
  if (period.debtCoverage) return period;
  const missing = { interestBearingDebt: null, netDebt: null };
  return {
    ...period,
    balance: { ...period.balance, ...missing },
    balanceYoY: { ...period.balanceYoY, ...missing },
    balanceQoQ: { ...period.balanceQoQ, ...missing },
  };
}

function renderDebtCoverage(periods: FinancialAnalysisPeriod[], currency: StockCurrency) {
  const latest = periods.at(-1);
  if (!latest) return null;
  const yearAgo = periods.find(item => item.fiscalYear === latest.fiscalYear - 1 && item.quarter === latest.quarter);
  const issue = latest.balance.interestBearingDebt == null
    ? "本期分项不全，有息负债、净负债及相关增速留空"
    : yearAgo && yearAgo.balance.interestBearingDebt == null
      ? "去年同期分项不全，债务同比留空"
      : yearAgo?.balance.interestBearingDebt === 0
        ? "去年同期有息负债为零，同比留空"
        : latest.balance.cash == null ? "本期缺少货币资金，净负债留空" : "";
  const reasons = { unavailable: "来源未提供", unreported: "本期未列值", invalid: "数据异常" };
  return <details className="finance-table-note">
    <summary>查看有息负债分项{issue && ` · ${issue}`}</summary>
    {[...periods].reverse().map(({ reportDate, debtCoverage }) => {
      if (!debtCoverage) return <p key={reportDate}>{reportDate} · 旧数据缺少分项记录，请刷新财报。</p>;
      const { parts, total, knownSubtotal } = debtCoverage;
      return <p key={reportDate}>
        <strong>{reportDate} · {total == null ? "已知小计" : "合计"} {formatAmount(knownSubtotal, currency)}</strong>
        {" · "}{parts.map(part => `${part.label} ${part.status === "reported" ? formatAmount(part.value, currency) : reasons[part.status]}`).join("，")}
      </p>;
    })}
  </details>;
}

function buildSignals(periods: FinancialAnalysisPeriod[]) {
  const latest = periods[0];
  const previous = periods[1];
  const previous2 = periods[2];
  if (!latest) return [];
  const signals: Array<{ title: string; evidence: string; tone: "risk" | "watch" | "positive" }> = [];
  for (const flag of latest.qualityFlags) {
    signals.push({
      title: flag.key.startsWith("roe-") ? "ROE 可比性提示" : "现金含量口径提示",
      evidence: flag.message,
      tone: flag.tone === "risk" ? "risk" : "watch",
    });
  }
  const revenueGrowth = latest.singleYoY.revenue;
  const deductGrowth = latest.singleYoY.deductNetProfit;
  if ((revenueGrowth ?? 0) > 0 && (deductGrowth ?? 0) < 0) signals.push({ title: "增收不增利", evidence: `营收同比 ${formatPercent(revenueGrowth)}，扣非净利润同比 ${formatPercent(deductGrowth)}。`, tone: "risk" });
  if ((latest.singleYoY.parentNetProfit ?? 0) > 0 && (latest.singleYoY.operatingCashFlow ?? 0) < 0) signals.push({ title: "利润现金支撑减弱", evidence: `净利润增长但经营现金流同比 ${formatPercent(latest.singleYoY.operatingCashFlow)}，需要关注回款。`, tone: "risk" });
  if (latest.balanceYoY.accountsReceivable != null && revenueGrowth != null && latest.balanceYoY.accountsReceivable > revenueGrowth + 20) signals.push({ title: "应收压力", evidence: `应收账款同比 ${formatPercent(latest.balanceYoY.accountsReceivable)}，高于营收增速 ${formatNumber(latest.balanceYoY.accountsReceivable - revenueGrowth, 1)} 个百分点。`, tone: "watch" });
  if ((latest.balanceYoY.inventory ?? 0) > 0 && (latest.balanceYoY.inventoryDays ?? 0) > 0) signals.push({ title: "存货压力", evidence: `存货同比 ${formatPercent(latest.balanceYoY.inventory)}，周转天数同比增加 ${formatNumber(latest.balanceYoY.inventoryDays ?? 0, 1)} 天。`, tone: "watch" });
  if (previous && previous2 && followsQuarter(latest, previous) && followsQuarter(previous, previous2)
    && falling([previous2.single.grossMargin, previous.single.grossMargin, latest.single.grossMargin])) {
    signals.push({ title: "毛利率连续回落", evidence: `最近三期毛利率为 ${[previous2, previous, latest].map((period) => formatPercent(period.single.grossMargin, false)).join("、")}。`, tone: "risk" });
  }
  const parentProfit = latest.single.parentNetProfit;
  const deductProfit = latest.single.deductNetProfit;
  if (parentProfit != null && parentProfit > 0 && deductProfit != null && deductProfit / parentProfit < 0.7) signals.push({ title: "非经常性损益依赖", evidence: `扣非净利润仅占归母净利润 ${formatPercent((deductProfit / parentProfit) * 100, false)}。`, tone: "watch" });
  const debtGrowth = latest.balanceYoY.interestBearingDebt;
  if (debtGrowth != null && debtGrowth > 0 && revenueGrowth != null && debtGrowth > revenueGrowth + 20) signals.push({ title: "债务扩张", evidence: `有息负债同比 ${formatPercent(debtGrowth)}，明显快于营收。`, tone: "watch" });
  if ((latest.singleYoY.capex ?? 0) > 30 && ((latest.balanceYoY.constructionInProgress ?? 0) > 20 || (latest.balanceYoY.fixedAssets ?? 0) > 20)) signals.push({ title: "扩产投入增强", evidence: `资本开支同比 ${formatPercent(latest.singleYoY.capex)}，固定资产/在建工程同步增加。`, tone: "positive" });
  if ((latest.balanceYoY.contractLiabilities ?? 0) > 30) signals.push({ title: "订单先行线索", evidence: `合同负债同比 ${formatPercent(latest.balanceYoY.contractLiabilities)}，可能反映预收或订单增加。`, tone: "positive" });
  const goodwillRatio = ratio(latest.balance.goodwill, latest.balance.parentEquity);
  if (goodwillRatio != null && goodwillRatio > 0.3) signals.push({ title: "商誉占比较高", evidence: `商誉约占归母净资产 ${formatPercent(goodwillRatio * 100, false)}，需关注减值风险。`, tone: "watch" });
  if (!signals.length) {
    signals.push(revenueGrowth == null || latest.singleYoY.parentNetProfit == null
      ? { title: "可比数据不足", evidence: "缺少单季度营收或归母净利润同比，暂时无法判断变化趋势。", tone: "watch" }
      : { title: "已披露指标未触发规则", evidence: `已核对 ${latest.periodLabel} 可比较的指标，缺少数据的项目未参与判断。`, tone: "positive" });
  }
  return signals;
}

function buildConclusions(latest: FinancialAnalysisPeriod, dataset: FinancialDataset, periods: FinancialAnalysisPeriod[],
  mode: FinancialViewMode, profitField: ProfitKey) {
  const yoy = comparisonFor(latest, mode, "yoy");
  const revenueGrowth = yoy.revenue;
  const profitLabel = profitField === "parentNetProfit" ? "归母" : "扣非";
  const profitGrowth = yoy[profitField];
  const grossMarginChange = yoy.grossMargin;
  const coverage = latest[mode].cashCoverage;
  const receivableGrowth = latest.balanceYoY.accountsReceivable;
  const contractGrowth = latest.balanceYoY.contractLiabilities;
  const revenueStreak = mode === "single" ? positiveGrowthStreak(periods, "revenue") : 0;
  const profitStreak = mode === "single" ? positiveGrowthStreak(periods, profitField) : 0;
  const streak = [
    revenueStreak > 1 ? `营收连续 ${revenueStreak} 个季度同比增长` : "",
    profitStreak > 1 ? `${profitLabel}利润连续 ${profitStreak} 个季度同比增长` : "",
  ].filter(Boolean).join("，");
  return [
    { title: "业绩表现", target: "finance-income", body: `${latest.periodLabel} ${modeLabel(mode)}营收同比 ${formatPercent(revenueGrowth)}，${profitLabel}净利润同比 ${formatPercent(profitGrowth)}，${relativeGrowthText(revenueGrowth, profitGrowth)}。${streak ? `${streak}。` : ""}` },
    { title: "盈利质量", target: "finance-cash", body: `毛利率同比 ${formatDelta(grossMarginChange, "个百分点")}。经营现金流／归母净利润为 ${formatRatio(coverage)}，${cashCoverageNote(coverage, latest[mode].parentNetProfit)}。` },
    { title: "资产变化", target: "finance-assets", body: `应收账款同比 ${formatPercent(receivableGrowth)}，合同负债同比 ${formatPercent(contractGrowth)}。结合存货与周转天数判断回款和订单兑现。` },
    { title: "估值与后续关注", target: "finance-valuation", body: `${valuationVerdict(latest, dataset)} 后续重点跟踪经营现金流、${profitLabel}利润和资产周转能否延续。` },
  ] as const;
}

type ConclusionTarget = ReturnType<typeof buildConclusions>[number]["target"];

function focusFinancialEvidence(id: string) {
  requestAnimationFrame(() => {
    const target = document.getElementById(id);
    if (!target || target.hidden) return;
    if (target.tabIndex < 0) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "center" });
  });
}

function valuationDates(latest: FinancialAnalysisPeriod, dataset: FinancialDataset) {
  return <><span>估值快照 <time>{dataset.snapshot.asOfDate || "日期未提供"}</time></span> · <span>TTM 盈利截至 <time>{latest.reportDate}</time></span></>;
}

function renderConclusionEvidence(target: ConclusionTarget, latest: FinancialAnalysisPeriod, dataset: FinancialDataset,
  periods: FinancialAnalysisPeriod[], mode: FinancialViewMode, profitKey: ProfitKey, currency: StockCurrency) {
  // Use the same fiscal quarter, even when an annual view hides intervening quarters.
  const prior = periods.find(p => p.fiscalYear === latest.fiscalYear - 1 && p.quarter === latest.quarter);
  const basis = target === "finance-assets" ? "期末余额" : target === "finance-valuation" ? "TTM" : modeLabel(mode);
  const flow = latest[mode];
  const base = prior?.[mode];
  const currentBasis = revenueDetails(latest, mode, currency).label;
  const priorBasis = prior && revenueDetails(prior, mode, currency).label;
  const yoy = comparisonFor(latest, mode, "yoy");
  const money = (value: number | null | undefined) => value == null ? "缺失" :
    `${formatNumber(value, 2)} ${currency === "USD" ? "美元" : "元"}`;
  const amountChange = (label: string, current: number | null, previous: number | null | undefined, change: number | null, priorLabel?: string) =>
    <div>
      <dt>{label}同比 <strong>{formatPercent(change)}</strong></dt>
      <dd>本期 {money(current)}</dd><dd>上年同期 {priorLabel && priorLabel !== label ? priorLabel + " " : ""}{money(previous)}</dd>
      {change == null && <dd>{priorLabel && priorLabel !== label ? "营收基准不同" : previous === 0 ? "同期基数为零" : "可比数据不足"}，无法计算同比。</dd>}
    </div>;
  return <>
    <p>{latest.periodLabel} · {basis} · <span>本期 <time>{latest.reportDate}</time></span> · <span>上年同期 {prior ? <time>{prior.reportDate}</time> : "缺少同季报告"}</span></p>
    <dl>
      {target === "finance-income" && <>
        {amountChange(currentBasis, flow.revenue, base?.revenue, yoy.revenue, priorBasis)}
        {amountChange(profitKey === "parentNetProfit" ? "归母净利润" : "扣非净利润", flow[profitKey], base?.[profitKey], yoy[profitKey])}
      </>}
      {target === "finance-cash" && <>
        <div>
          <dt>毛利率同比 <strong>{formatDelta(yoy.grossMargin, "个百分点")}</strong></dt>
          <dd>本期 {formatPercent(flow.grossMargin, false)} − 上年同期 {formatPercent(base?.grossMargin ?? null, false)}</dd>
          {yoy.grossMargin == null && <dd>缺少可比毛利率，无法计算差值。</dd>}
        </div>
        <div>
          <dt>现金含量 <strong>{formatRatio(flow.cashCoverage)}</strong></dt>
          <dd>分子 · 经营现金流 {money(flow.operatingCashFlow)}</dd>
          <dd>分母 · 归母净利润 {money(flow.parentNetProfit)}</dd>
          {flow.cashCoverage == null && <dd>{cashCoverageNote(flow.cashCoverage, flow.parentNetProfit)}</dd>}
        </div>
      </>}
      {target === "finance-assets" && <>
        {amountChange("应收账款", latest.balance.accountsReceivable, prior?.balance.accountsReceivable, latest.balanceYoY.accountsReceivable)}
        {amountChange("合同负债", latest.balance.contractLiabilities, prior?.balance.contractLiabilities, latest.balanceYoY.contractLiabilities)}
      </>}
      {target === "finance-valuation" && <>
        <div>
          <dt>PE TTM <strong>{formatMultiple(dataset.snapshot.peTtm)}</strong></dt>
          <dd>{valuationDates(latest, dataset)}</dd>
          <dd>{dataset.snapshot.peTtm == null ? "缺少可比 PE" : "PE 取估值快照，切换财报期不会改变快照。"}</dd>
        </div>
        {amountChange("TTM 归母净利润", latest.ttm.parentNetProfit, prior?.ttm.parentNetProfit, latest.ttmYoY.parentNetProfit)}
      </>}
    </dl>
    <p>{target === "finance-cash" ? "毛利率同比取百分点差。现金含量取本期经营现金流除以归母净利润。" :
      "金额同比取本期与上年同期的差额除以上年同期绝对值。"}按未舍入原值计算。</p>
  </>;
}

function positiveGrowthStreak(periods: FinancialAnalysisPeriod[], key: "revenue" | "deductNetProfit" | "parentNetProfit"): number {
  let count = 0;
  for (const period of periods) {
    if (count && !followsQuarter(periods[count - 1], period)) break;
    const value = period.singleYoY[key];
    if (value == null || value <= 0) break;
    count += 1;
  }
  return count;
}

function valuationVerdict(latest: FinancialAnalysisPeriod, dataset: FinancialDataset): string {
  const pe = dataset.snapshot.peTtm;
  const growthValue = latest.ttmYoY.parentNetProfit;
  if (pe == null) return "当前缺少可比 PE，暂不能仅凭公开数据判断估值支撑。";
  if (pe <= 0) return `PE TTM 为 ${formatMultiple(pe)}，滚动盈利为负或口径异常，业绩暂未形成正向估值基础。`;
  if (growthValue == null) return `PE TTM ${formatMultiple(pe)}，缺少可比的 TTM 归母净利润同比，暂不判断盈利变化。`;
  if (growthValue > 0) return `PE TTM ${formatMultiple(pe)}，TTM 归母净利润同比 ${formatPercent(growthValue)}，盈利增长对估值有一定基础，但仍需与行业中位数比较。`;
  return `PE TTM ${formatMultiple(pe)}，TTM 归母净利润同比 ${formatPercent(growthValue)}，当前估值需要后续盈利修复验证。`;
}

function matrixBasisLabel(mode: FinancialViewMode, display: DisplayMode, currency: StockCurrency) {
  const comparison = { absolute: "绝对值", yoy: "同比", qoq: "环比", ratio: "占比" }[display];
  return `${modeLabel(mode)} · ${comparison} · ${currency}`;
}

function exportFinancialCsv(dataset: FinancialDataset, periods: FinancialAnalysisPeriod[], mode: FinancialViewMode, currency: StockCurrency, display: DisplayMode | "raw") {
  const name = dataset.name || dataset.code;
  const metrics = matrixRows(currency, periods, mode);
  const rows = display === "raw" ? numericFinancialRows(periods, mode, currency, metrics, dataset) : [
    [`指标（${matrixBasisLabel(mode, display, currency)}，资产负债按期末）`, ...periods.map(period => `${shortPeriodLabel(period)} · ${period.reportDate} · 基准 ${revenueDetails(period, mode, currency).label}`)],
    ...metrics.map(row => [row.label, ...periods.map(period => formatTableValue(row, period, mode, display, currency))]),
  ];
  const blob = new Blob(["\uFEFF", rows.map((row) => row.map(csvCell).join(",")).join("\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = `${name || "stock"}-financials-${mode}-${display}.csv`; anchor.click(); URL.revokeObjectURL(url);
}

function csvCell(value: string): string { return `"${value.replaceAll('"', '""')}"`; }
function shortPeriodLabel(period: FinancialAnalysisPeriod): string { return /10-[QK]/.test(period.reportType) ? `FY${String(period.fiscalYear).slice(-2)} Q${period.quarter}` : `${String(period.fiscalYear).slice(-2)}Q${period.quarter}`; }
function rangeLabel(range: RangeKey): string { return ({ "8q": "最近8季度", "12q": "最近12季度", "5y": "近5年", "10y": "近10年" })[range]; }
function modeLabel(mode: FinancialViewMode): string { return ({ single: "单季度", cumulative: "累计", ttm: "TTM" })[mode]; }
function displayLabel(mode: DisplayMode, metric: string): string { return ({ absolute: metric, yoy: `${metric}同比`, qoq: `${metric}环比`, ratio: `${metric}占营收` })[mode]; }
function cashCoverageNote(value: number | null, profit: number | null): string { return profit != null && profit <= 0 ? "净利润不为正，不解释现金含量倍数" : value == null ? "现金含量暂不可比" : value >= 1 ? "利润现金支撑较好" : value < 0.5 ? "现金支撑偏弱，需要关注" : "现金支撑一般"; }
function roeQualityNote(period: FinancialAnalysisPeriod): string | undefined { return period.qualityFlags.find((flag) => flag.key === "roe-thin-equity" || flag.key === "roe-nonpositive-equity")?.message; }
function relativeGrowthText(revenue: number | null, profit: number | null): string { if (revenue == null || profit == null) return "同比口径暂不完整"; return profit > revenue ? "利润增速高于收入增速" : profit < revenue ? "利润增速低于收入增速" : "利润与收入增速接近"; }
function falling(values: Array<number | null>): boolean { return values.every((value): value is number => value != null) && values[0] > values[1] && values[1] > values[2]; }
function ratio(left: number | null, right: number | null): number | null { return left == null || right == null || right === 0 ? null : left / right; }
function toneClass(value: number | null): string { return value == null || !Number.isFinite(value) ? "" : value >= 0 ? "is-up" : "is-down"; }
function formatByKind(value: number | null, kind: TableRow["format"], currency: StockCurrency): string { if (kind === "amount") return formatAmount(value, currency); if (kind === "percent") return formatPercent(value, false); if (kind === "days") return value == null ? "—" : `${formatNumber(value, 1)} 天`; return formatRatio(value); }
function formatValue(value: number | null, kind: "amount" | "percent" | "ratio", currency: StockCurrency): string { return kind === "amount" ? formatAmount(value, currency) : kind === "percent" ? formatPercent(value, false) : formatRatio(value); }
function formatAmount(value: number | null, currency: StockCurrency = "CNY"): string { if (value == null || !Number.isFinite(value)) return "—"; const abs = Math.abs(value); if (currency === "USD") { if (abs >= 1_000_000_000) return `$${formatNumber(value / 1_000_000_000, 2)}B`; if (abs >= 1_000_000) return `$${formatNumber(value / 1_000_000, 2)}M`; return `$${formatNumber(value, 0)}`; } if (abs >= 100_000_000) return `${formatNumber(value / 100_000_000, abs >= 10_000_000_000 ? 1 : 2)} 亿`; if (abs >= 10_000) return `${formatNumber(value / 10_000, 2)} 万`; return `${formatNumber(value, 0)} 元`; }
function formatPercent(value: number | null, signed = true): string { return value == null || !Number.isFinite(value) ? "—" : `${signed && value >= 0 ? "+" : ""}${formatNumber(value, 2)}%`; }
function formatDelta(value: number | null, unit: string): string { if (value == null || !Number.isFinite(value)) return "—"; return `${value >= 0 ? "+" : ""}${formatNumber(value, 2)}${unit ? ` ${unit}` : ""}`; }
function formatRatio(value: number | null): string { return value == null || !Number.isFinite(value) ? "—" : `${formatNumber(value, 2)}×`; }
function formatMultiple(value: number | null): string { return value == null || !Number.isFinite(value) ? "—" : `${formatNumber(value, 2)}×`; }
function formatPercentile(value: number | null): string { return value == null || !Number.isFinite(value) ? "—" : `${formatNumber(value, 0)}%`; }
function formatPrice(value: number | null, currency: StockCurrency = "CNY"): string { return value == null || !Number.isFinite(value) ? "—" : `${currency === "USD" ? "$" : "¥"}${formatNumber(value, 2)}`; }
function formatNumber(value: number, digits: number): string { return new Intl.NumberFormat("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value); }
