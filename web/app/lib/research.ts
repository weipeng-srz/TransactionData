import type { FinancialDataset } from "./financials.ts";
import { atGuidePriceLimit, auditExecutions, guideCoverage, nominalPosition, participationCap, signalAmount, type EntryBlock } from "./guideExecution.ts";
import type { Candle, GuidePoint, IndicatorSet, Timeframe } from "./market.ts";
import type { NewsItem, NewsSource, ParsedNewsDataset } from "./news.ts";
import { groupNewsEvents } from "./newsEvents.ts";
import { publicationTime } from "./predictionNews.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { buildResearchEvidence, evidenceMarkdown, type ResearchEvidence, type ResearchObservations } from "./researchEvidence.ts";
import type { StockMarket } from "./security.ts";
import { auditGuidePaths, liftPoints, signalAuditLines, type SignalPathAudit } from "./signalAudit.ts";
import type { summarizeSignalPerformance } from "./signalPerformance.ts";
import type { DailyStudy } from "./researchVersions.ts";

export type ChartEventKind = "news" | "report" | "dividend";

export type ChartEvent = {
  date: string;
  kind: ChartEventKind;
  label: string;
  tone: "up" | "down" | "neutral";
  sources?: NewsSource[];
};

export type BacktestHorizon = Partial<ReturnType<typeof auditExecutions>> & {
  setups?: Array<{
    name: string;
    direction: GuidePoint["type"];
    samples: number;
    hitRate: number;
    meanMove: number;
    averageLow: number;
    averageHigh: number;
    lossRisk: number;
  }>;
  periods: number;
  samples: number;
  wins: number;
  winRate: number | null;
  averageReturn: number | null;
  medianReturn: number | null;
  worstAdverseMove: number | null;
  bestFavorableMove: number | null;
  expectancy: number | null;
  payoffRatio: number | null;
  profitFactor: number | null;
  maxDrawdown: number | null;
  maxLossStreak: number;
  averageExcessReturn: number | null;
  winRateLow: number | null;
  winRateHigh: number | null;
  averageCostPct?: number | null;
  pendingExits?: number;
  immatureExits?: number;
  delayedExits?: number;
};

export type BacktestDirectionSummary = {
  signalCount: number;
  tradable: boolean;
  horizons: BacktestHorizon[];
};

export type BacktestRecentAssessment = {
  windowPeriods: number;
  fromDate: string;
  status: "active" | "watch" | "weak" | "insufficient";
  label: string;
  buy: BacktestDirectionSummary;
  sell: BacktestDirectionSummary;
};

export type SignalBacktest = {
  throughDate?: string;
  excludedDate?: string;
  ruleVersion?: string;
  totalSignals: number;
  buySignals: number;
  sellSignals: number;
  skippedSignals: number;
  roundTripCostPct: number;
  executionModel: string;
  horizons: BacktestHorizon[];
  directions?: {
    buy: BacktestDirectionSummary;
    sell: BacktestDirectionSummary;
  };
  recent?: BacktestRecentAssessment;
  costModel?: "flat" | "liquidity";
  positionValue?: number;
  maxParticipationPct?: number | null;
  exitRule?: "fixed" | "sell-signal";
  pathAudit?: SignalPathAudit;
};

export type SignalBacktestOptions = {
  ruleVersion?: string;
  benchmark?: Candle[];
  roundTripCostPct?: number;
  marketRoundTripCostPct?: Partial<Record<StockMarket, number>>;
  maxParticipationPct?: number;
  suspendedDates?: readonly string[];
  /** Only for replay of persisted trendsight-daily-bs-v1 input and output. */
  legacyV1?: boolean;
  limitUpDownPct?: number | null;
  market?: StockMarket;
  code?: string;
  name?: string;
  costModel?: "flat" | "liquidity";
  positionValue?: number;
  recentWindowPeriods?: number;
  exitRule?: "fixed" | "sell-signal";
};

export function collectGuideSignals(guidePoints: Array<GuidePoint | null>): Array<{ index: number; guide: GuidePoint }> {
  const last = { buy: -Infinity, sell: -Infinity };
  return guidePoints.flatMap((guide, index) => {
    if (!guide || guide.confidence === "watch" || index - last[guide.type] < 3) return [];
    last[guide.type] = index;
    return [{ index, guide }];
  });
}

function previousSessionClose(candles: Candle[], index: number): number | null {
  for (let previous = index - 1; previous >= 0; previous -= 1) {
    if (candles[previous].date !== candles[index].date) return candles[previous].close;
  }
  return null;
}

export function isGuideEntryTradable(candles: Candle[], index: number, direction: "buy" | "sell", options: SignalBacktestOptions = {}): boolean {
  return guideEntryBlock(candles, index, direction, options) === null;
}

function guideEntryBlock(candles: Candle[], index: number, direction: "buy" | "sell", options: SignalBacktestOptions): EntryBlock | null {
  const entry = candles[index];
  const signal = candles[index - 1];
  if (!entry || entry.provisional) return "noNextOpen";
  if (options.suspendedDates?.some(date => date === entry.date || (signal && date > signal.date && date < entry.date))) return "suspension";
  if (signal?.provisional || !Number.isFinite(entry.open) || entry.open <= 0 || !Number.isFinite(entry.volume) || entry.volume <= 0) return "invalid";
  const cap = participationCap(options.maxParticipationPct);
  if (cap != null) {
    const amount = signal && signalAmount(signal);
    if (!(amount > 0) || nominalPosition(options.positionValue) * 100 > amount * cap) return "capacity";
  }
  const previousClose = previousSessionClose(candles, index);
  const limit = resolveBacktestPriceLimitPct(options, entry.date);
  if (limit == null || previousClose == null) return null;
  if (!Number.isFinite(previousClose) || previousClose <= 0) return "invalid";
  return atGuidePriceLimit(entry.open, previousClose, limit, direction, options.legacyV1) ? "limit" : null;
}

function guideExitPlan(
  signalIndex: number, horizon: number, direction: "buy" | "sell", options: SignalBacktestOptions,
  guidePoints: Array<GuidePoint | null>, length: number,
) {
  const plannedIndex = signalIndex + horizon;
  if (options.exitRule === "sell-signal" && direction === "buy") {
    for (let index = signalIndex + 1; index < Math.min(plannedIndex, length - 1); index += 1) {
      if (guidePoints[index]?.type === "sell" && guidePoints[index]?.confidence !== "watch") {
        return { plannedIndex: index + 1, execution: "open" as const };
      }
    }
  }
  return { plannedIndex, execution: "close" as const };
}

