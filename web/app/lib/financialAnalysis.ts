import { marketNumber as toNumber, validMarketDay } from "./cnMarketValidation.ts";
import { exchangeClock } from "./quoteEvidence.ts";

export type FinancialViewMode = "single" | "cumulative" | "ttm";

export type FinancialMetrics = {
  /** The analytical denominator. The two Chinese statement lines remain independent. */
  revenue: number | null;
  totalRevenue: number | null;
  operatingRevenue: number | null;
  operatingCost: number | null;
  grossProfit: number | null;
  operatingProfit: number | null;
  parentNetProfit: number | null;
  deductNetProfit: number | null;
  nonRecurringProfit: number | null;
  operatingCashFlow: number | null;
  investingCashFlow: number | null;
  financingCashFlow: number | null;
  capex: number | null;
  freeCashFlow: number | null;
  researchExpense: number | null;
  grossMargin: number | null;
  netMargin: number | null;
  deductMargin: number | null;
  cashCoverage: number | null;
  researchExpenseRatio: number | null;
  roe: number | null;
  roic: number | null;
};

export type FinancialBalanceMetrics = {
  accountsReceivable: number | null;
  inventory: number | null;
  contractLiabilities: number | null;
  goodwill: number | null;
  fixedAssets: number | null;
  constructionInProgress: number | null;
  cash: number | null;
  interestBearingDebt: number | null;
  netDebt: number | null;
  totalAssets: number | null;
  totalLiabilities: number | null;
  parentEquity: number | null;
  currentRatio: number | null;
  quickRatio: number | null;
  debtAssetRatio: number | null;
  receivableDays: number | null;
  inventoryDays: number | null;
  interestCoverage: number | null;
};

export type DebtPart = { label: string } & (
  | { value: number; status: "reported" }
  | { value: null; status: "unavailable" | "unreported" | "invalid" }
);

type RevenueBasis = { key: "totalRevenue" | "operatingRevenue" | null; totalField: string };

export type FinancialAnalysisPeriod = {
  reportDate: string;
  noticeDate: string;
  periodLabel: string;
  reportType: string;
  fiscalYear: number;
  quarter: number;
  revenueBasis?: Record<FinancialViewMode, RevenueBasis>;
  single: FinancialMetrics;
  cumulative: FinancialMetrics;
  ttm: FinancialMetrics;
  singleYoY: FinancialMetrics;
  singleQoQ: FinancialMetrics;
  cumulativeYoY: FinancialMetrics;
  cumulativeQoQ: FinancialMetrics;
  ttmYoY: FinancialMetrics;
  ttmQoQ: FinancialMetrics;
  balance: FinancialBalanceMetrics;
  debtCoverage?: ReturnType<typeof summarizeDebt>;
  balanceYoY: FinancialBalanceMetrics;
  balanceQoQ: FinancialBalanceMetrics;
  qualityFlags: FinancialQualityFlag[];
};

export type FinancialQualityFlag = {
  key: "roe-thin-equity" | "roe-nonpositive-equity" | "cash-coverage-loss" | "cash-coverage-negative" | "cash-coverage-financial";
  tone: "warning" | "risk";
  message: string;
};

export type FinancialAnalysis = {
  periods: FinancialAnalysisPeriod[];
  latestReportDate: string;
  sourceScope: string;
};

type Row = Record<string, unknown>;
type NullableNumberMap = Record<string, number | null>;

const flowKeys = [
  "totalRevenue",
  "operatingRevenue",
  "operatingCost",
  "operatingProfit",
  "parentNetProfit",
  "deductNetProfit",
  "operatingCashFlow",
  "investingCashFlow",
  "financingCashFlow",
  "capex",
  "researchExpense",
] as const;

const rateKeys = new Set<keyof FinancialMetrics>([
  "grossMargin",
  "netMargin",
  "deductMargin",
  "cashCoverage",
  "researchExpenseRatio",
  "roe",
  "roic",
]);

const balanceRateKeys = new Set<keyof FinancialBalanceMetrics>([
  "currentRatio",
  "quickRatio",
  "debtAssetRatio",
  "receivableDays",
  "inventoryDays",
  "interestCoverage",
]);

