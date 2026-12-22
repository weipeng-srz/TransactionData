import { createRequestDeadline } from "./requestDeadline.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";
import { isUSStockSymbol, normalizeUSSymbol } from "./security.ts";
import { fetchUSDailyRows } from "./usStockMarket.ts";
import { lookupUSStock } from "./usStockLookup.ts";
import { equitySessionClose, equitySessionLabel } from "./equitySessions.ts";
import { cancelledUSPrint, extendedQuote } from "./usMinuteSession.ts";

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
  const match = body.match(/="([\s\S]*)";?\s*$/);
  if (!match || !match[1].trim()) throw new Error("美股报价服务暂未返回该证券的数据");
  const fields = match[1].split(",");
  if (fields.length < 27) throw new Error("美股报价字段不完整");
  const price = positiveNumber(fields[1]);
  const previousClose = positiveNumber(fields[26]) || price - finiteNumber(fields[4]);
  if (!price || !previousClose) throw new Error("美股报价暂未返回有效价格");
  // Fields 1–10 are regular-session quote data. Field 24 timestamps the separate extended-hours price.
  const { date, time } = parseRegularQuoteClock(fields[25], now);
  const extended = parseRegularQuoteClock(fields[24], now);
  if (cancelledUSPrint(normalizeUSSymbol(code), date, time)) throw new Error("该时段交易已撤销");
  const usExtended = extendedQuote(normalizeUSSymbol(code), extended.date, extended.time, positiveNumber(fields[21]), positiveNumber(fields[27]));
  const phase = usMarketStatus(now);
  const volume = nonNegativeNumber(fields[10]);
  return {
    code: normalizeUSSymbol(code),
    name: String(fields[0] ?? "").trim() || normalizeUSSymbol(code),
    date,
    time,
    marketStatus: phase === "交易中" && date !== newYorkExchangeClock(now).date ? "常规时段报价待更新" : phase,
    price,
    previousClose,
    open: positiveNumber(fields[5]) || price,
    high: positiveNumber(fields[6]) || price,
    low: positiveNumber(fields[7]) || price,
    change: finiteNumber(fields[4]) || price - previousClose,
    changePct: finiteNumber(fields[2]) || ((price / previousClose) - 1) * 100,
    volume,
    amount: positiveNumber(fields[30]) || volume * price,
    amountEstimated: !positiveNumber(fields[30]),
    usExtended,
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
  const deadline = createRequestDeadline(signal, 10_000);
  try {
    return await deadline.run(async () => {
      const quoteSymbol = code.toLowerCase().replaceAll(".", "$");
      const response = await fetch(`${quoteEndpoint}${quoteSymbol}`, {
        cache: "no-store",
        headers: {
          Accept: "*/*",
          Referer: "https://finance.sina.com.cn/stock/usstock/",
          "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)",
        },
        signal: deadline.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > maxResponseBytes) throw new Error("响应超过安全上限");
      return parseUSQuoteResponse(decodeText(bytes, "gbk"), code);
    });
  } catch (quoteReason) {
    signal?.throwIfAborted();
    deadline.dispose();
    try {
      return await fallbackFromDaily(code, signal);
    } catch (dailyReason) {
      signal?.throwIfAborted();
      throw new Error(`美股报价服务不可用：报价源 ${errorMessage(quoteReason)}；日线备用源 ${errorMessage(dailyReason)}`);
    }
  } finally {
    deadline.dispose();
  }
}

async function fallbackFromDaily(code: string, signal?: AbortSignal): Promise<RealtimeSnapshot> {
  const [rows, identity] = await Promise.all([
    fetchUSDailyRows(code, 20, signal),
    lookupUSStock(code, signal).catch(() => ({ code, name: code, market: "US" as const, currency: "USD" as const })),
  ]);
  signal?.throwIfAborted();
  const latest = rows.at(-1);
  const previous = rows.at(-2);
  if (!latest) throw new Error("没有最近交易日数据");
  const previousClose = previous?.close ?? latest.open;
  const closed = latest.date < newYorkExchangeClock(new Date()).date;
  return {
    code,
    name: identity.name,
    date: latest.date,
    time: "",
    marketStatus: closed ? "最近收盘" : "日 K 备用",
    price: latest.close,
    previousClose,
    open: latest.open,
    high: latest.high,
    low: latest.low,
    change: latest.close - previousClose,
    changePct: previousClose ? ((latest.close / previousClose) - 1) * 100 : 0,
    volume: latest.volume,
    amount: latest.amount,
    bids: [],
    asks: [],
    minuteCandles: [],
    source: "新浪美股日 K 备用价",
    quoteKind: closed ? "daily-close" : "daily-bar",
    fetchedAt: new Date().toISOString(),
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
  const year = Number(newYorkExchangeClock(now).date.slice(0, 4));
  const offset = match[6] === "EST" ? 5 : 4;
  for (const candidate of [year, year - 1]) {
    const instant = Date.UTC(candidate, month, day, clockHour + offset, minute);
    if (instant > now.getTime() || now.getTime() - instant > 370 * 86_400_000) continue;
    const clock = newYorkExchangeClock(new Date(instant));
    const date = `${candidate}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const time = `${String(clockHour).padStart(2, "0")}:${match[4]}:00`;
    if (clock.date === date && clock.time === time) return clock;
  }
  return unknown;
}

export function usMarketStatus(now = new Date()): string {
  const { date, time } = newYorkExchangeClock(now);
  const session = equitySessionLabel("US", date, time);
  if (session !== "常规盘") return session;
  return time === equitySessionClose("US", date) ? "盘后" : "交易中";
}

function newYorkExchangeClock(now: Date): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    time: `${value("hour")}:${value("minute")}:${value("second")}`,
  };
}

function decodeText(bytes: ArrayBuffer, encoding: "gbk" | "utf-8"): string { try { return new TextDecoder(encoding).decode(bytes); } catch { return new TextDecoder().decode(bytes); } }
function positiveNumber(value: unknown): number { const parsed = Number(value); return Number.isFinite(parsed) && parsed > 0 ? parsed : 0; }
function nonNegativeNumber(value: unknown): number { const parsed = Number(value); return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0; }
function finiteNumber(value: unknown): number { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : 0; }
function errorMessage(reason: unknown): string { return reason instanceof Error ? reason.message : "连接异常"; }
