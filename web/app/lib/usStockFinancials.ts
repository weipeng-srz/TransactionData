import { providerOk, readProviderText } from "./boundedText.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import {
  emptyFundamentalSnapshot,
  emptyHolderStructure,
  type FinancialDataset,
  type FinancialReport,
} from "./financials.ts";
import type {
  DebtPart,
  FinancialAnalysisPeriod,
  FinancialBalanceMetrics,
  FinancialMetrics,
} from "./financialAnalysis.ts";
import { financialQualityFlags, summarizeDebt } from "./financialAnalysis.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { isUSStockSymbol, normalizeUSSymbol } from "./security.ts";
import { lookupUSStock } from "./usStockLookup.ts";
import { fetchUSRealtimeSnapshot } from "./usStockRealtime.ts";

const tickerEndpoint = "https://www.sec.gov/files/company_tickers.json";
const companyFactsEndpoint = "https://data.sec.gov/api/xbrl/companyfacts";
// SEC asks automated clients to identify an application and a contact address.
// Deployments can override the project contact without changing application code.
const secUserAgent = typeof process !== "undefined" && process.env?.SEC_USER_AGENT
  ? process.env.SEC_USER_AGENT
  : "TrendSight contact@trendsight.dev";
const maxResponseBytes = 24 * 1024 * 1024;
const cacheLifetimeMs = 6 * 60 * 60 * 1000;

type SecTicker = { cik_str?: unknown; ticker?: unknown; title?: unknown };
type SecUnit = { start?: string; end?: string; val?: number; accn?: string; fy?: number; fp?: string; form?: string; filed?: string; frame?: string };
type SecFact = { units?: Record<string, SecUnit[]> };
type SecCompanyFacts = {
  entityName?: string;
  sicDescription?: string;
  facts?: { "us-gaap"?: Record<string, SecFact>; dei?: Record<string, SecFact> };
};
type PeriodSeed = { fiscalYear: number; quarter: number; fp: string; reportDate: string; noticeDate: string; accn: string };

let tickerCache: { startedAt: number; order: number; value: Map<string, SecTicker> } | null = null;
let directoryOrder = 0;

type FilingSummary = {
  periods: FinancialAnalysisPeriod[];
  reports: FinancialReport[];
  shares: { value: number; filed: string } | null;
  industry: string;
  entityName: string;
  fetchedAt: string;
};
// Cache processed public filings only. Do not retain the large raw document,
// the live valuation, mutable result objects or promises tied to callers.
const recentFilings = new Map<number, { serialized: string; startedAt: number; day: string }>();
const filingLifetimeMs = 60_000;

function secCik(value: unknown) {
  return (typeof value === "number" || typeof value === "string") && /^\d{1,10}$/.test(String(value)) && Number(value) > 0
    ? Number(value) : null;
}

const flowConcepts = {
  revenue: ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet"],
  operatingCost: ["CostOfRevenue", "CostOfGoodsAndServicesSold"],
  operatingProfit: ["OperatingIncomeLoss"],
  // ProfitLoss also includes income attributable to noncontrolling interests.
  parentNetProfit: ["NetIncomeLoss"],
  operatingCashFlow: ["NetCashProvidedByUsedInOperatingActivities"],
  investingCashFlow: ["NetCashProvidedByUsedInInvestingActivities"],
  financingCashFlow: ["NetCashProvidedByUsedInFinancingActivities"],
  capex: ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsForAdditionsToPropertyPlantAndEquipment"],
  researchExpense: ["ResearchAndDevelopmentExpense"],
} as const;

export function normalizeUSFinancialRequest(value: unknown): { code: string } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const code = normalizeUSSymbol((value as { code?: unknown }).code);
  if (!isUSStockSymbol(code)) throw new Error("请输入有效的美股代码，例如 AAPL 或 BRK.B");
  return { code };
}

type ResearchQuote = { code: string; price: number; date: string };

export async function fetchUSFinancials(code: string, signal?: AbortSignal, researchQuote?: ResearchQuote): Promise<FinancialDataset> {
  const normalized = normalizeUSFinancialRequest({ code }).code;
  signal?.throwIfAborted();
  const deadline = createRequestDeadline(signal, 12_000);
  try {
    const dataset = await loadUSCompany(normalized, deadline.signal, researchQuote);
    signal?.throwIfAborted();
    return dataset;
  } finally {
    deadline.cancel();
    deadline.dispose();
  }
}

