import { providerOk, readProviderText } from "./boundedText.ts";
import {
  buildFinancialAnalysis,
  emptyFinancialAnalysis,
  isDisclosedReport,
  toDate,
  type FinancialAnalysis,
} from "./financialAnalysis.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { cnStockVenue, marketNumber as toFiniteNumber, parseCnStockCode } from "./cnMarketValidation.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { equitySessionClose } from "./equitySessions.ts";

const financialDataEndpoint = "https://datacenter-web.eastmoney.com/api/data/v1/get";
const maxFinancialResponseBytes = 2 * 1024 * 1024;

export type FinancialReport = {
  reportDate: string;
  noticeDate: string;
  periodLabel: string;
  reportType: string;
  revenue: number | null;
  revenueYoY: number | null;
  netProfit: number | null;
  netProfitYoY: number | null;
  basicEps: number | null;
  bookValuePerShare: number | null;
  operatingCashFlowPerShare: number | null;
  roe: number | null;
  roa: number | null;
  grossMargin: number | null;
  netMargin: number | null;
  debtAssetRatio: number | null;
};

export type FundamentalSnapshot = {
  asOfDate: string;
  industry: string;
  closePrice: number | null;
  totalMarketCap: number | null;
  floatMarketCap: number | null;
  totalShares: number | null;
  peTtm: number | null;
  peStatic: number | null;
  pb: number | null;
  psTtm: number | null;
  pcfTtm: number | null;
  peg: number | null;
  peTtmPercentile: number | null;
  pbPercentile: number | null;
  psTtmPercentile: number | null;
  valuationHistoryCount: number;
  valuationHistoryFrom: string;
  dividendYieldTtm: number | null;
  cashDividendPerShareTtm: number | null;
  dividendPaymentsTtm: number;
  latestDividendProfile: string;
  latestDividendDate: string;
};

export type HolderPosition = {
  name: string;
  type: string;
  ratio: number;
  changeRatio: number | null;
  state: string;
};

export type HolderStructure = {
  asOfDate: string;
  reportLabel: string;
  institutionalRatio: number | null;
  retailProxyRatio: number | null;
  previousInstitutionalRatio: number | null;
  institutionalChangePp: number | null;
  topThreeInstitutionalRatio: number | null;
  institutionCount: number;
  topInstitutions: HolderPosition[];
  analysis: string;
};

export type FinancialDataset = {
  code: string;
  name: string;
  reports: FinancialReport[];
  snapshot: FundamentalSnapshot;
  holderStructure: HolderStructure;
  analysis: FinancialAnalysis;
  source: string;
  fetchedAt: string;
  // A filing can be cached while its valuation is refreshed. Keep the clocks separate.
  valuationEvidence?: {
    code: string;
    market: "CN" | "US";
    currency: "CNY" | "USD";
    asOfDate: string;
    source: string;
    fetchedAt: string;
    time?: string;
    sharesFiled?: string;
  };
};

type EastMoneyFinancialRow = Record<string, unknown>;

export function emptyFinancialDataset(): FinancialDataset {
  return {
    code: "",
    name: "",
    reports: [],
    snapshot: emptyFundamentalSnapshot(),
    holderStructure: emptyHolderStructure(),
    analysis: emptyFinancialAnalysis(),
    source: "东方财富公开财务报表、估值、分红与流通股东数据",
    fetchedAt: "",
  };
}

export function emptyHolderStructure(): HolderStructure {
  return {
    asOfDate: "",
    reportLabel: "",
    institutionalRatio: null,
    retailProxyRatio: null,
    previousInstitutionalRatio: null,
    institutionalChangePp: null,
    topThreeInstitutionalRatio: null,
    institutionCount: 0,
    topInstitutions: [],
    analysis: "",
  };
}