export function emptyFinancialAnalysis(): FinancialAnalysis {
  return { periods: [], latestReportDate: "", sourceScope: "合并报表 · 正式财报" };
}

export function buildFinancialAnalysis({
  income,
  balance,
  cashflow,
  indicators,
}: {
  income: unknown;
  balance: unknown;
  cashflow: unknown;
  indicators: unknown;
}): FinancialAnalysis {
  const incomeRows = rowsFrom(income);
  const balanceByDate = rowsByDate(balance);
  const cashflowByDate = rowsByDate(cashflow);
  const indicatorByDate = rowsByDate(indicators);
  const rawPeriods = incomeRows.flatMap((incomeRow) => {
    const reportDate = toDate(incomeRow.REPORT_DATE);
    if (!reportDate) return [];
    const quarter = quarterFromDate(reportDate);
    const balanceRow = balanceByDate.get(reportDate) ?? {};
    const cashflowRow = cashflowByDate.get(reportDate) ?? {};
    const indicatorRow = indicatorByDate.get(reportDate) ?? {};
    const statementTotal = toNumber(incomeRow.TOTAL_OPERATE_INCOME);
    const totalRevenue = statementTotal ?? toNumber(indicatorRow.TOTALOPERATEREVE);
    const totalField = statementTotal != null ? "TOTAL_OPERATE_INCOME" : totalRevenue != null ? "TOTALOPERATEREVE" : "";
    const cumulativeRaw: NullableNumberMap = {
      totalRevenue,
      operatingRevenue: toNumber(incomeRow.OPERATE_INCOME),
      operatingCost: toNumber(incomeRow.OPERATE_COST),
      operatingProfit: toNumber(incomeRow.OPERATE_PROFIT),
      parentNetProfit: toNumber(incomeRow.PARENT_NETPROFIT) ?? toNumber(indicatorRow.PARENTNETPROFIT),
      deductNetProfit: toNumber(incomeRow.DEDUCT_PARENT_NETPROFIT),
      operatingCashFlow: toNumber(cashflowRow.NETCASH_OPERATE),
      investingCashFlow: toNumber(cashflowRow.NETCASH_INVEST),
      financingCashFlow: toNumber(cashflowRow.NETCASH_FINANCE),
      capex: toNumber(cashflowRow.CONSTRUCT_LONG_ASSET),
      researchExpense: toNumber(incomeRow.RESEARCH_EXPENSE),
    };
    return [{
      reportDate,
      noticeDate: [incomeRow, indicatorRow, balanceRow, cashflowRow].map((row) => toDate(row.NOTICE_DATE)).sort().at(-1) ?? "",
      periodLabel: String(incomeRow.REPORT_DATE_NAME ?? indicatorRow.REPORT_DATE_NAME ?? "").trim() || periodLabel(reportDate),
      reportType: String(incomeRow.REPORT_TYPE ?? indicatorRow.REPORT_TYPE ?? "").trim() || reportType(quarter),
      fiscalYear: Number(reportDate.slice(0, 4)),
      quarter,
      ordinal: Number(reportDate.slice(0, 4)) * 4 + quarter,
      cumulativeRaw,
      totalField,
      ...parseBalance(balanceRow, indicatorRow),
      reportedRoe: toNumber(indicatorRow.ROEJQ),
      reportedRoic: toNumber(indicatorRow.ROIC),
      cashCoverageComparable: !/银行|保险|证券/.test(String(indicatorRow.ORG_TYPE ?? incomeRow.ORG_TYPE ?? "")),
    }];
  }).sort((left, right) => left.ordinal - right.ordinal);

  const rawByOrdinal = new Map(rawPeriods.map((period) => [period.ordinal, period]));
  const prepared = rawPeriods.map((period) => {
    const previousQuarter = rawByOrdinal.get(period.ordinal - 1);
    const singleRaw = period.quarter === 1
      ? period.cumulativeRaw
      : previousQuarter?.fiscalYear === period.fiscalYear
        ? subtractMaps(period.cumulativeRaw, previousQuarter.cumulativeRaw)
        : nullMap(flowKeys);
    const trailingPeriods = [0, 1, 2, 3].map((offset) => rawByOrdinal.get(period.ordinal - offset));
    const ttmRaw = trailingPeriods.every(Boolean)
      ? sumMaps(trailingPeriods.map((item) => {
        if (!item) return nullMap(flowKeys);
        if (item.quarter === 1) return item.cumulativeRaw;
        const prior = rawByOrdinal.get(item.ordinal - 1);
        return prior?.fiscalYear === item.fiscalYear
          ? subtractMaps(item.cumulativeRaw, prior.cumulativeRaw)
          : nullMap(flowKeys);
      }))
      : nullMap(flowKeys);
    const yearAgoBalance = rawByOrdinal.get(period.ordinal - 4)?.balance;
    const averageEquity = averageNullable(period.balance.parentEquity, yearAgoBalance?.parentEquity ?? null);
    const ttmRoe = averageEquity != null && averageEquity > 0 ? dividePercent(ttmRaw.parentNetProfit, averageEquity) : null;
    // Difference and sum each line independently. Never subtract operating
    // revenue from a prior total or fill one missing line with the other.
    const singleFields = (item: typeof period) => item.quarter === 1 ? [item.totalField]
      : [item.totalField, rawByOrdinal.get(item.ordinal - 1)?.totalField ?? ""];
    const basis = (raw: NullableNumberMap, fields: string[]): RevenueBasis => {
      const totalField = raw.totalRevenue == null ? "" : [...new Set(fields)].join(" + ");
      // Keep the original priority of statement total, statement operating
      // revenue, then the headline indicator, across a comparable period.
      const key = totalField === "TOTAL_OPERATE_INCOME" ? "totalRevenue"
        : raw.operatingRevenue != null ? "operatingRevenue"
        : totalField ? "totalRevenue" : null;
      return { key, totalField };
    };
    const revenueBasis = {
      cumulative: basis(period.cumulativeRaw, [period.totalField]),
      single: basis(singleRaw, singleFields(period)),
      ttm: basis(ttmRaw, trailingPeriods.flatMap(item => item ? singleFields(item) : [])),
    };
    return {
      ...period,
      revenueBasis,
      single: deriveMetrics(singleRaw, revenueBasis.single, null, null, period.cashCoverageComparable),
      cumulative: deriveMetrics(period.cumulativeRaw, revenueBasis.cumulative, period.reportedRoe, period.reportedRoic, period.cashCoverageComparable),
      // The disclosed ROIC covers the reporting period, not a rolling year.
      ttm: deriveMetrics(ttmRaw, revenueBasis.ttm, ttmRoe, period.quarter === 4 && trailingPeriods.every(Boolean)
        ? period.reportedRoic : null, period.cashCoverageComparable),
    };
  });

  const preparedByOrdinal = new Map(prepared.map((period) => [period.ordinal, period]));
  const periods = prepared.map((period): FinancialAnalysisPeriod => {
    const previous = preparedByOrdinal.get(period.ordinal - 1);
    const yearAgo = preparedByOrdinal.get(period.ordinal - 4);
    const compare = (mode: FinancialViewMode, prior?: typeof period) =>
      compareMetrics(period[mode], prior?.[mode], period.revenueBasis[mode].key === prior?.revenueBasis[mode].key);
    return {
      reportDate: period.reportDate,
      noticeDate: period.noticeDate,
      periodLabel: period.periodLabel,
      reportType: period.reportType,
      fiscalYear: period.fiscalYear,
      quarter: period.quarter,
      revenueBasis: period.revenueBasis,
      single: period.single,
      cumulative: period.cumulative,
      ttm: period.ttm,
      singleYoY: compare("single", yearAgo),
      singleQoQ: compare("single", previous),
      cumulativeYoY: compare("cumulative", yearAgo),
      cumulativeQoQ: compare("cumulative", previous),
      ttmYoY: compare("ttm", yearAgo),
      ttmQoQ: compare("ttm", previous),
      balance: period.balance,
      debtCoverage: period.debtCoverage,
      balanceYoY: compareBalance(period.balance, yearAgo?.balance),
      balanceQoQ: compareBalance(period.balance, previous?.balance),
      qualityFlags: financialQualityFlags({
        profit: period.single.parentNetProfit,
        operatingCashFlow: period.single.operatingCashFlow,
        averageEquity: averageNullable(period.balance.parentEquity, yearAgo?.balance.parentEquity ?? null),
        totalAssets: period.balance.totalAssets,
        roe: period.ttm.roe,
        cashCoverageComparable: period.cashCoverageComparable,
      }),
    };
  }).reverse();

  return {
    periods,
    latestReportDate: periods[0]?.reportDate ?? "",
    sourceScope: "合并报表 · 正式财报",
  };
}