async function loadFilings(cik: number, signal: AbortSignal): Promise<FilingSummary> {
  signal.throwIfAborted();
  const startedAt = Date.now();
  const day = exchangeClock("US", new Date(startedAt)).date;
  const previous = recentFilings.get(cik);
  if (previous && previous.day === day && startedAt >= previous.startedAt && startedAt - previous.startedAt < filingLifetimeMs) {
    return JSON.parse(previous.serialized) as FilingSummary;
  }
  const cikText = String(cik).padStart(10, "0");
  const companyFacts = await fetchSecJson<SecCompanyFacts & { cik?: unknown }>(`${companyFactsEndpoint}/CIK${cikText}.json`, signal);
  if (!companyFacts?.facts || (companyFacts.cik != null && secCik(companyFacts.cik) !== cik)) {
    throw new Error("SEC 公司档案与请求的证券不符");
  }
  const periods = buildUSFinancialPeriods(companyFacts);
  if (!periods.length) throw new Error("SEC Company Facts 未返回可用的季度财务数据");
  const summary = {
    periods,
    reports: buildReports(periods),
    shares: latestFact(companyFacts, ["EntityCommonStockSharesOutstanding", "CommonStockSharesOutstanding"], "shares"),
    industry: typeof companyFacts.sicDescription === "string" ? companyFacts.sicDescription.trim() : "",
    entityName: typeof companyFacts.entityName === "string" ? companyFacts.entityName.trim() : "",
    fetchedAt: new Date().toISOString(),
  };
  signal.throwIfAborted();
  const current = recentFilings.get(cik);
  if (companyFacts.cik != null && (!current || current.startedAt < startedAt)) {
    const serialized = JSON.stringify(summary);
    if (serialized.length <= 512 * 1024) {
      recentFilings.delete(cik);
      if (recentFilings.size >= 8) recentFilings.delete(recentFilings.keys().next().value!);
      recentFilings.set(cik, { serialized, startedAt, day });
    }
  }
  return summary;
}

async function loadUSCompany(normalized: string, signal: AbortSignal, researchQuote?: ResearchQuote): Promise<FinancialDataset> {
  if (researchQuote && (researchQuote.code !== normalized || !Number.isFinite(researchQuote.price) || researchQuote.price <= 0
    || !validFactDate(researchQuote.date) || researchQuote.date > exchangeClock("US").date)) {
    throw new Error("美股研究估值的证券、评分价或日期无效");
  }
  const tickers = await fetchSecTickers(signal);
  const ticker = tickers.get(normalized.replaceAll(".", "-"));
  const cik = secCik(ticker?.cik_str);
  if (!cik) throw new Error("SEC 未找到该美股代码对应的公司档案");
  const [filing, identity, quote] = await Promise.all([
    loadFilings(cik, signal),
    researchQuote ? null : lookupUSStock(normalized, signal).catch(() => ({ code: normalized, name: String(ticker?.title ?? normalized), market: "US" as const, currency: "USD" as const })),
    researchQuote ?? fetchUSRealtimeSnapshot(normalized, signal).catch(() => null),
  ]);
  const { periods, reports } = filing;
  const latest = periods[0];
  if (researchQuote && (!validFactDate(latest.noticeDate) || latest.noticeDate > researchQuote.date)) {
    throw new Error("评分日尚无本次申报的可用证据");
  }
  const equity = latest.balance.parentEquity;
  const ttmRevenue = latest.ttm.revenue;
  const ttmProfit = latest.ttm.parentNetProfit;
  const ttmCashFlow = latest.ttm.operatingCashFlow;
  const asOfDate = quote?.code === normalized && !("crossCheck" in quote && quote.crossCheck?.status === "conflict")
    && validFactDate(quote.date) && quote.date >= latest.noticeDate
    ? quote.date : "";
  const price = asOfDate ? quote?.price ?? null : null;
  // A later share-count filing cannot be priced with an earlier close.
  const shares = filing.shares && (!asOfDate || (filing.shares.filed && filing.shares.filed <= asOfDate))
    ? filing.shares.value : null;
  const marketCap = shares != null && price != null ? shares * price : null;
  const snapshot = {
    ...emptyFundamentalSnapshot(),
    asOfDate,
    industry: filing.industry,
    closePrice: price,
    totalMarketCap: marketCap,
    totalShares: shares,
    peTtm: multiple(marketCap, ttmProfit),
    pb: multiple(marketCap, equity),
    psTtm: multiple(marketCap, ttmRevenue),
    pcfTtm: multiple(marketCap, ttmCashFlow),
  };
  const holderStructure = {
    ...emptyHolderStructure(),
    asOfDate: latest.reportDate,
    reportLabel: "SEC Company Facts",
    analysis: "SEC Company Facts 不提供可直接映射的实时机构持仓结构。",
  };
  return {
    code: normalized,
    name: identity?.name || filing.entityName || normalized,
    reports,
    snapshot,
    holderStructure,
    analysis: { periods, latestReportDate: latest.reportDate, sourceScope: "SEC Company Facts · USD · 公司财政年度 FY · 正式申报" },
    source: "美国 SEC Company Facts（美元口径）",
    fetchedAt: filing.fetchedAt,
    valuationEvidence: asOfDate && quote && "fetchedAt" in quote ? {
      code: normalized, market: "US", currency: "USD", asOfDate,
      source: quote.source, time: quote.time, fetchedAt: quote.fetchedAt, sharesFiled: filing.shares?.filed,
    } : undefined,
  };
}

