import { exchangeClock, wasQuoteObserved, type QuoteEvidence } from "./quoteEvidence.ts";
import type { StockMarket } from "./security.ts";

// Cash-equity sessions. Weekends are closed even when they are make-up workdays.
// https://www.sse.com.cn/disclosure/dealinstruc/closed/
// https://www.szse.cn/English/services/trading/calendar/
// 2027 SSE trading calendar, checked against the Shenzhen exchange schedule:
// https://www.sse.com.cn/disclosure/dealinstruc/closed/c/c_20261224_10842072.shtml
// https://www.nyse.com/trade/hours-calendars
// https://www.nasdaq.com/docs/2025/01/06/2025holidayandtradinghours.pdf
const closedDates: Record<StockMarket, Record<string, readonly string[]>> = {
  CN: {
    "2025": [
      "01-01", "01-28", "01-29", "01-30", "01-31", "02-03", "02-04", "04-04",
      "05-01", "05-02", "05-05", "06-02", "10-01", "10-02", "10-03", "10-06", "10-07", "10-08",
    ],
    "2026": [
      "01-01", "01-02", "02-16", "02-17", "02-18", "02-19", "02-20", "02-23", "04-06",
      "05-01", "05-04", "05-05", "06-19", "09-25", "10-01", "10-02", "10-05", "10-06", "10-07",
    ],
    "2027": [
      "01-01", "02-05", "02-08", "02-09", "02-10", "02-11", "02-12", "04-05",
      "05-03", "05-04", "05-05", "06-09", "09-15", "10-01", "10-04", "10-05", "10-06", "10-07",
    ],
  },
  US: {
    "2025": ["01-01", "01-09", "01-20", "02-17", "04-18", "05-26", "06-19", "07-04", "09-01", "11-27", "12-25"],
    "2026": ["01-01", "01-19", "02-16", "04-03", "05-25", "06-19", "07-03", "09-07", "11-26", "12-25"],
    "2027": ["01-01", "01-18", "02-15", "03-26", "05-31", "06-18", "07-05", "09-06", "11-25", "12-24"],
    "2028": ["01-17", "02-21", "04-14", "05-29", "06-19", "07-04", "09-04", "11-23", "12-25"],
  },
};

const usEarlyCloses = new Set([
  "2025-07-03", "2025-11-28", "2025-12-24",
  "2026-11-27", "2026-12-24", "2027-11-26",
  "2028-07-03", "2028-11-24",
]);

// Only dates that pass the finite exchange calendar and canonical date checks
// enter this map. Unknown years and malformed input never occupy a slot.
const closeTimes = { CN: new Map<string, string | null>(), US: new Map<string, string | null>() };

export function equitySessionClose(market: StockMarket, date: string): string | null | undefined {
  const times = closeTimes[market];
  const known = times.get(date);
  if (known !== undefined) return known;
  const holidays = closedDates[market][date.slice(0, 4)];
  if (!holidays) return undefined;
  const day = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== date) return undefined;
  const closed = day.getUTCDay() === 0 || day.getUTCDay() === 6 || holidays.includes(date.slice(5));
  const time = closed ? null : market === "CN" ? "15:00:00" : usEarlyCloses.has(date) ? "13:00:00" : "16:00:00";
  times.set(date, time);
  return time;
}

