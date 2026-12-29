import { providerOk, readProviderText } from "./boundedText.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { minuteRefreshIssue } from "./minuteQuality.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { cnStockVenue, eastmoneyStockMarket, marketNumber, matchesCnSeries, parseCnStockCode, validCnPrices, validMarketDay, validMarketTime } from "./cnMarketValidation.ts";
import { equitySessionClose, equitySessionLabel } from "./equitySessions.ts";
import { visibleCnMinute } from "./signalEvidence.ts";
import { cnObservation, compareCNQuotes } from "./cnQuoteCrossCheck.ts";
import type { QuoteCrossCheck } from "./quoteCrossCheck.ts";

const minuteEndpoint = "https://quotes.sina.cn/cn/api/jsonp_v2.php/ticklens=/CN_MarketDataService.getKLineData";
const quoteEndpoint = "https://hq.sinajs.cn/list=";
const tencentQuoteEndpoint = "https://qt.gtimg.cn/q=";
const eastmoneyMinuteEndpoint = "https://push2his.eastmoney.com/api/qt/stock/kline/get";
const maxResponseBytes = 2 * 1024 * 1024;
const sinaRateLimitCooldownMs = 60_000;
const realtimeRequests = new Map<string, Promise<RealtimeSnapshot>>();
let sinaUnavailableUntil = 0;

export type RealtimeMinuteCandle = {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
};

export type OrderBookLevel = { level: number; price: number; volume: number };

export type RealtimeSnapshot = {
  code: string;
  name: string;
  date: string;
  time: string;
  marketStatus: string;
  price: number;
  previousClose: number;
  open: number;
  high: number;
  low: number;
  change: number;
  changePct: number;
  volume: number;
  amount: number;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  minuteCandles: RealtimeMinuteCandle[];
  noTradeMinutes?: string[];
  minuteBackupNote?: string;
  minuteSupplement?: {
    primaryFetchedAt: string;
    source: string;
    fetchedAt: string;
    traded: string[];
    noTrade: string[];
  };
  minuteStatus?: "ready" | "empty" | "error";
  minuteSource?: string;
  minuteFetchedAt?: string;
  usExtended?: import("./usMinuteSession.ts").USExtendedQuote;
  usRawPrices?: QuoteCrossCheck["primary"]["usRawPrices"];
  amountEstimated?: boolean;
  crossCheck?: QuoteCrossCheck;
  limits?: QuoteCrossCheck["primary"]["limits"];
  volumeStep?: number;
  amountStep?: number;
  source: string;
  fetchedAt: string;
  quoteKind?: "delayed" | "daily-close" | "daily-bar";
};

export type PortfolioRealtimeSnapshot = RealtimeSnapshot | {
  code: string;
  date: string;
  fetchedAt: string;
  minuteCandles: RealtimeMinuteCandle[];
  minuteStatus: "ready";
  minuteSource: string;
  quoteUnavailable: true;
};

type QuoteData = Omit<RealtimeSnapshot, "code" | "marketStatus" | "minuteCandles" | "source" | "fetchedAt">;

export function normalizeRealtimeRequest(value: unknown): { code: string } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const code = parseCnStockCode((value as { code?: unknown }).code);
  if (!code) throw new Error("请输入有效的 6 位沪深 A 股代码");
  return { code };
}

export async function fetchRealtimeSnapshot(code: string, signal?: AbortSignal): Promise<RealtimeSnapshot> {
  const normalized = normalizeRealtimeRequest({ code }).code;
  signal?.throwIfAborted();
  if (signal) return fetchRealtimeSnapshotWithFallback(normalized, signal);
  const activeRequest = realtimeRequests.get(normalized);
  if (activeRequest) return activeRequest;

  const request = fetchRealtimeSnapshotWithFallback(normalized);
  realtimeRequests.set(normalized, request);
  try {
    return await request;
  } finally {
    if (realtimeRequests.get(normalized) === request) realtimeRequests.delete(normalized);
  }
}