export function buildUSFinancialPeriods(companyFacts: SecCompanyFacts): FinancialAnalysisPeriod[] {
  const flows = Object.fromEntries(Object.entries(flowConcepts)
    .map(([key, concepts]) => [key, factsFor(companyFacts, concepts, "USD")])) as Record<string, SecUnit[]>;
  // A filing may contain only prior-year revenue while the current period
  // reports parent income. Anchor on the latest of the two reported dates.
  const seeds = periodSeeds([...flows.revenue, ...flows.parentNetProfit]);
  const periods = new Map<number, FinancialAnalysisPeriod>();
  const priorFlows = new Map<string, FiscalFlow>();
  const balances = new Map<string, SecUnit[]>();
  for (const seed of seeds) {
    const index = ordinal(seed);
    const previousPeriod = (offset: number) => {
      const candidate = periods.get(index - offset);
      return candidate && isFiscalSpan({ start: candidate.reportDate, end: seed.reportDate }, offset)
        ? candidate : undefined;
    };
    const prior = previousPeriod(1);
    const yearAgo = previousPeriod(4);
    const singleRaw: Record<string, number | null> = {};
    const cumulativeRaw: Record<string, number | null> = {};
    for (const [key, entries] of Object.entries(flows)) {
      const previous = prior ? priorFlows.get(key) : undefined;
      const flow = singlePeriodValue(entries, seed, previous);
      singleRaw[key] = flow.single;
      cumulativeRaw[key] = flow.cumulative;
      priorFlows.set(key, flow);
    }
    const single = deriveMetrics(singleRaw);
    const cumulative = deriveMetrics(cumulativeRaw);
    const { balance, debtCoverage } = buildBalance(companyFacts, seed, balances);
    const trailing = [prior, previousPeriod(2), previousPeriod(3)];
    const ttm = trailing.every(Boolean)
      ? sumMetrics([single, ...trailing.map((item) => item!.single)], seed.quarter === 4 ? cumulative : undefined)
      : emptyMetrics();
    const averageEquity = yearAgo?.balance.parentEquity == null || balance.parentEquity == null
      ? null : (balance.parentEquity + yearAgo.balance.parentEquity) / 2;
    ttm.roe = averageEquity != null && averageEquity > 0 ? percent(ttm.parentNetProfit, averageEquity) : null;
    periods.set(index, {
      reportDate: seed.reportDate,
      noticeDate: seed.noticeDate,
      periodLabel: `FY${seed.fiscalYear} Q${seed.quarter}`,
      reportType: `${seed.form} ${seed.quarter === 4 ? "年报" : "季报"}`,
      fiscalYear: seed.fiscalYear,
      quarter: seed.quarter,
      single,
      cumulative,
      ttm,
      singleYoY: compareMetrics(single, yearAgo?.single),
      singleQoQ: compareMetrics(single, prior?.single),
      cumulativeYoY: compareMetrics(cumulative, yearAgo?.cumulative),
      cumulativeQoQ: compareMetrics(cumulative, prior?.cumulative),
      ttmYoY: compareMetrics(ttm, yearAgo?.ttm),
      ttmQoQ: compareMetrics(ttm, prior?.ttm),
      balance,
      debtCoverage,
      balanceYoY: compareBalance(balance, yearAgo?.balance),
      balanceQoQ: compareBalance(balance, prior?.balance),
      qualityFlags: financialQualityFlags({
        profit: single.parentNetProfit,
        operatingCashFlow: single.operatingCashFlow,
        averageEquity,
        totalAssets: balance.totalAssets,
        roe: ttm.roe,
      }),
    });
  }
  return [...periods.values()].reverse().slice(0, 40);
}

