import { readBoundedText } from "./boundedText.ts";
import { summarizeStrategySamples, type StrategySample, type StrategySamples } from "./strategyEvidence.ts";
import { readScan, writeScan } from "./scanPersistence.ts";
import { sameScreenerSession, sameUSScoreSession, usScoreDate } from "./screenerSession.ts";
import { historyWarnings, rankPhaseOpportunities } from "./scanRanking.ts";
import { usIndexEvidence } from "./usMarketIndexes.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { dailySignalBars } from "./dailyFinality.ts";
import { dailyReviewSession } from "./holdingDailyLevels.ts";
import { equitySessionClose, equitySessionLabel, previousEquitySessions } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { marketNumber, matchesCnSeries, validCnPrices, validMarketDay, validMarketTime } from "./cnMarketValidation.ts";
import { cnListVenue } from "./screenerAssessment.ts";
import { fundObjectives } from "./usFundProfiles.ts";
import { isUSStockSymbol } from "./security.ts";
import { fetchGlobalIndexFeed, type GlobalIndexFeed } from "./globalIndexes.ts";
import { emptyFinancialDataset, type FinancialDataset } from "./financials.ts";
import { buildFinancialAnalysis, isDisclosedReport } from "./financialAnalysis.ts";
import { calculateIndicators, type Candle, type IntentAnalysis } from "./market.ts";
import { backtestGuideSignals, calculateRiskMetrics } from "./research.ts";
import { buildStockScore, stockScoreModelVersion } from "./stockScore.ts";
import { fetchUSFinancials } from "./usStockFinancials.ts";
import { fetchUSDailyRows } from "./usStockMarket.ts";
import { adjustUSDailyRows } from "./usCorporateActions.ts";
import { recordScanFailures, sampleQuotes, scanStage, ScanPriceBasisError } from "./screenerScan.ts";
import { ExpiredScan, openQuoteScan, type QuoteScan } from "./screenerCheckpoint.ts";
import type {
  ScanProgress,
  ScanReporter,
  ScreenerFeed,
  ScreenerMarket,
  ScreenerSampling,
  ScreenerOpportunity,
  ScreenerRecommendation,
  ScreenerSecurityType,
  ScreenerSnapshot,
  ScreenerStrategyEvidence,
  ScreenerStructure,
  ScreenerTheme,
} from "./screenerTypes.ts";

const cnListEndpoint = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData";
const cnCountEndpoint = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeStockCount";
const cnDailyEndpoint = "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData";
const usListEndpoint = "https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20_trendsight=/US_CategoryService.getList";
const eastmoneyEndpoint = "https://push2ex.eastmoney.com";
const eastmoneyFinancialEndpoint = "https://datacenter-web.eastmoney.com/api/data/v1/get";
const maxResponseBytes = 2 * 1024 * 1024;
const cacheTtlMs: Record<ScreenerMarket, number> = { CN: 90_000, US: 120_000 };
const maxStaleFeedMs = 15 * 60_000;
const staleRetryTtlMs = 20_000;
export const screenerModelVersion = "rules-2026.12.3";
const historyWindowDays = 90;
const defaultRiskPerTradePercent = .5;
const cache = new Map<ScreenerMarket, { value: ScreenerFeed; expiresAt: number; owner?: string }>();
// Cache only a fully reconciled, completed supplement. The scan token is
// resolved against the current session before lookup and has a fixed expiry.
const scoredBatches = new Map<string, { expires: number; value: ScreenerFeed }>();
const lastCompleted = new Map<ScreenerMarket, ScreenerFeed>();
export const screenerRequestTimeoutMs = 25_000;
const researchFinancialCache = new Map<string, { rows: Array<Record<string, unknown>>; expiresAt: number }>();
const researchUSFinancialCache = new Map<string, { value: FinancialDataset; expiresAt: number }>();
const researchFinancialTtlMs = 30 * 60_000;

// Expiry alone does not evict untouched symbols in long-running scans.
function rememberResearch<T extends { expiresAt: number }>(cache: Map<string, T>, key: string, value: T, limit: number) {
  const now = Date.now();
  for (const [id, item] of cache) if (item.expiresAt <= now) cache.delete(id);
  cache.delete(key);
  if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

type CNQuote = {
  symbol: string;
  code: string;
  name: string;
  price: number;
  change: number;
  previousClose: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
  marketCap: number;
  floatMarketCap: number;
  turnover: number;
  tickTime: string;
  capturedAt?: string;
  tradeDate?: string;
};

type USQuote = {
  symbol: string;
  name: string;
  englishName: string;
  exchange: string;
  category: string;
  price: number;
  change: number;
  previousClose: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  volume: number;
  amount: number;
  marketCap: number;
};

type DailyRow = {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
};

type LimitPoolItem = {
  code: string;
  name: string;
  price: number;
  change: number;
  amount: number;
  floatMarketCap: number;
  turnover: number;
  streak: number;
  firstLimit: number;
  lastLimit: number;
  sealFund: number;
  burstCount: number;
  sector: string;
  limitPrice: number;
};

type LimitPool = { tradeDate: string; total: number; items: LimitPoolItem[] };

type AnalysisSeed = {
  evaluationDate?: string;
  market: ScreenerMarket;
  symbol: string;
  name: string;
  exchange: string;
  price: number;
  change: number;
  previousClose: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
  marketCap: number;
  turnover: number;
  sector: string;
  themes: string[];
  streak: number;
  firstLimit?: string;
  sealStrength?: number;
  limitDetail?: ScreenerOpportunity["limitDetail"];
  securityType: ScreenerSecurityType;
  qualityTier: "standard" | "expanded";
  wasYesterdayLimit: boolean;
  isCurrentLimit: boolean;
  limitStatus?: ScreenerOpportunity["limitStatus"];
};

export async function fetchScreenerFeed(market: ScreenerMarket, signal?: AbortSignal, force = false, onProgress?: ScanReporter, batch?: string[], request?: Request): Promise<ScreenerFeed> {
  signal?.throwIfAborted();
  const round = request?.headers.has("X-TrendSight-Round");
  const scan = (!batch || round) && request ? await openQuoteScan(market, request, signal ?? request.signal) : undefined;
  signal?.throwIfAborted();
  const now = Date.now();
  const frozen = scan?.frozen && batch ? scan.describe() : undefined;
  const prefix = scan && !scan.owner.endsWith("/local") ? [scan.owner, market, screenerModelVersion].join("/") : undefined;
  const root = prefix && prefix + "/latest";
  if (root && round && !batch && !force && !scan?.resumedFrom && request?.headers.get("X-TrendSight-Recover") === "1") {
    const saved = await readScan<ScreenerFeed>(root);
    const point = saved?.diagnostics.round;
    if (saved && point && Date.now() < Date.parse(point.expiresAt) && point.completedPages === point.totalPages
      && (market !== "US" || (sameUSScoreSession(point.startedAt, new Date(now)) && saved.tradeDate === usScoreDate(new Date(now))))) {
      // An evicted or incomplete quote snapshot cannot back a recovered ranking.
      const headers = new Headers(request.headers);
      headers.set("X-TrendSight-Round", point.token);
      try {
        const previous = await openQuoteScan(market, new Request(request.url, { headers }), signal ?? request.signal);
        if (previous.describe()?.expiresAt === point.expiresAt) return saved;
      } catch (error) { if (!(error instanceof ExpiredScan)) throw error; }
    }
  }
  const batchKey = frozen && [prefix ?? "local", frozen.token, batch!.join(",")].join(":");
  if (batchKey) {
    for (const [key, entry] of scoredBatches) if (entry.expires <= now) scoredBatches.delete(key);
    const completed = scoredBatches.get(batchKey);
    if (completed) return structuredClone(completed.value);
    if (prefix && frozen) {
      const stored = await readScan<ScreenerFeed>(batchKey);
      signal?.throwIfAborted();
      if (stored?.diagnostics.round?.token === frozen.token && Date.now() < Date.parse(frozen.expiresAt)
        && (!stored.diagnostics.sampling?.failedHistory.length || request?.headers.get("X-TrendSight-Recover") === "1")) return stored;
    }
  }
  const activeCache = () => {
    const entry = cache.get(market);
    if (!entry || (entry.owner && entry.owner !== scan?.owner)) return;
    const checkedAt = Date.now();
    if (!sameScreenerSession(market, entry.value.fetchedAt, new Date(checkedAt))) return;
    if (entry.value.delivery === "fallback" && checkedAt - Date.parse(entry.value.fetchedAt) > maxStaleFeedMs) return;
    const point = entry.value.diagnostics.checkpoint;
    if (point && (Date.parse(point.expiresAt) <= checkedAt
      || exchangeClock(market, new Date(point.startedAt)).date !== exchangeClock(market, new Date(checkedAt)).date)) return;
    return entry;
  };
  const cached = activeCache();
  if (!round && !batch && !scan?.resumedFrom && !force && cached && cached.expiresAt > now) return cached.value;
  // Only completed snapshots cross request boundaries. Workerd I/O and cancellation
  // belong to the request that started them, so never share in-flight promises.
  const deadline = createRequestDeadline(signal, screenerRequestTimeoutMs);
  let stage: ScanProgress["stage"] = "准备报价";
  const report: ScanReporter = (progress) => {
    stage = progress.stage;
    if (!deadline.signal.aborted) onProgress?.(progress);
  };
  try {
    report({ stage });
    const value = await deadline.run(() => market === "CN" ? buildCNFeed(deadline.signal, report, batch, scan) : buildUSFeed(deadline.signal, report, batch, scan));
    deadline.signal.throwIfAborted();
    if (value.diagnostics.sampling?.researchTimedOut) {
      value.diagnostics.incomplete = true;
      value.diagnostics.warnings.push("八维研究超时，仅展示已完成的评分");
    }
    const basisExcluded = value.diagnostics.sampling?.basisExcluded;
    if (basisExcluded?.length) {
      value.diagnostics.incomplete = true;
      value.diagnostics.warnings.push(`价格口径待核验 · 报价日期、权益事件或原始日 K 价量异常，未评分 ${basisExcluded.join("、")}`);
    }
    // A resumed universe spans snapshots. Re-score from fresh histories but
    // never publish it as the market-wide fresh result for another request.
    if (batch) {
      if (frozen && Date.now() >= Date.parse(frozen.expiresAt)) throw new ExpiredScan();
      if (scan?.frozen) value.diagnostics.round = scan.describe();
      if (frozen && batchKey && Date.now() < Date.parse(frozen.expiresAt)
        && !value.diagnostics.failedHistoryCount && !value.diagnostics.sampling?.researchTimedOut
        && value.opportunities.length === batch.length && batch.every(code => value.opportunities.some(row => row.symbol === code))) {
        if (scoredBatches.size >= 24) scoredBatches.delete(scoredBatches.keys().next().value!);
        scoredBatches.set(batchKey, { expires: Date.parse(frozen.expiresAt), value: structuredClone(value) });
      }
      // Interrupted automatic scans can also recover the successful portion of
      // a mixed batch. A deliberate retry bypasses incomplete results.
      if (prefix && frozen && batchKey && value.opportunities.length && !value.diagnostics.sampling?.researchTimedOut)
        await writeScan(batchKey, value, Date.parse(frozen.expiresAt), deadline.signal);
      return value;
    }
    if (scan?.resumedFrom) {
      value.diagnostics.resumedFrom = scan.resumedFrom;
      value.diagnostics.warnings.push("续扫合并了不同采集时点的报价，已重新获取候选日 K 并独立排名");
      value.quoteStatus = "续扫 · 跨时点报价 · " + value.quoteStatus;
    }
    if (round && scan) {
      const point = await scan.persist();
      deadline.signal.throwIfAborted();
      // An oversized page might have been usable for this response but
      // absent from the saved set. Never award a token for a different pool.
      if (point?.completedPages === value.diagnostics.requestedPageCount - value.diagnostics.failedPageCount) {
        value.diagnostics.round = point;
        if (root && point.completedPages === point.totalPages)
          await writeScan(root, value, Date.parse(point.expiresAt), deadline.signal);
      } else {
        value.diagnostics.roundUnavailable = true;
        value.diagnostics.incomplete = true;
        value.diagnostics.warnings.push("未能保存本轮全部已读报价，仅供回看。请刷新后再补评、核验或留存排名");
      }
      // History retries use the same round. Resuming pages would reset the ranking.
      if (value.diagnostics.failedPageCount) value.diagnostics.checkpoint = point;
      // A session token must never enter the shared feed cache.
      return value;
    }
    if (scan && (value.diagnostics.failedPageCount || value.diagnostics.sampling?.failedHistory.length)) {
      value.diagnostics.checkpoint = await scan.persist();
      deadline.signal.throwIfAborted();
    } else scan?.finish();
    if (scan?.resumedFrom) {
      // Do not replay the earlier incomplete result after a successful resume.
      const previous = activeCache()?.value.diagnostics.checkpoint;
      if (previous && previous.token === request?.headers.get("X-TrendSight-Resume")) cache.delete(market);
      return value;
    }
    const latest = cache.get(market);
    if (!latest || Date.parse(value.fetchedAt) >= Date.parse(latest.value.fetchedAt)) {
      const delayed = market === "US" && value.tradeDate !== usScoreDate(new Date(now));
      cache.set(market, { value, expiresAt: Date.now() + (value.diagnostics.incomplete || delayed ? staleRetryTtlMs : cacheTtlMs[market]),
        owner: value.diagnostics.checkpoint ? scan?.owner : undefined });
    }
    const completed = lastCompleted.get(market);
    if (!value.diagnostics.incomplete && (!completed || value.fetchedAt >= completed.fetchedAt)) lastCompleted.set(market, value);
    return value;
  } catch (reason) {
    deadline.signal.throwIfAborted();
    if (round || batch || scan?.resumedFrom) throw reason;
    const latest = activeCache();
    if (latest && latest !== cached && latest.expiresAt > Date.now()) return latest.value;
    const fallback = lastCompleted.get(market);
    const cachedAt = fallback ? Date.parse(fallback.fetchedAt) : Number.NaN;
    const checkedAt = Date.now();
    if (!fallback || !sameScreenerSession(market, fallback.fetchedAt, new Date(checkedAt))
      || checkedAt - cachedAt > maxStaleFeedMs) throw reason;
    const value: ScreenerFeed = {
      ...fallback,
      delivery: "fallback",
      quoteStatus: `缓存快照 · ${fallback.quoteStatus}`,
      diagnostics: { ...fallback.diagnostics, delayed: true, failedStage: stage },
    };
    cache.set(market, { value, expiresAt: Date.now() + staleRetryTtlMs });
    return value;
  } finally {
    deadline.cancel();
    deadline.dispose();
  }
}

export function normalizeScreenerMarket(value: unknown): ScreenerMarket {
  return String(value ?? "CN").toUpperCase() === "US" ? "US" : "CN";
}

export function parseCNListResponse(body: string): CNQuote[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("A股行情列表无法解析");
  }
  if (!Array.isArray(payload)) return [];
  return payload.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    if ((typeof item.code !== "string" && typeof item.code !== "number") || typeof item.symbol !== "string") return [];
    const code = String(item.code).trim();
    const symbol = item.symbol.trim().toLowerCase();
    const tickTime = typeof item.ticktime === "string" ? item.ticktime.trim() : "";
    if ((item.ticktime != null && typeof item.ticktime !== "string") || (tickTime && !validMarketTime(tickTime))) return [];
    const venue = cnListVenue(code);
    const price = marketNumber(item.trade);
    const change = marketNumber(item.changepercent);
    const previousClose = marketNumber(item.settlement);
    const open = marketNumber(item.open);
    const high = marketNumber(item.high);
    const low = marketNumber(item.low);
    const volume = marketNumber(item.volume);
    const amount = marketNumber(item.amount);
    const turnover = marketNumber(item.turnoverratio);
    const rawDay = item.tradeDate ?? item.day ?? "";
    if (typeof rawDay !== "string" && typeof rawDay !== "number") return [];
    const rawDate = String(rawDay).trim();
    const tradeDate = normalizeTradeDate(rawDate);
    // Quote lookup uses the numeric code, while the history request uses the
    // exchange-prefixed symbol. Never join different securities across them.
    if (!venue || symbol !== venue + code
      || (rawDate && !tradeDate) || price == null || price <= 0 || change == null
      || previousClose == null || previousClose <= 0 || volume == null || !Number.isSafeInteger(volume) || volume < 0
      || amount == null || amount < 0 || turnover == null || turnover < 0
      || open == null || high == null || low == null || !validCnPrices(open, high, low, price)) return [];
    return [{
      symbol,
      code,
      name: String(item.name ?? code).trim() || code,
      price,
      change,
      previousClose, open, high, low, volume, amount,
      marketCap: nonNegativeNumber(item.mktcap) * 10_000,
      floatMarketCap: nonNegativeNumber(item.nmc) * 10_000,
      turnover,
      tickTime,
      tradeDate,
    }];
  });
}

