import { calculateHoldingMetrics, type StockHoldings } from "./holdings.ts";
import { compactNumber } from "./market.ts";
import { currencyOf, stockStorageKey, type StockCurrency } from "./security.ts";
import type { StockScoreReport } from "./stockScore.ts";
import type { WatchlistStock } from "./watchlist.ts";

export type PortfolioSortKey = "custom" | "signal" | "capital" | "change" | "profit";

export type PortfolioPresentationQuote = {
  priceReview?: import("./corporateActions.ts").PriceReview;
  realtimeFetch?: "loading" | "ready" | "error";
  quoteRefreshFailed?: boolean;
  retainedClose?: { at: string; reason: string };
  quoteKind?: "daily-close" | "daily-bar" | "delayed";
  status: "idle" | "loading" | "ready" | "error";
  price: number | null;
  previousClose?: number | null;
  change?: number | null;
  changePct: number | null;
  high?: number | null;
  low?: number | null;
  date: string;
  time: string;
  source?: string;
  error?: string;
  score: StockScoreReport | null;
  intent: {
    activeNetAmount: number;
    activeNetRatio: number;
  } | null;
};

export type CurrencyExposure = {
  currency: StockCurrency;
  positioned: number;
  priced: number;
  marketValue: number;
  topStockName: string;
  topWeightPct: number | null;
};

export type PortfolioPerformanceLead = {
  stockName: string;
  valuePct: number;
  retained: boolean;
  quoteDate: string;
  quoteTime: string;
  currency: StockCurrency;
};

export type PortfolioQuoteVerification = {
  status: "verified" | "partial" | "warning" | "unavailable";
  passedChecks: number;
  totalChecks: number;
  issues: string[];
};

export type PortfolioHoldingPerformanceLead = PortfolioPerformanceLead & {
  shares: number;
  cost: number;
  price: number;
  marketValue: number;
  profit: number;
  dayChangePct: number | null;
  quoteSource: string;
  holdingUpdatedAt: string;
  verification: PortfolioQuoteVerification;
};

export type PortfolioValidationSummary = {
  verified: number;
  partial: number;
  warning: number;
  unavailable: number;
  reviewStocks: string[];
};

export type PortfolioInsightSummary = {
  tracked: number;
  ready: number;
  priced: number;
  retained: number;
  failed: number;
  completionPct: number;
  latestUpdate: string;
  positioned: number;
  exposures: CurrencyExposure[];
  validation: PortfolioValidationSummary;
  highestConcentration: (CurrencyExposure & { topWeightPct: number }) | null;
  strongestMove: PortfolioPerformanceLead | null;
  bestHolding: PortfolioHoldingPerformanceLead | null;
  weakestHolding: PortfolioHoldingPerformanceLead | null;
  nextAction: string;
};

export function sortPortfolioWatchlist(
  watchlist: WatchlistStock[],
  holdings: StockHoldings,
  quotes: Record<string, PortfolioPresentationQuote | undefined>,
  sortBy: PortfolioSortKey,
): WatchlistStock[] {
  if (sortBy === "custom") return watchlist;
  return [...watchlist].sort((left, right) => {
    const leftKey = stockStorageKey(left);
    const rightKey = stockStorageKey(right);
    if (sortBy === "signal") {
      return descendingNullable(signalPriority(quotes[leftKey]?.score), signalPriority(quotes[rightKey]?.score));
    }
    if (sortBy === "capital") {
      // A ratio is comparable across currencies; nominal CNY and USD amounts are not.
      return descendingNullable(quotes[leftKey]?.intent?.activeNetRatio, quotes[rightKey]?.intent?.activeNetRatio);
    }
    if (sortBy === "change") {
      return descendingNullable(quotes[leftKey]?.changePct, quotes[rightKey]?.changePct);
    }
    const leftHolding = holdings[leftKey];
    const rightHolding = holdings[rightKey];
    const leftProfitPct = leftHolding
      ? calculateHoldingMetrics(leftHolding.shares, leftHolding.cost, quotes[leftKey]?.price)?.profitPct
      : null;
    const rightProfitPct = rightHolding
      ? calculateHoldingMetrics(rightHolding.shares, rightHolding.cost, quotes[rightKey]?.price)?.profitPct
      : null;
    // Return percentage keeps cross-currency sorting meaningful without an implicit FX rate.
    return descendingNullable(leftProfitPct, rightProfitPct);
  });
}

