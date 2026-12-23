import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { equitySessionClose, equitySessionLabel } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { RealtimeMinuteCandle, RealtimeSnapshot } from "./realtimeMarket.ts";

export const usMinuteSources = {
  eastmoney: "东方财富美股 1 分钟 K（常规盘，美东时间）",
  sina: "新浪美股 1 分钟 K（常规盘，美东时间）",
  unavailable: "新浪 / 东方财富美股 1 分钟 K",
};

export function usMinuteSource(source?: string) {
  return source === usMinuteSources.eastmoney || source === usMinuteSources.sina;
}

// Input times are end-of-minute labels in New York, including on half days.
export function usMinuteOffset(date: string, time: string) {
  const close = equitySessionClose("US", date);
  const minute = clockMinuteOfDay(time);
  if (!close || minute == null || !/^\d{2}:\d{2}$/.test(time) || time <= "09:30" || time > close.slice(0, 5)) return null;
  return minute - 570;
}

export function usableUSMinute(date: string, bar: RealtimeMinuteCandle, observed: { date: string; time: string }) {
  return usMinuteOffset(date, bar.time) != null && date + " " + bar.time + ":00" <= observed.date + " " + observed.time
    && [bar.open, bar.high, bar.low, bar.close, bar.volume].every((n) => Number.isFinite(n) && n > 0)
    && Number.isFinite(bar.amount) && bar.amount >= 0
    && bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close);
}

export function nextUSClose(date: string) {
  return equitySessionClose("US", date)?.slice(0, 5);
}

export type USExtendedQuote = {
  date: string;
  time: string;
  session: "夜盘时段" | "盘前" | "盘后";
  price: number;
  volumeVerified: boolean;
};

/** Header-only evidence. Never replace a regular-session valuation with this price. */
export function currentExtendedQuote(quote: RealtimeSnapshot, stale: boolean, now = new Date()) {
  const clock = exchangeClock("US", now);
  const session = equitySessionLabel("US", clock.date, clock.time);
  if (session !== "盘前" && session !== "盘后" && session !== "夜盘时段") return null;
  const ext = quote.usExtended;
  // A night session can straddle midnight, but Friday's print cannot fill Sunday night.
  const tradingNight = (date: string, time: string) => Date.parse(date) + (time >= "20:00:00" ? 86_400_000 : 0);
  const current = ext && ext.session === session && (session === "夜盘时段"
    ? tradingNight(ext.date, ext.time) === tradingNight(clock.date, clock.time)
    : ext.date === clock.date);
  if (!current || !Number.isFinite(ext.price) || ext.price <= 0
    || equitySessionLabel("US", ext.date, ext.time) !== session
    || `${ext.date} ${ext.time}` > `${clock.date} ${clock.time}`
    || usDataAgeMinutes(ext.date, ext.time, quote.fetchedAt) == null) {
    return { session, price: null, stamp: "", note: "本时段暂无可核验报价" };
  }
  return {
    session, price: ext.price, stamp: `${ext.date} ${ext.time} 美东`,
    note: [stale && "旧快照", !ext.volumeVerified && "成交量待核验", "仅供观察"].filter(Boolean).join(" · "),
  };
}

// Cboe US Equities 2026-12-21: https://www.cboe.com/us/equities/notices/newlistings/
export function cancelledUSPrint(code: string, date: string, time: string) {
  const stamp = date + " " + time;
  return code === "LNOK" && stamp >= "2026-12-20 21:00:00" && stamp < "2026-12-21 08:00:00";
}

export function extendedQuote(code: string, date: string, time: string, price: number, volume: number): USExtendedQuote | undefined {
  if (!date || !time || !Number.isFinite(price) || price <= 0) return undefined;
  if (cancelledUSPrint(code, date, time)) return undefined;
  const session = equitySessionLabel("US", date, time);
  if (session !== "夜盘时段" && session !== "盘前" && session !== "盘后") return undefined;
  return { date, time, session, price, volumeVerified: Number.isFinite(volume) && volume > 0 };
}

export function usDataAge(date: string, time: string, at: string) {
  const minutes = usDataAgeMinutes(date, time, at);
  if (minutes == null) return "时间未核验";
  return minutes ? "采集时距数据 " + minutes + " 分钟" : "采集时距数据不足 1 分钟";
}

function usDataAgeMinutes(date: string, time: string, at: string) {
  const stamp = new Date(at);
  if (!date || !time || !Number.isFinite(stamp.getTime())) return null;
  // Validate the local clock in both daylight and standard time, including a date rollover.
  const instant = Date.parse(date + "T" + time + "Z");
  if (!Number.isFinite(instant)) return null;
  for (const hours of [4, 5]) {
    const utc = instant + hours * 3_600_000;
    const check = exchangeClock("US", new Date(utc));
    if (date !== check.date || time.slice(0, 5) !== check.time.slice(0, 5) || utc > stamp.getTime()) continue;
    return Math.floor((stamp.getTime() - utc) / 60_000);
  }
  return null;
}

const nvidia = "https://www.direxion.com/product/daily-nvda-bull-and-bear-leveraged-single-stock-etfs";
const tesla = "https://www.direxion.com/product/daily-tsla-bull-and-bear-leveraged-single-stock-etfs";
const chips = "https://www.direxion.com/product/daily-semiconductor-bull-bear-3x-etfs";
export const fundObjectives: ReadonlyMap<string, [string, number, string]> = new Map<string, [string, number, string]>([
  ["LNOK", ["NOK · Nokia ADR", 2, "https://www.defianceetfs.com/lnok/"]],
  ["NVDU", ["NVDA", 2, nvidia]], ["NVDD", ["NVDA", -1, nvidia]],
  ["TSLL", ["TSLA", 2, tesla]], ["TSLS", ["TSLA", -1, tesla]],
  ["SOXL", ["NYSE 半导体指数", 3, chips]], ["SOXS", ["NYSE 半导体指数", -3, chips]],
  ["TQQQ", ["纳斯达克 100 指数", 3, "https://www.proshares.com/our-etfs/leveraged-and-inverse/tqqq"]],
]);