function periodSeeds(facts: SecUnit[]) {
  const grouped = new Map<string, SecUnit[]>();
  facts.filter((item) => item.accn && Number.isInteger(item.fy) && item.start
    && (item.form === "10-Q" || item.form === "10-Q/A"
      ? ["Q1", "Q2", "Q3"].includes(String(item.fp)) : (item.form === "10-K" || item.form === "10-K/A") && item.fp === "FY"))
    .forEach((item) => {
      const key = `${item.fy}-${item.fp}`;
      grouped.set(key, [...(grouped.get(key) ?? []), item]);
    });
  const seeds = [...grouped.values()].flatMap((items) => {
    const latestEnd = [...items].sort((left, right) =>
      String(right.end).localeCompare(String(left.end))
      || String(right.filed ?? "").localeCompare(String(left.filed ?? ""))
      || Number(right.form?.endsWith("/A")) - Number(left.form?.endsWith("/A"))
      || String(right.accn).localeCompare(String(left.accn)))[0];
    const quarter = latestEnd.fp === "FY" ? 4 : Number(String(latestEnd.fp).slice(1));
    if (!latestEnd.end || !latestEnd.accn || !Number.isInteger(quarter)) return [];
    if (!items.some((item) => item.end === latestEnd.end && item.accn === latestEnd.accn
      && (isFiscalSpan(item, 1) || isFiscalSpan(item, quarter)))) return [];
    return [{
      fiscalYear: Number(latestEnd.fy), quarter, fp: String(latestEnd.fp), form: String(latestEnd.form),
      reportDate: latestEnd.end, noticeDate: String(latestEnd.filed ?? ""), accn: latestEnd.accn,
    }];
  }).sort((left, right) => ordinal(left) - ordinal(right));
  // Comparative facts carry the filing's FY/FP too. A previously disclosed
  // period cannot become a newer quarter solely because it is mentioned again.
  const chronological: typeof seeds = [];
  for (const seed of seeds) {
    const previous = chronological.at(-1);
    if (previous && seed.reportDate <= previous.reportDate) continue;
    if (previous && !isFiscalSpan({ start: previous.reportDate, end: seed.reportDate }, ordinal(seed) - ordinal(previous))
      && seed.noticeDate && durationDays({ start: seed.reportDate, end: seed.noticeDate }) > 365) continue;
    chronological.push(seed);
  }
  // Keep two extra years internally for the oldest displayed TTM ROE comparisons.
  return chronological.slice(-48);
}

type FiscalFlow = { single: number | null; cumulative: number | null; fiscalStart?: string; end: string };

function singlePeriodValue(entries: SecUnit[], seed: PeriodSeed, previous?: FiscalFlow): FiscalFlow {
  const candidates = entries.filter((item) => item.accn === seed.accn && item.end === seed.reportDate && item.start);
  // SEC may report a standalone quarter, a fiscal YTD figure, or both. The
  // duration allows week-based fiscal years without assuming calendar quarters.
  const quarter = candidates.find((item) => isFiscalSpan(item, 1)
    && (!previous || Date.parse(item.start!) - Date.parse(previous.end) === 86_400_000));
  const ytd = candidates.find((item) => isFiscalSpan(item, seed.quarter));
  let single = quarter?.val ?? null;
  let cumulative = ytd?.val ?? null;
  let fiscalStart = ytd?.start;
  if (seed.quarter > 1 && previous?.cumulative != null) {
    if (single == null && cumulative != null && fiscalStart === previous.fiscalStart) {
      single = cumulative - previous.cumulative;
    } else if (cumulative == null && single != null) {
      cumulative = previous.cumulative + single;
      fiscalStart = previous.fiscalStart;
    }
  }
  return { single, cumulative, fiscalStart, end: seed.reportDate };
}