type ReviewQuote = Pick<PortfolioPresentationQuote, "status" | "price" | "priceReview" | "realtimeFetch" | "quoteRefreshFailed">;

// A failed refresh can retain a valid price. A successful response can be blocked by review.
export function quoteRequestState(quote?: ReviewQuote) {
  return quote?.realtimeFetch ?? (quote?.quoteRefreshFailed ? "error" : quote?.status);
}

export function valuationPrice(quote?: ReviewQuote) {
  const price = finiteOrNull(quote?.price);
  return quote?.status === "ready" && price != null && price > 0 && !quote.priceReview?.valuationBlocked ? price : null;
}

export function buildPortfolioInsights(
  watchlist: WatchlistStock[],
  holdings: StockHoldings,
  quotes: Record<string, PortfolioPresentationQuote | undefined>,
  rawQuotes = quotes,
): PortfolioInsightSummary {
  const requests = watchlist.map((stock) => quoteRequestState(rawQuotes[stockStorageKey(stock)]));
  const rows = watchlist.map((stock) => quotes[stockStorageKey(stock)]);
  const ready = requests.filter((state) => state === "ready").length;
  const failed = requests.filter((state) => state === "error").length;
  const priced = rows.filter((quote) => valuationPrice(quote) != null).length;
  const latestUpdate = watchlist
    .map((stock) => quotes[stockStorageKey(stock)])
    .filter((quote): quote is PortfolioPresentationQuote => Boolean(quote?.date))
    .map((quote) => `${quote.date}${quote.time ? ` ${quote.time}` : ""}`)
    .sort()
    .at(-1) ?? "";
  // A retained close can pass the arithmetic checks on its own. Its raw
  // request still failed or is pending, so never count it as a new check.
  const retained = new Set<string>();
  const quoteVerifications = new Map(watchlist.map((stock, index) => {
    const key = stockStorageKey(stock);
    const quote = quotes[key];
    let verification = verifyPortfolioQuote(quote);
    if (valuationPrice(quote) != null && (requests[index] !== "ready" || rawQuotes[key]?.quoteRefreshFailed || quote?.retainedClose)) {
      retained.add(key);
      verification = { status: "unavailable", passedChecks: 0, totalChecks: 3, issues: ["沿用旧报价，等待重新核验"] };
    } else if (quote?.quoteKind === "daily-close" || quote?.quoteKind === "daily-bar") {
      verification = { status: "unavailable", passedChecks: 0, totalChecks: 3, issues: ["日 K 回退待独立报价核验"] };
    }
    return [key, verification] as const;
  }));
  const validation: PortfolioValidationSummary = {
    verified: 0,
    partial: 0,
    warning: 0,
    unavailable: 0,
    reviewStocks: [],
  };
  watchlist.forEach((stock) => {
    const result = quoteVerifications.get(stockStorageKey(stock))!;
    validation[result.status] += 1;
    if (result.status !== "verified") validation.reviewStocks.push(stock.name);
  });
  const currencyPositions: Record<StockCurrency, PortfolioHoldingPerformanceLead[]> = {
    CNY: [],
    USD: [],
  };
  const positionedByCurrency: Record<StockCurrency, number> = { CNY: 0, USD: 0 };

  for (const stock of watchlist) {
    const key = stockStorageKey(stock);
    const holding = holdings[key];
    if (!holding) continue;
    const currency = currencyOf(stock);
    positionedByCurrency[currency] += 1;
    const quote = quotes[key];
    const metrics = calculateHoldingMetrics(holding.shares, holding.cost, valuationPrice(quote));
    if (!metrics) continue;
    currencyPositions[currency].push({
      stockName: stock.name,
      retained: retained.has(key),
      currency,
      shares: holding.shares,
      cost: holding.cost,
      price: quote!.price!,
      marketValue: metrics.marketValue,
      profit: metrics.profit,
      valuePct: metrics.profitPct,
      dayChangePct: finiteOrNull(quote?.changePct),
      quoteDate: quote?.date ?? "",
      quoteTime: quote?.time ?? "",
      quoteSource: quote?.source ?? "",
      holdingUpdatedAt: holding.updatedAt,
      verification: quoteVerifications.get(key)!,
    });
  }

  const exposures = (["CNY", "USD"] as StockCurrency[])
    .filter((currency) => positionedByCurrency[currency] > 0)
    .map((currency): CurrencyExposure => {
      const positions = currencyPositions[currency];
      const marketValue = positions.reduce((sum, position) => sum + position.marketValue, 0);
      const top = [...positions].sort((left, right) => right.marketValue - left.marketValue)[0];
      return {
        currency,
        positioned: positionedByCurrency[currency],
        priced: positions.length,
        marketValue,
        topStockName: top?.stockName ?? "",
        topWeightPct: top && positions.length === positionedByCurrency[currency] && marketValue > 0 ? (top.marketValue / marketValue) * 100 : null,
      };
    });
  const highestConcentration = exposures
    .filter((exposure): exposure is CurrencyExposure & { topWeightPct: number } => exposure.topWeightPct != null)
    .sort((left, right) => right.topWeightPct - left.topWeightPct)[0] ?? null;
  const movers = watchlist.flatMap((stock) => {
    const key = stockStorageKey(stock);
    const quote = quotes[key];
    const changePct = valuationPrice(quote) == null ? null : quote?.changePct;
    return quote && changePct != null && Number.isFinite(changePct) ? [{
      stockName: stock.name, valuePct: changePct, retained: retained.has(key),
      quoteDate: quote.date, quoteTime: quote.time, currency: currencyOf(stock),
    }] : [];
  });
  const strongestMove = [...movers].sort((left, right) => Math.abs(right.valuePct) - Math.abs(left.valuePct))[0] ?? null;
  const holdingPerformance = Object.values(currencyPositions).flat();
  const bestHolding = [...holdingPerformance].sort((left, right) => right.valuePct - left.valuePct)[0] ?? null;
  const weakestHolding = [...holdingPerformance].sort((left, right) => left.valuePct - right.valuePct)[0] ?? null;
  const positioned = positionedByCurrency.CNY + positionedByCurrency.USD;

  let nextAction = "复核自选依据与风险边界，暂不依据单一指标交易。";
  if (!watchlist.length) nextAction = "先添加关注股票，再核验行情来源与更新时间。";
  else if (failed) nextAction = `优先重试 ${failed} 只失败行情，避免在数据缺口下判断。`;
  else if (ready < watchlist.length) nextAction = `等待或刷新其余 ${watchlist.length - ready} 只行情，再比较信号。`;
  else if (priced < watchlist.length) {
    const blocked = rows.findIndex((quote) => valuationPrice(quote) == null);
    nextAction = `${watchlist.length - priced} 只暂不可估值。先核对${watchlist[blocked].name}，${rows[blocked]?.priceReview?.issue || "有效报价待核验"}。`;
  }
  else if (validation.warning || validation.partial || validation.unavailable) {
    const reviewNames = validation.reviewStocks.slice(0, 2).join("、");
    nextAction = `先复核 ${reviewNames} 的行情时点、来源与涨跌复算，再使用收益结论。`;
  }
  else if (highestConcentration && highestConcentration.topWeightPct >= 60) {
    nextAction = `核验 ${highestConcentration.topStockName} 在${currencyName(highestConcentration.currency)}子组合中的集中风险。`;
  } else if (strongestMove && Math.abs(strongestMove.valuePct) >= 3) {
    nextAction = `核验 ${strongestMove.stockName} 波动原因、消息来源与价格时效。`;
  }

  return {
    tracked: watchlist.length,
    ready,
    priced,
    retained: retained.size,
    failed,
    completionPct: watchlist.length ? Math.round((ready / watchlist.length) * 100) : 0,
    latestUpdate,
    positioned,
    exposures,
    validation,
    highestConcentration,
    strongestMove,
    bestHolding,
    weakestHolding,
    nextAction,
  };
}

