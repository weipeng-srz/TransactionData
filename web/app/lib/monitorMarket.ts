import { minuteCoverage } from "./minuteCoverage.ts";
import { closeEvidence } from "./monitorEarnings.ts";
import { actionReturn, exchangeCorrections } from "./corporateActions.ts";
import { parseCsvRecords } from "./csv.ts";
import { monitorRiskEvidence } from "./monitorRisk.ts";
import { captureMinuteBook, fetchDistributionDay, type DistributionDay } from "./minuteBookEvidence.ts";
import { POST as cnRealtime } from "../api/realtime-market/route.ts";
import { POST as usRealtime } from "../api/us-stock-realtime/route.ts";
import { applyPortfolioSnapshot, currentMinuteSignals } from "../features/portfolio/quoteSnapshot.ts";
import { earningsView, reviewPortfolioPrices } from "../features/portfolio/reviewPrices.ts";
import { describePortfolioFeeds } from "../features/portfolio/portfolioFeedStatus.ts";
import { annotateMinuteObservation } from "../features/portfolio/holdingRowEvidence.ts";
import type { PortfolioQuote } from "../features/portfolio/types.ts";
import { createRealtimeFeed, type SharedRealtimeSnapshot } from "./realtimeFeed.ts";
import { aggregateCandles, calculateIndicators, parseMarketCsv } from "./market.ts";
import { fetchRemoteMarketCsv, normalizeRemoteMarketRequest } from "./remoteMarket.ts";
import { fetchUSMarketCsv } from "./usStockMarket.ts";
import { readHoldingDailyHistory } from "./holdingDailyLevels.ts";
import { reviewDailyClose, reviewedDailyBars } from "./dailyCloseReview.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { sharedDaily } from "./marketSnapshotCache.ts";
import { marketCadence } from "./marketCadence.ts";
import { isUSExtendedSession } from "./usMinuteSession.ts";
import { collectSession, type SessionEvidence } from "./monitorTape.ts";
import { fetchRegularTrade, fetchUSSessionTrade } from "./usSessionTrade.ts";
import { equitySessionClose, isObservedRegularClose, needsCnCloseMinute, previousEquitySessions } from "./equitySessions.ts";
import { exchangeClock, hasQuotePrice, provisionalProfitReason, sessionHoldingProfit, staleTradingQuote, unresolvedQuoteConflict,
  type QuoteEvidence } from "./quoteEvidence.ts";
import { buildSignalObservation, type SignalObservation } from "./holdingSignalTimeline.ts";
import { inspectDailySignals } from "./signalEvidence.ts";
import { marketOf, stockStorageKey, type StockMarket } from "./security.ts";
import type { StockHolding } from "./holdings.ts";
import { attributeDay, positionDayEvidence } from "./holdingTrades.ts";

export function monitorCadence(market: StockMarket, now: Date) {
  const clock = marketCadence(market, now);
  return market === "US" && isUSExtendedSession(clock.session) ? { ...clock, interval: 60_000 } : clock;
}

// Preview the ex-date reference even if the regular quote still describes
// yesterday. Never credit that distribution to yesterday or to the pay date.
function distributionEvidence(stock: StockHolding, view: PortfolioQuote, now: Date, verifiedCloseDate: string, profitIncluded: boolean) {
  const clock = exchangeClock("US", now);
  const date = clock.time >= "20:00:00"
    ? new Date(Date.parse(clock.date) + 86_400_000).toISOString().slice(0, 10) : clock.date;
  const notices = exchangeCorrections(stock.code);
  const event = notices.find(action => action.date === date)
    ?? view.dailyHistory?.actions?.find(action => action.date === date)
    ?? notices.find(action => action.scheduledPayDate === clock.date)
    ?? view.priceReview?.action;
  if (!event?.cash) return;
  const previousSession = previousEquitySessions("US", event.date, 1)[0];
  const review = view.priceReview?.action?.date === event.date && !view.priceReview.issue ? view.priceReview : undefined;
  const priorVerified = verifiedCloseDate === previousSession && view.date === previousSession && !view.quoteRefreshFailed;
  const raw = review?.rawPrevious ?? (priorVerified ? view.price : null);
  const reference = raw && view.price && actionReturn(view.price, raw, event)?.reference;
  const exDay = view.date === event.date;
  const shares = exDay && profitIncluded && review?.result && raw && view.price
    ? attributeDay(stock, event.date, view.price, raw, review.result.change)?.overnight : undefined;
  return {
    source: event.source, exDate: event.date, previousSession, rawPreviousClose: raw,
    exReference: reference ? Number(reference.toFixed(10)) : null,
    cashPerOldShare: event.cash, scheduledPayDate: event.scheduledPayDate ?? null, actualCashReceived: null,
    eligibleOvernightShares: shares ?? null, theoreticalGrossCash: shares == null ? null : shares * event.cash,
    includedInDayProfit: shares != null && shares > 0,
  };
}