type MinuteBatch = { value: RealtimeMinuteCandle[] | null; fetchedAt: string };

function minuteFields(batch: MinuteBatch, date: string, minuteSource: string) {
  const clock = exchangeClock("CN", new Date(batch.fetchedAt));
  const minuteCandles = (batch.value ?? [])
    .filter(bar => bar.time.startsWith(date + " ") && visibleCnMinute(date, bar.time.slice(11, 16), clock, true))
    .map(bar => ({ ...bar, time: bar.time.slice(11, 16) }));
  const minuteStatus = batch.value === null ? "error" : minuteCandles.length ? "ready" : "empty";
  return { minuteSource, minuteCandles, minuteStatus, minuteFetchedAt: batch.fetchedAt } as const;
}

// The opening auction can be reported under the first 09:31 minute label
// before 09:30. Until that interval starts, an empty series is expected.
function minutesExpected(snapshot: RealtimeSnapshot) {
  const clock = exchangeClock("CN", new Date(snapshot.minuteFetchedAt ?? snapshot.fetchedAt));
  return snapshot.date < clock.date || clock.time >= "09:30:00";
}

async function fetchRealtimeSnapshotWithFallback(normalized: string, signal?: AbortSignal): Promise<RealtimeSnapshot> {
  let primaryError: unknown = new Error("新浪主源正处于限流冷却期");
  let primary: RealtimeSnapshot | undefined;
  let primaryMinutes: Promise<MinuteBatch> | undefined;
  if (Date.now() >= sinaUnavailableUntil) {
    try {
      primaryMinutes = fetchSinaMinuteBars(cnStockVenue(normalized) + normalized, signal).catch(() => null).then(timestampResponse);
      primary = await fetchSinaSnapshot(normalized, primaryMinutes, signal);
      const minutes = await primaryMinutes;
      const clock = exchangeClock("CN", new Date(minutes.fetchedAt));
      const last = minutes.value?.findLast(bar => bar.volume > 0 && bar.time <= clock.date + " " + clock.time);
      // Only try another quote if this very poll proves trading continued.
      if (last && Date.parse(last.time.replace(" ", "T") + "+08:00") - Date.parse(primary.date + "T" + primary.time + "+08:00") > 120_000) {
        const newer = await fetchFallbackSnapshot(normalized, signal, minutes).catch(() => undefined);
        signal?.throwIfAborted();
        if (!newer) {
          primary.crossCheck = { status: "unavailable", primary: cnObservation(primary, "新浪"), detail: "腾讯备用报价不可用" };
        } else {
          const sina = cnObservation(primary, "新浪");
          const tencent = cnObservation(newer, "腾讯");
          if (newer.date + newer.time > primary.date + primary.time) primary = newer;
          primary.crossCheck = primary === newer ? compareCNQuotes(tencent, sina) : compareCNQuotes(sina, tencent);
        }
      }
      sinaUnavailableUntil = 0;
      if (!minutesExpected(primary) || !minuteRefreshIssue(primary, "CN")) return primary;
    } catch (reason) {
      signal?.throwIfAborted();
      primaryError = reason;
      const message = errorMessage(reason);
      if (/HTTP (?:403|429)\b/.test(message)) sinaUnavailableUntil = Date.now() + sinaRateLimitCooldownMs;
    }
  }

  try {
    if (!primary) {
      const fallback = await fetchFallbackSnapshot(normalized, signal);
      if (!primaryMinutes || !minutesExpected(fallback) || !minuteRefreshIssue(fallback, "CN")) return fallback;
      // The primary quote can fail independently of its own healthy minute
      // request. Never borrow another poll's series or update its timestamp.
      const alternate = { ...fallback, ...minuteFields(await primaryMinutes, fallback.date, "新浪分钟 K") };
      return minuteRefreshIssue(alternate, "CN") ? fallback : alternate;
    }
    // A minute outage does not require another quote. Use one complete
    // same-day series, even if the backup quote provider is unavailable.
    const backup = await fetchEastmoneyMinuteBars(normalized, signal).then(timestampResponse);
    const fallback = { ...primary, ...minuteFields(backup, primary.date, "东方财富分钟 K") };
    return minuteRefreshIssue(fallback, "CN") ? primary : fallback;
  } catch (fallbackError) {
    signal?.throwIfAborted();
    if (primary) return primary;
    throw new Error(`实时行情主备服务均不可用：主源 ${errorMessage(primaryError)}；备用源 ${errorMessage(fallbackError)}`);
  }
}

