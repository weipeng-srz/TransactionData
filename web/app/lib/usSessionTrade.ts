import { providerOk, readProviderText } from "./boundedText.ts";
import { equitySessionLabel } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { isUSStockSymbol } from "./security.ts";
import { cancelledUSPrint, currentExtendedQuote, extendedQuote, isUSExtendedSession, type USExtendedQuote } from "./usMinuteSession.ts";

// venue_last_non_reg_trade_time is the time of the trade. updated_at, bid/ask
// times and last_trade_price describe other events and cannot fill either field.
export function parseUSSessionTrade(payload: { results?: unknown }, code: string, now: Date): USExtendedQuote | undefined {
  if (!isUSStockSymbol(code) || !Array.isArray(payload?.results) || payload.results.length !== 1) return;
  const [row] = payload.results;
  if (row?.symbol !== code || row.state !== "active" || row.trading_halted !== false
    || (row.currency != null && row.currency !== "USD")) return;
  const value = row.last_non_reg_trade_price, tradedAt = row.venue_last_non_reg_trade_time;
  if (typeof value !== "string" || !/^\d{1,10}(?:\.\d{1,10})?$/.test(value)
    || typeof tradedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(tradedAt)) return;
  const instant = new Date(tradedAt);
  if (!(instant.valueOf() <= now.valueOf()) || instant.toISOString().slice(0, 19) !== tradedAt.slice(0, 19)) return;
  const { date, time } = exchangeClock("US", instant);
  const print = extendedQuote(code, date, time, Number(value), 0);
  if (!print) return;
  const usExtended = { ...print, tradedAt, fetchedAt: now.toISOString(), source: "Robinhood 扩展时段末笔" };
  if (currentExtendedQuote({ code, usExtended }, false, now)?.price != null) return usExtended;
}

export async function fetchUSSessionTrade(code: string, signal: AbortSignal) {
  const clock = exchangeClock("US");
  if (!isUSStockSymbol(code) || !isUSExtendedSession(equitySessionLabel("US", clock.date, clock.time))) return;
  return readVenue(code, signal, parseUSSessionTrade);
}

export function parseRegularTrade(payload: { results?: unknown }, code: string, now: Date) {
  if (!isUSStockSymbol(code) || !Array.isArray(payload?.results) || payload.results.length !== 1) return;
  const [row] = payload.results;
  const tradedAt = row?.venue_last_trade_time, value = row?.last_trade_price;
  if (row?.symbol !== code || row.state !== "active" || row.trading_halted !== false
    || row.has_traded !== true || (row.currency != null && row.currency !== "USD")
    || typeof tradedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(tradedAt)
    || typeof value !== "string" || !/^\d{1,10}(?:\.\d{1,10})?$/.test(value) || !(Number(value) > 0)) return;
  const trade = new Date(tradedAt);
  if (!(trade <= now) || trade.toISOString().slice(0, 19) !== tradedAt.slice(0, 19)) return;
  const { date, time } = exchangeClock("US", trade);
  if (date !== exchangeClock("US", now).date || equitySessionLabel("US", date, time) !== "常规盘"
    || cancelledUSPrint(code, date, time)) return;
  return { tradedAt, price: Number(value), fetchedAt: now.toISOString(), source: "Robinhood 常规末笔" };
}

export function fetchRegularTrade(code: string, signal: AbortSignal) {
  const clock = exchangeClock("US");
  if (isUSStockSymbol(code) && equitySessionLabel("US", clock.date, clock.time) === "常规盘")
    return readVenue(code, signal, parseRegularTrade);
}

async function readVenue<T>(code: string, signal: AbortSignal, parse: (payload: object, code: string, now: Date) => T) {
  const deadline = createRequestDeadline(signal, 1_500);
  try {
    return await deadline.run(async () => {
      const response = await fetch("https://api.robinhood.com/quotes/?symbols=" + encodeURIComponent(code), {
        cache: "no-store", signal: deadline.signal, redirect: "manual", headers: { Accept: "application/json" },
      });
      if (!providerOk(response)) return;
      const body = await readProviderText(response, 48 * 1024, deadline.signal);
      return parse(JSON.parse(body), code, new Date());
    });
  } catch {
    // A missing extended feed must not block a regular close or its verification.
    return undefined;
  } finally {
    deadline.dispose();
  }
}