function isFiscalSpan(item: SecUnit, quarters: number) {
  return Math.abs(durationDays(item) - 91 * quarters) <= 34;
}

function buildBalance(companyFacts: SecCompanyFacts, seed: PeriodSeed, balances: Map<string, SecUnit[]>) {
  const value = (concepts: readonly string[]) => instantValue(companyFacts, concepts, seed, balances);
  const cash = value(["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"]);
  const debtPart = (concept: string, label: string): DebtPart => {
    const amount = value([concept]);
    if (amount != null && amount >= 0) return { label, value: amount, status: "reported" };
    // Raw entries only explain missing coverage. Never use them to bypass
    // factsFor's validation or fill a gap from a different filing.
    const entries = companyFacts.facts?.["us-gaap"]?.[concept]?.units?.USD;
    if (!Array.isArray(entries)) return { label, value: null, status: "unavailable" };
    const rejected = entries.some(entry => entry && !entry.start && entry.end === seed.reportDate
      && entry.accn === seed.accn && entry.val != null);
    return { label, value: null, status: rejected ? "invalid" : "unreported" };
  };
  const debtCoverage = summarizeDebt([
    debtPart("ShortTermBorrowings", "短期借款"),
    debtPart("LongTermDebtCurrent", "长期债务流动部分"),
    debtPart("LongTermDebtNoncurrent", "长期债务非流动部分"),
    debtPart("FinanceLeaseLiability", "融资租赁负债"),
  ]);
  const debt = debtCoverage.total;
  const assets = value(["Assets"]);
  const liabilities = value(["Liabilities"]);
  const currentAssets = value(["AssetsCurrent"]);
  const currentLiabilities = value(["LiabilitiesCurrent"]);
  const inventory = value(["InventoryNet"]);
  const balance: FinancialBalanceMetrics = {
    accountsReceivable: value(["AccountsReceivableNetCurrent"]),
    inventory,
    contractLiabilities: value(["ContractWithCustomerLiabilityCurrent", "DeferredRevenueCurrent"]),
    goodwill: value(["Goodwill"]),
    fixedAssets: value(["PropertyPlantAndEquipmentNet"]),
    constructionInProgress: null,
    cash,
    interestBearingDebt: debt,
    netDebt: debt == null || cash == null ? null : debt - cash,
    totalAssets: assets,
    totalLiabilities: liabilities,
    parentEquity: value(["StockholdersEquity"]),
    currentRatio: ratio(currentAssets, currentLiabilities),
    quickRatio: currentAssets == null || inventory == null ? null : ratio(currentAssets - inventory, currentLiabilities),
    debtAssetRatio: percent(liabilities, assets),
    receivableDays: null,
    inventoryDays: null,
    interestCoverage: null,
  };
  return { balance, debtCoverage };
}

function instantValue(companyFacts: SecCompanyFacts, concepts: readonly string[], seed: PeriodSeed, balances: Map<string, SecUnit[]>): number | null {
  // Reuse the normalized concept inside this company response only. A later
  // filing may restate a comparative balance under a different accession.
  const key = concepts.join("|");
  let entries = balances.get(key);
  if (!entries) {
    entries = factsFor(companyFacts, concepts, "USD");
    balances.set(key, entries);
  }
  return finiteOrNull(entries.find((item) => !item.start && item.end === seed.reportDate && item.accn === seed.accn)?.val);
}

function validFactDate(day: string) {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day))
    && new Date(day).toISOString().slice(0, 10) === day;
}