// A blocked exit remains a position; it is never silently removed as a losing sample.
// Daily-bar limit checks deliberately assume no fill at the adverse price limit.
export function resolveGuideExit(
  candles: Candle[], signalIndex: number, horizon: number, direction: "buy" | "sell",
  options: SignalBacktestOptions = {}, guidePoints: Array<GuidePoint | null> = [],
): { index: number; price: number; execution: "open" | "close"; plannedIndex: number; delayed: boolean } | null {
  const entry = candles[signalIndex + 1];
  if (!entry || entry.provisional || candles[signalIndex]?.provisional) return null;
  const { plannedIndex, execution } = guideExitPlan(signalIndex, horizon, direction, options, guidePoints, candles.length);
  for (let index = plannedIndex; index < candles.length; index += 1) {
    const candle = candles[index];
    if (candle.provisional) return null;
    if (options.market !== "US" && candle.date <= entry.date) continue;
    if (options.suspendedDates?.includes(candle.date)) continue;
    const price = candle[execution];
    if (!Number.isFinite(candle.volume) || candle.volume <= 0 || !Number.isFinite(price) || price <= 0) continue;
    const previousClose = previousSessionClose(candles, index);
    const limit = resolveBacktestPriceLimitPct(options, candle.date);
    if (limit != null && previousClose != null && previousClose > 0) {
      if (atGuidePriceLimit(price, previousClose, limit, direction === "buy" ? "sell" : "buy", options.legacyV1)) continue;
    }
    return { index, price, execution, plannedIndex, delayed: index > plannedIndex };
  }
  return null;
}

export type RiskMetrics = {
  samples: number;
  totalReturn: number | null;
  annualizedReturn: number | null;
  annualizedVolatility: number | null;
  downsideVolatility: number | null;
  maxDrawdown: number | null;
  currentDrawdown: number | null;
  sharpe: number | null;
  sortino: number | null;
  valueAtRisk95: number | null;
  expectedShortfall95: number | null;
  benchmarkReturn: number | null;
  excessReturn: number | null;
  beta: number | null;
  alphaAnnualized: number | null;
  correlation: number | null;
};

export type ChartAnnotation = {
  id: string;
  code: string;
  date: string;
  price?: number | null;
  text: string;
  createdAt: string;
};

export type SavedWorkspace = {
  version: 1;
  code: string;
  market?: StockMarket;
  isDemo: boolean;
  timeframe: Timeframe;
  lowerIndicator: string;
  overlays: string[];
  range: { from: number; to: number };
  savedAt: string;
};