function fetchSinaMinuteBars(symbol: string, signal?: AbortSignal) {
  const minuteUrl = new URL(minuteEndpoint);
  minuteUrl.searchParams.set("symbol", symbol);
  minuteUrl.searchParams.set("scale", "1");
  minuteUrl.searchParams.set("ma", "no");
  minuteUrl.searchParams.set("datalen", "480");
  const requestNonce = Date.now().toString();
  minuteUrl.searchParams.set("_", requestNonce);
  return fetchText(minuteUrl, "utf-8", signal).then(body => parseMinuteKlineResponse(body, symbol));
}

// Stamp each response on completion. Waiting for its sibling must not move a pre-close observation past the close.
function timestampResponse<T>(value: T) {
  return { value, fetchedAt: new Date().toISOString() };
}

function verifyQuoteCapture(quote: QuoteData, fetchedAt: string) {
  const clock = exchangeClock("CN", new Date(fetchedAt));
  if (equitySessionClose("CN", quote.date) === null || `${quote.date} ${quote.time}` > `${clock.date} ${clock.time}`) {
    throw new Error("实时报价为休市日或晚于采集时间");
  }
}

async function fetchSinaSnapshot(normalized: string, primaryMinutes: Promise<MinuteBatch>, signal?: AbortSignal): Promise<RealtimeSnapshot> {
  const symbol = cnStockVenue(normalized) + normalized;
  const [minutes, quoteBody] = await Promise.all([
    primaryMinutes,
    fetchText(`${quoteEndpoint}${symbol}`, "gbk", signal).then(timestampResponse),
  ]);
  const quote = parseQuoteResponse(quoteBody.value, symbol);
  verifyQuoteCapture(quote, quoteBody.fetchedAt);
  return {
    code: normalized,
    ...quote,
    marketStatus: marketStatus(quote.date, quote.time),
    ...minuteFields(minutes, quote.date, "新浪分钟 K"),
    source: "新浪 HTTPS 实时行情与五档盘口",
    fetchedAt: quoteBody.fetchedAt,
  };
}

function fetchEastmoneyMinuteBars(normalized: string, signal?: AbortSignal) {
  const minuteUrl = new URL(eastmoneyMinuteEndpoint);
  minuteUrl.searchParams.set("secid", `${eastmoneyStockMarket(normalized)}.${normalized}`);
  minuteUrl.searchParams.set("klt", "1");
  minuteUrl.searchParams.set("fqt", "0");
  minuteUrl.searchParams.set("lmt", "480");
  minuteUrl.searchParams.set("end", "20500101");
  minuteUrl.searchParams.set("fields1", "f1,f2,f3,f4,f5,f6");
  minuteUrl.searchParams.set("fields2", "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61");
  minuteUrl.searchParams.set("_", Date.now().toString());
  return fetchProviderText(minuteUrl, "utf-8", "https://quote.eastmoney.com/", signal)
    .then(body => parseEastmoneyMinuteResponse(body, normalized));
}

