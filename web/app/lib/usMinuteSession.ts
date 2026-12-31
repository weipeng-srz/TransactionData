import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { equitySessionClose, equitySessionLabel } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { RealtimeMinuteCandle, RealtimeSnapshot } from "./realtimeMarket.ts";

export const usMinuteSources = {
  eastmoney: "东方财富美股 1 分钟 K（常规盘，美东时间）",
  eastmoneyTrends: "东方财富美股分时（常规盘，美东时间）",
  sina: "新浪美股 1 分钟 K（常规盘，美东时间）",
  archive: "同日分钟归档补缺（仅供查看）",
  supplemented: "新浪美股 + 东方财富补缺（常规盘，美东时间，仅供查看）",
  unavailable: "新浪 / 东方财富美股 1 分钟 K",
};

export function usMinuteSource(source?: string) {
  return source === usMinuteSources.eastmoney || source === usMinuteSources.sina;
}

// Keep mixed observations out of the signal ledger and independent close checks.
export function usMinuteDisplaySource(source?: string) {
  return source === usMinuteSources.archive || source === usMinuteSources.supplemented || usMinuteSource(source);
}

// Input times are end-of-minute labels in New York, including on half days.
export function usMinuteOffset(date: string, time: string) {
  const close = equitySessionClose("US", date);
  const minute = clockMinuteOfDay(time);
  if (!close || minute == null || !/^\d{2}:\d{2}$/.test(time) || time <= "09:30" || time > close.slice(0, 5)) return null;
  return minute - 570;
}

export function usableUSMinute(date: string, bar: RealtimeMinuteCandle, observed: { date: string; time: string }) {
  // Session-chart bars label interval starts, even at the closing bell.
  // They can never attest to an end-labelled regular minute.
  if ("session" in bar && "at" in bar) return false;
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
  /** Present only for a timestamped last trade, never a quote update or a bar. */
  tradedAt?: string;
  fetchedAt?: string;
  source?: string;
};

export function isUSExtendedSession(session: string): session is USExtendedQuote["session"] {
  return session === "盘前" || session === "盘后" || session === "夜盘时段";
}

/** Observation only. Evaluate the print again at read time, even for a warm cache. */
export function currentExtendedQuote(quote: Partial<Pick<RealtimeSnapshot, "code" | "usExtended" | "fetchedAt">>,
  stale: boolean, now = new Date()) {
  const clock = exchangeClock("US", now);
  const session = equitySessionLabel("US", clock.date, clock.time);
  if (!isUSExtendedSession(session)) return null;
  const ext = quote.usExtended;
  // A night session can straddle midnight, but Friday's print cannot fill Sunday night.
  const tradingNight = (date: string, time: string) => Date.parse(date) + (time >= "20:00:00" ? 86_400_000 : 0);
  const current = ext && ext.session === session && typeof ext.date === "string" && typeof ext.time === "string"
    && /^\d{2}:\d{2}:\d{2}$/.test(ext.time) && (session === "夜盘时段"
    ? tradingNight(ext.date, ext.time) === tradingNight(clock.date, clock.time)
    : ext.date === clock.date);
  const fetchedAt = ext?.fetchedAt ?? quote.fetchedAt ?? "";
  const tradeMs = Date.parse(ext?.tradedAt ?? "");
  const tradeClock = Number.isFinite(tradeMs) ? exchangeClock("US", new Date(tradeMs)) : null;
  if (!current || !Number.isFinite(ext.price) || ext.price <= 0
    || equitySessionLabel("US", ext.date, ext.time) !== session
    || cancelledUSPrint(quote.code ?? "", ext.date, ext.time)
    || `${ext.date} ${ext.time}` > `${clock.date} ${clock.time}`
    || typeof fetchedAt !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/.test(fetchedAt)
    || !(Date.parse(fetchedAt) <= now.valueOf()) || usDataAgeMinutes(ext.date, ext.time, fetchedAt) == null
    || (ext.tradedAt !== undefined && (!ext.fetchedAt || typeof ext.tradedAt !== "string" || !ext.tradedAt.endsWith("Z")
      || !tradeClock || tradeClock.date !== ext.date || tradeClock.time !== ext.time
      || tradeMs > Date.parse(fetchedAt)))) {
    return { session, price: null, stale: true, date: null, time: null, tradedAt: null, fetchedAt: null, ageSeconds: null,
      source: null, stamp: "", note: "本时段暂无可核验报价" };
  }
  const age = tradeClock ? now.valueOf() - tradeMs : null;
  const delayed = age !== null && age > 120_000;
  const source = ext.source ?? "新浪扩展报价";
  return {
    session, price: ext.price, stale: stale || delayed || age === null, date: ext.date, time: ext.time,
    tradedAt: ext.tradedAt ?? null, fetchedAt,
    ageSeconds: age === null ? null : Math.floor(age / 1000), source, stamp: `${ext.date} ${ext.time} 美东`,
    note: [source, stale && "旧快照", delayed && "末笔超过 2 分钟", !tradeClock && "仅报价，成交时刻未核验",
      !ext.volumeVerified && "成交量待核验", "仅供观察"].filter(Boolean).join(" · "),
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

export { fundObjectives } from "./usFundProfiles.ts";