export function backtestGuideSignals(
  candles: Candle[],
  indicators: IndicatorSet,
  periods: number[] = [5, 10, 20],
  options: SignalBacktestOptions = {},
): SignalBacktest {
  // Only use a finalized prefix. Removing individual bars would shift signal/entry indices.
  const boundary = candles.findIndex(candle => candle.provisional);
  const excludedDate = boundary < 0 ? undefined : candles[boundary].date;
  if (boundary >= 0) candles = candles.slice(0, boundary);
  const guidePoints = indicators.guidePoints.slice(0, candles.length);
  const market = options.market ?? "CN";
  const fee = [options.marketRoundTripCostPct?.[market], options.roundTripCostPct].find(Number.isFinite);
  const roundTripCostPct = Math.max(0, fee ?? 0.25);
  const costModel = options.costModel ?? "flat";
  const positionValue = nominalPosition(options.positionValue);
  const benchmarkByDate = new Map((options.benchmark ?? []).filter(candle => !candle.provisional).map((candle) => [candle.date, candle]));
  const coverage = options.legacyV1 ? [] : guideCoverage(candles, market, benchmarkByDate, options.suspendedDates);
  const normalizedPeriods = [...new Set(periods)]
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((left, right) => left - right);
  const signals = collectGuideSignals(guidePoints).map(({ index, guide }) => ({
    index, direction: guide.type, block: guideEntryBlock(candles, index + 1, guide.type, options),
  }));

  const auditedEntries = new Map<number, number | null>();
  const calculateHorizons = (
    selectedSignals: typeof signals,
    fromIndex = 0,
  ): BacktestHorizon[] => normalizedPeriods.map((horizon): BacktestHorizon => {
      let pendingExits = 0;
      let immatureExits = 0;
      let delayedExits = 0;
      const blocks: EntryBlock[] = [];
      const auditPath = !options.legacyV1 && selectedSignals === signals && horizon === 10;
      const outcomes = selectedSignals.flatMap((signal) => {
        if (signal.index < fromIndex) return [];
        const signalCandle = candles[signal.index];
        const entry = candles[signal.index + 1];
        if (signal.block) {
          blocks.push(signal.block);
          return [];
        }
        const exit = resolveGuideExit(candles, signal.index, horizon, signal.direction, options, guidePoints);
        if (!exit) {
          pendingExits += 1;
          const plan = guideExitPlan(signal.index, horizon, signal.direction, options, guidePoints, candles.length);
          if (plan.plannedIndex >= candles.length) immatureExits += 1;
          if (auditPath) auditedEntries.set(signal.index, null);
          return [];
        }
        if (exit.delayed) delayedExits += 1;
        const target = candles[exit.index];
        const direction = signal.direction === "buy" ? 1 : -1;
        const grossReturn = ((exit.price / entry.open) - 1) * 100 * direction;
        const tradeCostPct = costModel === "liquidity"
          ? estimateLiquidityRoundTripCostPct(signalCandle, positionValue, roundTripCostPct, options.legacyV1)
          : roundTripCostPct;
        const strategyReturn = grossReturn - tradeCostPct;
        if (auditPath) auditedEntries.set(signal.index, strategyReturn);
        const span = coverage.slice(signal.index + 1, exit.index + 1);
        const held = candles.slice(signal.index + 1, exit.index + (exit.execution === "close" ? 1 : 0));
        const path = options.legacyV1 ? held : held.filter((bar, i) => !span[i].invalid && !options.suspendedDates?.includes(bar.date));
        // For an opening exit, the rest of that day's high/low was never held.
        if (exit.execution === "open") {
          path.push({ ...target, high: exit.price, low: exit.price });
          if (span.length) span[span.length - 1] = { ...span.at(-1)!, invalid: false };
        }
        // Measure both directions against the same entry price as grossReturn.
        const low = Math.min(0, ...path.map(row => (row.low / entry.open - 1) * 100));
        const high = Math.max(0, ...path.map(row => (row.high / entry.open - 1) * 100));
        const worstAdverseMove = signal.direction === "buy" ? low : -high;
        const bestFavorableMove = signal.direction === "buy" ? high : -low;
        const benchmarkEntry = benchmarkByDate.get(entry.date);
        const benchmarkTarget = benchmarkByDate.get(target.date);
        const missingBenchmarkEntry = !benchmarkEntry || !(benchmarkEntry.open > 0) || !Number.isFinite(benchmarkEntry.open);
        const benchmarkReturn = !missingBenchmarkEntry && benchmarkTarget
          && (options.legacyV1 || (Number.isFinite(benchmarkTarget[exit.execution]) && benchmarkTarget[exit.execution] > 0))
          ? ((benchmarkTarget[exit.execution] / benchmarkEntry.open) - 1) * 100 * direction
          : null;
        const setup = guidePoints[signal.index]?.setup;
        const study = setup ? {
          setup, direction: signal.direction,
          move: signal.direction === "buy" ? strategyReturn : -grossReturn,
          low, high,
        } : null;
        return [{ study, strategyReturn, tradeCostPct, worstAdverseMove, bestFavorableMove,
          signal: signalCandle, coverage: span, missingBenchmarkEntry,
          excessReturn: benchmarkReturn == null ? null : strategyReturn - benchmarkReturn }];
      });
      const returns = outcomes.map((item) => item.strategyReturn);
      const wins = returns.filter((value) => value > 0).length;
      const positive = returns.filter((value) => value > 0);
      const negative = returns.filter((value) => value < 0);
      const winInterval = wilsonInterval(wins, outcomes.length);
      const studies = outcomes.flatMap(row => row.study ? [row.study] : []);
      const setups = [...new Set(studies.map(row => row.setup))].map(name => {
        const group = studies.filter(row => row.setup === name);
        const direction = group[0].direction;
        return {
          name, direction, samples: group.length,
          hitRate: 100 * group.filter(row => direction === "buy" ? row.move > 0 : row.move < 0).length / group.length,
          meanMove: average(group.map(row => row.move)),
          averageLow: average(group.map(row => row.low)),
          averageHigh: average(group.map(row => row.high)),
          lossRisk: 100 * group.filter(row => row.low <= -5).length / group.length,
        };
      });
      return {
        ...(setups.length ? { setups } : {}),
        periods: horizon,
        pendingExits,
        delayedExits,
        samples: outcomes.length,
        wins,
        winRate: outcomes.length ? (wins / outcomes.length) * 100 : null,
        averageReturn: outcomes.length ? average(returns) : null,
        medianReturn: outcomes.length ? median(returns) : null,
        worstAdverseMove: outcomes.length ? Math.min(...outcomes.map((item) => item.worstAdverseMove)) : null,
        bestFavorableMove: outcomes.length ? Math.max(...outcomes.map((item) => item.bestFavorableMove)) : null,
        expectancy: outcomes.length ? average(returns) : null,
        payoffRatio: positive.length && negative.length ? average(positive) / Math.abs(average(negative)) : null,
        profitFactor: positive.length && negative.length ? positive.reduce((sum, value) => sum + value, 0) / Math.abs(negative.reduce((sum, value) => sum + value, 0)) : null,
        maxDrawdown: outcomes.length ? returnSequenceDrawdown(returns) : null,
        maxLossStreak: maxLossStreak(returns),
        averageExcessReturn: averageNullable(outcomes.map((item) => item.excessReturn)),
        winRateLow: winInterval?.[0] ?? null,
        winRateHigh: winInterval?.[1] ?? null,
        averageCostPct: outcomes.length ? average(outcomes.map((item) => item.tradeCostPct)) : null,
        ...(!options.legacyV1 && { immatureExits, ...auditExecutions(blocks, outcomes) }),
      };
    });

  const horizons = calculateHorizons(signals);
  const buySignals = signals.filter((signal) => signal.direction === "buy");
  const sellSignals = signals.filter((signal) => signal.direction === "sell");
  const directions = {
    buy: { signalCount: buySignals.length, tradable: true, horizons: calculateHorizons(buySignals) },
    sell: { signalCount: sellSignals.length, tradable: false, horizons: calculateHorizons(sellSignals) },
  };
  const recentWindowPeriods = Number.isFinite(options.recentWindowPeriods)
    ? Math.max(60, Math.round(options.recentWindowPeriods ?? 252))
    : 252;
  const recentFromIndex = Math.max(0, candles.length - recentWindowPeriods);
  const recentBuy = { signalCount: buySignals.filter((signal) => signal.index >= recentFromIndex).length, tradable: true, horizons: calculateHorizons(buySignals, recentFromIndex) };
  const recentSell = { signalCount: sellSignals.filter((signal) => signal.index >= recentFromIndex).length, tradable: false, horizons: calculateHorizons(sellSignals, recentFromIndex) };
  const recentPrimary = recentBuy.horizons.find((item) => item.periods === 10) ?? recentBuy.horizons[0];
  const recentStatus = assessRecentBuyStatus(recentPrimary, options.legacyV1);

  return {
    throughDate: candles.at(-1)?.date,
    excludedDate,
    ruleVersion: options.ruleVersion,
    totalSignals: signals.length,
    buySignals: buySignals.length,
    sellSignals: sellSignals.length,
    skippedSignals: signals.filter(signal => signal.block).length,
    roundTripCostPct,
    executionModel: `信号后一根K线开盘成交，${options.exitRule === "sell-signal" ? "B持仓遇S后下一根开盘退出，最迟固定观察期收盘退出" : "固定观察期收盘退出"}；受阻退出顺延，未退出单列；${costModel === "liquidity" ? "按信号K线估算流动性成本" : "固定交易摩擦"}；A股校验T+1及涨跌停成交约束`,
    horizons,
    directions,
    recent: {
      windowPeriods: recentWindowPeriods,
      fromDate: candles[recentFromIndex]?.date ?? "",
      status: recentStatus.status,
      label: recentStatus.label,
      buy: recentBuy,
      sell: recentSell,
    },
    costModel,
    ...(!options.legacyV1 && {
      positionValue, maxParticipationPct: participationCap(options.maxParticipationPct),
      exitRule: options.exitRule ?? "fixed",
      ...(normalizedPeriods.includes(10) && { pathAudit: auditGuidePaths(candles, guidePoints, signals, auditedEntries, options.ruleVersion) }),
    }),
  };
}

export function resolveCnPriceLimitPct(code: string, date: string, name = ""): number | null {
  const normalizedCode = code.trim().replace(/^(?:sh|sz|bj)/i, "").replace(/\.(?:sh|sz|bj)$/i, "");
  if (!/^\d{6}$/.test(normalizedCode)) return 9.8;
  if (/^(?:[48]|920)/.test(normalizedCode)) return 29.8;
  if (/^(?:688|689)/.test(normalizedCode)) return 19.8;
  if (/^(?:300|301)/.test(normalizedCode) && date >= "2020-08-24") return 19.8;
  if (/(?:\*?ST|退)/i.test(name) && date < "2026-07-06") return 4.8;
  return 9.8;
}