export function emptyFundamentalSnapshot(): FundamentalSnapshot {
  return {
    asOfDate: "",
    industry: "",
    closePrice: null,
    totalMarketCap: null,
    floatMarketCap: null,
    totalShares: null,
    peTtm: null,
    peStatic: null,
    pb: null,
    psTtm: null,
    pcfTtm: null,
    peg: null,
    peTtmPercentile: null,
    pbPercentile: null,
    psTtmPercentile: null,
    valuationHistoryCount: 0,
    valuationHistoryFrom: "",
    dividendYieldTtm: null,
    cashDividendPerShareTtm: null,
    dividendPaymentsTtm: 0,
    latestDividendProfile: "",
    latestDividendDate: "",
  };
}

export function normalizeFinancialRequest(value: unknown): { code: string } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const code = parseCnStockCode((value as { code?: unknown }).code);
  if (!code) throw new Error("请输入有效的 6 位沪深 A 股代码");
  return { code };
}

export function toSecuCode(code: string): string {
  const normalized = normalizeFinancialRequest({ code }).code;
  return `${normalized}.${cnStockVenue(normalized).toUpperCase()}`;
}

function matchesSecurity(row: EastMoneyFinancialRow, code: string) {
  const id = row.SECURITY_CODE;
  return (id == null || ((typeof id === "string" || typeof id === "number") && String(id).trim() === code))
    && (row.SECUCODE == null || (typeof row.SECUCODE === "string" && row.SECUCODE.trim().toUpperCase() === toSecuCode(code)));
}

export function parseFinancialResponse(
  value: unknown,
  code: string,
  snapshot: FundamentalSnapshot = emptyFundamentalSnapshot(),
  analysis: FinancialAnalysis = emptyFinancialAnalysis(),
  holderStructure: HolderStructure = emptyHolderStructure(),
): FinancialDataset {
  const normalizedCode = normalizeFinancialRequest({ code }).code;
  const today = exchangeClock("CN").date;
  const result = (value as { result?: { data?: unknown } } | null)?.result;
  const rows = (Array.isArray(result?.data) ? result.data : [])
    .filter((item): item is EastMoneyFinancialRow => item && typeof item === "object"
      && matchesSecurity(item, normalizedCode) && isDisclosedReport(item, today))
    .sort((left, right) => toDate(right.REPORT_DATE).localeCompare(toDate(left.REPORT_DATE))
      || toDate(right.NOTICE_DATE).localeCompare(toDate(left.NOTICE_DATE)));
  const seenDates = new Set<string>();
  const reports = rows.flatMap((item) => {
    const row = item;
    const reportDate = toDate(row.REPORT_DATE);
    if (seenDates.has(reportDate)) return [];
    const revenue = toFiniteNumber(row.TOTALOPERATEREVE);
    const netProfit = toFiniteNumber(row.PARENTNETPROFIT);
    if (revenue == null && netProfit == null) return [];
    seenDates.add(reportDate);
    return [{
      reportDate,
      noticeDate: toDate(row.NOTICE_DATE),
      periodLabel: String(row.REPORT_DATE_NAME ?? "").trim() || formatPeriodLabel(reportDate),
      reportType: String(row.REPORT_TYPE ?? "").trim() || "定期报告",
      revenue,
      revenueYoY: toFiniteNumber(row.TOTALOPERATEREVETZ),
      netProfit,
      netProfitYoY: toFiniteNumber(row.PARENTNETPROFITTZ),
      basicEps: toFiniteNumber(row.EPSJB),
      bookValuePerShare: toFiniteNumber(row.BPS),
      operatingCashFlowPerShare: toFiniteNumber(row.MGJYXJJE),
      roe: toFiniteNumber(row.ROEJQ),
      roa: toFiniteNumber(row.ZZCJLL),
      grossMargin: toFiniteNumber(row.XSMLL),
      netMargin: toFiniteNumber(row.XSJLL),
      debtAssetRatio: toFiniteNumber(row.ZCFZL),
    }];
  }).slice(0, 3);

  if (reports.length === 0) throw new Error("财报服务未返回可用的定期报告数据");
  const firstRow = rows.find((row) => toDate(row.REPORT_DATE) === reports[0].reportDate);
  const fetchedAt = new Date().toISOString();
  return {
    code: normalizedCode,
    name: String(firstRow?.SECURITY_NAME_ABBR ?? "").trim(),
    reports,
    snapshot,
    holderStructure,
    analysis,
    source: "东方财富公开财务报表、估值、分红与流通股东数据",
    fetchedAt,
    valuationEvidence: snapshot.asOfDate ? {
      code: normalizedCode, market: "CN", currency: "CNY", asOfDate: snapshot.asOfDate,
      source: "东方财富 RPT_VALUEANALYSIS_DET", fetchedAt,
    } : undefined,
  };
}