function positiveQuoteField(value: unknown) {
  const n = marketNumber(value);
  return n != null && n > 0 ? n : null;
}

export function parseUSListResponse(body: string): { count: number; quotes: USQuote[]; invalidCount?: number } {
  const start = body.indexOf("({");
  const end = body.lastIndexOf("})");
  if (start < 0 || end <= start) throw new Error("美股行情列表无法解析");
  let payload: unknown;
  try {
    payload = JSON.parse(body.slice(start + 1, end + 1));
  } catch {
    throw new Error("美股行情列表无法解析");
  }
  const root = payload as { count?: unknown; data?: unknown; error?: unknown };
  if (!Array.isArray(root?.data) || (root.error && root.error !== "0")) throw new Error("美股行情列表缺少数据");
  const rows = root.data;
  const quotes = rows.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    const symbol = typeof item.symbol === "string" ? item.symbol.trim().toUpperCase() : "";
    const price = marketNumber(item.price);
    const change = marketNumber(item.chg);
    const volume = marketNumber(item.volume);
    const open = positiveQuoteField(item.open);
    const high = positiveQuoteField(item.high);
    const low = positiveQuoteField(item.low);
    if (!/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol) || price == null || price <= 0 || change == null
      || volume == null || !Number.isSafeInteger(volume) || volume < 0 || !Number.isFinite(price * volume)
      || (high != null && high < Math.max(price, open ?? price))
      || (low != null && low > Math.min(price, open ?? price))) return [];
    return [{
      symbol,
      name: String(item.cname ?? "").trim() || String(item.name ?? "").trim() || symbol,
      englishName: String(item.name ?? "").trim(),
      exchange: normalizeUSExchange(item.market),
      category: String(item.category ?? "").trim(),
      price,
      change,
      // The movers list is a filter. Missing OHLC is not a flat session.
      previousClose: positiveQuoteField(item.preclose),
      open, high, low,
      volume,
      amount: price * volume,
      marketCap: positiveQuoteField(item.mktcap) ?? 0,
    }];
  });
  const invalidCount = rows.length - quotes.length;
  return { count: Math.max(0, Math.floor(finiteNumber(root.count))), quotes, ...(invalidCount && { invalidCount }) };
}

export function parseCNDailyResponse(body: string, expectedSymbol?: string): DailyRow[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("A股日线数据无法解析");
  }
  if (!Array.isArray(payload)) throw new Error("A股日线服务未返回列表");
  let previous = "";
  return payload.map((raw) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    if (expectedSymbol && !matchesCnSeries(item, expectedSymbol)) throw new ScanPriceBasisError("日 K 与请求证券不一致");
    const stamp = item.day ?? item.date;
    if (typeof stamp !== "string" || !/^\d{4}-\d{2}-\d{2}(?:[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/.test(stamp))
      throw new ScanPriceBasisError("日 K 时间格式异常");
    const date = stamp.slice(0, 10);
    const open = marketNumber(item.open);
    const high = marketNumber(item.high);
    const low = marketNumber(item.low);
    const close = marketNumber(item.close);
    const volume = marketNumber(item.volume);
    // Dropping a bad bar silently shifts every rolling high and volume window.
    if (!validMarketDay(date) || date <= previous || equitySessionClose("CN", date) === null
      || open == null || close == null || high == null || low == null
      || !validCnPrices(open, high, low, close) || volume == null || volume < 0
      || !Number.isSafeInteger(volume) || !Number.isFinite(close * volume))
      throw new ScanPriceBasisError("日 K 日期、价格区间或成交量异常");
    previous = date;
    return { date, open, high, low, close, volume, amount: close * volume };
  });
}

export function scoreScreenerOpportunity(
  seed: AnalysisSeed, rows: DailyRow[], benchmarkReturn20: number | null = null, comparablePrice = true,
): ScreenerOpportunity {
  if (rows.length < 20) throw new Error(`${seed.symbol} 日线样本不足`);
  const closes = rows.map((row) => row.close);
  const latest = rows.at(-1)!;
  const evaluationDate = seed.evaluationDate || latest.date;
  const history = rows.filter(row => row.date < evaluationDate);
  if (history.length < 19 || rows.some((row, i) => row.date > evaluationDate || (i > 0 && row.date <= rows[i - 1].date)))
    throw new Error(`${seed.symbol} 日线样本不足或日期顺序异常`);
  const previousRows = history.slice(-5);
  const price = seed.price || latest.close;
  const ma5 = average(closes.slice(-5));
  const ma10 = average(closes.slice(-10));
  const ma20 = average(closes.slice(-20));
  const highPoint = (days: number) => history.slice(-days).reduce((peak, row) => row.high >= peak.high ? row : peak);
  const previous20High = highPoint(20).high;
  const previous60High = highPoint(60).high;
  const highs = [20, 60].filter(days => history.length >= days).map(days => {
    const { date, high } = highPoint(days);
    return { days, date, high, comparison: price > high ? "突破" : price === high ? "触及" : price >= high * .998 ? "接近" : "未突破" };
  });
  const volumeBase = average(previousRows.map((row) => row.volume));
  if (!Number.isFinite(volumeBase) || volumeBase <= 0 || !Number.isFinite(seed.volume) || seed.volume < 0)
    throw new ScanPriceBasisError("量比缺少有效的成交量基数");
  const volumeRatio = seed.volume / volumeBase;
  const closePosition = seed.high > seed.low ? ((price - seed.low) / (seed.high - seed.low)) * 100 : 100;
  const return5 = percentChange(price, history.at(-5)?.close ?? rows[0].close);
  const return20 = history.length >= 20 ? percentChange(price, history.at(-20)!.close) : null;
  if (!Number.isFinite(benchmarkReturn20)) benchmarkReturn20 = null;
  const relativeStrength20 = benchmarkReturn20 != null && comparablePrice && return20 != null && latest.date === evaluationDate
    ? return20 - benchmarkReturn20 : null;
  const gap = percentChange(seed.open, seed.previousClose);
  const breakout20 = history.length >= 20 && price > previous20High;
  const breakout60 = history.length >= 60 && price > previous60High;
  const atr = averageTrueRange(rows.slice(-16));
  const atrPct = price > 0 ? atr / price * 100 : 0;
  const ma5Distance = ma5 > 0 ? percentChange(price, ma5) : 0;
  const phaseAnalysis = assessMarketPhases(seed, rows, {
    price,
    ma5,
    ma10,
    ma20,
    breakout20,
    breakout60,
    volumeRatio,
    closePosition,
    return5,
    return20,
    benchmarkReturn20,
    relativeStrength20,
    atrPct,
  });

  const strengthScore = clamp(48 + seed.change * 3 + (closePosition - 50) * .32 - Math.max(0, gap - seed.change) * 1.4, 0, 100);
  const trendScore = clamp(42 + (price > ma5 ? 12 : -8) + (ma5 > ma10 ? 11 : -5) + (ma10 > ma20 ? 11 : -5) + (return20 ?? 0) * 1.15 + (breakout20 ? 12 : 0), 0, 100);
  const volumeScore = clamp(40 + Math.min(volumeRatio, 3) * 20 + (seed.change > 0 ? 8 : -8) - Math.max(0, volumeRatio - 4) * 8, 0, 100);
  const momentumScore = clamp(46 + return5 * 2 + (return20 ?? 0) * .65 + (breakout20 ? 11 : 0) + (breakout60 ? 7 : 0), 0, 100);
  const contextScore = clamp(52 + Math.min(seed.streak, 3) * 6 + (seed.isCurrentLimit ? 10 : 0) + (seed.wasYesterdayLimit ? 4 : 0), 0, 100);
  const riskFactors = [
    { label: "14 日真实波幅", value: `${atrPct.toFixed(1)}%`, points: atrPct * 4 },
    { label: "MA5 乖离", value: `${ma5Distance.toFixed(1)}%`, points: Math.max(0, ma5Distance - 5) * 3 },
    { label: "5 日累计涨幅", value: `${return5.toFixed(1)}%`, points: Math.max(0, return5 - 15) * 1.2 },
    { label: "换手率", value: `${seed.turnover.toFixed(1)}%`, points: Math.max(0, seed.turnover - 12) * 1.15 },
    { label: "连板", value: `${seed.streak} 板`, points: Math.max(0, seed.streak - 2) * 8 },
  ].filter((factor) => factor.points > 0).sort((a, b) => b.points - a.points);
  const rawRisk = 20 + riskFactors.reduce((sum, factor) => sum + factor.points, 0);
  const excess = Math.max(0, rawRisk - 70);
  const risk = Math.round(Math.min(rawRisk, 70) + 29 * excess / (31 + excess));
  const riskPenalty = Math.max(0, risk - 55) * .18;
  const contributions = [
    { label: "强度", points: strengthScore * .2 },
    { label: "趋势", points: trendScore * .25 },
    { label: "量价", points: volumeScore * .18 },
    { label: "动量", points: momentumScore * .22 },
    { label: "事件背景", points: contextScore * .15 },
  ];
  const score = Math.round(clamp(contributions.reduce((sum, item) => sum + item.points, 0) - riskPenalty, 0, 100));
  const confidence = Math.round(clamp(38 + score * .46 - risk * .13, 35, 82));
  const recommendation = recommendationFor(score, risk);

  const baseStrategies = seed.market === "CN"
    ? cnStrategies(seed, { breakout20, volumeRatio })
    : usStrategies(seed, { breakout60, volumeRatio, gap, return20, ma20 });
  const strategies = unique([
    ...baseStrategies,
  ]);
  const signal = signalFor(seed, { breakout20, breakout60, volumeRatio, gap, return20 });
  const reasons = buildReasons(seed, { ma5, ma10, ma20, closePosition, volumeRatio, return5, return20, breakout20, breakout60, gap });
  const risks = buildRisks(seed, { ma5Distance, return5, atrPct, volumeRatio, gap, closePosition });
  const formatPrice = (value: number) => `${seed.market === "CN" ? "¥" : "$"}${value.toFixed(2)}`;
  const stop = Math.max(price - atr * 2, Math.min(price * .97, ma10 * .98));
  const unitRisk = Math.max(price - stop, price * .025);
  const watchLow = risk >= 60 ? Math.max(stop + unitRisk * .35, price - atr) : Math.max(stop + unitRisk * .5, Math.min(price, ma5) * .99);
  const watchHigh = risk >= 60 ? price - atr * .25 : price * 1.005;
  const breakout = Math.max(seed.high, previous20High) * 1.003;
  const normalizedWatchHigh = Math.max(watchLow, watchHigh);
  const plannedEntry = average([watchLow, normalizedWatchHigh]);
  const plannedRisk = Math.max(plannedEntry - stop, price * .01);
  const targetPrices = [price + unitRisk * 1.5, price + unitRisk * 2.5];
  const stopDistancePercent = plannedEntry > 0 ? plannedRisk / plannedEntry * 100 : 0;
  const rewardRisk = plannedRisk > 0 ? (targetPrices[0] - plannedEntry) / plannedRisk : 0;
  const rawPositionPercent = stopDistancePercent > 0 ? defaultRiskPerTradePercent / stopDistancePercent * 100 : 0;
  const positionCap = risk >= 68 ? 8 : risk >= 50 ? 12 : 20;
  const chartRows = rows.slice(-32);

  return {
    market: seed.market,
    symbol: seed.symbol,
    name: seed.name,
    exchange: seed.exchange,
    price,
    currency: seed.market === "CN" ? "CNY" : "USD",
    change: seed.change,
    score,
    risk,
    riskEvidence: { raw: round(rawRisk, 1), penalty: round(riskPenalty, 1), factors: riskFactors.map((factor) => ({ ...factor, points: round(factor.points, 1) })) },
    limitStatus: seed.limitStatus,
    confidence,
    recommendation,
    signal,
    strategies,
    sector: seed.sector,
    themes: seed.themes.length ? seed.themes : [seed.sector],
    streak: seed.streak,
    volumeRatio: round(volumeRatio, 2),
    turnover: round(seed.turnover, 2),
    amount: formatAmount(seed.amount, seed.market),
    amountValue: seed.amount,
    marketCap: seed.marketCap,
    closePosition: round(clamp(closePosition, 0, 100), 1),
    return20: return20 == null ? null : round(return20, 2),
    benchmarkReturn20: benchmarkReturn20 == null ? null : round(benchmarkReturn20, 2),
    relativeStrength20: relativeStrength20 == null ? null : round(relativeStrength20, 2),
    securityType: seed.securityType,
    qualityTier: seed.qualityTier,
    firstLimit: seed.firstLimit,
    sealStrength: seed.sealStrength,
    limitDetail: seed.limitDetail,
    reasons,
    risks,
    scoreContributions: contributions.map(({ label, points }) => ({ label, points: round(points, 1) })),
    factorScores: [
      { label: "强度", value: Math.round(strengthScore) },
      { label: "趋势", value: Math.round(trendScore) },
      { label: "量价", value: Math.round(volumeScore) },
      { label: "动量", value: Math.round(momentumScore) },
    ],
    phaseAnalysis,
    plan: {
      watch: risk >= 68 ? `等待回落至 ${formatPrice(watchLow)} – ${formatPrice(normalizedWatchHigh)}` : `${formatPrice(watchLow)} – ${formatPrice(normalizedWatchHigh)}`,
      breakout: formatPrice(breakout),
      stop: formatPrice(stop),
      targets: `${formatPrice(targetPrices[0])} / ${formatPrice(targetPrices[1])}`,
      watchLow: round(watchLow, 4),
      watchHigh: round(normalizedWatchHigh, 4),
      breakoutPrice: round(breakout, 4),
      reference: { high: previous20High, from: history.slice(-20)[0].date, through: history.at(-1)!.date,
        count: Math.min(20, history.length), quoteHigh: seed.high },
      stopPrice: round(stop, 4),
      targetPrices: targetPrices.map((value) => round(value, 4)),
      atr: round(atr, 4),
      atrPercent: round(atrPct, 2),
      stopDistancePercent: round(stopDistancePercent, 2),
      rewardRisk: round(rewardRisk, 2),
      riskPerTradePercent: defaultRiskPerTradePercent,
      suggestedPositionPercent: round(clamp(rawPositionPercent, 1, positionCap), 1),
      trailingStop: "浮盈达到 1R 后将保护位抬至成本附近；达到 2R 后按 MA10 与 2ATR 中较高者跟踪",
      exitRule: "初始风险位失效即退出；未触发保护位时最多观察 40 个交易日",
    },
    chart: {
      dates: chartRows.map((row) => row.date),
      prices: chartRows.map((row) => round(row.close, 4)),
      volumes: chartRows.map((row) => Math.round(row.volume)),
    },
    audit: {
      lastBarDate: latest.date, evaluationDate, highs,
      priceBasis: seed.market === "CN" ? "新浪日 K · 原始价（未另复权）" : "新浪美股日 K · 不复权",
      barCount: rows.length,
      modelVersion: screenerModelVersion,
      completeness: Math.round(clamp(rows.length / historyWindowDays * 100, 0, 100)),
    },
  };
}

