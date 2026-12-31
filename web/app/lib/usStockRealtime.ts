import { providerOk, readProviderText } from "./boundedText.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";
import { isUSStockSymbol, normalizeUSSymbol } from "./security.ts";
import { fetchUSHistory } from "./usStockMarket.ts";
import { resolveUSName } from "./usStockLookup.ts";
import { equitySessionClose, equitySessionLabel, previousEquitySessions } from "./equitySessions.ts";
import { cancelledUSPrint, extendedQuote } from "./usMinuteSession.ts";
import { crossCheckUSQuote } from "./usQuoteCrossCheck.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { dailyReviewSession } from "./holdingDailyLevels.ts";

const quoteEndpoint = "https://hq.sinajs.cn/list=gb_";
const maxResponseBytes = 512 * 1024;
const activeRequests = new Map<string, Promise<RealtimeSnapshot>>();

export function normalizeUSRealtimeRequest(value: unknown): { code: string } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const code = normalizeUSSymbol((value as { code?: unknown }).code);
  if (!isUSStockSymbol(code)) throw new Error("请输入有效的美股代码，例如 AAPL 或 BRK.B");
  return { code };
}

export function parseUSQuoteResponse(body: string, code: string, now = new Date()): RealtimeSnapshot {
  const match = body.match(/^\s*var\s+hq_str_gb_([\w.$-]+)\s*=\s*"([^"]*)";?\s*$/);
  if (!match || !match[2].trim()) throw new Error("美股报价服务暂未返回该证券的数据");
  const symbol = normalizeUSSymbol(code);
  if (match[1].toUpperCase().replaceAll("$", ".") !== symbol) throw new Error("美股报价与请求证券不符");
  const fields = match[2].split(",");
  if (fields.length < 27) throw new Error("美股报价字段不完整");
  const price = positiveNumber(fields[1]);
  const delta = finiteNumber(fields[4]);
  const previousClose = positiveNumber(fields[26]) || positiveNumber(price - delta);
  if (!price || !previousClose) throw new Error("美股报价暂未返回有效价格");
  // Keep zero placeholders out of the OHLC evidence. A live price alone
  // does not establish today's opening print, trading range or closing bar.
  const open = positiveNumber(fields[5]), high = positiveNumber(fields[6]), low = positiveNumber(fields[7]);
  if ((high && high < Math.max(open, price)) || (low && low > Math.min(open || price, price))) {
    throw new Error("美股报价与当日高低区间不符");
  }
  const change = price - previousClose;
  // Fields 1–10 are regular-session quote data. Field 24 timestamps the separate extended-hours price.
  const { date, time } = parseRegularQuoteClock(fields[25], now);
  const extended = parseRegularQuoteClock(fields[24], now);
  if (cancelledUSPrint(symbol, date, time)) throw new Error("该时段交易已撤销");
  const usExtended = extendedQuote(symbol, extended.date, extended.time, positiveNumber(fields[21]), positiveNumber(fields[27]));
  const phase = usMarketStatus(now);
  const volume = nonNegativeNumber(fields[10]);
  if (!Number.isSafeInteger(volume)) throw new Error("美股报价成交量无效");
  return {
    code: symbol,
    name: String(fields[0] ?? "").trim() || symbol,
    date,
    time,
    marketStatus: phase === "交易中" && date !== newYorkExchangeClock(now).date ? "常规时段报价待更新" : phase,
    price,
    previousClose,
    open, high, low,
    change,
    changePct: change / previousClose * 100,
    volume,
    amount: positiveNumber(fields[30]) || volume * price,
    amountEstimated: !positiveNumber(fields[30]),
    usExtended,
    usRawPrices: [1, 5, 6, 7].every(i => /^\d{1,10}\.\d{4}$/.test(fields[i]))
      ? { price: fields[1], open: fields[5], high: fields[6], low: fields[7] } : undefined,
    bids: [],
    asks: [],
    minuteCandles: [],
    source: "新浪美股常规时段延时报价（美东时间）",
    quoteKind: "delayed",
    fetchedAt: now.toISOString(),
  };
}