function factsFor(companyFacts: SecCompanyFacts, concepts: readonly string[], unit: string): SecUnit[] {
  const merged = new Map<string, SecUnit>();
  const today = exchangeClock("US").date;
  for (const facts of [companyFacts.facts?.["us-gaap"], companyFacts.facts?.dei]) {
    if (!facts) continue;
    for (const concept of concepts) {
      const entries = facts[concept]?.units?.[unit];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!Number.isFinite(entry?.val) || !entry.end || !validFactDate(entry.end) || entry.end > today
          || (entry.accn != null && typeof entry.accn !== "string") || (entry.fp != null && typeof entry.fp !== "string")
          || (entry.start != null && (!validFactDate(entry.start) || entry.start > entry.end))
          || (entry.filed != null && (!validFactDate(entry.filed) || entry.filed < entry.end || entry.filed > today))) continue;
        const key = [entry.accn, entry.start, entry.end, entry.fy, entry.fp, entry.form].map((value) => String(value ?? "")).join("|");
        // Concept order expresses preference; later fallback concepts only fill periods
        // that the preferred standard concept does not cover.
        if (!merged.has(key)) merged.set(key, entry);
      }
    }
  }
  return [...merged.values()].sort((left, right) => (
    String(left.end ?? "").localeCompare(String(right.end ?? ""))
    || String(left.filed ?? "").localeCompare(String(right.filed ?? ""))
    || String(left.start ?? "").localeCompare(String(right.start ?? ""))
  ));
}

function latestFact(companyFacts: SecCompanyFacts, concepts: readonly string[], unit: string) {
  const latest = factsFor(companyFacts, concepts, unit).at(-1);
  return latest?.val != null && latest.val > 0 ? { value: latest.val, filed: latest.filed ?? "" } : null;
}

function deriveMetrics(raw: Record<string, number | null>): FinancialMetrics {
  const revenue = raw.revenue ?? null;
  const operatingCost = raw.operatingCost ?? null;
  const parentNetProfit = raw.parentNetProfit ?? null;
  const grossProfit = revenue == null || operatingCost == null ? null : revenue - operatingCost;
  const operatingCashFlow = raw.operatingCashFlow ?? null;
  const capex = raw.capex ?? null;
  return {
    revenue, totalRevenue: null, operatingRevenue: null, operatingCost, grossProfit, operatingProfit: raw.operatingProfit ?? null, parentNetProfit,
    deductNetProfit: null, nonRecurringProfit: null, operatingCashFlow,
    investingCashFlow: raw.investingCashFlow ?? null, financingCashFlow: raw.financingCashFlow ?? null, capex,
    freeCashFlow: operatingCashFlow == null || capex == null ? null : operatingCashFlow - Math.abs(capex),
    researchExpense: raw.researchExpense ?? null, grossMargin: percent(grossProfit, revenue), netMargin: percent(parentNetProfit, revenue),
    deductMargin: null, cashCoverage: parentNetProfit != null && parentNetProfit > 0 ? ratio(operatingCashFlow, parentNetProfit) : null, researchExpenseRatio: percent(raw.researchExpense ?? null, revenue), roe: null, roic: null,
  };
}