function assessMarketPhases(
  seed: AnalysisSeed,
  rows: DailyRow[],
  state: {
    price: number;
    ma5: number;
    ma10: number;
    ma20: number;
    breakout20: boolean;
    breakout60: boolean;
    volumeRatio: number;
    closePosition: number;
    return5: number;
    return20: number | null;
    benchmarkReturn20: number | null;
    relativeStrength20: number | null;
    atrPct: number;
  },
): ScreenerOpportunity["phaseAnalysis"] {
  const closes = rows.map((row) => row.close);
  const laggedAverage = (window: number, lag: number) => {
    const end = Math.max(0, closes.length - lag);
    return average(closes.slice(Math.max(0, end - window), end));
  };
  const ma60 = average(closes.slice(-Math.min(60, closes.length)));
  const previousMa20 = laggedAverage(20, 5) || state.ma20;
  const previousMa60 = laggedAverage(60, 10) || ma60;
  const ma20Slope = percentChange(state.ma20, previousMa20);
  const ma60Slope = percentChange(ma60, previousMa60);
  const recent20 = rows.slice(-20);
  const recent10 = rows.slice(-10);
  const prior10 = rows.slice(-20, -10);
  const previous60 = rows.slice(-60);
  const range20 = priceRangePercent(recent20);
  const range10 = priceRangePercent(recent10);
  const rangeCompression = range20 > 0 ? range10 / range20 : 1;
  const recentLow = Math.min(...recent10.map((row) => row.low));
  const priorLow = Math.min(...(prior10.length ? prior10 : recent10).map((row) => row.low));
  const raisedLow = percentChange(recentLow, priorLow);
  const previous60High = Math.max(...previous60.map((row) => row.high));
  const drawdown60 = percentChange(state.price, previous60High);
  const ma20Distance = percentChange(state.price, state.ma20);
  const upVolumes: number[] = [];
  const downVolumes: number[] = [];
  for (let index = Math.max(1, rows.length - 20); index < rows.length; index += 1) {
    if (rows[index].volume <= 0 || rows[index].close === rows[index - 1].close) continue;
    const bucket = rows[index].close > rows[index - 1].close ? upVolumes : downVolumes;
    bucket.push(rows[index].volume);
  }
  const upVolumeAverage = average(upVolumes);
  const downVolumeAverage = average(downVolumes);
  const upDownVolumeRatio = upVolumeAverage > 0 && downVolumeAverage > 0 ? upVolumeAverage / downVolumeAverage : null;

  const mainFeatures: string[] = [];
  let mainScore = 0;
  const shortStacked = state.price > state.ma5 && state.ma5 > state.ma10 && state.ma10 > state.ma20;
  const longStacked = rows.length < 50 || state.ma20 > ma60;
  if (shortStacked && longStacked) {
    mainScore += 24;
    mainFeatures.push(rows.length >= 50 ? "MA5、MA10、MA20、MA60 多头排列" : "MA5、MA10、MA20 多头排列");
  } else if (state.price > state.ma20 && state.ma5 > state.ma10) {
    mainScore += 12;
    mainFeatures.push("价格站上 MA20，短期均线转强");
  }
  if (ma20Slope >= 1) {
    mainScore += 10;
    mainFeatures.push(`MA20 近 5 日斜率 ${signed(ma20Slope)}%`);
  } else if (ma20Slope > 0) mainScore += 5;
  if (ma60Slope > 0) mainScore += 6;
  if (state.breakout60) {
    mainScore += 16;
    mainFeatures.push("价格触及近 60 日高位");
  } else if (state.breakout20) {
    mainScore += 11;
    mainFeatures.push("价格突破近 20 日高位");
  }
  if (state.relativeStrength20 != null && state.relativeStrength20 >= 5) {
    mainScore += 12;
    mainFeatures.push(`近 20 日跑赢基准 ${state.relativeStrength20.toFixed(1)} 个百分点`);
  } else if (state.relativeStrength20 != null && state.relativeStrength20 >= 0) mainScore += 7;
  if (seed.change > 0 && state.volumeRatio >= 1.2 && state.volumeRatio <= 3.5) {
    mainScore += 10;
    mainFeatures.push(`上涨量能为前 5 日均量 ${state.volumeRatio.toFixed(2)} 倍`);
  } else if (seed.change > 0 && state.volumeRatio >= .9) mainScore += 5;
  if (upDownVolumeRatio != null && upDownVolumeRatio >= 1.25) {
    mainScore += 8;
    mainFeatures.push(`近 20 日涨日/跌日均量比 ${upDownVolumeRatio.toFixed(2)}`);
  } else if (upDownVolumeRatio != null && upDownVolumeRatio >= 1.05) mainScore += 4;
  if (state.closePosition >= 70) mainScore += 6;
  if (state.return20 != null && state.return20 >= 5 && state.return20 <= 35) mainScore += 8;
  else if (state.return20 != null && state.return20 > 0 && state.return20 <= 45) mainScore += 4;
  const ma5Distance = percentChange(state.price, state.ma5);
  if (state.return5 > 18) mainScore -= 8;
  if (state.volumeRatio > 4) mainScore -= 8;
  if (state.atrPct > 8) mainScore -= 6;
  if (ma5Distance > 12) mainScore -= 8;
  const rawMainScore = Math.round(clamp(mainScore, 0, 100));
  const chasePenalty = Math.min(16, Math.max(0, state.return5 - 10) * 2)
    + Math.min(14, Math.max(0, ma5Distance - 7) * 2)
    + Math.min(12, Math.max(0, state.volumeRatio - 3) * 6);
  const mainOverheat = state.return5 > 12 || ma5Distance > 8 || state.volumeRatio > 3.2;
  const { benchmarkReturn20 } = state;
  const mainMarketGate = seed.market !== "CN" || (benchmarkReturn20 != null && benchmarkReturn20 > 0);
  mainScore = Math.round(clamp(rawMainScore - chasePenalty, 0, 100));
  if (!mainMarketGate) mainScore = Math.min(mainScore, 54);
  if (mainOverheat) mainScore = Math.min(mainScore, 59);
  const mainActionable = mainMarketGate && !mainOverheat && mainScore >= 55;
  const mainStage = !mainMarketGate
    ? "等待环境"
    : mainOverheat
      ? "加速过热"
      : mainScore >= 65 && (state.breakout20 || state.breakout60)
        ? "启动确认"
        : mainScore >= 55
          ? "趋势准备"
          : "结构观察";

  const accumulationFeatures: string[] = [];
  let accumulationScore = 0;
  if (drawdown60 <= -4 && drawdown60 >= -30) {
    accumulationScore += 12;
    accumulationFeatures.push(`距近 60 日高点 ${drawdown60.toFixed(1)}%，仍处整理区`);
  } else if (drawdown60 < 2 && state.return20 != null && state.return20 <= 12) accumulationScore += 7;
  if (range10 <= 12 && rangeCompression <= .72) {
    accumulationScore += 16;
    accumulationFeatures.push(`近 10 日振幅收敛至 20 日的 ${(rangeCompression * 100).toFixed(0)}%`);
  } else if (range10 <= 15 && rangeCompression <= .9) accumulationScore += 9;
  if (raisedLow >= 1) {
    accumulationScore += 14;
    accumulationFeatures.push(`近 10 日低点较前一区间抬高 ${raisedLow.toFixed(1)}%`);
  } else if (raisedLow >= -1) accumulationScore += 8;
  if (ma20Slope >= -1.5 && ma20Slope <= 3) {
    accumulationScore += 12;
    accumulationFeatures.push(`MA20 斜率 ${signed(ma20Slope)}%，平台趋稳`);
  } else if (ma20Slope > 0 && ma20Slope <= 5) accumulationScore += 7;
  if (Math.abs(ma20Distance) <= 5) {
    accumulationScore += 12;
    accumulationFeatures.push(`价格围绕 MA20 ${signed(ma20Distance)}% 运行`);
  } else if (ma20Distance > 0 && ma20Distance <= 8) accumulationScore += 6;
  if (upDownVolumeRatio != null && upDownVolumeRatio >= 1.15) {
    accumulationScore += 14;
    accumulationFeatures.push(`涨日均量为跌日的 ${upDownVolumeRatio.toFixed(2)} 倍`);
  } else if (upDownVolumeRatio != null && upDownVolumeRatio >= 1) accumulationScore += 8;
  if (state.return20 != null && state.return20 >= -5 && state.return20 <= 12) accumulationScore += 10;
  else if (state.return20 != null && state.return20 > -10 && state.return20 <= 18) accumulationScore += 5;
  if (state.relativeStrength20 != null && state.relativeStrength20 >= 0) accumulationScore += 8;
  if (state.volumeRatio >= .8 && state.volumeRatio <= 1.8) accumulationScore += 6;
  if (state.closePosition >= 55) accumulationScore += 4;
  if (state.breakout60 && state.return20 != null && state.return20 > 15) accumulationScore -= 18;
  if (state.return5 > 12) accumulationScore -= 12;
  if (state.volumeRatio > 3) accumulationScore -= 8;
  if (seed.turnover > 15) accumulationScore -= 6;
  if (ma20Distance < -8) accumulationScore -= 10;
  const rawAccumulationScore = Math.round(clamp(accumulationScore, 0, 100));
  const accumulationMarketGate = seed.market !== "CN" || (benchmarkReturn20 != null && benchmarkReturn20 > -5);
  const accumulationTurnoverGate = seed.market !== "CN" || (seed.turnover >= .3 && seed.turnover <= 10);
  accumulationScore = rawAccumulationScore;
  if (!accumulationMarketGate || !accumulationTurnoverGate) accumulationScore = Math.min(accumulationScore, 49);
  const accumulationStage = accumulationScore >= 72
    ? "突破准备"
    : accumulationScore >= 60
      ? "平台确认"
      : accumulationScore >= 50
        ? "早期平台"
        : "结构观察";
  const accumulationActionable = accumulationScore >= 50 && accumulationMarketGate && accumulationTurnoverGate;
  const marketContext = benchmarkReturn20 == null ? "基准样本不足，无法核验市场环境" : `沪深300近20日 ${signed(benchmarkReturn20)}%`;

  return {
    mainUptrend: {
      score: mainScore,
      rawScore: rawMainScore,
      level: phaseLevel(mainScore, 70, 55),
      stage: mainStage,
      actionable: mainActionable,
      overheat: mainOverheat,
      gateReason: !mainMarketGate
        ? `${marketContext}，未通过主升环境门槛`
        : mainOverheat
          ? "短线涨幅、均线乖离或量能进入过热区"
          : seed.market === "CN"
            ? `${marketContext}，环境门槛已通过`
            : "基准环境仅作提示，不对美股候选做硬过滤",
      rankPercentile: 0,
      rankLabel: "等待候选池横向排名",
      summary: mainStage === "启动确认" ? "趋势、突破与量价共振，且未进入追高区" : mainStage === "趋势准备" ? "趋势已转强，等待更明确的突破确认" : mainStage === "加速过热" ? "结构偏强，但当前位置已进入防追高区" : mainStage === "等待环境" ? "个股结构存在，但市场环境尚未放行" : "主升结构尚未形成完整闭环",
      features: mainFeatures.length ? mainFeatures.slice(0, 5) : ["趋势、突破和量能暂未形成共振"],
      warning: mainOverheat ? "短线涨幅、量能或均线乖离偏高，当前不进入主升候选。" : !mainMarketGate ? "回测中弱市与震荡市的主升信号明显失效，先等待基准转强。" : "规则迹象不等于上涨概率；跌回突破位或 MA20 后需要重新评估。",
    },
    accumulation: {
      score: accumulationScore,
      rawScore: rawAccumulationScore,
      level: phaseLevel(accumulationScore, 72, 50),
      stage: accumulationStage,
      actionable: accumulationActionable,
      overheat: state.return5 > 12 || state.volumeRatio > 3,
      gateReason: !accumulationMarketGate
        ? `${marketContext}，暂缓建仓观察`
        : !accumulationTurnoverGate
          ? `换手率 ${seed.turnover.toFixed(2)}%，不在 0.3%–10% 有效区间`
          : accumulationStage === "突破准备"
            ? "平台成熟度较高，仍需突破量价确认"
            : "市场与换手条件通过，继续观察平台演化",
      rankPercentile: 0,
      rankLabel: "等待候选池横向排名",
      summary: accumulationStage === "突破准备" ? "平台成熟度较高，进入突破准备阶段" : accumulationStage === "平台确认" ? "平台收敛与承接得到进一步确认" : accumulationStage === "早期平台" ? "出现早期平台特征，仍需时间验证" : "现有量价不足以支持建仓阶段判断",
      features: accumulationFeatures.length ? accumulationFeatures.slice(0, 5) : ["平台、低点和量能承接尚未形成共振"],
      warning: "仅基于公开量价结构推断，不能识别真实账户，也不能证明机构或所谓主力正在买入。",
    },
  };
}

export { rankPhaseOpportunities };

async function enrichResearchScores(
  items: Array<{ opportunity: ScreenerOpportunity; rows: DailyRow[] }>,
  benchmarkRows: DailyRow[],
  market: ScreenerMarket,
  signal: AbortSignal,
): Promise<void> {
  const candidates = items.filter(({ opportunity }) => market !== "US"
    || (opportunity.securityType !== "ETF" && opportunity.securityType !== "杠杆ETF"))
    .sort((left, right) => right.opportunity.score - left.opportunity.score)
    .slice(0, market === "CN" ? items.length : 16);
  const benchmark = researchCandles(benchmarkRows);
  await mapLimited(candidates, market === "CN" ? 6 : 4, async ({ opportunity, rows }) => {
    const candles = dailySignalBars(researchCandles(rows), market, null);
    if (candles.length < 20) return;
    // A list quote may have a wall time but no trading date. In that case
    // keep its displayed price separate from the dated valuation input.
    const quoteDate = opportunity.quoteEvidence?.tradeDate;
    const financials = market === "CN"
      ? await fetchCNResearchFinancials(opportunity.symbol, quoteDate ? opportunity.price : rows.at(-1)!.close,
        quoteDate || opportunity.audit.lastBarDate, signal)
      : await fetchCachedUSResearchFinancials(opportunity.symbol, opportunity.price, opportunity.audit.lastBarDate, signal);
    const indicators = calculateIndicators(candles);
    const report = buildStockScore({
      candles,
      indicators,
      currentPrice: opportunity.price,
      intent: researchDailyIntent(candles),
      financials,
      newsItems: [],
      risk: calculateRiskMetrics(candles, benchmark),
      backtest: backtestGuideSignals(candles, indicators, [5, 10, 20], {
        benchmark,
        market,
        code: opportunity.symbol,
        name: opportunity.name,
        costModel: "liquidity",
        positionValue: 80_000,
      }),
      dataQuality: {
        ambiguousDuplicates: 0,
        duplicateRate: 0,
        zeroVolumeRows: rows.filter((row) => row.volume <= 0).length,
        sideCoverage: 0,
        dailyContextCoverage: 0,
        warnings: [],
      },
    });
    opportunity.researchScore = {
      score: report.score,
      coverage: report.coverage,
      modelVersion: stockScoreModelVersion,
      signal: report.signal.action,
      dimensions: report.dimensions.map((dimension) => ({
        key: dimension.key,
        label: dimension.label,
        score: dimension.score,
        coverage: dimension.coverage,
      })),
    };
  }, signal);
}