async function fetchTencentQuote(normalized: string, signal?: AbortSignal) {
  const symbol = cnStockVenue(normalized) + normalized;
  const quoteBody = await fetchProviderText(`${tencentQuoteEndpoint}${symbol}`, "gbk", "https://gu.qq.com/", signal).then(timestampResponse);
  const quote = parseTencentQuoteResponse(quoteBody.value, symbol);
  verifyQuoteCapture(quote, quoteBody.fetchedAt);
  return { code: normalized, ...quote, fetchedAt: quoteBody.fetchedAt };
}

// The public API runs this inside the completed-snapshot cache loader. Reuse a
// fallback attempt from this poll; never request a second book or minute series.
export async function checkCNQuote(snapshot: RealtimeSnapshot, signal: AbortSignal): Promise<QuoteCrossCheck> {
  signal.throwIfAborted();
  if (snapshot.crossCheck) return snapshot.crossCheck;
  if (snapshot.source.startsWith("腾讯")) {
    return { status: "unavailable", primary: cnObservation(snapshot, "腾讯"), detail: "新浪报价不可用，仅有腾讯报价" };
  }
  if (!snapshot.source.startsWith("新浪")) {
    return { status: "incomparable", primary: cnObservation(snapshot, snapshot.source), detail: "当前报价来源未核实" };
  }
  const primary = cnObservation(snapshot, "新浪");
  const deadline = createRequestDeadline(signal, 1500);
  try {
    const quote = await deadline.run(() => fetchTencentQuote(snapshot.code, deadline.signal));
    return compareCNQuotes(primary, cnObservation(quote, "腾讯"));
  } catch (error) {
    signal.throwIfAborted();
    return { status: "unavailable", primary, detail: "腾讯核对未完成：" + errorMessage(error) };
  } finally {
    deadline.dispose();
  }
}

async function fetchFallbackSnapshot(normalized: string, signal?: AbortSignal, samePoll?: MinuteBatch): Promise<RealtimeSnapshot> {
  const [quote, minutes] = await Promise.all([
    fetchTencentQuote(normalized, signal),
    samePoll ?? fetchEastmoneyMinuteBars(normalized, signal).catch(() => null).then(timestampResponse),
  ]);
  return {
    ...quote,
    marketStatus: marketStatus(quote.date, quote.time),
    ...minuteFields(minutes, quote.date, samePoll ? "新浪分钟 K" : "东方财富分钟 K"),
    source: "腾讯 HTTPS 实时盘口（新浪主源自动降级）",
  };
}

export async function fetchPortfolioMinuteFallback(code: string, now?: Date, signal?: AbortSignal): Promise<PortfolioRealtimeSnapshot> {
  signal?.throwIfAborted();
  code = normalizeRealtimeRequest({ code }).code;
  let partial: Extract<PortfolioRealtimeSnapshot, { quoteUnavailable: true }> | undefined;
  const read = async (minuteSource: string, request: Promise<RealtimeMinuteCandle[]>) => {
    const rows = await request;
    const received = now ?? new Date();
    const clock = exchangeClock("CN", received);
    const date = clock.date;
    const fetchedAt = received.toISOString();
    const { minuteCandles } = minuteFields({ value: rows, fetchedAt }, date, minuteSource);
    if (!minuteCandles.length || equitySessionClose("CN", date) === null) throw new Error("未取得本交易日的分钟 K");
    const sample = {
      code, date, minuteSource, fetchedAt, minuteStatus: "ready" as const, quoteUnavailable: true as const, minuteCandles,
    };
    // Use the capture clock only to rank two real observations. Never
    // publish it as a quote timestamp when both quote providers failed.
    if (!minuteRefreshIssue({ ...sample, time: clock.time }, "CN")) return sample;
    if (!partial || sample.minuteCandles.length > partial.minuteCandles.length) partial = sample;
    throw new Error("分钟 K 存在缺口或延迟");
  };
  const requests = [read("东方财富分钟 K", fetchEastmoneyMinuteBars(code, signal))];
  if ((now?.valueOf() ?? Date.now()) >= sinaUnavailableUntil) {
    requests.push(read("新浪分钟 K", fetchSinaMinuteBars(cnStockVenue(code) + code, signal)));
  }
  return Promise.any(requests).catch(reason => {
    signal?.throwIfAborted();
    if (partial) return partial;
    throw reason;
  });
}