export function estimateLiquidityRoundTripCostPct(
  candle: Candle,
  positionValue = 80_000,
  baseRoundTripCostPct = 0.25,
  legacyV1 = false,
): number {
  // The position is denominated in cash, not adjusted historical prices.
  const dailyAmount = signalAmount(candle, legacyV1);
  if (!(dailyAmount > 0) || !(positionValue > 0)) {
    return legacyV1 ? Math.max(baseRoundTripCostPct, 1) : Math.max(0, baseRoundTripCostPct) + 0.75;
  }
  const participation = Math.max(0, positionValue / dailyAmount);
  const liquidityPremiumPct = Math.min(0.75, Math.sqrt(participation) * 1.5);
  return Math.max(0, baseRoundTripCostPct) + liquidityPremiumPct;
}

function resolveBacktestPriceLimitPct(options: SignalBacktestOptions, entryDate: string): number | null {
  if (options.limitUpDownPct === null || options.market === "US") return null;
  if (Number.isFinite(options.limitUpDownPct)) return Math.max(0, options.limitUpDownPct ?? 0);
  return resolveCnPriceLimitPct(options.code ?? "", entryDate, options.name ?? "");
}

function assessRecentBuyStatus(primary: BacktestHorizon | undefined, legacyV1 = false): { status: BacktestRecentAssessment["status"]; label: string } {
  if (!primary || (primary.signalDays ?? primary.samples) < 8) return { status: "insufficient", label: "近期样本不足" };
  if (primary.wins === primary.samples && (primary.averageReturn ?? 0) > 0) return { status: "active", label: "近期样本全胜，仍需验证" };
  if ((primary.averageReturn ?? 0) > 0 && (primary.profitFactor ?? 0) >= 1.1) {
    if (legacyV1) return { status: "active", label: "近期优势有效" };
    if ((primary.averageReturnExBest ?? 0) <= 0) return { status: "watch", label: "近期净均依赖最佳一笔" };
    if ((primary.medianReturn ?? 0) <= 0) return { status: "watch", label: "近期净均为正，中位数未转正" };
    return { status: "active", label: "近期样本偏强，仍需验证" };
  }
  if ((primary.averageReturn ?? 0) > 0 || (primary.profitFactor ?? 0) >= 1) return { status: "watch", label: legacyV1 ? "近期优势偏弱" : "近期表现待观察" };
  return { status: "weak", label: legacyV1 ? "近期优势失效" : "近期样本偏弱" };
}

export function calculateRiskMetrics(candles: Candle[], benchmark: Candle[] = [], periodsPerYear = 252): RiskMetrics {
  const boundary = candles.findIndex(candle => candle.provisional);
  if (boundary >= 0) candles = candles.slice(0, boundary);
  const returns = simpleReturns(candles);
  const benchmarkByDate = new Map(benchmark.filter(candle => !candle.provisional).map((candle) => [candle.date, candle]));
  const comparableCandles = candles.flatMap((candle) => {
    const matchingBenchmark = benchmarkByDate.get(candle.date);
    return matchingBenchmark && [candle.close, matchingBenchmark.close].every((value) => Number.isFinite(value) && value > 0)
      ? [{ stock: candle, benchmark: matchingBenchmark }]
      : [];
  });
  const paired = candles.slice(1).flatMap((candle, index) => {
    const previous = candles[index];
    const currentBenchmark = benchmarkByDate.get(candle.date);
    const previousBenchmark = previous ? benchmarkByDate.get(previous.date) : undefined;
    if (!previous || !currentBenchmark || !previousBenchmark
      || ![candle.close, previous.close, currentBenchmark.close, previousBenchmark.close].every((value) => Number.isFinite(value) && value > 0)) return [];
    return [[(candle.close / previous.close) - 1, (currentBenchmark.close / previousBenchmark.close) - 1] as const];
  });
  const totalReturn = candles.length > 1 && candles[0].close > 0 ? ((candles.at(-1)!.close / candles[0].close) - 1) * 100 : null;
  const years = returns.length / periodsPerYear;
  const annualizedReturn = totalReturn != null && years > 0 ? ((1 + totalReturn / 100) ** (1 / years) - 1) * 100 : null;
  const dailyMean = returns.length ? average(returns) : null;
  const dailyStd = standardDeviation(returns);
  // Sortino uses deviations below a zero target over the full return series.
  const downside = returns.length ? Math.sqrt(average(returns.map(value => Math.min(value, 0) ** 2))) : null;
  const drawdowns = drawdownSeries(candles.map((candle) => candle.close));
  const sorted = [...returns].sort((left, right) => left - right);
  const tailCount = Math.max(1, Math.ceil(sorted.length * 0.05));
  // Keep standalone stock risk on its full history, but compare equal date ranges.
  const comparisonStart = comparableCandles[0];
  const comparisonEnd = comparableCandles.at(-1);
  const hasComparisonPeriod = comparisonStart && comparisonEnd && comparisonStart.stock.date < comparisonEnd.stock.date;
  const comparableStockReturn = hasComparisonPeriod ? ((comparisonEnd.stock.close / comparisonStart.stock.close) - 1) * 100 : null;
  const benchmarkReturn = hasComparisonPeriod ? ((comparisonEnd.benchmark.close / comparisonStart.benchmark.close) - 1) * 100 : null;
  const covarianceValue = covariance(paired.map((item) => item[0]), paired.map((item) => item[1]));
  const benchmarkVariance = variance(paired.map((item) => item[1]));
  const beta = covarianceValue != null && benchmarkVariance != null && benchmarkVariance > 0 ? covarianceValue / benchmarkVariance : null;
  const pairedStockMean = paired.length ? average(paired.map((item) => item[0])) : null;
  const benchmarkMean = paired.length ? average(paired.map((item) => item[1])) : null;
  return {
    samples: returns.length,
    totalReturn,
    annualizedReturn,
    annualizedVolatility: dailyStd == null ? null : dailyStd * Math.sqrt(periodsPerYear) * 100,
    downsideVolatility: downside == null ? null : downside * Math.sqrt(periodsPerYear) * 100,
    maxDrawdown: drawdowns.length ? Math.min(...drawdowns) * 100 : null,
    currentDrawdown: drawdowns.length ? drawdowns.at(-1)! * 100 : null,
    sharpe: dailyMean != null && dailyStd ? (dailyMean / dailyStd) * Math.sqrt(periodsPerYear) : null,
    sortino: dailyMean != null && downside ? (dailyMean / downside) * Math.sqrt(periodsPerYear) : null,
    valueAtRisk95: sorted.length ? sorted[Math.max(0, tailCount - 1)] * 100 : null,
    expectedShortfall95: sorted.length ? average(sorted.slice(0, tailCount)) * 100 : null,
    benchmarkReturn,
    excessReturn: comparableStockReturn != null && benchmarkReturn != null ? comparableStockReturn - benchmarkReturn : null,
    beta,
    alphaAnnualized: beta != null && pairedStockMean != null && benchmarkMean != null ? (pairedStockMean - beta * benchmarkMean) * periodsPerYear * 100 : null,
    correlation: paired.length > 2 ? correlation(paired.map((item) => item[0]), paired.map((item) => item[1])) : null,
  };
}