async function fetchCNResearchFinancials(code: string, price: number, date: string, signal: AbortSignal): Promise<FinancialDataset> {
  signal.throwIfAborted();
  const today = exchangeClock("CN", new Date(Date.now())).date;
  if (!validMarketDay(date) || date > today || equitySessionClose("CN", date) == null) throw new Error("选股财务估值日无法核验");
  const cacheKey = `CN:${code}:${date}:${today}`;
  const cached = researchFinancialCache.get(cacheKey);
  let rows = cached && cached.expiresAt > Date.now() ? cached.rows : null;
  if (!rows) {
    const venue = cnListVenue(code);
    if (!venue) throw new Error("选股财务证券代码无法核验");
    const secuCode = `${code}.${venue.toUpperCase()}`;
    const url = new URL(eastmoneyFinancialEndpoint);
    const columns = [
      "SECUCODE", "SECURITY_CODE", "SECURITY_NAME_ABBR", "ORG_TYPE", "REPORT_DATE", "REPORT_TYPE", "REPORT_DATE_NAME", "NOTICE_DATE",
      "BPS", "TOTALOPERATEREVE", "MLR", "PARENTNETPROFIT", "KCFJCXSYJLR", "ROEJQ", "ROIC", "NETCASH_OPERATE_PK",
      "TOTAL_SHARE", "TOTAL_ASSETS_PK", "TOTAL_EQUITY_PK", "LIABILITY", "LD", "SD", "ZCFZL",
    ].join(",");
    for (const [key, value] of Object.entries({
      reportName: "RPT_F10_FINANCE_MAINFINADATA",
      columns,
      filter: `(SECUCODE=\"${secuCode}\")`,
      pageNumber: "1",
      pageSize: "50",
      sortColumns: "REPORT_DATE",
      sortTypes: "-1",
      source: "WEB",
      client: "WEB",
    })) url.searchParams.set(key, value);
    const payload = JSON.parse(await fetchText(url.toString(), 768 * 1024, signal)) as { result?: { data?: unknown } };
    // Retain a complete revision together across all derived statements.
    const periods = new Map<string, Record<string, unknown>>();
    for (const item of Array.isArray(payload.result?.data) ? payload.result.data : []) {
      if (!item || typeof item !== "object" || (typeof item.SECURITY_CODE !== "string" && typeof item.SECURITY_CODE !== "number")
        || String(item.SECURITY_CODE) !== code || item.SECUCODE !== secuCode
        || !item.NOTICE_DATE || !isDisclosedReport(item, date)) continue;
      const reported = researchDate(item.REPORT_DATE);
      const prior = periods.get(reported);
      if (!prior || researchDate(item.NOTICE_DATE) > researchDate(prior.NOTICE_DATE)) periods.set(reported, item);
    }
    rows = [...periods.values()].sort((a, b) => researchDate(b.REPORT_DATE).localeCompare(researchDate(a.REPORT_DATE)));
    if (!rows.length) throw new Error(`${code} 财务主指标为空`);
    signal.throwIfAborted();
    if (rows.length <= 50 && JSON.stringify(rows).length <= 64 * 1024) {
      rememberResearch(researchFinancialCache, cacheKey, { rows, expiresAt: Date.now() + researchFinancialTtlMs }, 64);
    }
  }

  const incomeRows = rows.map((row) => ({
    REPORT_DATE: row.REPORT_DATE,
    NOTICE_DATE: row.NOTICE_DATE,
    REPORT_DATE_NAME: row.REPORT_DATE_NAME,
    REPORT_TYPE: row.REPORT_TYPE,
    ORG_TYPE: row.ORG_TYPE,
    // buildFinancialAnalysis reads the original TOTALOPERATEREVE from indicators.
    OPERATE_COST: marketNumber(row.TOTALOPERATEREVE) != null && marketNumber(row.MLR) != null
      ? marketNumber(row.TOTALOPERATEREVE)! - marketNumber(row.MLR)!
      : null,
    PARENT_NETPROFIT: row.PARENTNETPROFIT,
    DEDUCT_PARENT_NETPROFIT: row.KCFJCXSYJLR,
  }));
  const balanceRows = rows.map((row) => ({
    REPORT_DATE: row.REPORT_DATE,
    NOTICE_DATE: row.NOTICE_DATE,
    TOTAL_ASSETS: row.TOTAL_ASSETS_PK,
    TOTAL_LIABILITIES: row.LIABILITY,
    TOTAL_PARENT_EQUITY: row.TOTAL_EQUITY_PK,
  }));
  const cashflowRows = rows.map((row) => ({ REPORT_DATE: row.REPORT_DATE, NOTICE_DATE: row.NOTICE_DATE, NETCASH_OPERATE: row.NETCASH_OPERATE_PK }));
  const wrapped = (data: Array<Record<string, unknown>>) => ({ result: { data } });
  const analysis = buildFinancialAnalysis({
    income: wrapped(incomeRows),
    balance: wrapped(balanceRows),
    cashflow: wrapped(cashflowRows),
    indicators: wrapped(rows),
  });
  const latest = rows[0];
  const dataset = emptyFinancialDataset();
  dataset.code = code;
  dataset.name = String(latest?.SECURITY_NAME_ABBR ?? code);
  dataset.analysis = analysis;
  const period = analysis.periods[0];
  const shares = positiveNumber(latest?.TOTAL_SHARE) || null;
  const bookValuePerShare = marketNumber(latest?.BPS);
  const ttmProfit = period?.ttm.parentNetProfit ?? null;
  const ttmRevenue = period?.ttm.revenue ?? null;
  const eps = ttmProfit != null && shares ? ttmProfit / shares : null;
  const pe = eps != null && eps !== 0 ? price / eps : null;
  const pb = bookValuePerShare != null && bookValuePerShare !== 0 ? price / bookValuePerShare : null;
  const marketCap = shares ? shares * price : null;
  const ps = marketCap != null && ttmRevenue != null && ttmRevenue !== 0 ? marketCap / ttmRevenue : null;
  const profitGrowth = period?.ttmYoY.parentNetProfit ?? null;
  dataset.snapshot = {
    ...dataset.snapshot,
    asOfDate: date,
    closePrice: price,
    totalMarketCap: marketCap,
    totalShares: shares,
    peTtm: pe,
    pb,
    psTtm: ps,
    peg: pe != null && profitGrowth != null && profitGrowth > 0 ? pe / profitGrowth : null,
  };
  return dataset;
}

async function fetchCachedUSResearchFinancials(symbol: string, price: number, date: string, signal: AbortSignal): Promise<FinancialDataset> {
  signal.throwIfAborted();
  // The valuation must use the exact daily close used in this batch. A newer
  // intraday quote would silently give the same candidate two different bases.
  const key = [symbol, date, price, exchangeClock("US").date].join(":");
  const cached = researchUSFinancialCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = await fetchUSFinancials(symbol, signal, { code: symbol, price, date });
  signal.throwIfAborted();
  // buildStockScore only reads the latest already-computed reporting period.
  const reduced = { ...value, reports: [], analysis: { ...value.analysis, periods: value.analysis.periods.slice(0, 1) } };
  rememberResearch(researchUSFinancialCache, key, { value: reduced, expiresAt: Date.now() + researchFinancialTtlMs }, 32);
  return reduced;
}

function researchCandles(rows: DailyRow[]): Candle[] {
  return rows.map((row, index) => {
    const previousClose = rows[index - 1]?.close ?? row.open;
    const amount = row.amount || row.close * row.volume;
    return {
      key: row.date,
      label: row.date.slice(5),
      date: row.date,
      time: "",
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
      amount,
      adjustedAmount: amount,
      vwap: row.volume > 0 ? amount / row.volume : row.close,
      turnoverPct: null,
      change: row.close - previousClose,
      changePct: percentChange(row.close, previousClose),
    };
  });
}

function researchDailyIntent(candles: Candle[]): IntentAnalysis | null {
  const candle = candles.at(-1);
  const previous = candles.at(-2);
  if (!candle) return null;
  const range = Math.max(candle.high - candle.low, candle.close * .001);
  const multiplier = clamp(((2 * candle.close) - candle.high - candle.low) / range, -1, 1);
  const activeNetRatio = multiplier * 100;
  const activeNetAmount = candle.amount * multiplier;
  const closeVsVwapPct = candle.vwap > 0 ? percentChange(candle.close, candle.vwap) : 0;
  const returnPct = previous?.close ? percentChange(candle.close, previous.close) : 0;
  const priorVolumes = candles.slice(-21, -1).map((row) => row.volume).sort((left, right) => left - right);
  const medianVolume = priorVolumes[Math.floor(priorVolumes.length / 2)] || candle.volume;
  const volumeRatio20 = medianVolume > 0 ? candle.volume / medianVolume : null;
  const largeNetRatio = activeNetRatio * clamp((volumeRatio20 ?? 1) / 1.5, .35, 1.25);
  const score = round(clamp(activeNetRatio / 22 + closeVsVwapPct / 1.2 + returnPct / 3, -4.5, 4.5), 2);
  const label = score >= 1 ? "偏吸筹 / 承接（量价代理）" : score <= -1 ? "偏派发（量价代理）" : "量价中性 / 分歧";
  return {
    date: candle.date,
    basis: "daily-price-volume",
    label,
    tone: score >= 1 ? "up" : score <= -1 ? "down" : "neutral",
    confidence: Math.round(clamp(32 + Math.abs(score) * 5, 32, 54)),
    score,
    activeNetAmount,
    activeNetRatio,
    largeNetAmount: activeNetAmount * clamp((volumeRatio20 ?? 1) / 1.5, .35, 1.25),
    largeNetRatio,
    largeThreshold: 0,
    closeVsVwapPct,
    closeLocationPct: clamp((candle.close - candle.low) / range * 100, 0, 100),
    turnoverPct: null,
    volumeRatio20,
    tailNetRatio: percentChange(candle.close, candle.open),
    evidence: ["日K量价代理"],
    warnings: ["不含逐笔买卖方向与账户身份"],
  };
}

