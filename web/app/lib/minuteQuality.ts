import { CN_CLOSING_AUCTION_START_MINUTE, clockMinuteOfDay, cnTradingMinuteOffset } from "./cnTradingSession.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { RealtimeMinuteCandle, RealtimeSnapshot } from "./realtimeMarket.ts";
import type { StockMarket } from "./security.ts";
import { nextUSClose, usableUSMinute, usMinuteDisplaySource, usMinuteOffset, usMinuteSources } from "./usMinuteSession.ts";

export const minuteIssueLabels = {
  error: "分钟 K 拉取失败",
  empty: "本次未取得分钟 K",
  gap: "分钟 K 有缺口",
  "no-trade": "分钟源明确报零成交，未补造 K 线",
  supplemented: "双源补缺仅供查看，等待单源连续分钟 K",
  regressed: "分钟 K 时点倒退",
  delayed: "分钟 K 延迟",
};
export type MinuteIssue = keyof typeof minuteIssueLabels;

type MinuteInput = Pick<RealtimeSnapshot, "date" | "minuteCandles" | "fetchedAt">
  & Partial<Pick<RealtimeSnapshot, "time" | "minuteStatus" | "minuteSource" | "minuteFetchedAt" | "noTradeMinutes" | "minuteSupplement" | "minuteBackupNote">>;
type PriorMinutes = { date: string; firstTime?: string; lastTime: string; minuteFetchedAt?: string };

export function minuteIssueText(issue: MinuteIssue, market: StockMarket) {
  return market === "US" && issue === "gap" ? "分钟 K 有缺口，缺失时段是否成交未知" : minuteIssueLabels[issue];
}

/** End labels only. A zero supplied by the provider is covered, never an invented candle. */
export function usMinuteGaps(date: string, through: string, covered: ReadonlySet<string>) {
  const count = usMinuteOffset(date, through) ?? 0;
  const ranges: { from: string; to: string; count: number }[] = [];
  let gap: typeof ranges[number] | undefined;
  for (let index = 571; index <= 570 + count; index++) {
    const time = String(Math.floor(index / 60)).padStart(2, "0") + ":" + String(index % 60).padStart(2, "0");
    if (covered.has(time)) { gap = undefined; continue; }
    if (!gap) {
      gap = { from: time, to: time, count: 0 };
      ranges.push(gap);
    }
    gap.to = time;
    gap.count++;
  }
  return ranges;
}

// A failed response still has an expected interval when the quote date is known.
export function missingUSSession(input: MinuteInput) {
  if (input.minuteStatus !== "empty" && input.minuteStatus !== "error") return;
  const close = nextUSClose(input.date);
  const stamp = new Date(input.fetchedAt);
  if (!close || !Number.isFinite(stamp.getTime())) return;
  const clock = exchangeClock("US", stamp);
  if (clock.date < input.date) return;
  const end = clock.date > input.date || clock.time >= close ? close
    : [clock.time, input.time || clock.time].sort()[0].slice(0, 5);
  const count = usMinuteOffset(input.date, end);
  if (count) return `美东 ${input.date} 缺口 09:31–${end} · ${count} 分钟未取得，成交未知`;
}

// Count this response independently of any retained chart. A delayed feed
// should not acquire extra gaps just because the wall clock has advanced.
export function describeUSMinuteCoverage(input: MinuteInput) {
  if (input.minuteStatus !== "ready" || !usMinuteDisplaySource(input.minuteSource)) return;
  const close = nextUSClose(input.date);
  const stamp = new Date(input.minuteFetchedAt || input.fetchedAt);
  if (!close || !Number.isFinite(stamp.getTime())) return;
  const observed = exchangeClock("US", stamp);
  if (observed.date < input.date) return;
  const cutoff = observed.date > input.date || observed.time >= close ? close : observed.time.slice(0, 5);
  const traded = new Set(input.minuteCandles.filter(bar => usableUSMinute(input.date, bar, observed)).map(bar => bar.time));
  const zero = new Set((input.noTradeMinutes ?? []).filter(time =>
    time <= cutoff && usMinuteOffset(input.date, time) != null && !traded.has(time)));
  if (!traded.size && !zero.size) return;
  // Include missing opening and trailing slots through the regular quote,
  // but never beyond this minute capture or an early close.
  const time = input.time?.slice(0, 5) ?? "";
  let through = usMinuteOffset(input.date, time) == null ? "" : time > cutoff ? cutoff : time;
  for (const end of traded) if (end > through) through = end;
  for (const end of zero) if (end > through) through = end;
  const closed = observed.date > input.date || observed.time >= close + ":00";
  const expected = usMinuteOffset(input.date, through);
  if (!expected) return;
  const session = usMinuteOffset(input.date, close);
  const tail = closed && session && session > expected
    ? ` · 全盘 ${session} 分钟，含未覆盖尾段共 ${session - traded.size - zero.size} 分钟未知` : "";
  const gaps = usMinuteGaps(input.date, closed ? close : through, new Set([...traded, ...zero]));
  const missing = gaps.length ? " · 缺口 " + gaps.slice(0, 6).map(gap =>
    gap.count === 1 ? gap.from : gap.from + "–" + gap.to).join("、") + (gaps.length > 6 ? " 等 " + gaps.length + " 段" : "") : "";
  const extra = input.minuteSupplement;
  const note = extra ? ` · 东方财富补入有量 ${extra.traded.length} 根、零成交 ${extra.noTrade.length} 分钟，仅供查看`
    : input.minuteBackupNote ? " · " + input.minuteBackupNote : "";
  return `本次截至美东 ${through} 共 ${expected} 分钟 · 有量 ${traded.size} 根 · 明确零成交 ${zero.size} 分钟 · 未知缺失 ${expected - traded.size - zero.size} 分钟${tail}${note}${missing}`;
}