export function buildChartEvents(
  newsItems: NewsItem[],
  financialDataset: FinancialDataset,
  code: string,
): ChartEvent[] {
  const events: ChartEvent[] = [];
  groupNewsEvents(newsItems.filter((item) => item.code === code), "全部", "study")
    .slice(0, 40)
    .forEach(({ item, sources }) => {
      const date = extractDate(item.publishedAt);
      if (!date) return;
      events.push({
        date,
        kind: "news",
        label: item.title,
        sources,
        tone: item.sentiment === "正面" ? "up" : item.sentiment === "负面" ? "down" : "neutral",
      });
    });
  if (financialDataset.code === code) {
    financialDataset.reports.forEach((report) => {
      // A period end is not evidence that the report had been published.
      const date = extractDate(report.noticeDate || "");
      if (!date) return;
      events.push({
        date,
        kind: "report",
        label: `${report.periodLabel}财报发布`,
        tone: (report.netProfitYoY ?? 0) > 0 ? "up" : (report.netProfitYoY ?? 0) < 0 ? "down" : "neutral",
      });
    });
    const dividendDate = extractDate(financialDataset.snapshot.latestDividendDate);
    if (dividendDate) {
      events.push({
        date: dividendDate,
        kind: "dividend",
        label: financialDataset.snapshot.latestDividendProfile || "现金分红",
        tone: "up",
      });
    }
  }
  return events.sort((left, right) => left.date.localeCompare(right.date));
}

type ReportLoad = { phase: "idle" | "loading" | "success" | "error"; cachedAt?: string };

function reportLoadIssue(label: string, load?: ReportLoad): string {
  if (!load || load.phase === "success") return "";
  return label + ({ idle: "未加载", loading: "加载中", error: "加载失败" })[load.phase];
}

function reportFinancialLines(
  code: string, data: FinancialDataset, load?: ReportLoad, isFund?: boolean, evidence?: ResearchEvidence, priceUncertain = false,
): string[] {
  if (isFund) return ["- 当前证券为基金，公司财报不适用。"];
  const issue = reportLoadIssue("基本面", load);
  if (issue) return [`- ${issue}。`];
  if (!data.code) return ["- 暂无可用的基本面数据。"];
  if (data.code !== code) return ["- 基本面数据与当前证券不匹配，已排除。"];
  const { snapshot, analysis } = data;
  const reportDay = `- 财报截至：${analysis?.latestReportDate || "—"}`;
  if (evidence?.close.status === "conflict" || evidence?.valuation.status === "conflict") {
    return ["- 行情或估值依据冲突，暂停引用估值。", reportDay];
  }
  if (priceUncertain) return ["- 行情或权益待核验，暂停引用估值。", reportDay];
  if (evidence?.valuation.status === "unavailable" && !evidence.valuation.onlyPBMissing) {
    return ["- 估值输入未核验，暂停引用估值。", reportDay];
  }
  return [
    `- 估值截至：${snapshot?.asOfDate || "—"}`,
    `- PE TTM：${formatMultiple(snapshot?.peTtm ?? null)}`,
    evidence && evidence.valuation.status !== "checked" ? "- PB 暂停引用，见数字核验依据。" : `- PB：${formatMultiple(snapshot?.pb ?? null)}`,
    `- 股息率 TTM：${formatPercent(snapshot?.dividendYieldTtm ?? null)}`,
    reportDay,
  ];
}

function reportPublication(value: string, market?: StockMarket) {
  if (!market) return value || "时间未知";
  const local = publicationTime(value, market);
  if (!local) return "时间未知";
  if (local.length === 10) return local + (market === "US" ? "（美东，仅日期）" : "（北京，仅日期）");
  // A wall clock may occur twice or never on a New York DST transition.
  // When the provider supplied an offset, preserve which instant it meant.
  const raw = value.trim().replace(" ", "T");
  const zoned = /(?:Z|[+-]\d\d:?\d\d)$/.test(raw);
  const offsets = (market === "CN" ? ["+08:00"] : ["-05:00", "-04:00"]).filter(offset => {
    const instant = new Date(local.replace(" ", "T") + offset);
    if (!Number.isFinite(instant.valueOf()) || (zoned && instant.valueOf() !== Date.parse(raw))) return false;
    const clock = exchangeClock(market, instant);
    return clock.date + " " + clock.time === local.slice(0, 19);
  });
  if (offsets.length === 1) return local + " " + offsets[0];
  return local + (offsets.length ? "（美东重复时段，偏移不明）" : "（当地时间待核验）");
}

function reportNewsLines(code: string, data: ParsedNewsDataset, load?: ReportLoad, market?: StockMarket): string[] {
  const issue = reportLoadIssue("新闻", load);
  if (issue) return [`- ${issue}，无法判断舆情。`];
  const { codes, items, summary, skipped } = data;
  // The summary covers the entire response. Filtering just the links would still mix stocks.
  if (codes?.some(symbol => symbol !== code) || items.some(item => item.code !== code)) {
    return ["- 新闻与当前证券不匹配，已排除整份舆情汇总。"];
  }
  const cache = load?.cachedAt ? [`- 只读缓存，保存时间：${load.cachedAt}`] : [];
  if (!items.length) {
    if (skipped) return [...cache, "- 未取得可核验的报道，无法判断舆情。"];
    return [...cache, load ? "- 新闻数量：0，暂无相关报道，无法判断舆情。" : "- 暂无新闻数据，无法判断舆情。"];
  }
  if (summary.total !== items.length || !Number.isFinite(summary.averageScore)) {
    return [...cache, "- 新闻汇总数据异常，无法判断舆情。"];
  }
  return [
    ...cache,
    `- 新闻数量：${summary.total}${skipped ? `（另跳过 ${skipped} 条无效记录）` : ""}`,
    `- 综合倾向：${summary.tone}`,
    `- 综合得分：${summary.averageScore.toFixed(3)}`,
    ...items.slice(0, 5).map((item) => `- ${reportPublication(item.publishedAt, market)}｜${item.sentiment}｜[${item.title}](${item.url})`),
  ];
}