function researchDate(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

function phaseLevel(score: number, strong: number, medium: number): "强" | "中" | "弱" {
  return score >= strong ? "强" : score >= medium ? "中" : "弱";
}

function priceRangePercent(rows: DailyRow[]): number {
  if (!rows.length) return 0;
  const low = Math.min(...rows.map((row) => row.low));
  return percentChange(Math.max(...rows.map((row) => row.high)), low);
}

function alignedBenchmarkWindow(rows: DailyRow[], benchmark: DailyRow[]) {
  if (rows.length < 21 || benchmark.length < 21) return;
  const sample = benchmark.slice(-21);
  if (!rows.slice(-21).every((row, index) => row.date === sample[index].date)) return;
  return { from: sample[0].date, to: sample[20].date };
}

// Optional financial enrichment must leave time for a usable price-based result.
// Publish only completed work. An outer cancellation still aborts the entire scan.
async function enrichWithinBudget(
  items: Array<{ opportunity: ScreenerOpportunity; rows: DailyRow[] }>,
  benchmarkRows: DailyRow[], market: ScreenerMarket, signal: AbortSignal, startedAt: number, report: ScanReporter,
) {
  signal.throwIfAborted();
  report({ stage: "八维研究" });
  const remaining = screenerRequestTimeoutMs - (performance.now() - startedAt) - 1_500;
  if (remaining <= 0) return true;
  const deadline = createRequestDeadline(signal, Math.min(remaining, 8_000));
  const isolated = items.map(({ opportunity, rows }) => ({ opportunity: { ...opportunity }, rows }));
  try {
    await deadline.run(() => enrichResearchScores(isolated, benchmarkRows, market, deadline.signal));
  } catch (reason) {
    signal.throwIfAborted();
    if (!deadline.signal.aborted) throw reason;
  } finally {
    deadline.dispose();
  }
  isolated.forEach(({ opportunity }, index) => {
    if (opportunity.researchScore) items[index].opportunity.researchScore = opportunity.researchScore;
  });
  return deadline.signal.aborted;
}

// Stage budgets interrupt only their own upstream reads. Keep the queue's
// controlling signal separate so a user cancellation still aborts the scan.
async function withinScanStage<T>(signal: AbortSignal, budgetMs: number, read: (stage: AbortSignal) => Promise<T>) {
  signal.throwIfAborted();
  const budget = createRequestDeadline(signal, Math.max(1, budgetMs));
  try {
    const result = await read(budget.signal);
    signal.throwIfAborted();
    return result;
  } finally {
    budget.cancel();
    budget.dispose();
  }
}

// Do not let one stalled wave monopolize every worker until the stage cutoff.
function scoreWithinBudget<T, R>(
  items: T[], startedAt: number, signal: AbortSignal, report: ScanReporter,
  score: (item: T, readSignal: AbortSignal) => Promise<R>,
) {
  return withinScanStage(signal, 20_000 - (performance.now() - startedAt), stage =>
    mapLimited(items, 6, scanStage(report, "日 K 评分", items, stage,
      item => withinScanStage(stage, 4_000, readSignal => score(item, readSignal))), signal));
}

// A supplement can finish after the closing bell. Cut both the benchmark
// and every sampled history at the start of the original quote collection,
// including when a missing page was recovered after an early close.
function roundHistory(market: ScreenerMarket, scan?: QuoteScan) {
  const session = scan?.round ? dailyReviewSession(market, new Date(scan.startedAt)) : null;
  return (rows: DailyRow[]) => {
    if (!scan?.round) return rows;
    if (!session) return [];
    const ended = session.localDate > session.date || session.localTime > session.closeTime;
    return rows.filter(row => row.date < session.date || (ended && row.date === session.date));
  };
}

// This checks the collection window, not the official close of any security.
// The list may omit individual dates. Require a dated market reference in that
// case and preserve each missing date as unknown in the candidate evidence.
function cnSnapshotKind(start: string, quotes: CNQuote[], dates: (string | undefined)[]) {
  const session = dailyReviewSession("CN", new Date(start));
  if (!session || quotes.some(q => q.tradeDate && q.tradeDate !== session.date)) return;
  // On a holiday or before the open, a dated prior session can only be
  // replayed. The checkpoint still expires by the collection day's midnight.
  const historical = session.date < session.localDate;
  if (historical && !dates.includes(session.date)) return;
  if (!historical && session.localTime <= session.closeTime) return "versioned";
  const dated = dates.includes(session.date) || quotes.every(q => q.tradeDate === session.date);
  if (dated && quotes.some(q => q.volume > 0 && q.capturedAt && /^15:[0-5]\d:[0-5]\d$/.test(q.tickTime)
    && (historical || q.tickTime <= exchangeClock("CN", new Date(q.capturedAt)).time))) return "post-close";
}

async function buildCNFeed(signal: AbortSignal, report: ScanReporter, batch?: string[], scan?: QuoteScan): Promise<ScreenerFeed> {
  const startedAt = performance.now();
  type RoundContext = {
    limitPool: LimitPool; yesterdayPool: LimitPool; downPool: LimitPool;
    indexes: GlobalIndexFeed | null; benchmarkRows: DailyRow[]; fetchedAt: string;
  };
  const context = scan?.frozen ? scan.readContext<RoundContext>() : undefined;
  if (scan?.frozen && !context) throw new ExpiredScan();
  const now = context ? new Date(context.fetchedAt) : new Date(Date.now());
  const session = dailyReviewSession("CN", now);
  const sessionDate = session?.date;
  const prior = sessionDate ? previousEquitySessions("CN", sessionDate, 1)[0] : undefined;
  const intraday = session && session.localDate === session.date && session.localTime <= session.closeTime;
  const dateKey = (sessionDate ?? zonedDate(now, "Asia/Shanghai")).replaceAll("-", "");
  const [marketList, current, yesterday, down, indexes, rawBenchmark] = context
    ? [await fetchCNUniverse(signal, signal, report, scan), context.limitPool, context.yesterdayPool,
      context.downPool, context.indexes, context.benchmarkRows] as const
    : await withinScanStage(signal, 12_000, stage => Promise.all([
    fetchCNUniverse(signal, stage, report, scan),
    fetchLimitPool("getTopicZTPool", dateKey, stage).catch(() => emptyPool()),
    fetchLimitPool("getYesterdayZTPool", dateKey, stage).catch(() => emptyPool()),
    fetchLimitPool("getTopicDTPool", dateKey, stage).catch(() => emptyPool()),
    fetchGlobalIndexFeed(now, stage, { includeHistory: false }).catch(() => null),
    fetchCNDailyRows("sh000300", stage).catch(() => [] as DailyRow[]),
  ]));
  signal.throwIfAborted();
  const quotes = marketList.quotes;
  if (!quotes.length) throw new Error("未能读取有效的 A 股报价");
  const comparable = quotes.filter(quote => {
    if ((quote.tradeDate && quote.tradeDate !== sessionDate) || (quote.price - quote.previousClose) * quote.change < 0
      || quote.volume <= 0 || quote.amount <= 0) return false;
    const averagePrice = quote.amount / quote.volume;
    return averagePrice >= quote.low - .01 && averagePrice <= quote.high + .01;
  });
  const usable = new Set(comparable.map(quote => quote.code));
  if (comparable.length < quotes.length) {
    const warning = `${quotes.length - comparable.length} 只报价日期、涨跌方向或成交量额待核验，已从广度和评分排除`;
    marketList.coverageWarning = [marketList.coverageWarning, warning].filter(Boolean).join("；");
  }

  // All three pools use the requested session as qdate, including the list
  // of yesterday's limit-ups. An older response must not drive today's ranks.
  const limitPool = current.tradeDate === sessionDate ? current : emptyPool();
  const yesterdayPool = yesterday.tradeDate === sessionDate ? yesterday : emptyPool();
  const downPool = down.tradeDate === sessionDate ? down : emptyPool();
  const asOf = roundHistory("CN", scan);
  const benchmark = asOf(rawBenchmark);
  const latestIndexDay = benchmark.at(-1)?.date;
  const benchmarkRows = latestIndexDay && (latestIndexDay === sessionDate || (intraday && latestIndexDay === prior))
    ? benchmark : [];
  if (!context && scan) {
    const point = scan.describe();
    const kind = point && !marketList.failedPageCount && quotes.length >= Math.min(6_000, marketList.count) * .8
      ? cnSnapshotKind(point.startedAt, quotes, [limitPool.tradeDate, downPool.tradeDate, benchmarkRows.at(-1)?.date]) : undefined;
    scan.saveContext({ limitPool, yesterdayPool, downPool, indexes, benchmarkRows, fetchedAt: now.toISOString() }, kind);
  }
  const quoteByCode = new Map(quotes.map((quote) => [quote.code, quote]));
  const currentByCode = new Map(limitPool.items.map((item) => [item.code, item]));
  const yesterdayByCode = new Map(yesterdayPool.items.map((item) => [item.code, item]));
  const qualityQuotes = comparable.filter(isCNAnalysisQuote);
  const momentum = qualityQuotes.filter(isCNQualityQuote).sort((left, right) => cnPreScore(right) - cnPreScore(left)).map((quote) => quote.code);
  const bases = qualityQuotes.filter(isCNAccumulationQuote).sort((left, right) => cnAccumulationPreScore(right) - cnAccumulationPreScore(left)).map((quote) => quote.code);
  const { selected: selectedCodes, sampling } = sampleQuotes([...quoteByCode.keys()], [
    { label: "昨日涨停 · 涨幅前 7", ranked: yesterdayPool.items.filter(item => usable.has(item.code)).sort((a, b) => b.change - a.change).map((item) => item.code), limit: 7 },
    { label: "涨停 · 连板及封单前 7", ranked: limitPool.items.filter(item => usable.has(item.code)).sort((a, b) => (b.streak - a.streak) || (b.sealFund - a.sealFund)).map((item) => item.code), limit: 7 },
    { label: "趋势前 14", ranked: momentum, limit: 14 },
    { label: "平台前 12", ranked: bases, limit: 12 },
    { label: "趋势、平台依次补位", ranked: [...momentum, ...bases], limit: momentum.length + bases.length },
  ], 36, (code) => {
    // Explicit round requests may extend beyond the original prefilter.
    if (scan?.frozen && batch?.includes(code)) return null;
    const quote = quoteByCode.get(code)!;
    if (quote.price <= 2) return "价格不高于 2 元";
    if (quote.amount < 50_000_000) return "成交额不足 5000 万元";
    if (!usable.has(code)) return "报价日期、方向或量额待核验";
    if (quote.change <= -9.5) return "涨跌幅不高于 −9.5%";
    if (!isCNAnalysisQuote(quote)) return "常规池排除 ST、退市或新股标识";
    if (!isCNQualityQuote(quote) && !isCNAccumulationQuote(quote)) return "不符合趋势或平台条件";
    return null;
  }, batch);

  if (!batch) {
    // Never use the upstream exchange/symbol ordering as the scoring queue.
    const waiting = sampling.excluded.find(group => group.eligible);
    if (waiting) {
      const pending = new Set(waiting.symbols);
      waiting.symbols = [...new Set([...bases, ...momentum, ...waiting.symbols])].filter(code => pending.has(code));
    }
  }
  const benchmarkReturn20 = historicalReturn(benchmarkRows, 20);
  const analyzed = await scoreWithinBudget(selectedCodes, startedAt, signal, report, async (code, stage) => {
    if (!usable.has(code)) throw new ScanPriceBasisError("报价日期、方向或量额待核验");
    const quote = quoteByCode.get(code)!;
    const currentLimit = currentByCode.get(code);
    const yesterdayLimit = yesterdayByCode.get(code);
    const rows = asOf(await fetchCNDailyRows(quote.symbol, stage));
    const sessionDate = dailyReviewSession("CN", quote.capturedAt ? new Date(quote.capturedAt) : now)?.date;
    const poolDate = limitPool.tradeDate;
    const seed = cnSeed(quote, currentLimit, yesterdayLimit, poolDate, completePool(limitPool));
    if (sessionDate && quote.tradeDate && quote.tradeDate !== sessionDate) throw new ScanPriceBasisError("报价交易日与评分日不一致");
    const quoteDate = quote.tradeDate && quote.tradeDate === sessionDate ? quote.tradeDate : "";
    if (quoteDate && prior && (rows.at(-1)?.date ?? "") < prior) throw new ScanPriceBasisError("日 K 未覆盖上个交易日");
    seed.evaluationDate = sessionDate || rows.at(-1)?.date;
    const window = alignedBenchmarkWindow(rows, benchmarkRows);
    const opportunity = scoreScreenerOpportunity(seed, rows, benchmarkReturn20, !!window && quoteDate === window.to);
    opportunity.audit.triggerDate = seed.wasYesterdayLimit && !seed.isCurrentLimit ? yesterdayPool.tradeDate
      : seed.isCurrentLimit ? poolDate : quoteDate;
    if (!quoteDate && opportunity.signal.includes("新高")) opportunity.signal += "（报价日待核验）";
    opportunity.audit.benchmarkWindow = window;
    opportunity.quoteEvidence = {
      source: "新浪财经沪深京报价列表", tradeDate: quoteDate, time: quote.tickTime, capturedAt: quote.capturedAt,
      session: "待核验", finality: "收盘报价待核验",
    };
    opportunity.audit.source = "新浪 A 股日 K";
    opportunity.audit.finality = "最新日 K 定稿待核验";
    return { opportunity, rows };
  });
  recordScanFailures(sampling, selectedCodes, analyzed);
  const analyzedItems = analyzed.flatMap((result) => result.ok ? [result.value] : []);
  sampling.researchTimedOut = await enrichWithinBudget(analyzedItems, benchmarkRows, "CN", signal, startedAt, report);
  report({ stage: "汇总候选" });
  const opportunities = rankPhaseOpportunities(analyzedItems.map(item => item.opportunity)
    .sort((left, right) => right.score - left.score || left.symbol.localeCompare(right.symbol)));
  opportunities.slice(0, 12).forEach((item) => item.strategies.unshift("今日精选"));
  const failedHistoryCount = analyzed.filter((result) => !result.ok).length;
  const explicitDay = opportunities.find(item => item.quoteEvidence?.tradeDate)?.quoteEvidence?.tradeDate;
  const tradeDate = explicitDay || limitPool.tradeDate || yesterdayPool.tradeDate || latestOpportunityDate(opportunities);
  const themes = buildThemes([
    ...limitPool.items.map(item => ({ symbol: item.code, name: item.sector, change: item.change })),
    ...yesterdayPool.items.map(item => ({ symbol: item.code, name: item.sector, change: item.change })),
  ], opportunities);
  const strategySamples: StrategySamples = {};
  const strategyEvidence = buildStrategyEvidence("CN", analyzedItems.map(item => item.rows),
    analyzedItems.map(item => item.opportunity.symbol), strategySamples);
  const snapshot = buildCNSnapshot(comparable, limitPool, downPool, indexes, comparable.length === marketList.count);

  return {
    market: "CN",
    tradeDate,
    fetchedAt: context?.fetchedAt ?? now.toISOString(),
    quoteStatus: cnQuoteStatus(now, tradeDate),
    session: equitySessionLabel("CN", exchangeClock("CN", now).date, exchangeClock("CN", now).time),
    source: "新浪财经沪深京行情与日K、东方财富涨跌停池、公开指数行情",
    sourceLinks: [
      { label: "新浪财经行情中心", url: "https://vip.stock.finance.sina.com.cn/mkt/" },
      { label: "东方财富涨停板", url: "https://quote.eastmoney.com/ztb/" },
    ],
    snapshot,
    brief: cnBrief(snapshot, opportunities),
    opportunities,
    themes,
    structure: buildCNStructure(limitPool, yesterdayPool),
    strategyEvidence, strategySamples,
    diagnostics: {
      universeCount: marketList.count,
      scannedCount: quotes.length,
      beijingCount: quotes.filter(quote => quote.symbol.startsWith("bj")).length,
      qualityCount: qualityQuotes.length,
      expandedQualityCount: qualityQuotes.length,
      prefilterCount: selectedCodes.length,
      sampling,
      analyzedCount: opportunities.length,
      failedHistoryCount,
      ...coverageDiagnostics(marketList, sampling),
      quoteWarnings: coverageDiagnostics(marketList).warnings,
      historyWindowDays,
      modelVersion: screenerModelVersion,
      delayed: true,
    },
  };
}

async function buildUSFeed(signal: AbortSignal, report: ScanReporter, batch?: string[], scan?: QuoteScan): Promise<ScreenerFeed> {
  const startedAt = performance.now();
  type USRound = { indexes: GlobalIndexFeed | null; benchmarkRows: DailyRow[]; fetchedAt: string; tradeDate: string };
  const context = scan?.frozen ? scan.readContext<USRound>() : undefined;
  if (scan?.frozen && !context) throw new ExpiredScan();
  const now = context ? new Date(context.fetchedAt) : new Date(Date.now());
  const [marketList, indexes, rawBenchmark] = context
    ? [await fetchUSTopMovers(14, signal, signal, report, scan), context.indexes, context.benchmarkRows] as const
    : await withinScanStage(signal, 12_000, stage => Promise.all([
    fetchUSTopMovers(14, signal, stage, report, scan),
    fetchGlobalIndexFeed(now, stage, { includeHistory: false }).catch(() => null),
    fetchUSDailyRows("SPY", historyWindowDays, stage).catch(() => [] as DailyRow[]),
  ]));
  signal.throwIfAborted();
  // The workbench's JSON, interactive scans and monitor all score completed
  // bars. Explicit supplements retain the original round's cutoff.
  const cutoff = usScoreDate(scan?.round ? new Date(scan.startedAt) : now);
  const asOf = (rows: DailyRow[]) => cutoff ? rows.filter(row => row.date <= cutoff) : [];
  const benchmarkRows = asOf(rawBenchmark);
  const supported = marketList.quotes.filter(quote => isUSStockSymbol(quote.symbol));
  const qualityQuotes = supported.filter((quote) => isUSQualityQuote(quote, "standard"));
  const expandedQuotes = supported.filter((quote) => isUSQualityQuote(quote, "expanded"));
  const standardSymbols = new Set(qualityQuotes.map((quote) => quote.symbol));
  const quoteBySymbol = new Map(marketList.quotes.map((quote) => [quote.symbol, quote]));
  const standard = qualityQuotes.sort((a, b) => usPreScore(b) - usPreScore(a)).map((quote) => quote.symbol);
  const extra = expandedQuotes.filter((quote) => !standardSymbols.has(quote.symbol)).sort((a, b) => usPreScore(b) - usPreScore(a)).map((quote) => quote.symbol);
  const { selected: symbols, sampling } = sampleQuotes([...quoteBySymbol.keys()], [
    { label: "标准池前 22", ranked: standard, limit: 22 },
    { label: "仅扩展池前 10", ranked: extra, limit: 10 },
    { label: "标准池补位", ranked: standard, limit: standard.length },
  ], 32, (symbol) => {
    const quote = quoteBySymbol.get(symbol)!;
    if (!isUSStockSymbol(symbol)) return "日 K 数据接口不支持此代码";
    if (quote.change <= 0) return "涨幅不为正";
    if (quote.price < 2) return "价格低于 2 美元";
    if (quote.marketCap < 100_000_000) return "市值不足 1 亿美元或未知";
    if (quote.amount < 3_000_000) return "估算成交额不足 300 万美元";
    return isUSQualityQuote(quote, "expanded") ? null : "权证、配股权或单位证券";
  }, batch);
  const selected = symbols.map((symbol) => quoteBySymbol.get(symbol)!);
  const benchmarkReturn20 = historicalReturn(benchmarkRows, 20);
  const observedDates: string[] = [];
  const analyzed = await scoreWithinBudget(selected, startedAt, signal, report, async (quote, stage) => {
    const rows = asOf(await fetchUSDailyRows(quote.symbol, historyWindowDays, stage));
    const capturedAt = new Date(Date.now()).toISOString();
    const latest = rows.at(-1);
    if (latest && latest.volume <= 0) throw new ScanPriceBasisError("最新日 K 无成交");
    if (latest) observedDates.push(latest.date);
    const previous = rows.at(-2);
    if (!latest || !previous || rows.length < 20) throw new Error("日线样本不足");
    // Batch history is raw. Keep a discontinuity out of scoring, ranking, and strategy evidence.
    const adjustments = adjustUSDailyRows(rows, quote.symbol, null);
    if ([...adjustments.values()].some(({ factor, uncertain }) => factor !== 1 || uncertain))
      throw new ScanPriceBasisError("价格口径待核验");
    const effective = {
      ...quote,
      price: latest.close,
      change: percentChange(latest.close, previous.close),
      previousClose: previous.close,
      open: latest.open,
      high: latest.high,
      low: latest.low,
      volume: latest.volume,
      amount: latest.amount || latest.close * latest.volume,
    };
    const window = alignedBenchmarkWindow(rows, benchmarkRows);
    const seed = usSeed(effective, standardSymbols.has(quote.symbol) ? "standard" : "expanded");
    const opportunity = scoreScreenerOpportunity(seed, rows, benchmarkReturn20, !!window);
    opportunity.audit.benchmarkWindow = window;
    opportunity.quoteEvidence = {
      capturedAt, source: "新浪美股日 K（评分参考价）", tradeDate: latest?.date || "", time: "",
      session: "常规会话（日 K）", finality: "日 K 定稿待核验",
    };
    opportunity.audit.triggerDate = latest?.date;
    opportunity.audit.source = "新浪美股日 K";
    opportunity.audit.finality = "最新日 K 定稿待核验";
    return { opportunity, rows };
  });
  const tradeDate = context?.tradeDate || benchmarkRows.at(-1)?.date || observedDates.sort().at(-1) || "";
  analyzed.forEach((entry, index) => {
    if (entry.ok && entry.value.rows.at(-1)?.date !== tradeDate)
      analyzed[index] = { ok: false, reason: new ScanPriceBasisError("评分日与本轮不一致") };
  });
  if (scan?.round && !context) scan.saveContext({ indexes, benchmarkRows, fetchedAt: now.toISOString(), tradeDate });
  recordScanFailures(sampling, symbols, analyzed);
  const analyzedItems = analyzed.flatMap((result) => result.ok ? [result.value] : []);
  sampling.researchTimedOut = await enrichWithinBudget(analyzedItems, benchmarkRows, "US", signal, startedAt, report);
  report({ stage: "汇总候选" });
  const opportunities = rankPhaseOpportunities(analyzedItems.map(item => item.opportunity)
    .sort((left, right) => right.score - left.score || left.symbol.localeCompare(right.symbol)));
  opportunities.slice(0, 12).forEach((item) => item.strategies.unshift("今日精选"));
  const strategySamples: StrategySamples = {};
  const strategyEvidence = buildStrategyEvidence("US", analyzedItems.map(item => item.rows),
    analyzedItems.map(item => item.opportunity.symbol), strategySamples);
  const snapshot = buildUSSnapshot(marketList.quotes, qualityQuotes.length, opportunities, indexes);
  const usClock = exchangeClock("US", now);
  return {
    market: "US",
    tradeDate,
    fetchedAt: now.toISOString(),
    quoteStatus: cutoff && tradeDate && tradeDate < cutoff
      ? `日 K 滞后 · 最近已收盘交易日 ${cutoff}` : usQuoteStatus(),
    session: equitySessionLabel("US", usClock.date, usClock.time),
    source: "新浪财经美股涨幅榜与日K、公开指数与 CBOE VIX 行情",
    sourceLinks: [
      { label: "新浪财经美股", url: "https://finance.sina.com.cn/stock/usstock/" },
      { label: "CBOE VIX", url: "https://www.cboe.com/tradable-products/vix" },
    ],
    snapshot,
    brief: usBrief(snapshot),
    opportunities,
    themes: buildThemes(marketList.quotes.flatMap((quote) => {
      const industry = industryForUSQuote(quote);
      return industry === "其他行业" ? [] : [{ symbol: quote.symbol, name: industry, change: quote.change }];
    }), opportunities),
    structure: buildUSStructure(marketList.quotes.length, qualityQuotes, expandedQuotes, opportunities),
    strategyEvidence, strategySamples,
    diagnostics: {
      universeCount: marketList.count,
      scannedCount: marketList.quotes.length,
      qualityCount: qualityQuotes.length,
      expandedQualityCount: expandedQuotes.length,
      prefilterCount: selected.length,
      sampling,
      analyzedCount: opportunities.length,
      failedHistoryCount: analyzed.filter((result) => !result.ok).length,
      ...coverageDiagnostics(marketList, sampling),
      quoteWarnings: coverageDiagnostics(marketList).warnings,
      historyWindowDays,
      modelVersion: screenerModelVersion,
      delayed: true,
    },
  };
}

async function collectQuotePages<T>(
  total: number, concurrency: number, signal: AbortSignal, stage: AbortSignal, report: ScanReporter,
  scan: QuoteScan | undefined, load: (page: number, readSignal: AbortSignal) => Promise<{ count: number; quotes: T[]; invalidCount?: number }>,
) {
  type Page = { count: number; quotes: T[]; invalidCount?: number; revision?: number };
  const saved: Page[] = [];
  const missing: number[] = [];
  for (let page = 1; page <= total; page++) {
    const previous = scan?.read<Page>(page);
    if (previous) saved.push(previous);
    // Supplements score one immutable cohort. Missing pages have their own
    // resume operation, which starts a new ranking rather than mixing clocks.
    else if (!scan?.frozen) missing.push(page);
  }
  const revision = 1 + Math.max(0, ...saved.map(page => page.revision ?? 0));
  let completed = saved.length;
  let checkpointWrite: Promise<unknown> | undefined;
  let lastWrite = completed;
  const announce = () => report({ stage: "行情分页", completed, total, checkpoint: scan?.describe() });
  announce();
  const results = await mapLimited(missing, concurrency, async page => {
    stage.throwIfAborted();
    try {
      const result = { ...await withinScanStage(stage, 4_000, readSignal => load(page, readSignal)), revision };
      stage.throwIfAborted();
      scan?.save(page, total, result.count, result);
      // Persist early and periodically, even if scoring or a later page times out.
      // Serialize writes so a slower checkpoint cannot replace a newer one.
      const count = scan?.describe()?.completedPages ?? 0;
      if (scan && !checkpointWrite && (count === 1 || count >= lastWrite + 12)) {
        lastWrite = count;
        checkpointWrite = scan.persist().catch(() => undefined).finally(() => { checkpointWrite = undefined; });
      }
      return result;
    } finally {
      if (!stage.aborted) {
        completed++;
        announce();
      }
    }
  }, signal);
  await checkpointWrite;
  if (scan && !scan.frozen && !signal.aborted) await scan.persist();
  report({ stage: "基准与市场数据", checkpoint: scan?.describe() });
  // On both resume and a frozen reread, a later request wins even if
  // the mover shifted to a page with a smaller number.
  const pages = saved.concat(results.flatMap(item => item.ok ? [item.value] : []))
    .sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0));
  return {
    count: Math.max(0, ...pages.map(page => page.count)),
    quotes: pages.flatMap(page => page.quotes),
    invalidCount: pages.reduce((total, page) => total + (page.invalidCount ?? 0), 0),
    requestedPageCount: total,
    failedPageCount: total - pages.length,
    pagesTimedOut: stage.aborted,
  };
}