export function parseHolderStructureResponse(value: unknown): HolderStructure {
  const rows = (value as { result?: { data?: unknown } } | null)?.result?.data;
  const today = exchangeClock("CN").date;
  const records = (Array.isArray(rows) ? rows : []).filter((item): item is EastMoneyFinancialRow => {
    if (!item || typeof item !== "object") return false;
    const end = toDate(item.END_DATE);
    const notice = toDate(item.NOTICE_DATE);
    return Boolean(end && end <= today && (item.NOTICE_DATE == null || item.NOTICE_DATE === "" || (notice >= end && notice <= today)));
  });
  const dates = [...new Set(records.map((row) => toDate(row.END_DATE)).filter(Boolean))].sort((left, right) => right.localeCompare(left));
  const latestDate = dates[0] ?? "";
  if (!latestDate) return emptyHolderStructure();

  const rowsForDate = (date: string) => records
    .filter((row) => toDate(row.END_DATE) === date)
    .sort((left, right) => (toFiniteNumber(left.HOLDER_RANK) ?? 99) - (toFiniteNumber(right.HOLDER_RANK) ?? 99))
    .slice(0, 10);
  const institutionalRows = (date: string) => {
    const rows = rowsForDate(date);
    if (rows.some(({ IS_HOLDORG: id }) => id !== 0 && id !== 1 && id !== "0" && id !== "1")) return null;
    return rows.filter((row) => String(row.IS_HOLDORG) === "1");
  };
  const ratioForRows = (items: EastMoneyFinancialRow[]) => {
    let sum = 0;
    for (const row of items) {
      const ratio = toFiniteNumber(row.FREE_HOLDNUM_RATIO);
      if (ratio == null || ratio < 0 || ratio > 100) return null;
      sum += ratio;
    }
    return sum <= 100 ? sum : null;
  };
  const latestInstitutions = institutionalRows(latestDate);
  const previousInstitutions = dates[1] ? institutionalRows(dates[1]) : null;
  const institutionalRatio = latestInstitutions && ratioForRows(latestInstitutions);
  const previousInstitutionalRatio = previousInstitutions && ratioForRows(previousInstitutions);
  const reportLabel = String(rowsForDate(latestDate)[0]?.REPORT_DATE_NAME ?? "").trim();
  if (latestInstitutions == null || institutionalRatio == null) {
    return {
      ...emptyHolderStructure(), asOfDate: latestDate, reportLabel, previousInstitutionalRatio,
      institutionCount: latestInstitutions?.length ?? 0,
      analysis: "本期机构标识或持股比例缺失或异常，无法计算合计与变化。",
    };
  }
  const institutionalChangePp = previousInstitutionalRatio == null ? null : institutionalRatio - previousInstitutionalRatio;
  const topInstitutions = latestInstitutions.slice(0, 5).map((row) => ({
    name: String(row.HOLD_NUM_ABBR ?? row.HOLDER_NAME ?? "机构股东").trim(),
    type: String(row.HOLDER_NEWTYPE ?? row.HOLDER_TYPE ?? "机构").trim() || "机构",
    ratio: toFiniteNumber(row.FREE_HOLDNUM_RATIO)!,
    changeRatio: toFiniteNumber(row.HOLD_RATIO_CHANGE),
    state: String(row.HOLDER_STATE_NEW ?? row.HOLDNUM_CHANGE_NAME ?? "").trim() || "持有",
  }));
  const direction = institutionalChangePp == null ? "缺少可比较的上期比例"
    : Math.abs(institutionalChangePp) < 0.1 ? "与上一期基本持平"
    : institutionalChangePp > 0
      ? `较上一期上升 ${institutionalChangePp.toFixed(2)} 个百分点，集中度提高`
      : `较上一期下降 ${Math.abs(institutionalChangePp).toFixed(2)} 个百分点，集中度回落`;
  const concentration = institutionalRatio >= 50 ? "前十机构持仓较集中" : institutionalRatio >= 30 ? "前十机构持仓中等集中" : "前十机构持仓相对分散";

  return {
    asOfDate: latestDate,
    reportLabel,
    institutionalRatio,
    retailProxyRatio: Math.max(0, 100 - institutionalRatio),
    previousInstitutionalRatio,
    institutionalChangePp,
    topThreeInstitutionalRatio: ratioForRows(latestInstitutions.slice(0, 3)),
    institutionCount: latestInstitutions.length,
    topInstitutions,
    analysis: `${concentration}，${direction}。`,
  };
}