// The local receipt of a verified pair is observable. The historical date of
// a daily bar alone does not establish a first publication or confirmation time.
export function dailyStudyStatus(study: DailyStudy, context: {
  benchmarkDetail: string;
  phase: ReportLoad["phase"];
  pricePending: boolean;
  verifiedAt?: string;
  observations: string;
}) {
  const { daily, dataset, benchmarkDataset: index, market, result } = study;
  const { phase, pricePending, benchmarkDetail, observations, verifiedAt } = context;
  const zone = market === "US" ? "美东" : "北京";
  const issue = reportLoadIssue("行情", { phase });
  const boundary = daily.findIndex(bar => bar.provisional);
  const excluded = daily[boundary]?.date;
  const through = result.throughDate;
  const stamp = through && study.closeProof?.observedAt.slice(0, 10) === through ? verifiedAt : undefined;
  const finalizedDates = new Set(study.benchmark.filter(bar => !bar.provisional).map(bar => bar.date));
  const prefix = boundary < 0 ? daily : daily.slice(0, boundary);
  const matches = prefix.filter(bar => finalizedDates.has(bar.date)).length;
  const stockStatus = issue || [
    pricePending ? "价格或权益等待核验" : through ? "日 K 定稿至 " + through : "暂无定稿日 K",
    !pricePending && through && (stamp ? "本次定稿核验 " + stamp : "历史定稿时刻未记录"),
    "首个未定稿日 " + (excluded || (pricePending ? "待核验" : "未发现")),
    dataset.dailyHistory?.source,
    dataset.dailyHistory?.observedAt && `${zone}采集 ${dataset.dailyHistory.observedAt}`,
    "个股权益 " + (dataset.adjustmentEvidence || dataset.adjustmentSource || "未提供"),
    dataset.amountBasis && "成交额 " + dataset.amountBasis,
  ].filter(Boolean).join(" · ");
  const benchmarkStatus = [
    "计算基准 " + study.benchmarkCode, benchmarkDetail, index?.provider, index?.priceBasis,
    index?.observedAt && `${zone}采集 ${index.observedAt}`,
    index && "请求 " + index.requestedAt.toISOString(),
    index && "基准权益 " + (index.adjustmentEvidence || index.adjustmentSource || (market === "CN" ? "指数不适用" : "未提供")),
    !issue && !pricePending && through && `与个股定稿日期匹配 ${matches}/${prefix.length}`,
    study.rule === "v3" && !matches && "缺同期定稿基准，V3 无法确认 B，S 独立评估",
    !issue && !pricePending && through && observations,
  ].filter(Boolean).join(" · ");
  return { stockStatus, benchmarkStatus };
}

const dailyDirectionFormula = "取信号后下一根开盘价。B 净收益 = (退出价 ÷ 入场价 − 1) × 100% − 往返费用。S 方向净收益 = (1 − 退出价 ÷ 入场价) × 100% − 往返费用，只衡量减仓方向。";

function absentDirection(backtest: SignalBacktest, side: "B" | "S") {
  return side === "B" && backtest.ruleVersion === "v3" && backtest.pathAudit?.watch.unverified
    ? "存在缺同期定稿基准的观察 b，暂无可验证的 B。"
    : `定稿范围内没有正式 ${side} 信号。`;
}

export function dailyChartEvidence(backtest: SignalBacktest) {
  const { directions } = backtest;
  if (!backtest.throughDate || !directions) return [];
  return [
    `${dailyDirectionFormula}往返摩擦基础值 ${backtest.roundTripCostPct}%${backtest.costModel === "liquidity" ? "，另计流动性成本" : ""}。`,
    ...(["buy", "sell"] as const).flatMap(key => {
      const direction = directions[key], side = key === "buy" ? "B" : "S";
      if (!direction.signalCount) return [absentDirection(backtest, side)];
      const row = direction.horizons.find(item => item.periods === 10);
      if (!row) return [];
      return [`${side} 后 10 根完成 ${row.samples}/${direction.signalCount}，其中延期退出 ${row.delayedExits ?? "—"}、跨缺口 ${row.gapSamples ?? "—"}、基准配对 ${row.benchmarkSamples ?? "—"}。无次开 ${row.noNextOpen ?? "—"}，入场受阻 ${row.blockedEntries ?? "—"}，未退出 ${row.pendingExits ?? "—"}（未到期 ${row.immatureExits ?? "—"}）。`];
    }),
  ];
}

function reportDirection(side: "B" | "S", backtest: SignalBacktest): string[] {
  const direction = backtest.directions?.[side === "B" ? "buy" : "sell"];
  if (!direction) return [`- ${side} 未提供分方向统计。`];
  const { signalCount, horizons } = direction;
  if (!signalCount) return ["- " + absentDirection(backtest, side)];
  const lines = [`- ${side} 方向共有 ${signalCount} 个正式信号。`];
  for (const row of horizons) {
    const counts = [`${row.periods} 期完成 ${row.samples}/${signalCount}`,
      row.noNextOpen != null && `无次开 ${row.noNextOpen}`,
      row.blockedEntries != null && `入场受阻 ${row.blockedEntries}`,
      row.blockedEntries ? `近限 ${row.limitBlockedEntries}、停牌 ${row.suspendedEntries}、无效 ${row.invalidEntries}、容量 ${row.capacityBlockedEntries}` : "",
      row.pendingExits != null && `未退出 ${row.pendingExits}`,
      row.pendingExits && row.immatureExits != null ? `其中未到观察期 ${row.immatureExits}、已到期未退出 ${row.pendingExits - row.immatureExits}` : "",
      row.delayedExits != null && `已完成中延期退出 ${row.delayedExits}`];
    lines.push("  - " + counts.filter(Boolean).join("，") + "。");
    if (!row.samples) continue;
    const cost = row.averageCostPct == null ? "—" : Number(row.averageCostPct.toFixed(6)) + "%";
    lines.push(`    - 净盈利 ${row.wins}/${row.samples}（${formatPercent(row.winRate)}），平均净收益 ${formatPercent(row.averageReturn)}，中位数 ${formatPercent(row.medianReturn)}，平均往返费用 ${cost}，Profit Factor ${formatMultiple(row.profitFactor)}。`);
    if (row.benchmarkSamples != null) lines.push(`    - 基准配对 ${row.benchmarkSamples}/${row.samples}，缺入场 ${row.missingBenchmarkEntry}，仅缺退出 ${row.missingBenchmarkExit}，平均净超额 ${liftPoints(row.averageExcessReturn)}。`);
    if (row.gapSamples != null) lines.push(
      `    - 跨缺口或坏行 ${row.gapSamples}/${row.samples}，剔除后净均 ${formatPercent(row.averageReturnExGaps ?? null)}。基准有记录而个股缺日 ${row.benchmarkGapSamples}，坏行 ${row.invalidSamples}，已证实停牌 ${row.suspendedSamples}，日历未覆盖 ${row.unknownCalendarSamples}，各项可重叠。`,
      `    - 信号日成交额估算或异常 ${row.amountProxySamples}/${row.samples}，其中量价越界 ${row.amountOutOfRangeSamples}。`,
    );
    for (const group of row.setups ?? []) lines.push(`    - ${group.name} ${group.samples}/${row.samples}，${side === "B" ? "平均净收益" : "股价平均变动（未扣费）"} ${formatPercent(group.meanMove)}。`);
  }
  return lines;
}

