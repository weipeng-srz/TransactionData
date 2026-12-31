import { equitySessionClose, equitySessionLabel, previousEquitySessions } from "../../lib/equitySessions.ts";
import { dailyReviewSession } from "../../lib/holdingDailyLevels.ts";
import { portfolioIdentity, type StockHoldings } from "../../lib/holdings.ts";
import { valuationPrice } from "../../lib/portfolioPresentation.ts";
import { hasQuotePrice, provisionalProfitReason, staleTradingQuote, wasQuoteObserved } from "../../lib/quoteEvidence.ts";
import { marketOf, stockStorageKey, type StockMarket } from "../../lib/security.ts";
import { disputedUSClose } from "../../lib/usCloseEvidence.ts";
import type { PortfolioQuote } from "./types.ts";
import { independentRiskHistory } from "./independentRiskHistory.ts";
import { verifiedRiskCloses, type RiskProof } from "./verifiedRiskCloses.ts";

export type RiskWindow = 20 | 60 | 120;
export type RiskQuote = Pick<PortfolioQuote, "code" | "date" | "time" | "previousClose" | "source" | "price" |
  "open" | "high" | "low" | "volume" |
  "fetchedAt" | "crossCheck" | "quoteKind" | "priceReview" | "profitPending" | "realtimeFetch" |
  "quoteRefreshFailed" | "verifiedCloseDate" | "retainedClose" | "dailyFetch" | "dailyHistory" | "dailyHistoryRetained">
  & Partial<Pick<PortfolioQuote, "status">>;
type Session = ReturnType<typeof dailyReviewSession>;
type Position = { code: string; name: string; key: string };
type RiskInput = Position & { value: number; deviations: number[]; retained: boolean; proof?: RiskProof };

function sampleDates(session: Session, market: StockMarket, days: RiskWindow) {
  if (!session) return [];
  const { date, closeTime, localDate, localTime } = session;
  const todayClosed = date !== localDate || localTime >= closeTime;
  const prior = previousEquitySessions(market, date, todayClosed ? days : days + 1).reverse();
  if (todayClosed) prior.push(date);
  return prior.length === days + 1 ? prior : [];
}

// Use the reviewed mark for capital weights. A price can be suitable for
// valuation while history or the basis for calculating returns is unresolved.
function markIssue(quote: RiskQuote | undefined, code: string, market: StockMarket, session: Session, now: Date) {
  if (!session) return "交易日历待核验";
  if (quote?.crossCheck?.status === "conflict") return "多源行情冲突";
  if (quote?.priceReview?.valuationBlocked) return quote.priceReview.issue || "持仓估值待核验";
  if (!hasQuotePrice(quote)) return "缺少有效报价";
  if (quote.realtimeFetch === "error" || quote.quoteRefreshFailed) return "报价刷新失败";
  if (quote.quoteKind === "daily-bar" || quote.quoteKind === "daily-close") return "日 K 回退价，缺少独立报价";
  if (quote.code !== code || quote.date !== session.date) return "报价证券或交易日不符";
  if (!wasQuoteObserved(quote, market) || staleTradingQuote(quote, market, now)) return "报价时点待核验";
  // A time can be recent and still be outside the session used for weights.
  // CN fixed-price quotes may carry a later time after the regular close.
  const phase = equitySessionLabel(market, quote.date, quote.time);
  if (market === "US" && phase !== "常规盘") return "报价时点不在美股常规时段";
  if (market === "CN" && phase !== "连续竞价" && phase !== "收盘集合竞价"
    && !/^09:25(?::00)?$/.test(quote.time) && !(phase === "盘后" && quote.verifiedCloseDate === quote.date)) {
    return "报价时点不在沪深成交时段";
  }
}