export async function fetchUSRealtimeSnapshot(code: string, signal?: AbortSignal): Promise<RealtimeSnapshot> {
  const normalized = normalizeUSRealtimeRequest({ code }).code;
  signal?.throwIfAborted();
  if (signal) return fetchUSRealtimeSnapshotInternal(normalized, signal);
  const pending = activeRequests.get(normalized);
  if (pending) return pending;
  const request = fetchUSRealtimeSnapshotInternal(normalized);
  activeRequests.set(normalized, request);
  try {
    return await request;
  } finally {
    if (activeRequests.get(normalized) === request) activeRequests.delete(normalized);
  }
}

async function fetchUSRealtimeSnapshotInternal(code: string, signal?: AbortSignal): Promise<RealtimeSnapshot> {
  // Reserve time for the dated fallback, minute cross-checks and archive
  // inside the monitor's 18s quote deadline. Do not restart the clock on failure.
  const budget = createRequestDeadline(signal, 10_000);
  const deadline = createRequestDeadline(budget.signal, 6_000);
  try {
    const quoteSymbol = code.toLowerCase().replaceAll(".", "$");
    const request = (signal: AbortSignal) => fetch(quoteEndpoint + quoteSymbol, {
      cache: "no-store", signal,
      headers: {
        Accept: "*/*",
        Referer: "https://finance.sina.com.cn/stock/usstock/",
        "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)",
      },
    });
    const read = (received?: Response) => deadline.run(async () => {
      const response = received ?? await request(deadline.signal);
      if (!providerOk(response)) throw new Error(`HTTP ${response.status}`);
      const body = await readProviderText(response, maxResponseBytes, deadline.signal, "gbk");
      return parseUSQuoteResponse(body, code);
    });
    // One retry slot within the original 6s. The 3s timer covers headers only.
    const first = createRequestDeadline(deadline.signal, 3_000);
    let response: Response | undefined;
    try {
      response = await first.run(() => request(AbortSignal.any([first.signal, deadline.signal])));
    } catch (error) {
      deadline.signal.throwIfAborted();
      if (!(error instanceof TypeError) && first.signal.reason?.name !== "TimeoutError") throw error;
    } finally {
      first.dispose();
    }
    let quote = await read(response);
    const captured = new Date(quote.fetchedAt);
    const session = dailyReviewSession("US", captured);
    if (response && session && (!quote.time || quote.date !== session.date)) {
      const delayed = newYorkExchangeClock(new Date(+captured - 20 * 60_000));
      if (delayed.date + delayed.time >= session.date + session.closeTime) {
        // Never promote an unstamped print, extended quote or daily bar to a close.
        // A failed correction keeps the original observation and its capture time.
        try {
          const next = await read();
          if (next.date === session.date && next.time === session.closeTime && next.fetchedAt >= quote.fetchedAt
            && next.open > 0 && next.high > 0 && next.low > 0 && next.volume > 0
            && dailyReviewSession("US", new Date(next.fetchedAt))?.date === session.date) quote = next;
        } catch {
          budget.signal.throwIfAborted();
        }
      }
    }
    deadline.dispose();
    return { ...quote, crossCheck: await crossCheckUSQuote(quote, budget.signal) };
  } catch (quoteReason) {
    signal?.throwIfAborted();
    deadline.dispose();
    try {
      const fallback = await fallbackFromDaily(code, budget.signal);
      return { ...fallback, crossCheck: await crossCheckUSQuote(fallback, budget.signal) };
    } catch (dailyReason) {
      signal?.throwIfAborted();
      throw new Error(`美股报价服务不可用：报价源 ${errorMessage(quoteReason)}；日线备用源 ${errorMessage(dailyReason)}`);
    }
  } finally {
    deadline.dispose();
    budget.cancel();
    budget.dispose();
  }
}

