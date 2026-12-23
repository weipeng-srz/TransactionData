import type { RealtimeMinuteCandle } from "./realtimeMarket.ts";

export const CN_TRADING_MINUTES = 240;
export const CN_CLOSING_AUCTION_START_MINUTE = 237;

export type CnTradingMinutePhase = "morning" | "afternoon" | "closing-auction" | "post-market" | "outside";

export function clockMinuteOfDay(value: string): number | null {
  const match = value.trim().match(/(?:^|\s)(\d{2}):(\d{2})(?::\d{2})?$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

export function cnTradingMinuteOffset(value: string): number | null {
  const minute = clockMinuteOfDay(value);
  if (minute == null) return null;
  if (minute >= 9 * 60 + 30 && minute <= 11 * 60 + 30) return minute - (9 * 60 + 30);
  if (minute >= 13 * 60 && minute <= 15 * 60) return 120 + minute - 13 * 60;
  return null;
}

export function cnTradingMinutePhase(value: string): CnTradingMinutePhase {
  const minute = clockMinuteOfDay(value);
  const offset = cnTradingMinuteOffset(value);
  if (offset != null) {
    if (offset >= CN_CLOSING_AUCTION_START_MINUTE) return "closing-auction";
    return minute != null && minute <= 11 * 60 + 30 ? "morning" : "afternoon";
  }
  if (minute != null && minute > 15 * 60 && minute <= 16 * 60) return "post-market";
  return "outside";
}

export function cnTradingAxisXRatio(value: string): number | null {
  const offset = cnTradingMinuteOffset(value);
  return offset == null ? null : Math.max(0, Math.min(1, offset / CN_TRADING_MINUTES));
}

// Sina and Eastmoney label bars by the minute end. Point-in-time quotes and L1
// prints at 14:57:00 already belong to the auction, but the 14:57 bar does not.
export function cnMinuteBarWindow(time: string) {
  const end = clockMinuteOfDay(time);
  const offset = cnTradingMinuteOffset(time);
  if (end == null || offset == null || end === 9 * 60 + 30 || end === 13 * 60) return null;
  const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  return {
    interval: `${clock(end - 1)}–${clock(end)}`,
    auction: offset > CN_CLOSING_AUCTION_START_MINUTE,
  };
}

export type CnMinuteReview = { closed: boolean; stale: boolean; observedTime?: string };

export function describeCnMinuteBar(bar: RealtimeMinuteCandle, hasNext: boolean, review: CnMinuteReview) {
  const window = cnMinuteBarWindow(bar.time);
  if (!window) return "时段待核验";
  let state = "未定稿";
  if (review.stale) state = "已过期";
  else if (cnTradingMinuteOffset(bar.time) === CN_TRADING_MINUTES) state = review.closed && bar.volume > 0 ? "已定稿" : "待收盘核验";
  else if (hasNext) state = "已定稿";
  else if (review.observedTime) state = bar.time > review.observedTime ? "形成中 · 未定稿" : "待下一根确认";
  return `${window.interval} ${window.auction ? "收盘集合竞价" : "连续竞价"} · ${state}`;
}

// The provider may go directly from 14:57 to 15:00. Do not fill the gap
// or turn indicative prices / zero-volume rows into auction trades.
export function cnClosingAuction(candles: RealtimeMinuteCandle[], closed: boolean, stale: boolean) {
  const bars = candles.filter((bar) => (cnTradingMinuteOffset(bar.time) ?? -1) > CN_CLOSING_AUCTION_START_MINUTE
    && Number.isFinite(bar.volume) && bar.volume > 0);
  const last = bars.at(-1);
  const final = !stale && closed && last && cnTradingMinuteOffset(last.time) === CN_TRADING_MINUTES;
  return {
    count: bars.length,
    status: stale ? "已过期" : final ? "已定稿" : last ? "未定稿" : "等待竞价成交数据",
    price: final ? last.close : null,
    volume: final ? bars.reduce((sum, bar) => sum + bar.volume, 0) : null,
    amount: final && bars.every((bar) => bar.amount > 0) ? bars.reduce((sum, bar) => sum + bar.amount, 0) : null,
  };
}