function riskSeries(
  quote: RiskQuote, market: StockMarket, session: NonNullable<Session>, dates: string[], latest: RiskQuote["dailyHistory"],
  independent?: ReadonlyMap<string, number>,
) {
  if (!dates.length) return "交易日历覆盖不足";
  const issue = quote.priceReview?.issue || provisionalProfitReason(quote);
  if (issue) return issue;
  const history = quote.dailyHistory;
  if (quote.dailyFetch !== "ready" || !history?.covered || history.priceBasis !== "不复权") return "原始日 K 待核验";
  if (history.code !== quote.code || history.market !== market) return "日 K 证券或市场不符";
  if (history.adjustmentGap || history.adjustmentUnavailable) return "复权数据不完整";
  const end = dates[dates.length - 1];
  if (end === session.date && quote.verifiedCloseDate !== end) return end + " 收盘待核验";
  const observed = new Date(history.observedAt?.replace(" ", "T") + "Z");
  if (history.dataAt < end || history.dataAt > session.date || !Number.isFinite(observed.getTime())
    || observed.toISOString().slice(0, 19).replace("T", " ") !== history.observedAt
    || history.observedAt < end + " " + equitySessionClose(market, end)
    || history.observedAt > session.localDate + " " + session.localTime) return "日 K 日期或采集时点待核验";
  // Count observed bars only. A short source history cannot prove a listing date.
  if (!history.bars.has(dates[0])) {
    const available = dates.filter(date => history.bars.has(date));
    return `日 K 历史不足，窗口内有 ${available.length}/${dates.length} 根，${dates[0]} 缺有效收盘`;
  }

  // A retained mark still prices today's position. New evidence can veto a
  // historical return, but must never supply prices to patch the retained path.
  const refresh = quote.retainedClose && latest && latest !== history && latest.code === quote.code
    && latest.market === market && latest.priceBasis === "不复权" && latest.observedAt >= history.observedAt
    && latest.observedAt <= session.localDate + " " + session.localTime ? latest : undefined;
  const notices = refresh && market === "US" ? { ...refresh, bars: history.bars } : undefined;
  const prices: number[] = [];
  for (const date of dates) {
    const bar = history.bars.get(date);
    if (!bar || bar.date !== date || !Number.isFinite(bar.close) || bar.close <= 0
      || !Number.isFinite(bar.volume) || (bar.volume ?? 0) <= 0) return date + " 缺有效收盘或成交量";
    const revised = refresh?.bars.get(date);
    if ((market === "US" && (disputedUSClose(history, date) || (notices && disputedUSClose(notices, date))))
      || (revised && revised.close > 0 && revised.close !== bar.close)) return date + " 收盘价冲突";
    if (refresh?.unverifiedDates?.includes(date) || (revised?.factor && revised.factor !== bar.factor)) {
      return date + " 权益或复权因子变更待核验";
    }
    if ((history.unverifiedDates?.includes(date) && !independent?.has(date)) || !bar.factor || !Number.isFinite(bar.factor) || bar.factor < 0) {
      return date + " 权益或复权因子待核验";
    }
    prices.push((independent?.get(date) ?? bar.close) / bar.factor);
  }
  const returns = prices.slice(1).map((price, index) => price / prices[index] - 1);
  if (returns.some(r => !Number.isFinite(r) || r <= -1)) return "复权收益异常";
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const deviations = returns.map(r => r - mean);
  return Number.isFinite(dot(deviations, deviations)) ? deviations : "复权收益异常";
}

function dot(a: number[], b: number[]) {
  return a.reduce((sum, x, i) => sum + x * b[i], 0);
}

// Centered vectors share exactly the same sessions. The covariance divisor
// cancels in both ratios. Use the portfolio vector so 200 names need no NxN UI.
function decompose(inputs: RiskInput[], total: number, days: RiskWindow) {
  const basket = Array<number>(days).fill(0);
  for (const { deviations, value } of inputs) {
    deviations.forEach((r, i) => { basket[i] += r * (value / total); });
  }
  const squares = dot(basket, basket);
  const defined = Number.isFinite(squares) && squares > days * Number.EPSILON ** 2;
  const rows = inputs.map(({ value, deviations, ...position }) => {
    const weight = value / total;
    const varianceShare = defined ? weight * dot(deviations, basket) / squares : null;
    return { ...position, weight, varianceShare, deviations };
  });
  return {
    rows: rows.sort((a, b) => (b.varianceShare ?? b.weight) - (a.varianceShare ?? a.weight)),
    dailyVolatility: defined ? Math.sqrt(squares / (days - 1)) : null,
  };
}

export function riskCorrelation(left: number[], right: number[]): number | null {
  if (left.length !== right.length || left.length < 2) return null;
  const x = dot(left, left), y = dot(right, right);
  if (Math.min(x, y) <= left.length * Number.EPSILON ** 2) return null;
  const value = dot(left, right) / Math.sqrt(x * y);
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : null;
}

/** Use the full reviewPortfolioPrices view for weights, raw feeds only to check for new contradictions. */
export function buildPortfolioRisk(
  holdings: StockHoldings, quotes: Record<string, RiskQuote>, feedQuotes: Record<string, RiskQuote>,
  days: RiskWindow, now = new Date(),
) {
  return reviewedGroups(holdings, quotes, feedQuotes, days, now).map(({ inputs, included, ...group }) => {
    const { rows, dailyVolatility } = decompose(inputs, included, days);
    return { ...group, rows, sampleDailyVolatility: dailyVolatility,
      dailyVolatility: group.scope === "full" ? dailyVolatility : null };
  });
}

// The always-visible warning needs identical eligibility checks, but no
// basket, contribution ranking or per-position return vectors in React state.
export function buildRiskCoverage(
  holdings: StockHoldings, quotes: Record<string, RiskQuote>, feedQuotes: Record<string, RiskQuote>, now = new Date(),
) {
  return reviewedGroups(holdings, quotes, feedQuotes, 60, now).map(
    ({ market, total, priced, unpriced, excluded, coverage, inputs, exposure }) =>
      ({ market, total, priced, unpriced, excluded, coverage, exposure, count: inputs.length,
        valuationOnly: excluded.filter(row => row.valuationOnly).length,
        independent: inputs.filter(input => input.proof?.kind === "regular-close").map(input => input.code) }),
  );
}