const empty: PortfolioQuote = {
  status: "idle", partial: false, candles: [], price: null, previousClose: null, change: null, changePct: null,
  open: null, high: null, low: null, volume: null, amount: null, turnoverPct: null, date: "", time: "",
  marketStatus: "", source: "", error: "", score: null, intent: null, predictionStatus: "idle", prediction: null,
  newsItems: [], newsStatus: "idle", newsError: "", technicalSignal: null,
};

export function parseMonitorDaily(body: string, stock: StockHolding, now: Date) {
  const market = marketOf(stock);
  const dataset = parseMarketCsv(body);
  if (dataset.skipped || dataset.codes.length !== 1 || dataset.codes[0] !== stock.code) throw new Error("日 K 证券或行不匹配");
  const candles = aggregateCandles(dataset.rows, stock.code, "1d");
  const source = (market === "US" ? "新浪美股" : "新浪公开行情") + " · " + dataset.dataLevel;
  const history = readHoldingDailyHistory(dataset, stock.code, market, source, now.toISOString(), body);
  if (!candles.length || history.priceBasis !== "不复权" || !history.observedAt || history.covered === false
    || candles.some(bar => !history.bars.has(bar.date))) throw new Error("原始日 K 待核验");
  const factorStart = market === "CN" ? parseCsvRecords(body.split(/\r?\n/, 1)[0])[0]
    ?.find(cell => cell.startsWith("复权因子起日="))?.split("=")[1] : undefined;
  return { history: { ...history, factorStart }, candles, guides: calculateIndicators(candles).guidePoints };
}

type Daily = ReturnType<typeof parseMonitorDaily>;
type QuoteWatermark = Pick<QuoteEvidence, "date" | "time" | "crossCheck" | "quoteKind">;
const dailyCache = new Map<string, { data: Daily; at: number; session: string }>();

async function loadDaily(stock: StockHolding, signal: AbortSignal) {
  const market = marketOf(stock);
  const key = stockStorageKey(stock);
  const now = new Date();
  const { date, session, settling } = monitorCadence(market, now);
  const stamp = date + session + settling;
  const prior = dailyCache.get(key);
  if (prior?.session === stamp && now.getTime() - prior.at < (settling ? 15_000 : 120_000)) return prior.data;
  const input = { code: stock.code, days: 180, kind: "stock" };
  const csv = await sharedDaily(market, input, signal, () => market === "CN"
    ? fetchRemoteMarketCsv(normalizeRemoteMarketRequest(input), signal) : fetchUSMarketCsv(input, signal));
  signal.throwIfAborted();
  const data = parseMonitorDaily(csv, stock, new Date());
  if (prior && (prior.data.history.dataAt > data.history.dataAt || prior.data.history.observedAt > data.history.observedAt))
    throw new Error("日 K 倒退");
  dailyCache.delete(key);
  dailyCache.set(key, { data, at: now.getTime(), session: stamp });
  if (dailyCache.size > 64) dailyCache.delete(dailyCache.keys().next().value!);
  return data;
}