export function parseValuationResponse(value: unknown): FundamentalSnapshot {
  const rows = (value as { result?: { data?: unknown } } | null)?.result?.data;
  const byDate = new Map<string, EastMoneyFinancialRow>();
  const conflicts = new Set<string>();
  const today = exchangeClock("CN").date;
  for (const item of Array.isArray(rows) ? rows : []) {
    const day = toDate(item?.TRADE_DATE);
    if (!day || day > today || conflicts.has(day) || equitySessionClose("CN", day) === null) continue;
    const price = toFiniteNumber(item.CLOSE_PRICE);
    if (item.CLOSE_PRICE != null && (price == null || price <= 0)) continue;
    const prior = byDate.get(day);
    if (prior) {
      const fields = ["CLOSE_PRICE", "TOTAL_MARKET_CAP", "NOTLIMITED_MARKETCAP_A", "TOTAL_SHARES",
        "PE_TTM", "PE_LAR", "PB_MRQ", "PS_TTM", "PCF_OCF_TTM", "PEG_CAR"];
      if (fields.some(field => toFiniteNumber(prior[field]) !== toFiniteNumber(item[field]))) {
        byDate.delete(day);
        conflicts.add(day);
      }
      continue;
    }
    byDate.set(day, item);
  }
  const dates = [...byDate.keys()].sort().reverse();
  const records = dates.map((day) => byDate.get(day)!);
  const row = records[0];
  if (!row) return emptyFundamentalSnapshot();
  const percentile = (field: string): number | null => {
    const current = toFiniteNumber(row[field]);
    const history = records.map((item) => toFiniteNumber(item[field])).filter((item): item is number => item != null && item > 0);
    if (current == null || current <= 0 || history.length < 20) return null;
    return (history.filter((item) => item <= current).length / history.length) * 100;
  };
  return {
    ...emptyFundamentalSnapshot(),
    asOfDate: toDate(row.TRADE_DATE),
    industry: String(row.BOARD_NAME ?? "").trim(),
    closePrice: toFiniteNumber(row.CLOSE_PRICE),
    totalMarketCap: toFiniteNumber(row.TOTAL_MARKET_CAP),
    floatMarketCap: toFiniteNumber(row.NOTLIMITED_MARKETCAP_A),
    totalShares: toFiniteNumber(row.TOTAL_SHARES),
    peTtm: toFiniteNumber(row.PE_TTM),
    peStatic: toFiniteNumber(row.PE_LAR),
    pb: toFiniteNumber(row.PB_MRQ),
    psTtm: toFiniteNumber(row.PS_TTM),
    pcfTtm: toFiniteNumber(row.PCF_OCF_TTM),
    peg: toFiniteNumber(row.PEG_CAR),
    peTtmPercentile: percentile("PE_TTM"),
    pbPercentile: percentile("PB_MRQ"),
    psTtmPercentile: percentile("PS_TTM"),
    valuationHistoryCount: records.length,
    valuationHistoryFrom: records.length ? toDate(records.at(-1)?.TRADE_DATE) : "",
  };
}

export function parseDividendResponse(
  value: unknown,
  asOfDate: string,
  closePrice: number | null,
): Pick<
  FundamentalSnapshot,
  | "dividendYieldTtm"
  | "cashDividendPerShareTtm"
  | "dividendPaymentsTtm"
  | "latestDividendProfile"
  | "latestDividendDate"