function checkQuote(date: string, time: string, open: number, high: number, low: number, price: number, volume: number) {
  if (!validMarketDay(date) || date > exchangeClock("CN").date || !validMarketTime(time)) {
    throw new Error("实时报价日期或时刻无法核验");
  }
  if (!Number.isSafeInteger(volume) || volume < 0) throw new Error("实时报价成交量无效");
  // Empty pre-open ranges are permitted, but never use the last price to fill
  // missing OHLC fields or accept an impossible range as closing evidence.
  if ((volume > 0 || (high && low && open)) && !validCnPrices(open, high, low, price)) {
    throw new Error("实时报价开高低与最新价不匹配");
  }
}

function orderLevels(fields: string[], priceAt: number, volumeAt: number, unit = 1): OrderBookLevel[] {
  const levels: OrderBookLevel[] = [];
  for (let index = 0; index < 5; index++) {
    const price = marketNumber(fields[priceAt + index * 2]);
    const size = marketNumber(fields[volumeAt + index * 2]);
    if (price == null || size == null || price < 0 || size < 0 || !Number.isSafeInteger(size * unit)
      || (price === 0 && size > 0)) continue;
    levels.push({ level: index + 1, price, volume: size * unit });
  }
  return levels;
}

export function parseQuoteResponse(body: string, expectedSymbol?: string): QuoteData {
  const match = body.match(/^\s*(?:var\s+)?hq_str_((?:sh|sz)\d{6})\s*=\s*"([^"]*)";?\s*$/);
  if (!match) throw new Error("实时盘口服务返回了异常内容");
  if (expectedSymbol && match[1] !== expectedSymbol) throw new Error("实时盘口证券代码不匹配");
  const fields = match[2].split(",");
  if (fields.length < 32) throw new Error("实时盘口字段不完整");
  const previousClose = positiveNumber(fields[2]);
  const current = positiveNumber(fields[3]);
  if (!current || !previousClose) throw new Error("实时盘口暂未返回有效价格");
  const date = fields[30].trim(), time = fields[31].trim();
  const open = positiveNumber(fields[1]), high = positiveNumber(fields[4]), low = positiveNumber(fields[5]);
  const volume = marketNumber(fields[8]);
  const amount = marketNumber(fields[9]);
  if (volume == null || amount == null || amount < 0 || (volume === 0 && amount > 0)) {
    throw new Error("实时盘口成交量或成交额无效");
  }
  checkQuote(date, time, open, high, low, current, volume);
  return {
    name: String(fields[0] ?? "").trim(),
    date, time,
    price: current,
    previousClose,
    open, high, low,
    change: current - previousClose,
    changePct: ((current / previousClose) - 1) * 100,
    volume,
    amount,
    bids: orderLevels(fields, 11, 10),
    asks: orderLevels(fields, 21, 20),
  };
}