export function evaluateHolding(stock: StockHolding, snapshot: SharedRealtimeSnapshot | null, daily: Daily | null, now: Date,
  watermark?: QuoteWatermark, distribution?: DistributionDay) {
  const key = stockStorageKey(stock), market = marketOf(stock);
  const clock = monitorCadence(market, now);
  // A scheduled capture starts a fresh feed. Carry forward a disputed print
  // before deriving valuation, signals and feed labels from a single-source retry.
  if (watermark && snapshot && !("quoteUnavailable" in snapshot) && unresolvedQuoteConflict(watermark, snapshot)) {
    snapshot = { ...snapshot, crossCheck: watermark.crossCheck };
  }
  const raw: PortfolioQuote = snapshot ? applyPortfolioSnapshot(empty, snapshot, market)
    : { ...empty, status: "error", quoteRefreshFailed: true, realtimeFetch: "error" };
  const quote = { ...raw, candles: daily?.candles ?? [], dailyHistory: daily?.history,
    dailyFetch: daily ? "ready" as const : "error" as const };
  const close = reviewDailyClose(daily?.history, quote, market, now);
  const view = reviewPortfolioPrices({ [key]: quote }, { [key]: stock }, now)[key];
  const feeds = describePortfolioFeeds(view, market, now);
  const issues = [...new Set([view.priceReview?.issue, view.profitPending,
    close.conflict || close.pendingUSClose ? close.reason : "", !daily ? "日 K 未取得" : "",
    daily?.history.unverifiedDates?.length || daily?.history.adjustmentGap ? "历史价格口径待核验" : ""].filter(Boolean))];
  const current = quote.date === clock.date && !!equitySessionClose(market, quote.date)
    && quote.realtimeFetch === "ready" && !staleTradingQuote(quote, market, now);
  const allowed = daily && current && !issues.length && !view.retainedClose && !view.quoteRefreshFailed;
  // A missing minute bar pauses signals but does not erase an independent
  // live quote. Only the server monitor can persist execution metadata.
  const book = current && market === "CN" && snapshot && !("quoteUnavailable" in snapshot)
    ? captureMinuteBook(view.book, snapshot, daily?.history, distribution, now) : undefined;
  const observations: SignalObservation[] = [];
  const minutes = currentMinuteSignals(view);
  const continuous = quote.minuteFetch?.status === "ready" && !!quote.minuteSignals?.count
    && quote.minuteSignals.firstTime === "09:31" && !quote.minuteSignals.minuteIssue;
  const minuteOK = continuous && (feeds.minute.state === "ready" || feeds.minute.state === "close");
  if (allowed && minutes && minuteOK) {
    const minute = buildSignalObservation(key, "1m", minutes);
    if (minute) {
      annotateMinuteObservation(minute, view, market);
      observations.push(minute);
    }
  }
  if (daily && allowed && daily.history.dataAt === quote.date) {
    const bars = reviewedDailyBars(daily.candles, daily.history, market, close);
    const series = inspectDailySignals(bars, daily.guides, market, quote, daily.history.source, undefined, now, close.verified);
    const observation = buildSignalObservation(key, "1d", series);
    if (observation) observations.push(observation);
  }
  const attribution = positionDayEvidence(stock, view.date);
  const earnings = earningsView(view);
  const profit = attribution.issue ? null : sessionHoldingProfit(stock, earnings);
  const profitIssue = earnings.priceReview?.issue || attribution.issue || provisionalProfitReason(earnings)
    || (profit == null ? "缺少已核验的交易日盈亏依据" : undefined);
  const last = quote.minuteCandles?.at(-1);
  const bar = daily?.history.bars.get(quote.date);
  const candle = daily?.candles.findLast(b => b.date === quote.date);
  const amount = snapshot && !("quoteUnavailable" in snapshot) && !snapshot.amountEstimated && quote.amount && quote.amount > 0
    ? quote.amount : null;
  const independent = quote.crossCheck?.secondary;
  const priceVerified = close.verified || (close.postClose && !close.conflict && quote.date === close.date
    && quote.crossCheck?.status === "matched" && !!independent && independent.date === quote.date && independent.code === stock.code
    && independent.price === quote.price && independent.time === equitySessionClose(market, quote.date)
    && Date.parse(independent.fetchedAt) <= now.valueOf() && isObservedRegularClose(quote, market, exchangeClock(market, now)));
  const dailyAmount = candle && !candle.amountEstimated && !candle.amountOutOfRange && candle.amount > 0 ? candle.amount : null;
  return {
    observations,
    snapshot: {
      risk: monitorRiskEvidence(view),
      earnings: closeEvidence(earnings, market, now),
      closeMinutePending: market === "CN" && quote.realtimeFetch === "ready" && !close.conflict
        && needsCnCloseMinute(quote, now) || undefined,
      date: quote.date, time: quote.time, fetchedAt: quote.fetchedAt, price: view.price, rawPrice: quote.price, quoteKind: quote.quoteKind,
      usExtended: quote.usExtended, amount,
      tape: undefined as SessionEvidence | undefined,
      regularTrade: undefined as Awaited<ReturnType<typeof fetchRegularTrade>>,
      previousClose: view.previousClose, changePct: view.changePct, volume: quote.volume, source: quote.source,
      profit: profitIssue ? null : profit, estimatedProfit: profitIssue ? profit : null, profitIssue, attribution,
      quality: {
        valuation: hasQuotePrice(view) ? "verified" : "unavailable",
        dayProfit: profit == null ? "unavailable" : profitIssue ? "provisional" : "verified",
        minute: feeds.minute.state, continuous, book: book ? "observed" : "unavailable",
        minuteSignal: observations.some(row => row.period === "1m"), dailySignal: observations.some(row => row.period === "1d"),
        issues,
      },
      evidence: {
        valuation: view.valuationProof,
        dayProfit: view.returnQuote?.proof,
        distribution: market === "US" ? distributionEvidence(stock, view, now, close.verified ? close.date : "", !profitIssue) : undefined,
        feeds, book, crossCheck: quote.crossCheck, close: { priceVerified, verified: close.verified, conflict: close.conflict, reason: close.reason,
          dailyPrice: bar?.close, minutePrice: last?.close,
          daily: bar && { ...bar, amount: dailyAmount, observedAt: daily?.history.observedAt, source: daily?.history.source },
          volumeFinal: close.verified && !!bar?.volume && bar.volume === quote.volume,
          amountFinal: close.verified && !!dailyAmount && dailyAmount === amount },
        minuteCoverage: minuteCoverage(market, snapshot),
        minuteCount: quote.minuteSignals?.count ?? 0, firstMinute: quote.minuteSignals?.firstTime,
        lastMinute: last?.time, minuteFetchedAt: quote.minuteFetchedAt,
      },
    },
  };
}