export function realtimePollDelay(market: StockMarket, status?: string, quoteStale = false, minutesStale = false) {
  if (quoteStale) return 3_000;
  if (market === "US" && status && ["盘后", "夜盘时段", "盘前", "休市", "最近收盘"].includes(status)) return 15_000;
  return minutesStale ? 3_000 : status === "交易中" ? 10_000 : 15_000;
}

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

// An explicitly empty interval accounts for a minute, but never counts as a
// signal bar.
export function usMinuteCoverage(date: string, candles: readonly RealtimeMinuteCandle[], zero: readonly string[]) {
  if (!zero.length) return { through: candles.at(-1)?.time ?? "", gap: hasMinuteGap(candles, "US") };
  const seen = new Set([...candles.map(bar => bar.time), ...zero]);
  let through = "";
  for (const time of seen) if (time > through) through = time;
  return { through, gap: usMinuteOffset(date, through) !== seen.size };
}

export function minuteRefreshIssue(input: MinuteInput, market: StockMarket, prior?: PriorMinutes): MinuteIssue | undefined {
  if (input.minuteStatus === "error") return "error";
  const zero = market === "US" ? input.noTradeMinutes : undefined;
  const coverage = zero?.length ? usMinuteCoverage(input.date, input.minuteCandles, zero) : undefined;
  const last = coverage?.through ?? input.minuteCandles?.at(-1)?.time;
  if (!last || input.minuteStatus === "empty" || !input.date) return "empty";
  if (market === "US" && (input.minuteStatus !== "ready" || !usMinuteDisplaySource(input.minuteSource))) return "error";
  const stamp = Date.parse(input.minuteFetchedAt || input.fetchedAt);
  if (!Number.isFinite(stamp)) return "error";
  if (prior?.date === input.date && (last < prior.lastTime
    || (prior.minuteFetchedAt && stamp < Date.parse(prior.minuteFetchedAt)))) return "regressed";
  // A later last bar alone cannot prove that the provider kept the opening
  // history. A single mid-session print is not an established range.
  if (!coverage && prior?.date === input.date && prior.firstTime && (prior.firstTime === "09:31" || prior.firstTime < prior.lastTime)
    && input.minuteCandles[0].time > prior.firstTime) return "gap";
  if (coverage?.gap ?? hasMinuteGap(input.minuteCandles, market)) return "gap";
  if (market === "US" && (input.minuteSource === usMinuteSources.supplemented || input.minuteSource === usMinuteSources.archive)) return "supplemented";

  // Compare with the observed regular quote, not wall time. A delayed US
  // quote and a similarly delayed minute series can still agree.
  const close = market === "US" ? nextUSClose(input.date) : "15:00";
  if (market === "US" && !coverage && close && last < close) {
    const captured = exchangeClock("US", new Date(stamp));
    if (captured.date > input.date || (captured.date === input.date && captured.time >= close + ":00")) return "gap";
  }
  if (!close || !input.time) return coverage ? "no-trade" : undefined;
  const time = input.time.slice(0, 5);
  if (time >= close && last < close) return coverage ? "gap" : "delayed";
  const quoteMinute = market === "US" ? clockMinuteOfDay(time)
    : time > "11:30" && time < "13:00" ? 120 : cnTradingMinuteOffset(time);
  const lastMinute = market === "US" ? clockMinuteOfDay(last) : cnTradingMinuteOffset(last);
  if (quoteMinute != null && lastMinute != null && quoteMinute - lastMinute > 2) return "delayed";
  if (coverage) return "no-trade";
}