function reviewedGroups(holdings: StockHoldings, quotes: Record<string, RiskQuote>,
  feedQuotes: Record<string, RiskQuote>, days: RiskWindow, now: Date) {
  return (["CN", "US"] as const).flatMap(market => {
    const group = Object.entries(holdings).filter(([, holding]) => marketOf(holding) === market);
    if (!group.length) return [];
    const session = dailyReviewSession(market, now);
    const dates = sampleDates(session, market, days);
    const excluded: (Position & { reason: string; value: number | null; valuationOnly?: true; quotedAt?: string })[] = [];
    const inputs: RiskInput[] = [];
    let priced = 0, known = 0, included = 0;
    for (const [key, holding] of group) {
      const { code, shares } = holding;
      const position = { key, code, name: holding.name || code };
      const view = quotes[key];
      const checked = market === "US" && view ? verifiedRiskCloses(holding, view, now) : undefined;
      const quote = checked?.quote ?? view;
      const validHolding = portfolioIdentity(holding) && stockStorageKey(holding) === key && Number.isSafeInteger(shares) && shares > 0;
      const issue = validHolding ? markIssue(quote, code, market, session, now) : "持仓身份或股数待核验";
      const value = shares * (quote?.price ?? 0);
      if (issue || !session || !Number.isFinite(value) || value <= 0) {
        // Only the workbench supplies the reviewed account status. Never infer
        // account valuation from the independent risk close or a raw mark.
        const valued = validHolding && view?.code === code && view.status === "ready"
          && valuationPrice({ status: view.status, price: view.price, priceReview: view.priceReview }) !== null
          && Number.isFinite(shares * (view.price ?? 0));
        excluded.push({ ...position, reason: issue || "市值待核验", value: null,
          ...(valued ? { valuationOnly: true, quotedAt: [view.date, view.time].filter(Boolean).join(" ") } : {}) });
        continue;
      }
      known += value;
      priced++;
      const history = market === "US" ? independentRiskHistory(view, dates, now) : undefined;
      if (typeof history === "string") {
        excluded.push({ ...position, reason: history, value });
        continue;
      }
      const deviations = riskSeries(quote, market, session, dates, feedQuotes[key]?.dailyHistory, history?.closes);
      if (typeof deviations === "string") {
        excluded.push({ ...position, reason: deviations, value });
        continue;
      }
      included += value;
      inputs.push({ ...position, value, deviations, retained: Boolean(quote.retainedClose),
        ...(history ? { proof: history.proof } : checked && checked.proof.date >= dates[0] ? { proof: checked.proof } : {}) });
    }
    // Rank known gaps by exposure, never count an unpriced holding as zero.
    // Unknown market values remain null, including on a fully priced subset.
    const gaps = excluded.sort((a, b) => (b.value ?? -1) - (a.value ?? -1))
      .map(({ value, ...item }) => ({ ...item, excludedValue: value, pricedWeight: value === null ? null : value / known }));
    const scope = !gaps.length ? "full" : inputs.length ? "partial" : "none";
    const unpriced = group.length - priced;
    const valuationOnly = gaps.filter(row => row.valuationOnly).length;
    const unknown = unpriced - valuationOnly;
    const largest = gaps[0];
    const warning = scope === "full" ? null : [
      scope === "none" ? "暂无可比样本" : "仅分析已纳入持仓，样本波动率和贡献不能代表全仓",
      largest?.pricedWeight != null && `有报价但未纳入的持仓中，${largest.code} 市值最大，占有效报价市值 ${(100 * largest.pricedWeight).toFixed(2)}%`,
      valuationOnly > 0 && `${valuationOnly} 只可估值，风险权重待核验，未计入覆盖率分母`,
      unknown > 0 && `${unknown} 只市值未知，未计入覆盖率分母`,
    ].filter(Boolean).join(" · ");
    return [{
      market, currency: market === "US" ? "USD" as const : "CNY" as const,
      scope, warning, total: group.length, priced, unpriced, excluded: gaps,
      coverage: known > 0 ? included / known : null,
      exposure: {
        basis: "纳入市值 / 风险有效报价市值，未报价部分金额未知",
        denominator: known || null, includedValue: included,
        knownExcludedValue: gaps.reduce((sum, row) => sum + (row.excludedValue ?? 0), 0),
        excludedValue: unpriced ? null : known - included,
        fullCoverage: !unpriced && known > 0 ? included / known : null,
      },
      quoteDate: session?.date, first: dates[0], last: dates.at(-1), days: inputs.length ? days : 0,
      inputs, included,
    }];
  });
}