export function parseTencentQuoteResponse(body: string, expectedSymbol?: string): QuoteData {
  const match = body.match(/^\s*v_((?:sh|sz)\d{6})\s*=\s*"([^"]*)";?\s*$/);
  if (!match) throw new Error("备用实时盘口服务返回了异常内容");
  const fields = match[2].split("~");
  if (fields.length < 36) throw new Error("备用实时盘口字段不完整");
  if ((expectedSymbol && match[1] !== expectedSymbol) || fields[2].trim() !== match[1].slice(2)) {
    throw new Error("备用实时盘口证券代码不匹配");
  }
  const previousClose = positiveNumber(fields[4]);
  const current = positiveNumber(fields[3]);
  if (!current || !previousClose) throw new Error("备用实时盘口暂未返回有效价格");
  const timestamp = fields[30].trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (!timestamp) throw new Error("备用实时报价时刻缺失");
  const date = `${timestamp[1]}-${timestamp[2]}-${timestamp[3]}`, time = `${timestamp[4]}:${timestamp[5]}:${timestamp[6]}`;
  const open = positiveNumber(fields[5]), high = positiveNumber(fields[33]), low = positiveNumber(fields[34]);
  const amountParts = String(fields[35] ?? "").split("/");
  const amount = nonNegativeNumber(amountParts[2]) || nonNegativeNumber(fields[37]) * 10_000;
  const volume = tencentQuoteVolumeShares(fields, amount, low, high);
  checkQuote(date, time, open, high, low, current, volume);
  // Optional Tencent daily bounds. An absent or impossible pair is not a
  // price conflict and must never be replaced by a percentage of yesterday.
  const upper = marketNumber(fields[47]), lower = marketNumber(fields[48]);
  const limits = upper && lower && lower > 0 && lower < upper && low >= lower && high <= upper
    && previousClose > lower && previousClose < upper ? { upper, lower } : undefined;
  return {
    ...(limits ? { limits } : {}),
    name: String(fields[1] ?? "").trim(),
    date, time,
    price: current,
    previousClose,
    open, high, low,
    change: current - previousClose,
    changePct: ((current / previousClose) - 1) * 100,
    volume,
    amount,
    volumeStep: volume === Number(fields[6]) ? 1 : 100,
    amountStep: positiveNumber(amountParts[2]) ? 1 : 10_000,
    bids: orderLevels(fields, 9, 10, 100),
    asks: orderLevels(fields, 19, 20, 100),
  };
}

function tencentQuoteVolumeShares(fields: string[], amount: number, low: number, high: number): number {
  const rawVolume = marketNumber(fields[6]);
  if (rawVolume == null || !Number.isSafeInteger(rawVolume) || rawVolume < 0 || (!rawVolume && amount > 0)) {
    throw new Error("腾讯报价成交量无效");
  }
  if (!rawVolume) return 0;
  // A reliably bounded average is stronger unit evidence than rounded
  // turnover. Ambiguous cases retain the existing float/venue fallback.
  if (amount > 0 && low > 0 && high >= low) {
    const plausible = [rawVolume, rawVolume * 100].filter(volume => amount / volume >= low && amount / volume <= high);
    if (plausible.length === 1) return plausible[0];
  }

  const listedAShares = positiveNumber(fields[72]) || positiveNumber(fields[76]);
  const quotedTurnoverPct = positiveNumber(fields[38]);
  if (listedAShares && quotedTurnoverPct) {
    const candidates = [rawVolume, rawVolume * 100];
    return candidates.reduce((best, candidate) => {
      const error = Math.abs((candidate / listedAShares) * 100 - quotedTurnoverPct);
      const bestError = Math.abs((best / listedAShares) * 100 - quotedTurnoverPct);
      return error < bestError ? candidate : best;
    });
  }

  const code = String(fields[2] ?? "").trim();
  return /^68[89]/.test(code) ? rawVolume : rawVolume * 100;
}

export function parseMinuteKlineResponse(body: string, expectedSymbol?: string): RealtimeMinuteCandle[] {
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error("分钟行情服务返回了异常内容");
  let value: unknown;
  try { value = JSON.parse(body.slice(start, end + 1)); } catch { throw new Error("分钟行情数据无法解析"); }
  return (Array.isArray(value) ? value : []).flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    if (expectedSymbol && !matchesCnSeries(item, expectedSymbol)) throw new Error("分钟 K 证券代码不匹配");
    const time = typeof item.day === "string" ? item.day : "";
    const open = positiveNumber(item.open);
    const high = positiveNumber(item.high);
    const low = positiveNumber(item.low);
    const close = positiveNumber(item.close);
    const volume = marketNumber(item.volume);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/.test(time) || !validMarketDay(time.slice(0, 10)) || !validMarketTime(time.slice(11))
      || !validCnPrices(open, high, low, close) || volume == null || !Number.isSafeInteger(volume) || volume < 0) return [];
    return [{ time, open, high, low, close, volume, amount: nonNegativeNumber(item.amount) }];
  });
}

