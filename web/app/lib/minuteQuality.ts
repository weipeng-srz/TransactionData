import { CN_CLOSING_AUCTION_START_MINUTE, clockMinuteOfDay, cnTradingMinuteOffset } from "./cnTradingSession.ts";
import type { RealtimeMinuteCandle, RealtimeSnapshot } from "./realtimeMarket.ts";
import type { StockMarket } from "./security.ts";
import { nextUSClose, usMinuteSource } from "./usMinuteSession.ts";

export const minuteIssueLabels = {
  error: "分钟 K 拉取失败",
  empty: "本次未取得分钟 K",
  gap: "分钟 K 有缺口",
  regressed: "分钟 K 时点倒退",
  delayed: "分钟 K 延迟",
};
export type MinuteIssue = keyof typeof minuteIssueLabels;

type MinuteInput = Pick<RealtimeSnapshot, "date" | "minuteCandles" | "fetchedAt">
  & Partial<Pick<RealtimeSnapshot, "time" | "minuteStatus" | "minuteSource" | "minuteFetchedAt">>;
type PriorMinutes = { date: string; firstTime?: string; lastTime: string; minuteFetchedAt?: string };

// Both providers label minute ends. CN lunch is not a gap, and the closing
// auction can report a single 15:00 print after the last continuous minute.
export function hasMinuteGap(candles: readonly RealtimeMinuteCandle[], market: StockMarket) {
  let previous: number | null = market === "US" ? 570 : null;
  for (const bar of candles) {
    const offset = market === "US" ? clockMinuteOfDay(bar.time) : cnTradingMinuteOffset(bar.time);
    if (offset == null) return true;
    if (previous != null && offset !== previous + 1
      && !(market === "CN" && previous >= CN_CLOSING_AUCTION_START_MINUTE && offset > previous)) return true;
    previous = offset;
  }
  return false;
}

export function minuteRefreshIssue(input: MinuteInput, market: StockMarket, prior?: PriorMinutes): MinuteIssue | undefined {
  if (input.minuteStatus === "error") return "error";
  const last = input.minuteCandles?.at(-1)?.time;
  if (!last || input.minuteStatus === "empty" || !input.date) return "empty";
  if (market === "US" && (input.minuteStatus !== "ready" || !usMinuteSource(input.minuteSource))) return "error";
  const stamp = Date.parse(input.minuteFetchedAt || input.fetchedAt);
  if (!Number.isFinite(stamp)) return "error";
  if (prior?.date === input.date && (last < prior.lastTime
    || (prior.minuteFetchedAt && stamp < Date.parse(prior.minuteFetchedAt)))) return "regressed";
  // A later last bar alone cannot prove that the provider kept the opening
  // history. A single mid-session print is not an established range.
  if (prior?.date === input.date && prior.firstTime && (prior.firstTime === "09:31" || prior.firstTime < prior.lastTime)
    && input.minuteCandles[0].time > prior.firstTime) return "gap";
  if (hasMinuteGap(input.minuteCandles, market)) return "gap";

  // Compare with the observed regular quote, not wall time. A delayed US
  // quote and a similarly delayed minute series can still agree.
  const close = market === "US" ? nextUSClose(input.date) : "15:00";
  if (!close || !input.time) return;
  const time = input.time.slice(0, 5);
  if (time >= close && last < close) return "delayed";
  const quoteMinute = market === "US" ? clockMinuteOfDay(time)
    : time > "11:30" && time < "13:00" ? 120 : cnTradingMinuteOffset(time);
  const lastMinute = market === "US" ? clockMinuteOfDay(last) : cnTradingMinuteOffset(last);
  if (quoteMinute != null && lastMinute != null && quoteMinute - lastMinute > 2) return "delayed";
}