async function fetchCNUniverse(signal: AbortSignal, stage: AbortSignal, report: ScanReporter, scan?: QuoteScan) {
  const count = scan?.count || Math.floor(finiteNumber((await fetchText(`${cnCountEndpoint}?node=hs_a`, 32 * 1024, stage)).replaceAll('"', "")));
  if (count <= 0) throw new Error("A 股证券总数不可用，请重试");
  const targetCount = Math.min(6_000, count);
  const result = await collectQuotePages(Math.ceil(targetCount / 100), 4, signal, stage, report, scan, async (page, readSignal) => {
    const url = new URL(cnListEndpoint);
    url.searchParams.set("page", String(page));
    url.searchParams.set("num", "100");
    url.searchParams.set("sort", "symbol");
    url.searchParams.set("asc", "1");
    url.searchParams.set("node", "hs_a");
    url.searchParams.set("symbol", "");
    url.searchParams.set("_s_r_a", "page");
    const quotes = parseCNListResponse(await fetchText(url.toString(), maxResponseBytes, readSignal));
    if (!quotes.length) throw new Error("该页未返回有效报价");
    const capturedAt = new Date(Date.now()).toISOString();
    return { count, quotes: quotes.map(quote => ({ ...quote, capturedAt })) };
  });
  const quotes = [...new Map(result.quotes.map(quote => [quote.code, quote])).values()];
  const coverageWarning = quotes.length < targetCount ? `A 股有效报价仅 ${quotes.length}/${targetCount} 只，仅按已读去重样本评分` : undefined;
  return { ...result, quotes, coverageWarning };
}

async function fetchUSTopMovers(pageCount: number, signal: AbortSignal, stage: AbortSignal, report: ScanReporter, scan?: QuoteScan) {
  const result = await collectQuotePages(pageCount, 5, signal, stage, report, scan, async (page, readSignal) => {
    const url = new URL(usListEndpoint);
    url.searchParams.set("page", String(page));
    url.searchParams.set("num", "20");
    url.searchParams.set("sort", "chg");
    url.searchParams.set("asc", "0");
    url.searchParams.set("market", "");
    url.searchParams.set("id", "");
    const parsed = parseUSListResponse(await fetchText(url.toString(), 512 * 1024, readSignal));
    // Only a positive source count can establish a legitimate empty tail.
    if (!parsed.quotes.length && (parsed.invalidCount || !parsed.count || parsed.count > (page - 1) * 20)) throw new Error("该页未返回有效报价");
    return parsed;
  });
  if (!result.quotes.length) throw new Error("美股涨幅榜没有可用报价，请重试");
  const quotes = [...new Map(result.quotes.map(quote => [quote.symbol, quote])).values()];
  const target = Math.min(pageCount * 20, result.count);
  const coverageWarning = [
    result.invalidCount ? `美股涨幅榜 ${result.invalidCount} 条报价无效` : "",
    quotes.length < target ? `美股涨幅榜有效报价仅 ${quotes.length}/${target} 只，按已读去重样本评分` : "",
  ].filter(Boolean).join("，") || undefined;
  return { ...result, coverageWarning, quotes };
}

async function fetchCNDailyRows(symbol: string, signal: AbortSignal): Promise<DailyRow[]> {
  const url = new URL(cnDailyEndpoint);
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("scale", "240");
  url.searchParams.set("ma", "no");
  url.searchParams.set("datalen", "90");
  const rows = parseCNDailyResponse(await fetchText(url.toString(), 512 * 1024, signal), symbol);
  if (rows.length < 20) throw new Error(`${symbol} 日线数据不足`);
  return rows;
}

async function fetchLimitPool(method: string, dateKey: string, signal: AbortSignal): Promise<LimitPool> {
  const url = new URL(`${eastmoneyEndpoint}/${method}`);
  url.searchParams.set("cb", "trendsight");
  url.searchParams.set("ut", "7eea3edcaed734bea9cbfc24409ed989");
  url.searchParams.set("dpt", "wz.ztzt");
  url.searchParams.set("Pageindex", "0");
  url.searchParams.set("pagesize", "200");
  url.searchParams.set("sort", method === "getTopicZTPool" ? "fbt:asc" : "zdp:desc");
  url.searchParams.set("date", dateKey);
  url.searchParams.set("_", String(Date.now()));
  const body = await fetchText(url.toString(), maxResponseBytes, signal);
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("涨跌停池无法解析");
  const payload = JSON.parse(body.slice(start, end + 1)) as { data?: Record<string, unknown> };
  const data = payload.data ?? {};
  const tradeDate = normalizeTradeDate(data.qdate);
  const total = marketNumber(data.tc);
  if (!tradeDate || total == null || !Number.isSafeInteger(total) || total < 0
    || !Array.isArray(data.pool) || data.pool.length > total) throw new Error("涨跌停池日期、总数或列表不可用");
  const seen = new Set<string>();
  return {
    tradeDate,
    total,
    items: data.pool.map((raw) => {
      const item = (raw ?? {}) as Record<string, unknown>;
      const code = String(item.c ?? "").trim();
      const price = marketNumber(item.p);
      const change = marketNumber(item.zdp);
      const streak = marketNumber(item.lbc ?? item.ylbc ?? (item.zttj as Record<string, unknown> | undefined)?.ct);
      const bursts = marketNumber(item.zbc);
      if (!cnListVenue(code) || seen.has(code) || price == null || price <= 0 || change == null
        || (method !== "getTopicDTPool" && (streak == null || !Number.isSafeInteger(streak) || streak < 1))
        || (method === "getTopicZTPool" && (bursts == null || !Number.isSafeInteger(bursts) || bursts < 0)))
        throw new Error("涨跌停池代码、价格或事件数据异常");
      seen.add(code);
      return {
        code,
        name: String(item.n ?? code).trim(),
        price: price / 1_000,
        change,
        amount: nonNegativeNumber(item.amount),
        floatMarketCap: nonNegativeNumber(item.ltsz),
        turnover: nonNegativeNumber(item.hs),
        streak: streak ?? 0,
        firstLimit: Math.max(0, Math.floor(finiteNumber(item.fbt ?? item.yfbt))),
        lastLimit: Math.max(0, Math.floor(finiteNumber(item.lbt))),
        sealFund: nonNegativeNumber(item.fund),
        burstCount: bursts ?? 0,
        sector: String(item.hybk ?? "沪深A股").trim() || "沪深A股",
        limitPrice: finiteNumber(item.ztp) / 1_000,
      };
    }),
  };
}