function reportBacktest(backtest: SignalBacktest, market?: StockMarket) {
  const recent = backtest.recent?.buy.horizons;
  const primary = recent?.find(row => row.periods === 10) ?? recent?.[0];
  const unit = market === "CN" ? "CNY" : market === "US" ? "USD" : "原币";
  return [
    `- 共识别 ${backtest.totalSignals} 个去重信号（B ${backtest.buySignals} / S ${backtest.sellSignals}），未入场 ${backtest.skippedSignals} 个。`,
    "- " + dailyDirectionFormula,
    `- ${backtest.exitRule === "sell-signal" ? "B 持仓遇 S 后下一根开盘退出，最迟按观察期末收盘退出" : "固定观察期末收盘退出"}，受阻顺延${market === "CN" ? "，A 股遵守 T+1" : ""}。按图表价格计算，不另计现金分配。`,
    "- 净超额为上述净收益减去同期基准按相同方向和成交时点计算的毛收益。胜率仅统计已完成项。未配对项保留在净收益中。",
    ...(backtest.costModel === "liquidity" ? [
      `- 流动性成本按信号日成交额估算，名义金额 ${backtest.positionValue ?? "未记录"} ${unit}，参与率上限${backtest.maxParticipationPct == null ? "未设置" : backtest.maxParticipationPct + "%"}。往返费率在基础值上加 min(0.75, 1.5 × √参与率) 个百分点，名义金额或成交额无效时在基础值上加 0.75 个百分点。`,
    ] : ["- 按固定往返费率扣费。"]),
    `- 近期状态 ${backtest.recent?.label ?? "样本不足"}${backtest.recent?.fromDate ? `（${backtest.recent.fromDate} 起）` : ""}`,
    ...(primary?.samples ? [
      `  - 近期 B ${primary.periods} 期完成 ${primary.samples}/${backtest.recent?.buy.signalCount} 笔，独立信号日 ${primary.signalDays ?? "未记录"}，平均净收益 ${formatPercent(primary.averageReturn)}，中位数 ${formatPercent(primary.medianReturn)}，去掉最佳一笔后净均 ${formatPercent(primary.averageReturnExBest ?? null)}，胜率 95% Wilson 区间 ${formatPercent(primary.winRateLow)} 至 ${formatPercent(primary.winRateHigh)}。观察期重叠可能低估区间宽度。`,
    ] : []),
    ...reportDirection("B", backtest),
    ...reportDirection("S", backtest),
    ...signalAuditLines(backtest.pathAudit).map(line => "- " + line),
  ];
}

type ScoreGroups = ReturnType<typeof summarizeSignalPerformance>;

function reportScoreGroups(groups: ScoreGroups, buys: number) {
  const grouped = groups.reduce((n, row) => n + row.total, 0);
  const completed = groups.reduce((n, row) => n + row.all.count, 0);
  return [
    "",
    "### 正式 B 分数分组 · 信号收盘至第 10 根收盘",
    "",
    `- 入组 ${grouped}/${buys}，分数不足 3 或无效 ${buys - grouped}，完成收盘观察 ${completed} 个。涨幅大于零记胜，不扣交易费用。`,
    ...groups.map(({ name, total, missing, all, validation, brier }) => {
      const issues = all.count < total ? `未到期 ${missing.unfinished}、未定稿截断 ${missing.provisional}、缺量 ${missing.volume}、缺价 ${missing.close}、日期异常 ${missing.date}。` : "";
      const metrics = all.count ? `平均涨跌 ${formatPercent(all.mean)}，胜率 ${formatPercent(all.winRate)}，滚动样本外 ${validation.count}/${all.count}${brier == null ? "" : "，Brier " + brier.toFixed(3)}。` : "";
      return `- ${name} 完成 ${all.count}/${total}。${issues}${metrics}`;
    }),
  ];
}