export async function collectHolding(stock: StockHolding, signal: AbortSignal, watermark?: QuoteWatermark, priorTape?: SessionEvidence) {
  // Invoke the same provider routes and feed validation without a loopback HTTP
  // fetch. Never share an in-flight request across Worker execution contexts.
  const feed = createRealtimeFeed(async (url, init) => {
    const req = new Request("https://monitor.invalid" + String(url), init);
    return marketOf(stock) === "US" ? usRealtime(req) : cnRealtime(req);
  }, 18_000);
  const deadline = createRequestDeadline(signal, 20_000);
  try {
    const [snapshot, daily, distribution, tape, regularTrade] = await Promise.all([
      feed.request(stock, deadline.signal).catch(() => null),
      deadline.run(() => loadDaily(stock, deadline.signal)).catch(() => null),
      marketOf(stock) === "CN" ? fetchDistributionDay(deadline.signal).catch(() => undefined) : undefined,
      marketOf(stock) === "US" ? collectSession(stock.code, deadline.signal, priorTape).catch(() => undefined) : undefined,
      marketOf(stock) === "US" ? fetchRegularTrade(stock.code, deadline.signal) : undefined,
    ]);
    // If even the regular fallback failed there is no complete feed snapshot.
    // Keep a venue trade independently, without inventing a valuation.
    const trade = !snapshot && marketOf(stock) === "US" ? await fetchUSSessionTrade(stock.code, deadline.signal) : undefined;
    signal.throwIfAborted();
    const result = evaluateHolding(stock, snapshot, daily, new Date(), watermark, distribution);
    result.snapshot.tape = tape;
    result.snapshot.regularTrade = regularTrade;
    if (trade) result.snapshot.usExtended = trade;
    return result;
  } finally { deadline.dispose(); }
}