function cnSeed(quote: CNQuote, current: LimitPoolItem | undefined, yesterday: LimitPoolItem | undefined, date: string, poolComplete: boolean): AnalysisSeed {
  const pool = current ?? yesterday;
  // The yesterday pool lacks seal fund, burst count and final seal time.
  const strength = current && current.firstLimit && current.floatMarketCap > 0 && current.sealFund > 0
    ? sealStrength(current) : undefined;
  const limitPrice = current?.limitPrice || current?.price || 0;
  const isSealed = limitPrice > 0 && Math.abs(quote.price - limitPrice) <= 0.005;
  const limitState = !date ? "unknown" : isSealed ? "sealed" : current ? "below-limit" : poolComplete ? "not-listed" : "unknown";
  return {
    market: "CN",
    symbol: quote.code,
    name: quote.name,
    exchange: quote.symbol.startsWith("sh") ? "沪市" : quote.symbol.startsWith("bj") ? "北交所" : quote.code.startsWith("30") ? "创业板" : "深市",
    price: quote.price,
    change: quote.change,
    previousClose: quote.previousClose,
    open: quote.open,
    high: quote.high,
    low: quote.low,
    volume: quote.volume,
    amount: quote.amount,
    marketCap: quote.marketCap,
    turnover: quote.turnover,
    sector: pool?.sector ?? "沪深A股",
    themes: pool?.sector ? [pool.sector] : ["沪深A股"],
    streak: current?.streak ?? yesterday?.streak ?? 0,
    firstLimit: pool?.firstLimit ? formatLimitTime(pool.firstLimit) : undefined,
    sealStrength: strength,
    limitDetail: pool && strength != null ? {
      first: pool.firstLimit ? formatLimitTime(pool.firstLimit) : "—",
      last: pool.lastLimit ? formatLimitTime(pool.lastLimit) : "—",
      burstCount: pool.burstCount,
      sealFund: formatAmount(pool.sealFund, "CN"),
      sealFundRatio: round(pool.floatMarketCap > 0 ? pool.sealFund / pool.floatMarketCap * 100 : 0, 2),
      shape: limitShape(quote, pool, Boolean(current)),
      strength,
    } : undefined,
    securityType: "股票",
    qualityTier: "standard",
    wasYesterdayLimit: Boolean(yesterday),
    isCurrentLimit: isSealed,
    limitStatus: { state: limitState, date },
  };
}

function usSeed(quote: USQuote & Pick<AnalysisSeed, "previousClose" | "open" | "high" | "low">, qualityTier: "standard" | "expanded" = "standard"): AnalysisSeed {
  const shares = quote.price > 0 ? quote.marketCap / quote.price : 0;
  const industry = industryForUSQuote(quote);
  return {
    market: "US",
    symbol: quote.symbol,
    name: quote.name,
    exchange: quote.exchange,
    price: quote.price,
    change: quote.change,
    previousClose: quote.previousClose,
    open: quote.open,
    high: quote.high,
    low: quote.low,
    volume: quote.volume,
    amount: quote.amount,
    marketCap: quote.marketCap,
    turnover: shares > 0 ? quote.volume / shares * 100 : 0,
    sector: industry,
    themes: [industry],
    streak: 0,
    securityType: classifyUSSecurity(quote),
    qualityTier,
    wasYesterdayLimit: false,
    isCurrentLimit: false,
  };
}

function limitShape(quote: CNQuote, item: LimitPoolItem, isCurrent: boolean): string {
  if (!isCurrent) return item.burstCount > 0 ? "昨日回封" : "昨日封板";
  const limitPrice = item.limitPrice || item.price;
  if (limitPrice > 0 && quote.open >= limitPrice * .998 && quote.low >= limitPrice * .998) return "一字板";
  if (limitPrice > 0 && quote.open >= limitPrice * .998 && quote.low < limitPrice * .998) return "T字板";
  return item.burstCount > 0 ? "换手回封" : "换手板";
}

function completePool(pool: LimitPool) {
  return Boolean(pool.tradeDate) && pool.items.length === pool.total;
}

function buildCNSnapshot(quotes: CNQuote[], limitUp: LimitPool, limitDown: LimitPool, indexes: GlobalIndexFeed | null, complete: boolean): ScreenerSnapshot {
  const up = quotes.filter((quote) => quote.change > 0).length;
  const down = quotes.filter((quote) => quote.change < 0).length;
  const averageChange = average(quotes.map((quote) => quote.change));
  const moodScore = Math.round(clamp(50 + (up - down) / Math.max(1, quotes.length) * 40 + averageChange * 8, 4, 96));
  const shanghai = indexes?.quotes.find((quote) => quote.id === "shanghai");
  const chinext = indexes?.quotes.find((quote) => quote.id === "chinext");
  return {
    mood: moodFor(moodScore),
    moodScore,
    primary: indexLabel(shanghai?.name ?? "上证指数", shanghai?.changePct),
    secondary: indexLabel(chinext?.name ?? "创业板指", chinext?.changePct),
    breadthLabel: complete ? "全市场广度" : "已读样本广度",
    breadthValue: quotes.length ? `${formatInteger(up)} / ${formatInteger(down)}` : "—",
    breadthCaption: "上涨 / 下跌",
    event: `涨停 ${limitUp.tradeDate ? formatInteger(limitUp.total) : "—"} · 跌停 ${limitDown.tradeDate ? formatInteger(limitDown.total) : "—"}`,
    liquidity: quotes.length ? `${complete ? "全市场" : "已读样本"}成交额 ${formatAmount(quotes.reduce((sum, quote) => sum + quote.amount, 0), "CN")}` : "成交额 —",
    riskBudget: moodScore >= 76 ? "高" : moodScore >= 58 ? "中高" : moodScore >= 38 ? "中" : "低",
    riskNote: !quotes.length ? "无有效报价，市场情绪待核验" : moodScore >= 58 ? "可参与 · 避免高位追涨" : "控制仓位 · 等待趋势确认",
  };
}

function buildUSSnapshot(scanned: USQuote[], qualityCount: number, opportunities: ScreenerOpportunity[], indexes: GlobalIndexFeed | null): ScreenerSnapshot {
  const sp500 = indexes?.usQuotes.find((quote) => quote.id === "sp500");
  const nasdaq = indexes?.usQuotes.find((quote) => quote.id === "nasdaq");
  const indexRows = [usIndexEvidence(sp500, "标普 500"), usIndexEvidence(nasdaq, "纳综")];
  // Require a pair of valid observations in the same session. Never mix cash with a proxy.
  const useIndexes = sp500?.phase === nasdaq?.phase && indexRows.every((row) => row.input != null);
  const averageIndexChange = useIndexes ? average(indexRows.map((row) => row.input!)) : 0;
  const moodScore = Math.round(clamp(50 + averageIndexChange * 13 + opportunities.filter((item) => item.score >= 75).length * 1.2, 8, 94));
  const breakoutCount = opportunities.filter((item) => item.strategies.includes("突破新高")).length;
  return {
    mood: moodFor(moodScore),
    moodScore,
    primary: indexRows[0].cash,
    secondary: indexRows[1].cash,
    indexEvidence: indexRows.map((row) => row.detail),
    moodInputs: `情绪分取 50 + 机会分 ≥75 的候选数 × 1.2${useIndexes ? ` + ${indexRows.map((row) => row.inputLabel).join("、")} 的平均涨跌幅（百分点）× 13` : "。两条同一时段行情未通过核验，仅用候选计数"}，限制在 8–94 分。`,
    breadthLabel: "涨幅榜样本漏斗",
    breadthValue: `${scanned.length} / ${qualityCount}`,
    breadthCaption: "涨幅榜扫描 / 质量通过",
    event: `突破信号 ${breakoutCount}`,
    liquidity: `扫描样本成交额 ${formatAmount(scanned.reduce((sum, quote) => sum + quote.amount, 0), "US")}`,
    riskBudget: moodScore >= 72 ? "中高" : moodScore >= 45 ? "中" : "低",
    riskNote: moodScore >= 55 ? "顺势参与 · 小盘股降权" : "减少追涨 · 等待指数企稳",
  };
}

function buildCNStructure(current: LimitPool, yesterday: LimitPool): ScreenerStructure {
  const complete = completePool(current);
  const comparable = complete && completePool(yesterday);
  const groups = new Map<number, string[]>();
  for (const item of current.items) {
    const streak = Math.max(1, item.streak);
    groups.set(streak, [...(groups.get(streak) ?? []), item.name]);
  }
  const rows = [...groups.entries()]
    .sort((left, right) => right[0] - left[0])
    .slice(0, 5)
    .map(([level, names]) => ({ level: level === 1 ? "首板" : `${level}板`, names: names.slice(0, 4) }));
  const promotions = yesterday.items.filter((item) => current.items.some((currentItem) => currentItem.code === item.code)).length;
  const bursts = current.items.reduce((sum, item) => sum + item.burstCount, 0);
  const highest = Math.max(0, ...current.items.map((item) => item.streak));
  return {
    title: "连板梯队",
    badge: !current.tradeDate ? "涨停池未取得" : !complete ? "部分样本" : highest ? `最高 ${highest}板` : "暂无涨停",
    rows,
    stats: [
      { label: "晋级率", value: comparable && yesterday.items.length ? `${Math.round(promotions / yesterday.items.length * 100)}%` : "—" },
      { label: "炸板次数", value: complete ? String(bursts) : "—" },
      { label: "首板", value: complete ? String(current.items.filter((item) => item.streak <= 1).length) : "—" },
    ],
    note: !complete ? "未取得同一交易日的完整涨停池，无法判断未列入的证券是否涨停。"
      : !comparable ? "昨日涨停池缺失或不完整，暂停计算晋级率。"
      : "梯队、首次封板、炸板次数与晋级率均来自当前涨停池及昨日涨停池，盘中会随行情变化。",
  };
}

function buildUSStructure(scannedCount: number, qualityQuotes: USQuote[], expandedQuotes: USQuote[], opportunities: ScreenerOpportunity[]): ScreenerStructure {
  return {
    title: "默认质量过滤",
    badge: "已开启",
    rows: [
      { level: "市值", names: ["> $500M"] },
      { level: "股价", names: ["> $5"] },
      { level: "成交", names: ["> $10M"] },
      { level: "证券", names: ["剔除权证与异常代码"] },
    ],
    stats: [
      { label: "扫描", value: String(scannedCount) },
      { label: "通过", value: String(qualityQuotes.length) },
      { label: "扩展", value: String(expandedQuotes.length) },
      { label: "突破", value: String(opportunities.filter((item) => item.strategies.includes("突破新高")).length) },
    ],
    note: "先对新浪美股涨幅榜执行流动性和市值过滤，再以日K计算趋势与动量，避免低流动性高涨幅样本进入推荐池。",
  };
}

function buildThemes(raw: Array<{ symbol: string; name: string; change: number }>, opportunities: ScreenerOpportunity[]): ScreenerTheme[] {
  const groups = new Map<string, { total: number; count: number }>();
  const seen = new Set<string>();
  const fallback = opportunities.map(item => ({ symbol: item.symbol, name: item.sector, change: item.change }));
  for (const item of [...raw, ...fallback]) {
    const name = item.name.trim();
    if (!name || seen.has(item.symbol)) continue;
    seen.add(item.symbol);
    const existing = groups.get(name) ?? { total: 0, count: 0 };
    existing.total += item.change;
    existing.count += 1;
    groups.set(name, existing);
  }
  return [...groups.entries()]
    .map(([name, value]) => ({
      name,
      change: round(value.total / value.count, 2),
      count: value.count,
      heat: Math.round(clamp(2.5 + value.total / value.count / 2 + Math.log2(value.count + 1) / 2, 1, 5)),
    }))
    .sort((left, right) => (right.heat - left.heat) || (right.count - left.count))
    .slice(0, 5);
}

function cnBrief(snapshot: ScreenerSnapshot, opportunities: ScreenerOpportunity[]): ScreenerFeed["brief"] {
  const breakout = opportunities.filter((item) => item.strategies.includes("趋势突破")).length;
  const volume = opportunities.filter((item) => item.strategies.includes("放量上涨")).length;
  return {
    priority: breakout >= volume ? "趋势突破  >  放量上涨  >  高位连板" : "放量上涨  >  趋势突破  >  高位连板",
    summary: `当前市场情绪为${snapshot.mood}。候选池中有 ${breakout} 只趋势突破、${volume} 只放量上涨；模型优先保留收盘位置强、趋势与量能同时确认的标的。`,
    positiveTag: "优先 · 趋势确认",
    warningTag: "回避 · 长上影与高换手",
  };
}

function usBrief(snapshot: ScreenerSnapshot): ScreenerFeed["brief"] {
  return {
    priority: "Momentum  >  新高突破  >  高波动 Gap",
    summary: `指数与涨幅榜样本共同指向${snapshot.mood}环境。质量过滤先于动量排序，小市值、低价格与低成交额证券不会进入候选池。`,
    positiveTag: "优先 · 流动性与趋势",
    warningTag: "回避 · 低流动性跳空",
  };
}

function cnStrategies(seed: AnalysisSeed, state: { breakout20: boolean; volumeRatio: number }): string[] {
  const values: string[] = [];
  if (seed.wasYesterdayLimit) values.push("昨日涨停");
  if (seed.streak >= 2) values.push("连板股");
  if (state.breakout20) values.push("趋势突破");
  if (state.volumeRatio >= 1.3 && seed.change > 0) values.push("放量上涨");
  return values;
}

function usStrategies(seed: AnalysisSeed, state: { breakout60: boolean; volumeRatio: number; gap: number; return20: number | null; ma20: number }): string[] {
  const values: string[] = [];
  if (seed.change >= 3) values.push("强势股");
  if (state.gap >= 3) values.push("Gap Up");
  if (state.breakout60) values.push("突破新高");
  if (state.volumeRatio >= 1.3 && seed.change > 0) values.push("放量上涨");
  if (state.return20 != null && state.return20 > 4 && seed.price > state.ma20) values.push("Momentum");
  return values;
}

function signalFor(seed: AnalysisSeed, state: { breakout20: boolean; breakout60: boolean; volumeRatio: number; gap: number; return20: number | null }): string {
  if (seed.isCurrentLimit) return seed.streak >= 2 ? `${seed.streak}连板` : "涨停";
  if (seed.wasYesterdayLimit) return seed.streak >= 2 ? `昨日${seed.streak}板` : "昨日涨停";
  if (state.breakout60) return seed.market === "US" ? "阶段新高" : "60日新高";
  if (state.breakout20) return "20日新高";
  if (state.gap >= 3) return "Gap Up";
  if (state.volumeRatio >= 1.5) return seed.change > 0 ? "放量上涨" : seed.change < 0 ? "放量下跌" : "放量持平";
  if (state.return20 != null && state.return20 > 5) return "Momentum";
  return "结构观察";
}

function buildReasons(seed: AnalysisSeed, state: { ma5: number; ma10: number; ma20: number; closePosition: number; volumeRatio: number; return5: number; return20: number | null; breakout20: boolean; breakout60: boolean; gap: number }): string[] {
  const values: string[] = [];
  if (seed.isCurrentLimit) values.push(`${seed.streak >= 2 ? `${seed.streak}连板` : "当日涨停"}${seed.firstLimit ? `，首次封板 ${seed.firstLimit}` : ""}`);
  else if (seed.wasYesterdayLimit) values.push(`上个交易日涨停，当前交易日涨幅 ${signed(seed.change)}%`);
  if (seed.high > seed.low && state.closePosition >= 80 && state.closePosition <= 100) values.push(
    `${seed.market === "US" ? "评分日 K 价" : "现价"}位于日内区间上方 ${state.closePosition.toFixed(0)}%`,
  );
  if (state.volumeRatio >= 1.2) values.push(`成交量为前 5 日均量的 ${state.volumeRatio.toFixed(2)} 倍`);
  if (seed.price > state.ma5 && state.ma5 > state.ma10 && state.ma10 > state.ma20) values.push("MA5、MA10、MA20 呈多头排列");
  else if (seed.price > state.ma20) values.push("价格运行于 MA20 上方");
  if (state.breakout60) values.push("价格突破前 60 个交易日最高价");
  else if (state.breakout20) values.push("价格突破近 20 个交易日高位");
  if (state.gap >= 3) values.push(`相对前收跳空 ${state.gap.toFixed(1)}%`);
  if (state.return5 > 3) values.push(`近 5 日累计涨幅 ${state.return5.toFixed(1)}%`);
  if (values.length < 3 && state.return20 != null) values.push(`近 20 日动量 ${signed(state.return20)}%`);
  return values.slice(0, 5);
}