// Keep partial amounts out of the numeric balance map used by comparisons and exports.
export function summarizeDebt(parts: DebtPart[]) {
  const reported = parts.filter(part => part.status === "reported");
  const sum = reported.reduce((total, part) => total + part.value, 0);
  const knownSubtotal = reported.length && Number.isFinite(sum) ? sum : null;
  const total = reported.length === parts.length ? knownSubtotal : null;
  return { parts, knownSubtotal, total };
}

function cnDebtPart(row: Row, key: string, label: string): DebtPart {
  if (!Object.hasOwn(row, key)) return { label, value: null, status: "unavailable" };
  const raw = row[key];
  if (raw == null || (typeof raw === "string" && !raw.trim())) return { label, value: null, status: "unreported" };
  const value = toNumber(raw);
  if (value == null || value < 0) return { label, value: null, status: "invalid" };
  return { label, value, status: "reported" };
}

function parseBalance(row: Row, indicators: Row) {
  const debtCoverage = summarizeDebt([
    cnDebtPart(row, "SHORT_LOAN", "短期借款"),
    cnDebtPart(row, "LONG_LOAN", "长期借款"),
    cnDebtPart(row, "BOND_PAYABLE", "应付债券"),
    cnDebtPart(row, "NONCURRENT_LIAB_1YEAR", "一年内到期非流动负债"),
    cnDebtPart(row, "LEASE_LIAB", "租赁负债"),
  ]);
  const interestBearingDebt = debtCoverage.total;
  const cash = toNumber(row.MONETARYFUNDS);
  const balance: FinancialBalanceMetrics = {
    accountsReceivable: toNumber(row.ACCOUNTS_RECE),
    inventory: toNumber(row.INVENTORY),
    contractLiabilities: toNumber(row.CONTRACT_LIAB),
    goodwill: toNumber(row.GOODWILL),
    fixedAssets: toNumber(row.FIXED_ASSET),
    constructionInProgress: toNumber(row.CIP),
    cash,
    interestBearingDebt,
    netDebt: interestBearingDebt == null || cash == null ? null : interestBearingDebt - cash,
    totalAssets: toNumber(row.TOTAL_ASSETS),
    totalLiabilities: toNumber(row.TOTAL_LIABILITIES),
    parentEquity: toNumber(row.TOTAL_PARENT_EQUITY),
    currentRatio: toNumber(indicators.LD),
    quickRatio: toNumber(indicators.SD),
    debtAssetRatio: toNumber(indicators.ZCFZL) ?? dividePercent(toNumber(row.TOTAL_LIABILITIES), toNumber(row.TOTAL_ASSETS)),
    receivableDays: toNumber(indicators.YSZKZZTS),
    inventoryDays: toNumber(indicators.CHZZTS),
    interestCoverage: toNumber(indicators.INTEREST_COVERAGE_RATIO) ?? toNumber(indicators.INTSTCOVRATE),
  };
  return { balance, debtCoverage };
}