function emptyMetrics(): FinancialMetrics { return deriveMetrics({}); }
function emptyBalance(): FinancialBalanceMetrics { return { accountsReceivable: null, inventory: null, contractLiabilities: null, goodwill: null, fixedAssets: null, constructionInProgress: null, cash: null, interestBearingDebt: null, netDebt: null, totalAssets: null, totalLiabilities: null, parentEquity: null, currentRatio: null, quickRatio: null, debtAssetRatio: null, receivableDays: null, inventoryDays: null, interestCoverage: null }; }
function sumMetrics(items: FinancialMetrics[], annual?: FinancialMetrics): FinancialMetrics {
  const result: Record<string, number | null> = {};
  for (const key of Object.keys(flowConcepts) as Array<keyof typeof flowConcepts>) {
    const values = items.map((item) => item[key]);
    // At fiscal year-end the filed year total takes precedence over the sum
    // of individually rounded quarters, only for fields available in all four.
    result[key] = values.some((value) => value == null) ? null
      : annual?.[key] ?? values.reduce<number>((sum, value) => sum + value!, 0);
  }
  return deriveMetrics(result);
}
function compareMetrics(current: FinancialMetrics, prior?: FinancialMetrics): FinancialMetrics {
  const result = emptyMetrics();
  const rates = ["grossMargin", "netMargin", "deductMargin", "cashCoverage", "researchExpenseRatio", "roe", "roic"];
  (Object.keys(result) as Array<keyof FinancialMetrics>).forEach((key) => {
    const a = current[key];
    const b = prior?.[key] ?? null;
    result[key] = rates.includes(key) ? difference(a, b) : growth(a, b);
  });
  return result;
}
function compareBalance(current: FinancialBalanceMetrics, prior?: FinancialBalanceMetrics): FinancialBalanceMetrics { const result = emptyBalance(); (Object.keys(result) as Array<keyof FinancialBalanceMetrics>).forEach((key) => { const a = current[key]; const b = prior?.[key] ?? null; result[key] = ["currentRatio", "quickRatio", "debtAssetRatio", "receivableDays", "inventoryDays", "interestCoverage"].includes(key) ? difference(a, b) : growth(a, b); }); return result; }
function buildReports(periods: FinancialAnalysisPeriod[]): FinancialReport[] { return periods.slice(0, 12).map((period) => ({ reportDate: period.reportDate, noticeDate: period.noticeDate, periodLabel: period.periodLabel, reportType: period.reportType, revenue: period.single.revenue, revenueYoY: period.singleYoY.revenue, netProfit: period.single.parentNetProfit, netProfitYoY: period.singleYoY.parentNetProfit, basicEps: null, bookValuePerShare: null, operatingCashFlowPerShare: null, roe: period.ttm.roe, roa: null, grossMargin: period.single.grossMargin, netMargin: period.single.netMargin, debtAssetRatio: period.balance.debtAssetRatio })); }
function durationDays(item: SecUnit): number { const start = Date.parse(String(item.start ?? "")); const end = Date.parse(String(item.end ?? "")); return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, (end - start) / 86_400_000) : Number.MAX_SAFE_INTEGER; }
function ordinal(seed: PeriodSeed): number { return seed.fiscalYear * 4 + seed.quarter; }
function finiteOrNull(value: unknown): number | null { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null; }
function ratio(a: number | null, b: number | null): number | null { return a == null || b == null || b === 0 ? null : a / b; }
function percent(a: number | null, b: number | null): number | null { const value = ratio(a, b); return value == null ? null : value * 100; }
function growth(a: number | null, b: number | null): number | null { return a == null || b == null || b === 0 ? null : ((a - b) / Math.abs(b)) * 100; }
function difference(a: number | null, b: number | null): number | null { return a == null || b == null ? null : a - b; }
function multiple(a: number | null, b: number | null): number | null { return a == null || b == null || b <= 0 ? null : a / b; }

async function fetchSecTickers(signal?: AbortSignal): Promise<Map<string, SecTicker>> {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  if (tickerCache && startedAt >= tickerCache.startedAt && startedAt - tickerCache.startedAt < cacheLifetimeMs) return tickerCache.value;
  const order = ++directoryOrder;
  const directory = await fetchSecJson<Record<string, SecTicker>>(tickerEndpoint, signal);
  signal?.throwIfAborted();
  // A slower directory request must not restore an obsolete ticker → CIK
  // mapping, including when both requests started in the same millisecond.
  if (tickerCache && tickerCache.order > order) return tickerCache.value;
  const value = new Map<string, SecTicker>();
  const ambiguous = new Set<string>();
  for (const item of Object.values(directory ?? {})) {
    const symbol = typeof item?.ticker === "string" ? item.ticker.trim().toUpperCase() : "";
    const cik = secCik(item?.cik_str);
    if (!symbol || !cik || ambiguous.has(symbol)) continue;
    if (value.has(symbol) && secCik(value.get(symbol)?.cik_str) !== cik) {
      value.delete(symbol);
      ambiguous.add(symbol);
    } else value.set(symbol, item);
  }
  if (!value.size) throw new Error("SEC 公司代码目录暂不可用");
  tickerCache = { value, startedAt, order };
  return value;
}

async function fetchSecJson<T>(endpoint: string, signal?: AbortSignal): Promise<T> {
  const deadline = createRequestDeadline(signal, 18_000);
  try {
    return await deadline.run(async () => {
      const response = await fetch(endpoint, { headers: { Accept: "application/json", "User-Agent": secUserAgent }, signal: deadline.signal });
      if (!providerOk(response)) throw new Error(`SEC 数据服务请求失败：HTTP ${response.status}`);
      const body = await readProviderText(response, maxResponseBytes, deadline.signal);
      try { return JSON.parse(body) as T; } catch { throw new Error("SEC 数据服务返回了异常内容"); }
    });
  } finally {
    deadline.dispose();
  }
}