export function buildResearchReport({
  benchmarkName,
  benchmarkStatus,
  stockStatus,
  observations,
  priceBasis,
  pricePending,
  pricePendingReason,
  market,
  marketLoad,
  marketObservedAt,
  code,
  name,
  timeframe,
  candles,
  conclusion,
  backtest,
  scoreGroups,
  isFund,
  financialDataset,
  financialLoad,
  newsDataset,
  newsLoad,
  generatedAt,
}: {
  code: string;
  name: string;
  timeframe: Timeframe;
  candles: Candle[];
  conclusion: { label: string; summary: string; points: string[] } | null;
  backtest: SignalBacktest;
  scoreGroups?: ScoreGroups;
  financialDataset: FinancialDataset;
  newsDataset: ParsedNewsDataset;
  generatedAt: string;
  benchmarkName?: string;
  benchmarkStatus?: string;
  stockStatus?: string;
  observations?: ResearchObservations;
  priceBasis?: string;
  pricePending?: boolean;
  pricePendingReason?: string;
  market?: StockMarket;
  marketLoad?: ReportLoad;
  marketObservedAt?: string;
  isFund?: boolean;
  financialLoad?: ReportLoad;
  newsLoad?: ReportLoad;
}): string {
  const latest = candles.at(-1);
  const previous = candles.at(-2);
  const close = latest && Number.isFinite(latest.close) && latest.close > 0 ? latest.close : null;
  // The chart uses the first bar's open when no previous close is available.
  const changePct = close != null && previous && !previous.provisional && Number.isFinite(previous.close) && previous.close > 0
    ? latest?.changePct ?? null : null;
  const marketIssue = reportLoadIssue("行情", marketLoad);
  const evidence = observations && market ? buildResearchEvidence({
    code, market, observations, marketLoad, priceBasis, pricePending, pricePendingReason, financialDataset, financialLoad, isFund,
  }) : undefined;
  const priceUncertain = Boolean(pricePending || priceBasis?.includes("待核验"));
  const pause = evidence?.close.status === "conflict" ? evidence.close.reason : priceUncertain
    ? pricePendingReason || "价格口径待核验"
    : marketIssue;
  const priceLabel = latest?.provisional ? "未定稿价格"
    : evidence && evidence.close.status !== "checked" ? "图表期末价（常规收盘未核验）" : "最新收盘";
  const excluded = backtest.excludedDate ? `，未计入 ${backtest.excludedDate} 未定稿 K 线` : "";
  const rule = backtest.ruleVersion || "未指定";
  const method = pause || !backtest.throughDate ? "" :
    `信号回测采用${backtest.costModel === "liquidity" ? "流动性分层" : "固定"}交易摩擦${market === "CN" ? "，并校验可识别的涨跌停成交约束" : ""}。S 点不代表可直接建立空头仓位。`;
  const lines = [
    `# TrendSight 研究报告：${name && name !== code ? name + " " : ""}${code}`,
    "",
    `- 生成时间：${generatedAt}`,
    ...(market ? [`- 市场与币种：${market === "US" ? "美股 · USD" : "A 股 · CNY"}`] : []),
    ...(marketObservedAt && !marketIssue ? [`- 日 K 采集时间${market ? market === "US" ? "（美东）" : "（北京）" : ""}：${marketObservedAt}`] : []),
    ...(marketLoad?.cachedAt ? [`- 行情来自只读缓存，保存时间：${marketLoad.cachedAt}`] : []),
    `- K线周期：${timeframe}`,
    ...(evidence ? [`- 图表价格口径：${priceBasis || "未标明"}`] : []),
    `- 日 K 计算基准 ${benchmarkName || "未提供"} · 规则 ${rule} · 往返摩擦基础值 ${backtest.roundTripCostPct}%`,
    `- 数据区间：${candles.at(0)?.key ?? "—"} 至 ${latest?.key ?? "—"}`,
    ...(marketIssue && marketIssue !== pause ? ["- " + marketIssue] : []),
    ...(pause ? [`- ${pause}`, "- 最新价格与涨跌幅未确认。"] : [
      `- ${priceLabel}：${close?.toFixed(market === "US" ? 4 : 3) ?? "—"}`,
      `- ${latest?.provisional ? "未定稿涨跌幅" : "最新涨跌幅"}：${formatPercent(changePct)}`,
    ]),
    "",
    "## K线研判",
    "",
    ...(pause ? ["暂不评价趋势。"] : conclusion ? [
      // The chart summary restates the label and first two evidence points.
      conclusion.points.length ? `**${conclusion.label}**` : conclusion.summary || conclusion.label,
      "",
      ...conclusion.points.map((point) => `- ${point}`),
    ] : ["样本不足，暂无法生成研判。"]),
    "",
    "## B/S 信号历史验证（日 K）",
    "",
    `- 价格口径 ${priceBasis || "未明确复权，需核对分红送转影响"}`,
    ...(stockStatus && !marketIssue ? ["- " + stockStatus] : []),
    ...(benchmarkStatus && !marketIssue ? ["- " + benchmarkStatus] : []),
    ...(timeframe === "1d" ? [] : ["- 图表为分钟周期。此处只验证日 K，分钟成交请用持仓信号时间线与历史盘口回放。"]),
    ...(pause ? ["- 暂停日 K 回测。"] : !backtest.throughDate ? [`- 暂无定稿数据${excluded}，无法开展日 K 回测。`] : [
      `- 规则 ${rule}，回测截至 ${backtest.throughDate}${excluded}`,
      ...reportBacktest(backtest, market),
      ...(scoreGroups && backtest.buySignals ? reportScoreGroups(scoreGroups, backtest.buySignals) : []),
    ]),
    "",
    "## 估值与基本面",
    "",
    ...reportFinancialLines(code, financialDataset, financialLoad, isFund, evidence, priceUncertain),
    "",
    ...(evidence ? evidenceMarkdown(evidence) : []),
    "## 舆情",
    "",
    ...(market ? [market === "US" ? "发布时间按美东时间（America/New_York），逐条注明 UTC 偏移。" : "发布时间按北京时间（Asia/Shanghai），逐条注明 UTC 偏移。", ""] : []),
    ...reportNewsLines(code, newsDataset, newsLoad, market),
    "",
    `> 本报告由公开数据和规则模型生成，仅供研究参考，不构成投资建议。${method}`,
    "",
  ];
  return lines.join("\n");
}

function extractDate(value: string): string {
  return value.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "";
}

function average(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function averageNullable(values: Array<number | null>): number | null {
  const numbers = values.filter((value): value is number => value != null && Number.isFinite(value));
  return numbers.length ? average(numbers) : null;
}

function wilsonInterval(wins: number, samples: number): [number, number] | null {
  if (!samples) return null;
  const z = 1.96;
  const probability = wins / samples;
  const denominator = 1 + (z * z) / samples;
  const center = (probability + (z * z) / (2 * samples)) / denominator;
  const margin = (z / denominator) * Math.sqrt((probability * (1 - probability)) / samples + (z * z) / (4 * samples * samples));
  return [Math.max(0, center - margin) * 100, Math.min(1, center + margin) * 100];
}

function returnSequenceDrawdown(returns: number[]): number {
  let equity = 1;
  let peak = 1;
  let worst = 0;
  for (const value of returns) {
    equity *= 1 + value / 100;
    peak = Math.max(peak, equity);
    worst = Math.min(worst, ((equity / peak) - 1) * 100);
  }
  return worst;
}

function maxLossStreak(returns: number[]): number {
  let current = 0;
  let maximum = 0;
  returns.forEach((value) => {
    current = value < 0 ? current + 1 : 0;
    maximum = Math.max(maximum, current);
  });
  return maximum;
}

function simpleReturns(candles: Candle[]): number[] {
  return candles.slice(1).flatMap((candle, index) => {
    const previous = candles[index];
    return previous?.close > 0 ? [(candle.close / previous.close) - 1] : [];
  });
}

function drawdownSeries(values: number[]): number[] {
  let peak = Number.NEGATIVE_INFINITY;
  return values.map((value) => {
    peak = Math.max(peak, value);
    return peak > 0 ? (value / peak) - 1 : 0;
  });
}

function variance(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = average(values);
  return values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
}

function standardDeviation(values: number[]): number | null {
  const value = variance(values);
  return value == null ? null : Math.sqrt(value);
}

function covariance(left: number[], right: number[]): number | null {
  const length = Math.min(left.length, right.length);
  if (length < 2) return null;
  const leftSlice = left.slice(0, length);
  const rightSlice = right.slice(0, length);
  const leftMean = average(leftSlice);
  const rightMean = average(rightSlice);
  return leftSlice.reduce((sum, value, index) => sum + (value - leftMean) * (rightSlice[index] - rightMean), 0) / (length - 1);
}

function correlation(left: number[], right: number[]): number | null {
  const covarianceValue = covariance(left, right);
  const leftDeviation = standardDeviation(left);
  const rightDeviation = standardDeviation(right);
  return covarianceValue == null || !leftDeviation || !rightDeviation ? null : covarianceValue / (leftDeviation * rightDeviation);
}

function formatPercent(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "—" : `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function formatMultiple(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "—" : `${value.toFixed(2)}x`;
}