function deriveMetrics(raw: NullableNumberMap, basis: RevenueBasis, roe: number | null, roic: number | null, cashCoverageComparable = true): FinancialMetrics {
  const revenue = basis.key ? raw[basis.key] : null;
  const operatingCost = raw.operatingCost ?? null;
  const parentNetProfit = raw.parentNetProfit ?? null;
  const deductNetProfit = raw.deductNetProfit ?? null;
  const operatingCashFlow = raw.operatingCashFlow ?? null;
  const capex = raw.capex ?? null;
  const grossProfit = revenue == null || operatingCost == null ? null : revenue - operatingCost;
  return {
    revenue,
    totalRevenue: raw.totalRevenue ?? null,
    operatingRevenue: raw.operatingRevenue ?? null,
    operatingCost,
    grossProfit,
    operatingProfit: raw.operatingProfit ?? null,
    parentNetProfit,
    deductNetProfit,
    nonRecurringProfit: parentNetProfit == null || deductNetProfit == null ? null : parentNetProfit - deductNetProfit,
    operatingCashFlow,
    investingCashFlow: raw.investingCashFlow ?? null,
    financingCashFlow: raw.financingCashFlow ?? null,
    capex,
    freeCashFlow: operatingCashFlow == null || capex == null ? null : operatingCashFlow - capex,
    researchExpense: raw.researchExpense ?? null,
    grossMargin: dividePercent(grossProfit, revenue),
    netMargin: dividePercent(parentNetProfit, revenue),
    deductMargin: dividePercent(deductNetProfit, revenue),
    cashCoverage: cashCoverageComparable && parentNetProfit != null && parentNetProfit > 0 ? divideRatio(operatingCashFlow, parentNetProfit) : null,
    researchExpenseRatio: dividePercent(raw.researchExpense ?? null, revenue),
    roe,
    roic,
  };
}