> {
  const rows = (value as { result?: { data?: unknown } } | null)?.result?.data;
  const records = (Array.isArray(rows) ? rows : []).filter(
    (item): item is EastMoneyFinancialRow => Boolean(item && typeof item === "object"),
  );
  const today = exchangeClock("CN").date;
  const effectiveAsOfDate = asOfDate && asOfDate < today ? asOfDate : today;
  const asOfTime = dateToUtcTime(effectiveAsOfDate);
  const cutoff = new Date(asOfTime);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  const seen = new Set<string>();
  let cashDividendPerShareTtm = 0;
  let dividendPaymentsTtm = 0;
  let latestDividendProfile = "";
  let latestDividendDate = "";

  for (const row of records) {
    const exDividendDate = toDate(row.EX_DIVIDEND_DATE);
    if (!exDividendDate || exDividendDate > effectiveAsOfDate || equitySessionClose("CN", exDividendDate) === null) continue;
    const pretaxCashPerTenShares = toFiniteNumber(row.PRETAX_BONUS_RMB);
    const stockDistribution = [row.BONUS_IT_RATIO, row.BONUS_RATIO, row.IT_RATIO]
      .some((ratio) => (toFiniteNumber(ratio) ?? 0) > 0);
    // This date also creates chart and event-study observations. A proposal,
    // the report period end and a no-distribution notice are not ex-dates.
    if (exDividendDate > latestDividendDate && ((pretaxCashPerTenShares ?? 0) > 0 || stockDistribution)) {
      latestDividendProfile = String(row.IMPL_PLAN_PROFILE ?? "").trim();
      latestDividendDate = exDividendDate;
    }
    const exDividendTime = dateToUtcTime(exDividendDate);
    const recordKey = `${toDate(row.REPORT_DATE)}:${exDividendDate}:${pretaxCashPerTenShares ?? ""}`;
    if (
      pretaxCashPerTenShares == null ||
      pretaxCashPerTenShares <= 0 ||
      !Number.isFinite(exDividendTime) ||
      exDividendTime <= cutoff.getTime() ||
      exDividendTime > asOfTime ||
      seen.has(recordKey)
    ) continue;
    seen.add(recordKey);
    cashDividendPerShareTtm += pretaxCashPerTenShares / 10;
    dividendPaymentsTtm += 1;
  }

  const hasTtmDividend = dividendPaymentsTtm > 0;
  return {
    dividendYieldTtm: hasTtmDividend && closePrice != null && closePrice > 0
      ? (cashDividendPerShareTtm / closePrice) * 100
      : null,
    cashDividendPerShareTtm: hasTtmDividend ? cashDividendPerShareTtm : null,
    dividendPaymentsTtm,
    latestDividendProfile,
    latestDividendDate,
  };
}

type ReportRequest = {
  reportName: string;
  label: string;
  filter?: string;
  pageSize?: number;
  sortColumns?: string;
  columns?: string;
};

// Public, completed reports only. Each read gets a separate object. A newer
// request replaces the slot so a slow earlier request cannot populate it.
const recentReports = new Map<string, { day: string; started: number; serialized: string }>();