function verifyPortfolioQuote(quote: PortfolioPresentationQuote | undefined): PortfolioQuoteVerification {
  if (!quote || quoteRequestState(quote) !== "ready" || valuationPrice(quote) == null) {
    return {
      status: "unavailable",
      passedChecks: 0,
      totalChecks: 3,
      issues: [quote?.priceReview?.issue || (quoteRequestState(quote) === "error" ? "行情请求失败" : "有效价格尚未就绪")],
    };
  }

  const issues: string[] = [];
  let passedChecks = 0;
  let hasContradiction = false;
  const price = finiteOrNull(quote.price);
  const previousClose = finiteOrNull(quote.previousClose);
  const change = finiteOrNull(quote.change);
  const changePct = finiteOrNull(quote.changePct);
  const high = finiteOrNull(quote.high);
  const low = finiteOrNull(quote.low);

  if (price != null && price > 0 && /^\d{4}-\d{2}-\d{2}$/.test(quote.date) && quote.source?.trim()) {
    passedChecks += 1;
  } else {
    issues.push("缺少有效价格、行情时点或来源");
  }

  if (price != null && previousClose != null && previousClose > 0 && change != null && changePct != null) {
    const event = quote.priceReview?.action;
    const expectedChange = event ? price * event.ratio + event.cash - previousClose : price - previousClose;
    const expectedChangePct = (expectedChange / previousClose) * 100;
    const amountTolerance = Math.max(0.02, Math.abs(price) * 0.0005);
    if (Math.abs(expectedChange - change) <= amountTolerance && Math.abs(expectedChangePct - changePct) <= 0.05) {
      passedChecks += 1;
    } else {
      issues.push("现价、昨收与涨跌幅复算不一致");
      hasContradiction = true;
    }
  } else {
    issues.push("缺少昨收或涨跌字段，无法复算");
  }

  if (price != null && high != null && low != null && high >= low) {
    const rangeTolerance = Math.max(0.02, Math.abs(price) * 0.0005);
    if (price >= low - rangeTolerance && price <= high + rangeTolerance) {
      passedChecks += 1;
    } else {
      issues.push("现价超出当日高低区间");
      hasContradiction = true;
    }
  } else {
    issues.push("缺少当日高低价，无法做区间校验");
  }

  if (quote.error?.trim()) issues.push(quote.error);
  return {
    status: hasContradiction ? "warning" : passedChecks === 3 && !quote.error?.trim() ? "verified" : "partial",
    passedChecks,
    totalChecks: 3,
    issues,
  };
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

export function formatCapitalAmount(value: number, currency: StockCurrency): string {
  if (!Number.isFinite(value)) return "—";
  return `${currency === "USD" ? "$" : "¥"}${compactNumber(Math.abs(value))}`;
}

function signalPriority(report: StockScoreReport | null | undefined): number | null {
  if (!report) return null;
  if (report.signal.tone === "buy") return 300 + report.score;
  if (report.signal.tone === "sell") return 200 + (100 - report.score);
  return 100 + Math.abs(report.score - 50);
}

function descendingNullable(left: number | null | undefined, right: number | null | undefined): number {
  const validLeft = left != null && Number.isFinite(left) ? left : null;
  const validRight = right != null && Number.isFinite(right) ? right : null;
  if (validLeft == null && validRight == null) return 0;
  if (validLeft == null) return 1;
  if (validRight == null) return -1;
  return validRight - validLeft;
}

function currencyName(currency: StockCurrency): string {
  return currency === "USD" ? "美元" : "人民币";
}