export function financialQualityFlags({
  profit,
  operatingCashFlow,
  averageEquity,
  totalAssets,
  roe,
  cashCoverageComparable = true,
}: {
  profit: number | null;
  operatingCashFlow: number | null;
  averageEquity: number | null;
  totalAssets: number | null;
  roe: number | null;
  cashCoverageComparable?: boolean;
}): FinancialQualityFlag[] {
  const flags: FinancialQualityFlag[] = [];
  if (averageEquity != null && averageEquity <= 0) {
    flags.push({ key: "roe-nonpositive-equity", tone: "risk", message: "平均归母权益不为正，ROE 不具备可比意义，页面不展示该倍数。" });
  } else if (
    averageEquity != null
    && ((totalAssets != null && totalAssets > 0 && averageEquity / totalAssets < 0.08) || (roe != null && Math.abs(roe) > 80))
  ) {
    flags.push({ key: "roe-thin-equity", tone: "warning", message: "平均权益基数较薄或 ROE 极高，金融业杠杆、回购或累计亏损等资本结构因素可能放大 ROE；应结合行业资本约束、净利率和现金流判断。" });
  }
  if (!cashCoverageComparable) {
    flags.push({ key: "cash-coverage-financial", tone: "warning", message: "银行、保险和证券公司的经营现金流受存贷款、保费与客户资金影响，不用经营现金流／净利润倍数评价盈利质量。" });
  } else if (profit != null && profit <= 0) {
    flags.push({ key: "cash-coverage-loss", tone: "warning", message: "净利润不为正，经营现金流／净利润倍数不具备通常的盈利质量含义。" });
  } else if (profit != null && profit > 0 && operatingCashFlow != null && operatingCashFlow < 0) {
    flags.push({ key: "cash-coverage-negative", tone: "risk", message: "净利润为正但经营现金流为负，现金转化需要重点核查。" });
  }
  return flags;
}

function compareMetrics(current: FinancialMetrics, comparison: FinancialMetrics | undefined, sameRevenue: boolean): FinancialMetrics {
  return mapObject(current, (key, value) => {
    if (!sameRevenue && ["revenue", "grossProfit", "grossMargin", "netMargin", "deductMargin", "researchExpenseRatio"].includes(key)) return null;
    const prior = comparison?.[key] ?? null;
    return rateKeys.has(key) ? difference(value, prior) : growth(value, prior);
  });
}