export async function fetchFinancials(code: string, signal?: AbortSignal, shared = false): Promise<FinancialDataset> {
  const normalizedCode = normalizeFinancialRequest({ code }).code;
  signal?.throwIfAborted();
  const started = Date.now();
  const day = exchangeClock("CN", new Date(started)).date;
  const prior = recentReports.get(normalizedCode);
  if (shared && prior?.serialized && prior.day === day && started >= prior.started && started - prior.started < 30_000) {
    return JSON.parse(prior.serialized) as FinancialDataset;
  }
  const slot = { day, started, serialized: "" };
  if (shared || prior) {
    recentReports.delete(normalizedCode);
    if (recentReports.size >= 4) recentReports.delete(recentReports.keys().next().value!);
    recentReports.set(normalizedCode, slot);
  }
  const deadline = createRequestDeadline(signal, 12_000);
  const load = (request: ReportRequest) =>
    deadline.run(() => fetchEastMoneyReport(request, normalizedCode, deadline.signal));
  const optional = (request: ReportRequest) => load(request).catch(() => null);
  const filter = `(SECURITY_CODE="${normalizedCode}")`;
  try {
    const [financial, valuation, dividend, income, balance, cashflow, holders] = await Promise.all([
      load({ reportName: "RPT_F10_FINANCE_MAINFINADATA", label: "财报" }),
      optional({
        reportName: "RPT_VALUEANALYSIS_DET", label: "估值", filter,
        pageSize: 1250, sortColumns: "TRADE_DATE",
        columns: "SECURITY_CODE,TRADE_DATE,BOARD_NAME,CLOSE_PRICE,TOTAL_MARKET_CAP,NOTLIMITED_MARKETCAP_A,TOTAL_SHARES,PE_TTM,PE_LAR,PB_MRQ,PS_TTM,PCF_OCF_TTM,PEG_CAR",
      }),
      optional({ reportName: "RPT_SHAREBONUS_DET", label: "分红", filter, pageSize: 20 }),
      optional({ reportName: "RPT_F10_FINANCE_GINCOME", label: "利润表" }),
      optional({ reportName: "RPT_F10_FINANCE_GBALANCE", label: "资产负债表" }),
      optional({ reportName: "RPT_F10_FINANCE_GCASHFLOW", label: "现金流量表" }),
      optional({ reportName: "RPT_F10_EH_FREEHOLDERS", label: "流通股东", pageSize: 20, sortColumns: "END_DATE" }),
    ]);
    signal?.throwIfAborted();

    // Retry only missing statements on the bank/insurance feeds. These requests
    // share the original deadline, including work waiting for the response body.
    const rows = financial.result.data;
    const family = rows.some((row) => String(row.ORG_TYPE).includes("银行")) ? "B"
      : rows.some((row) => String(row.ORG_TYPE).includes("保险")) ? "I" : "";
    const specialized = (suffix: string, label: string) => family
      ? optional({ reportName: `RPT_F10_FINANCE_${family}${suffix}`, label }) : null;
    const [incomeData, balanceData, cashflowData] = await Promise.all([
      income ?? specialized("INCOME", "利润表"),
      balance ?? specialized("BALANCE", "资产负债表"),
      cashflow ?? specialized("CASHFLOW", "现金流量表"),
    ]);
    signal?.throwIfAborted();

    const snapshot = parseValuationResponse(valuation);
    if (dividend) Object.assign(snapshot, parseDividendResponse(dividend, snapshot.asOfDate, snapshot.closePrice));
    // The main report already discloses cumulative revenue and parent profit.
    // Keep those and the available statements when a supplemental feed fails.
    const notices = new Map<string, string>();
    for (const row of rows) {
      const date = toDate(row.REPORT_DATE);
      const notice = toDate(row.NOTICE_DATE);
      if (notice > (notices.get(date) ?? "")) notices.set(date, notice);
    }
    const incomeRows = (incomeData?.result.data ?? []).filter((row) => {
      const notice = toDate(row.NOTICE_DATE);
      return !notice || notice >= (notices.get(toDate(row.REPORT_DATE)) ?? "");
    });
    const incomeDates = new Set(incomeRows.map((row) => toDate(row.REPORT_DATE)));
    const summaries = rows.filter((row) => !incomeDates.has(toDate(row.REPORT_DATE))).map((row) => ({
      REPORT_DATE: row.REPORT_DATE, NOTICE_DATE: row.NOTICE_DATE,
      // Keep the revenue fallback in indicators so its true source survives export.
      PARENT_NETPROFIT: row.PARENTNETPROFIT,
    }));
    const analysis = buildFinancialAnalysis({
      income: { result: { data: [...incomeRows, ...summaries] } },
      balance: balanceData, cashflow: cashflowData, indicators: financial,
    });
    const latest = analysis.latestReportDate;
    const missing = [
      !incomeDates.has(latest) && "本期利润表",
      !balanceData?.result.data.some((row) => toDate(row.REPORT_DATE) === latest) && "本期资产负债表",
      !cashflowData?.result.data.some((row) => toDate(row.REPORT_DATE) === latest) && "本期现金流量表",
      !snapshot.asOfDate && "估值", !dividend && "分红", !holders && "流通股东",
    ].filter(Boolean);
    if (missing.length) analysis.sourceScope += ` · 未取得${missing.join("、")}`;
    const dataset = parseFinancialResponse(financial, normalizedCode, snapshot, analysis, parseHolderStructureResponse(holders));
    if (recentReports.get(normalizedCode) === slot && !missing.length && latest === dataset.reports[0].reportDate
      && dataset.reports[0].noticeDate && dataset.holderStructure.asOfDate && snapshot.closePrice && !signal?.aborted) {
      const serialized = JSON.stringify(dataset);
      if (serialized.length <= 512 * 1024) slot.serialized = serialized;
    }
    return dataset;
  } finally {
    if (!slot.serialized && recentReports.get(normalizedCode) === slot) recentReports.delete(normalizedCode);
    deadline.cancel();
    deadline.dispose();
  }
}