export function parseEastmoneyMinuteResponse(body: string, expectedCode?: string): RealtimeMinuteCandle[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("备用分钟行情数据无法解析");
  }
  const root = payload as { rc?: unknown; data?: { code?: unknown; market?: unknown; klines?: unknown } } | null;
  const data = root?.data;
  if ((root?.rc !== undefined && marketNumber(root.rc) !== 0) || !Array.isArray(data?.klines)) {
    throw new Error("备用分钟行情服务返回了异常内容");
  }
  if (expectedCode && ((data.code !== undefined && data.code !== expectedCode)
    || (data.market !== undefined && String(data.market) !== eastmoneyStockMarket(expectedCode)))) {
    throw new Error("备用分钟行情证券代码不匹配");
  }
  return data.klines.flatMap((raw) => {
    if (typeof raw !== "string") return [];
    const fields = raw.split(",");
    const time = String(fields[0] ?? "");
    const open = positiveNumber(fields[1]);
    const close = positiveNumber(fields[2]);
    const high = positiveNumber(fields[3]);
    const low = positiveNumber(fields[4]);
    const volume = marketNumber(fields[5]);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time) || !validMarketDay(time.slice(0, 10)) || !validMarketTime(time.slice(11) + ":00")
      || !validCnPrices(open, high, low, close) || volume == null || !Number.isSafeInteger(volume)
      || !Number.isSafeInteger(volume * 100) || volume < 0) return [];
    return [{
      time: `${time}:00`,
      open,
      high,
      low,
      close,
      volume: volume * 100,
      amount: nonNegativeNumber(fields[6]),
    }];
  });
}

async function fetchText(endpoint: string | URL, encoding: "utf-8" | "gbk", signal?: AbortSignal): Promise<string> {
  return fetchProviderText(endpoint, encoding, "https://finance.sina.com.cn/", signal, "实时行情");
}

async function fetchProviderText(endpoint: string | URL, encoding: "utf-8" | "gbk", referer: string, signal?: AbortSignal, label = "备用实时行情"): Promise<string> {
  // Up to three sequential legs (primary, fallback, minute-only recovery)
  // plus the 1.8s gap check must fit the monitor's 18s quote deadline.
  const deadline = createRequestDeadline(signal, 5_000);
  try {
    return await deadline.run(async () => {
      const response = await fetch(endpoint, {
        cache: "no-store",
        headers: {
          Accept: "*/*",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          Referer: referer,
          "User-Agent": "Mozilla/5.0 (compatible; TickLens/2.0)",
        },
        signal: deadline.signal,
      });
      if (!providerOk(response)) throw new Error(`HTTP ${response.status}`);
      return readProviderText(response, maxResponseBytes, deadline.signal, encoding);
    });
  } catch (reason) {
    throw new Error(`${label}请求失败：${errorMessage(reason)}`);
  } finally {
    deadline.dispose();
  }
}

function marketStatus(date: string, time: string): string {
  const clock = exchangeClock("CN");
  if (date !== clock.date) return "非交易时段";
  const session = equitySessionLabel("CN", date, clock.time);
  if (session === "盘后" || time >= "15:00:00") return "已收盘";
  if (session === "午休") return "午间休市";
  return session === "连续竞价" || session === "收盘集合竞价" ? "交易中" : session;
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : "未知错误";
}

function positiveNumber(value: unknown): number { return Math.max(0, marketNumber(value) ?? 0); }
function nonNegativeNumber(value: unknown): number { return Math.max(0, marketNumber(value) ?? 0); }
