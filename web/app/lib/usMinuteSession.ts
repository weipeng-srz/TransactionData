import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { equitySessionClose, equitySessionLabel } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { RealtimeMinuteCandle } from "./realtimeMarket.ts";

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
  const stamp = new Date(at);
  if (!date || !time || !Number.isFinite(stamp.getTime())) return "时间未核验";
  // Validate the local clock in both daylight and standard time, including a date rollover.
  const instant = Date.parse(date + "T" + time + "Z");
  if (!Number.isFinite(instant)) return "时间未核验";
  for (const hours of [4, 5]) {
    const utc = instant + hours * 3_600_000;
    const check = exchangeClock("US", new Date(utc));
    if (date !== check.date || time.slice(0, 5) !== check.time.slice(0, 5) || utc > stamp.getTime()) continue;
    const minutes = Math.floor((stamp.getTime() - utc) / 60_000);
    return minutes ? "采集时距数据 " + minutes + " 分钟" : "采集时距数据不足 1 分钟";
  }
  return "时间未核验";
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