export function equitySessionLabel(market: StockMarket, date: string, time: string): string {
  const close = equitySessionClose(market, date);
  if (close === undefined || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time)) return "时段待核验";
  const clock = time.length === 5 ? time + ":00" : time;
  if (market === "US") {
    if (clock >= "20:00:00") {
      const next = new Date(`${date}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      return equitySessionClose(market, next.toISOString().slice(0, 10)) ? "夜盘时段" : "休市";
    }
    if (!close) return "休市";
    if (clock < "04:00:00") return "夜盘时段";
    if (clock < "09:30:00") return "盘前";
    // US equities end their extended session at 17:00 ET on half days.
    // https://m.nasdaqtrader.com/TraderNews.aspx?id=ETA2026-79
    if (close === "13:00:00" && clock >= "17:00:00") return "休市";
    return clock <= close ? "常规盘" : "盘后";
  }
  if (!close) return "休市";
  if (clock < "09:15:00") return "开盘前";
  if (clock <= "09:25:00") return "开盘集合竞价";
  if (clock < "09:30:00") return "开盘前";
  if (clock > "11:30:00" && clock < "13:00:00") return "午休";
  if (clock < "14:57:00") return "连续竞价";
  return clock <= close ? "收盘集合竞价" : "盘后";
}

export function isObservedRegularClose(quote: QuoteEvidence, market: StockMarket, clock = exchangeClock(market)): boolean {
  const close = equitySessionClose(market, quote.date);
  const quoteTime = quote.time.length === 5 ? quote.time + ":00" : quote.time;
  if (!close || quote.quoteRefreshFailed || !wasQuoteObserved(quote, market)) return false;
  const asOf = `${clock.date} ${clock.time}`;
  const fetched = exchangeClock(market, new Date(quote.fetchedAt!));
  if (asOf < `${quote.date} ${quoteTime}` || asOf < `${fetched.date} ${fetched.time}`) return false;
  if (quoteTime === close) return true;
  // CN quote timestamps continue to advance during fixed-price trading.
  // A later timestamp alone cannot identify the regular closing price.
  if (market !== "CN" || quoteTime < close || quote.minuteStatus !== "ready"
    || !quote.minuteFetchedAt || !Number.isFinite(Date.parse(quote.minuteFetchedAt))) return false;
  const minute = quote.minuteCandles?.at(-1);
  if (!minute || (minute.time !== "15:00" && minute.time !== close)
    || !Number.isFinite(minute.volume) || minute.volume <= 0 || !Number.isFinite(minute.close)
    || !quote.price || Math.abs(minute.close - quote.price) > 0.001) return false;
  const read = exchangeClock(market, new Date(quote.minuteFetchedAt));
  const received = `${read.date} ${read.time}`;
  return received > `${quote.date} ${close}` && received <= asOf;
}

// A post-close CN stamp needs the closing minute. This is only a refresh
// hint, never permission to value a position or finalize a daily return.
export function needsCnCloseMinute(quote: QuoteEvidence, now: Date) {
  if (!quote.date || !quote.time || quote.crossCheck?.status === "conflict") return false;
  const close = equitySessionClose("CN", quote.date);
  if (!close || quote.time <= close) return false;
  const clock = exchangeClock("CN", now);
  return clock.date === quote.date && clock.time >= quote.time && !isObservedRegularClose(quote, "CN", clock);
}

function previousDate(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

export function getHoldingDailySession(market: StockMarket, now = new Date()) {
  const { date: localDate, time: localTime } = exchangeClock(market, now);
  for (let date = localDate; ; date = previousDate(date)) {
    const closeTime = equitySessionClose(market, date);
    if (closeTime === undefined) return null;
    if (closeTime) return { date, closeTime, localDate, localTime };
  }
}

// Holdings often request the same 1/20/60/120-day windows within one render.
// Keep only the longest window per recent date, newest first. Callers reverse
// their own arrays in place, so a shared array must never escape.
const priorWindows = { CN: new Map<string, string[]>(), US: new Map<string, string[]>() };

export function previousEquitySessions(market: StockMarket, evaluationDate: string, count: number): string[] {
  const dates: string[] = [];
  if (!equitySessionClose(market, evaluationDate)) return dates;
  const windows = priorWindows[market];
  const prior = windows.get(evaluationDate);
  if (prior && count > 0 && Number.isInteger(count) && count <= prior.length) return prior.slice(0, count);
  for (let date = previousDate(evaluationDate); dates.length < count; date = previousDate(date)) {
    const closeTime = equitySessionClose(market, date);
    if (closeTime === undefined) break;
    if (closeTime) dates.push(date);
  }
  if (dates.length > (prior?.length ?? 0)) {
    if (!prior && windows.size >= 16) windows.delete(windows.keys().next().value!);
    windows.set(evaluationDate, dates.slice());
  }
  return dates;
}