function compareBalance(current: FinancialBalanceMetrics, comparison?: FinancialBalanceMetrics): FinancialBalanceMetrics {
  return mapObject(current, (key, value) => {
    const prior = comparison?.[key] ?? null;
    return balanceRateKeys.has(key) ? difference(value, prior) : growth(value, prior);
  });
}

function rowsFrom(value: unknown): Row[] {
  const data = (value as { result?: { data?: unknown } } | null)?.result?.data;
  const periods = new Map<string, Row>();
  const today = exchangeClock("CN").date;
  for (const row of Array.isArray(data) ? data : []) {
    if (!isDisclosedReport(row, today)) continue;
    const date = toDate(row?.REPORT_DATE);
    const prior = periods.get(date);
    if (!prior || toDate(row.NOTICE_DATE) > toDate(prior.NOTICE_DATE)) periods.set(date, row);
  }
  return [...periods.values()];
}

function rowsByDate(value: unknown): Map<string, Row> {
  return new Map(rowsFrom(value).map((row) => [toDate(row.REPORT_DATE), row]));
}

function subtractMaps(current: NullableNumberMap, previous: NullableNumberMap): NullableNumberMap {
  return Object.fromEntries(flowKeys.map((key) => [key, subtract(current[key], previous[key])])) as NullableNumberMap;
}

function sumMaps(items: NullableNumberMap[]): NullableNumberMap {
  return Object.fromEntries(flowKeys.map((key) => {
    const values = items.map((item) => item[key]);
    return [key, values.some((value) => value == null) ? null : values.reduce<number>((sum, value) => sum + (value ?? 0), 0)];
  })) as NullableNumberMap;
}

function nullMap(keys: readonly string[]): NullableNumberMap {
  return Object.fromEntries(keys.map((key) => [key, null]));
}

function mapObject<T extends Record<string, number | null>>(
  value: T,
  mapper: (key: keyof T, value: number | null) => number | null,
): T {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapper(key as keyof T, item)])) as T;
}

function growth(current: number | null, previous: number | null): number | null {
  if (current == null || previous == null || previous === 0) return null;
  return ((current - previous) / Math.abs(previous)) * 100;
}

function difference(current: number | null, previous: number | null): number | null {
  return current == null || previous == null ? null : current - previous;
}

function subtract(current: number | null | undefined, previous: number | null | undefined): number | null {
  return current == null || previous == null ? null : current - previous;
}

function dividePercent(numerator: number | null, denominator: number | null): number | null {
  const ratio = divideRatio(numerator, denominator);
  return ratio == null ? null : ratio * 100;
}

function divideRatio(numerator: number | null, denominator: number | null): number | null {
  if (numerator == null || denominator == null || denominator === 0) return null;
  return numerator / denominator;
}

function averageNullable(left: number | null, right: number | null): number | null {
  return left == null || right == null ? null : (left + right) / 2;
}

export function isDisclosedReport(row: Row, today: string) {
  const date = toDate(row?.REPORT_DATE);
  if (!/^\d{4}-(03-31|06-30|09-30|12-31)$/.test(date) || date > today) return false;
  if (row.CURRENCY != null && row.CURRENCY !== ""
    && (typeof row.CURRENCY !== "string" || !["CNY", "RMB", "人民币", "人民币元"].includes(row.CURRENCY.trim().toUpperCase()))) return false;
  const notice = toDate(row.NOTICE_DATE);
  return row.NOTICE_DATE == null || row.NOTICE_DATE === "" || (notice >= date && notice <= today);
}

export function toDate(value: unknown): string {
  const day = typeof value === "string" ? value.match(/^(\d{4}-\d{2}-\d{2})(?:$|[ T])/)?.[1] : undefined;
  return day && validMarketDay(day) ? day : "";
}

function quarterFromDate(date: string): number {
  return Math.ceil(Number(date.slice(5, 7)) / 3);
}

function periodLabel(date: string): string {
  return `${date.slice(0, 4)}Q${quarterFromDate(date)}`;
}

function reportType(quarter: number): string {
  return ["", "一季报", "半年报", "三季报", "年报"][quarter] ?? "定期报告";
}