async function fallbackFromDaily(code: string, signal?: AbortSignal): Promise<RealtimeSnapshot> {
  const [{ rows, captured, invalidDate }, name] = await Promise.all([
    fetchUSHistory(code, 20, signal),
    resolveUSName(code, signal),
  ]);
  signal?.throwIfAborted();
  const latest = rows.at(-1);
  const previous = rows.at(-2);
  if (!latest) throw new Error("没有最近交易日数据");
  if (!previous || previous.date !== previousEquitySessions("US", latest.date, 1)[0]) throw new Error("日 K 缺少前一交易日收盘价");
  if (invalidDate && invalidDate >= previous.date) throw new Error("美股日 K 价量异常：" + invalidDate);
  const previousClose = previous.close;
  const session = dailyReviewSession("US", captured);
  const current = session?.date === latest.date;
  const closed = current && latest.date < session.localDate;
  return {
    code,
    name,
    date: latest.date,
    time: "",
    marketStatus: !current ? "日 K 备用（交易日待更新）" : closed ? "最近收盘" : "日 K 备用",
    price: latest.close,
    previousClose,
    open: latest.open,
    high: latest.high,
    low: latest.low,
    change: latest.close - previousClose,
    changePct: previousClose ? ((latest.close / previousClose) - 1) * 100 : 0,
    volume: latest.volume,
    amount: latest.amount,
    amountEstimated: latest.amountEstimated,
    bids: [],
    asks: [],
    minuteCandles: [],
    source: "新浪美股日 K 备用价",
    quoteKind: closed ? "daily-close" : "daily-bar",
    fetchedAt: captured.toISOString(),
  };
}

function parseRegularQuoteClock(value: string, now: Date): { date: string; time: string } {
  const unknown = { date: "", time: "" };
  const match = /^([A-Z][a-z]{2}) (\d{1,2}) (\d{1,2}):(\d{2})\s*(AM|PM) (EST|EDT)$/.exec(value.trim());
  if (!match) return unknown;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(match[1]);
  const day = Number(match[2]);
  const hour = Number(match[3]);
  const minute = Number(match[4]);
  if (month < 0 || day < 1 || day > 31 || hour < 1 || hour > 12 || minute > 59) return unknown;
  const clockHour = hour % 12 + (match[5] === "PM" ? 12 : 0);
  const today = newYorkExchangeClock(now).date;
  // These fields have no year. Only infer a rollover for a recent December
  // print in January, never to repair a future tick or a bad EST/EDT suffix.
  const rollover = today.slice(5, 7) === "01" && month === 11;
  const year = Number(today.slice(0, 4)) - Number(rollover);
  const offset = match[6] === "EST" ? 5 : 4;
  const instant = Date.UTC(year, month, day, clockHour + offset, minute);
  if (instant > now.getTime() || (rollover && now.getTime() - instant > 7 * 86_400_000)) return unknown;
  const clock = newYorkExchangeClock(new Date(instant));
  const date = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const time = `${String(clockHour).padStart(2, "0")}:${match[4]}:00`;
  return clock.date === date && clock.time === time ? clock : unknown;
}

export function usMarketStatus(now = new Date()): string {
  const { date, time } = newYorkExchangeClock(now);
  const session = equitySessionLabel("US", date, time);
  if (session !== "常规盘") return session;
  return time === equitySessionClose("US", date) ? "盘后" : "交易中";
}

function newYorkExchangeClock(now: Date): { date: string; time: string } {
  return exchangeClock("US", now);
}

function positiveNumber(value: unknown): number { const parsed = finiteNumber(value); return parsed > 0 ? parsed : 0; }
function nonNegativeNumber(value: unknown): number { const parsed = finiteNumber(value); return parsed >= 0 ? parsed : NaN; }
function finiteNumber(value: unknown): number {
  if (typeof value !== "number" && !(typeof value === "string" && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim()))) return NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}
function errorMessage(reason: unknown): string { return reason instanceof Error ? reason.message : "连接异常"; }