function buildRisks(seed: AnalysisSeed, state: { ma5Distance: number; return5: number; atrPct: number; volumeRatio: number; gap: number; closePosition: number }): string[] {
  const values: string[] = [];
  if (state.ma5Distance > 7) values.push(`价格高于 MA5 ${state.ma5Distance.toFixed(1)}%，短线乖离偏大`);
  if (state.return5 > 15) values.push(`近 5 日累计上涨 ${state.return5.toFixed(1)}%，存在获利兑现压力`);
  if (seed.turnover > 12) values.push(`换手率 ${seed.turnover.toFixed(1)}%，筹码分歧较大`);
  if (state.atrPct > 5) values.push(`近 14 日真实波幅约 ${state.atrPct.toFixed(1)}%，价格波动偏高`);
  if (state.volumeRatio > 3.5) values.push("成交量显著偏离常态，需防范放量滞涨");
  if (state.gap > 7) values.push(`跳空幅度 ${state.gap.toFixed(1)}%，存在回补缺口风险`);
  if (state.closePosition < 55) values.push("价格未能守在日内区间上半部，上方抛压仍需确认");
  if (!values.length) values.push("公开行情可能延迟，盘中信号需结合最新报价复核");
  return values.slice(0, 4);
}

export function buildStrategyEvidence(market: ScreenerMarket, histories: DailyRow[][], symbols?: string[], output?: StrategySamples): ScreenerStrategyEvidence[] {
  const samples = new Map<string, StrategySample[]>();
  const push = (strategy: string, sample: StrategySample) => {
    const group = samples.get(strategy);
    if (group) group.push(sample);
    else samples.set(strategy, [sample]);
  };

  // Both feeds pass one history for each distinct candidate in this market.
  for (const [security, rows] of histories.entries()) {
    for (let index = 20; index < rows.length - 3; index += 1) {
      const current = rows[index];
      const previous = rows[index - 1];
      const next = rows[index + 1];
      const forward = rows.slice(index + 1, index + 4);
      const previous5 = rows.slice(index - 5, index);
      const previous20 = rows.slice(index - 20, index);
      const previous60 = rows.slice(Math.max(0, index - 60), index);
      const volumeBase = average(previous5.map((row) => row.volume));
      if (!(volumeBase > 0 && current.volume > 0)) continue;
      const volumeRatio = current.volume / volumeBase;
      const change = percentChange(current.close, previous.close);
      const gap = percentChange(current.open, previous.close);
      const return20 = percentChange(current.close, rows[index - 20].close);
      const ma20 = average(rows.slice(index - 19, index + 1).map(row => row.close));
      const breakout20 = current.close > Math.max(...previous20.map((row) => row.high));
      const breakout60 = previous60.length === 60 && current.close > Math.max(...previous60.map((row) => row.high));
      const strategies = market === "CN"
        ? [breakout20 ? "趋势突破" : "", volumeRatio >= 1.3 && change > 0 ? "放量上涨" : ""]
        : [change >= 3 ? "强势股" : "", gap >= 3 ? "Gap Up" : "", breakout60 ? "突破新高" : "", volumeRatio >= 1.3 && change > 0 ? "放量上涨" : "", return20 > 4 && current.close > ma20 ? "Momentum" : ""];
      const sample = {
        security: symbols?.[security] ?? String(security), date: current.date,
        return1: clamp(percentChange(next.close, current.close), -50, 50),
        return3: clamp(percentChange(forward.at(-1)?.close ?? next.close, current.close), -50, 50),
        mfe3: clamp(Math.max(0, percentChange(Math.max(...forward.map((row) => row.high)), current.close)), 0, 50),
        mae3: clamp(Math.min(0, percentChange(Math.min(...forward.map((row) => row.low)), current.close)), -50, 0),
      };
      for (const strategy of unique(strategies.filter(Boolean))) push(strategy, sample);
    }
  }

  const grouped = Object.fromEntries(samples);
  if (output) Object.assign(output, grouped);
  return summarizeStrategySamples(market, grouped, historyWindowDays);
}

function isCNQualityQuote(quote: CNQuote): boolean {
  return quote.change > 0 && isCNAnalysisQuote(quote);
}

function isCNAnalysisQuote(quote: CNQuote): boolean {
  return quote.price > 2 && quote.amount >= 50_000_000 && quote.change > -9.5
    && !/^(?:XD|XR|DR)?S?\*?ST|退$|^N/i.test(quote.name);
}

function isCNAccumulationQuote(quote: CNQuote): boolean {
  return quote.change >= -3.5 && quote.change <= 5 && quote.turnover >= .3 && quote.turnover <= 10;
}

function isUSQualityQuote(quote: USQuote, tier: "standard" | "expanded" = "standard"): boolean {
  // A trailing letter is also part of many ordinary tickers (UBER, PLTR, MU).
  // Use explicit instrument labels or delimited suffixes instead.
  const suspicious = /\b(?:WARRANTS?|RIGHTS?|UNITS?)\b|权证|认股权|配股权|单位证券/i.test(`${quote.name} ${quote.englishName} ${quote.category}`)
    || /[.-](?:W|WS|WT|R|RT|U|UN)$/.test(quote.symbol);
  if (suspicious || quote.change <= 0) return false;
  if (tier === "expanded") return quote.price >= 2 && quote.marketCap >= 100_000_000 && quote.amount >= 3_000_000;
  return quote.price >= 5
    && quote.marketCap >= 500_000_000
    && quote.amount >= 10_000_000
    && classifyUSSecurity(quote) !== "杠杆ETF";
}

function classifyUSSecurity(quote: USQuote): ScreenerSecurityType {
  const fund = fundObjectives.get(quote.symbol);
  if (fund) return fund.dailyMultiple == null ? "ETF" : "杠杆ETF";
  const label = `${quote.name} ${quote.englishName} ${quote.category}`.toUpperCase();
  if (/\b(?:ETF|FUND)\b|交易型开放式指数基金/.test(label))
    return /\b(?:2X|3X|ULTRA|DAILY TARGET|LEVERAGED|INVERSE)\b|[二两三23]倍|反向|杠杆/.test(label) ? "杠杆ETF" : "ETF";
  if (/\bTRUST\b/.test(label)) return "信托";
  return "股票";
}

function industryForUSQuote(quote: USQuote): string {
  const value = quote.category.trim();
  if (value && !/^(?:NASDAQ|NYSE|AMEX|US)$/i.test(value)) return value;
  const type = classifyUSSecurity(quote);
  return type === "股票" ? "其他行业" : type;
}

function cnPreScore(quote: CNQuote): number {
  return quote.change * 3 + Math.min(quote.turnover, 25) * .45 + Math.log10(Math.max(quote.amount, 1)) * 2;
}

function cnAccumulationPreScore(quote: CNQuote): number {
  const closePosition = quote.high > quote.low ? (quote.price - quote.low) / (quote.high - quote.low) * 100 : 50;
  const changeFit = 16 - Math.abs(quote.change - .6) * 3;
  const turnoverFit = 14 - Math.abs(quote.turnover - 3.5) * 1.8;
  const liquidity = clamp((Math.log10(Math.max(quote.amount, 1)) - 7) * 8, 0, 24);
  return changeFit + turnoverFit + liquidity + clamp((closePosition - 40) * .18, -5, 10);
}

function usPreScore(quote: USQuote): number {
  return quote.change * 2 + Math.log10(Math.max(quote.amount, 1)) * 2 + Math.log10(Math.max(quote.marketCap, 1));
}

function recommendationFor(score: number, risk: number): ScreenerRecommendation {
  if (score >= 86 && risk < 58) return "强烈关注";
  if (score >= 76 && risk < 68) return "值得关注";
  if (score >= 65 && risk < 78) return "观察";
  return "谨慎";
}

function sealStrength(item: LimitPoolItem): number {
  const clock = item.firstLimit ? Math.floor(item.firstLimit / 10_000) * 60 + Math.floor(item.firstLimit / 100) % 100 : 15 * 60;
  const earlyBonus = clamp((11 * 60 - clock) / 4, -8, 22);
  const fundRatio = item.floatMarketCap > 0 ? item.sealFund / item.floatMarketCap * 100 : 0;
  return Math.round(clamp(52 + earlyBonus + Math.min(fundRatio * 5, 24) - item.burstCount * 7 + Math.min(item.streak, 3) * 2, 20, 98));
}

function moodFor(score: number): ScreenerSnapshot["mood"] {
  if (score >= 82) return "极强";
  if (score >= 62) return "偏强";
  if (score >= 42) return "中性";
  if (score >= 22) return "偏弱";
  return "极弱";
}

function cnQuoteStatus(now: Date, tradeDate: string): string {
  const today = zonedDate(now, "Asia/Shanghai");
  const clock = zonedTime(now, "Asia/Shanghai");
  if (tradeDate === today && ((clock >= "09:30" && clock <= "11:30") || (clock >= "13:00" && clock <= "15:00"))) return "盘中公开行情";
  return tradeDate === today ? "当日公开报价 · 收盘待核验" : "公开报价 · 样本日期见详情";
}

function usQuoteStatus(): string {
  return "美股涨幅榜抽样 · 常规盘日 K 评分";
}

function indexLabel(name: string, change: number | null | undefined): string {
  return `${name} ${change == null ? "—" : `${signed(change)}%`}`;
}

function formatAmount(value: number, market: ScreenerMarket): string {
  if (!Number.isFinite(value) || value <= 0) return "—";
  if (market === "CN") return value >= 1_000_000_000_000 ? `${round(value / 1_000_000_000_000, 2)}万亿` : `${round(value / 100_000_000, 2)}亿`;
  return value >= 1_000_000_000 ? `$${round(value / 1_000_000_000, 2)}B` : `$${round(value / 1_000_000, 1)}M`;
}

function formatLimitTime(value: number): string {
  const raw = String(value).padStart(6, "0");
  return `${raw.slice(0, 2)}:${raw.slice(2, 4)}`;
}

function normalizeTradeDate(value: unknown): string {
  const parts = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})$/.exec(String(value ?? "").trim());
  if (!parts) return "";
  const date = parts.slice(1).join("-");
  return validMarketDay(date) ? date : "";
}

function normalizeUSExchange(value: unknown): string {
  const market = String(value ?? "").trim().toUpperCase();
  if (market.includes("NYSE") || market === "N") return "NYSE";
  if (market.includes("AMEX") || market === "A") return "AMEX";
  if (market.includes("NASDAQ") || market === "Q") return "NASDAQ";
  return "交易所待核验";
}

function emptyPool(): LimitPool { return { tradeDate: "", total: 0, items: [] }; }

function latestOpportunityDate(items: ScreenerOpportunity[]): string {
  return items.map((item) => item.audit.lastBarDate).sort().at(-1) ?? "";
}

function averageTrueRange(rows: DailyRow[]): number {
  if (rows.length < 2) return 0;
  const ranges = rows.slice(1).map((row, index) => Math.max(row.high - row.low, Math.abs(row.high - rows[index].close), Math.abs(row.low - rows[index].close)));
  return average(ranges.slice(-14));
}

export async function fetchText(url: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const attempts = 2;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    signal?.throwIfAborted();
    const deadline = createRequestDeadline(signal, 9_000);
    let retryable = true;
    try {
      return await deadline.run(async () => {
        const response = await fetch(url, {
          cache: "no-store",
          headers: {
            Accept: "*/*",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            Referer: url.includes("eastmoney") ? "https://quote.eastmoney.com/ztb/" : "https://finance.sina.com.cn/",
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0 Safari/537.36",
          },
          signal: deadline.signal,
        });
        if (!response.ok) {
          retryable = isTransientUpstreamStatus(response.status);
          // Release an unread error response before retrying.
          void response.body?.cancel().catch(() => {});
          throw new Error(`上游行情请求失败：HTTP ${response.status}`);
        }
        const body = await readBoundedText(response, maxBytes, deadline.signal, new TextDecoder("utf-8", { fatal: true }));
        deadline.signal.throwIfAborted();
        if (!body) {
          retryable = false;
          throw new Error("上游行情响应超过安全上限");
        }
        if (!body.raw && body.bytes) throw new Error("上游行情编码异常");
        return body.raw;
      });
    } catch (reason) {
      signal?.throwIfAborted();
      if (!retryable || attempt === attempts - 1) throw reason;
    } finally {
      deadline.dispose();
    }
    await waitForRetry(url, attempt, signal);
  }
  throw new Error("上游行情请求失败：重试次数已用尽");
}

export function isTransientUpstreamStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status === 456 || status >= 500;
}

async function waitForRetry(url: string, attempt: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const stagger = [...url].reduce((sum, character) => (sum + character.charCodeAt(0)) % 60, 0);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, 120 * (attempt + 1) + stagger);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function mapLimited<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>, signal: AbortSignal): Promise<Array<{ ok: true; value: R } | { ok: false; reason: unknown }>> {
  const results: Array<{ ok: true; value: R } | { ok: false; reason: unknown }> = new Array(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      signal.throwIfAborted();
      const index = cursor++;
      try {
        results[index] = { ok: true, value: await worker(items[index], index) };
      } catch (reason) {
        signal.throwIfAborted();
        results[index] = { ok: false, reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  signal.throwIfAborted();
  return results;
}

function coverageDiagnostics(pages: {
  requestedPageCount: number; failedPageCount: number; coverageWarning?: string; pagesTimedOut?: boolean;
}, sampling?: ScreenerSampling) {
  const warnings: string[] = [];
  if (pages.failedPageCount) warnings.push(`行情分页 ${pages.failedPageCount}/${pages.requestedPageCount} 页${pages.pagesTimedOut ? "超时或未完成" : "获取失败"}，已保留其余分页`);
  if (pages.coverageWarning) warnings.push(pages.coverageWarning);
  warnings.push(...historyWarnings(sampling));
  return { requestedPageCount: pages.requestedPageCount, failedPageCount: pages.failedPageCount, incomplete: warnings.length > 0, warnings };
}

function zonedDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function zonedTime(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
}

function signed(value: number): string { return `${value >= 0 ? "+" : ""}${round(value, 2)}`; }
function formatInteger(value: number): string { return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(value); }
function percentChange(value: number, anchor: number): number { return anchor > 0 ? (value / anchor - 1) * 100 : 0; }
function historicalReturn(rows: DailyRow[], days: number): number | null {
  if (rows.length <= days) return null;
  const sample = rows.slice(-days - 1);
  if (sample.some((row, i) => !(row.close > 0) || !Number.isFinite(row.close) || (i > 0 && row.date <= sample[i - 1].date))) return null;
  return percentChange(sample.at(-1)!.close, sample[0].close);
}
function average(values: number[]): number { return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0; }
function round(value: number, digits: number): number { const factor = 10 ** digits; return Math.round(value * factor) / factor; }
function clamp(value: number, minimum: number, maximum: number): number { return Math.min(maximum, Math.max(minimum, value)); }
function finiteNumber(value: unknown): number { return marketNumber(value) ?? 0; }
function positiveNumber(value: unknown): number { const parsed = finiteNumber(value); return parsed > 0 ? parsed : 0; }
function nonNegativeNumber(value: unknown): number { const parsed = finiteNumber(value); return parsed >= 0 ? parsed : 0; }
function unique(values: string[]): string[] { return [...new Set(values)]; }