async function fetchEastMoneyReport(
  { reportName, filter, pageSize = 50, sortColumns = "REPORT_DATE", label, columns = "ALL" }: ReportRequest,
  code: string,
  signal: AbortSignal,
): Promise<{ result: { data: EastMoneyFinancialRow[] } }> {
  const endpoint = new URL(financialDataEndpoint);
  endpoint.searchParams.set("reportName", reportName);
  endpoint.searchParams.set("columns", columns);
  endpoint.searchParams.set("filter", filter ?? `(SECUCODE="${toSecuCode(code)}")`);
  endpoint.searchParams.set("pageNumber", "1");
  endpoint.searchParams.set("pageSize", String(pageSize));
  endpoint.searchParams.set("sortColumns", sortColumns);
  endpoint.searchParams.set("sortTypes", "-1");
  endpoint.searchParams.set("source", "WEB");
  endpoint.searchParams.set("client", "WEB");

  let response: Response;
  try {
    response = await fetch(endpoint, {
      headers: {
        Accept: "application/json",
        Referer: "https://data.eastmoney.com/",
        "User-Agent": "Mozilla/5.0 (compatible; TickLens/1.0)",
      },
      signal,
    });
  } catch (reason) {
    throw new Error(`${label}查询失败：${reason instanceof Error ? reason.message : "网络连接异常"}`);
  }
  if (!providerOk(response)) throw new Error(`${label}查询失败：HTTP ${response.status}`);
  const body = await readProviderText(response, maxFinancialResponseBytes, signal);
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error(`${label}服务返回了异常页面，请稍后重试`);
  }
  const apiResponse = payload as { success?: unknown; message?: unknown; result?: { data?: unknown } } | null;
  if (apiResponse?.success === false) {
    throw new Error(String(apiResponse.message || `${label}服务未返回有效数据`));
  }
  const rows = apiResponse?.result?.data;
  const today = exchangeClock("CN").date;
  const data = (Array.isArray(rows) ? rows : []).filter((row): row is EastMoneyFinancialRow => {
    if (!row || typeof row !== "object" || !matchesSecurity(row, code)) return false;
    if (reportName === "RPT_SHAREBONUS_DET") return Boolean(toDate(row.EX_DIVIDEND_DATE) || toDate(row.REPORT_DATE));
    const day = toDate(row[sortColumns]);
    return sortColumns === "REPORT_DATE" ? isDisclosedReport(row, today) : Boolean(day && day <= today);
  });
  if (!data.length) throw new Error(`${label}服务未返回该证券的有效数据`);
  return { result: { data } };
}

function dateToUtcTime(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return Number.NaN;
  return Date.parse(`${value}T00:00:00Z`);
}

function formatPeriodLabel(reportDate: string): string {
  const [year, month] = reportDate.split("-");
  const suffix = { "03": "一季报", "06": "半年报", "09": "三季报", "12": "年报" }[month] ?? "定期报告";
  return `${year}${suffix}`;
}
