import { equitySessionLabel } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { cancelledUSPrint } from "./usMinuteSession.ts";
import type { USSession, USSessionBar } from "./usSessionTypes.ts";

const minute = 60_000;

function sessionMinute(instant: Date) {
  const local = exchangeClock("US", instant);
  const time = local.time.slice(0, 5);
  // The regular closing *print* belongs to the auction. A bar starting at
  // that instant covers the following minute. Classify inside the interval
  // without changing how the quote and signal paths interpret the bell.
  const phase = equitySessionLabel("US", local.date, time + ":01");
  const session: USSession | undefined = phase === "夜盘时段" ? "overnight"
    : phase === "盘前" ? "pre" : phase === "常规盘" ? "regular" : phase === "盘后" ? "post" : undefined;
  if (session) return { date: local.date, time, session };
}

/** Closed, start-labelled display bars. Preserve the actual New York civil date across midnight. */
export function classifySession(start: Date, minutes: number, now: Date) {
  if (!(start instanceof Date) || !(now instanceof Date) || !Number.isSafeInteger(minutes)
    || minutes < 1 || minutes > 60 || start.valueOf() % minute !== 0) return;
  const end = start.valueOf() + minutes * minute;
  if (!(end <= now.valueOf())) return;
  const first = sessionMinute(start);
  // No complete phase fits inside an hour. Testing both ends of [start, end)
  // rejects mixed-session bars, including early closes and holiday gaps.
  if (first && (minutes === 1 || sessionMinute(new Date(end - minute))?.session === first.session)) return first;
}

export function validSessionBar(bar: USSessionBar, now: Date, code?: string): boolean {
  if (!bar || typeof bar.at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00(?:\.000)?Z$/.test(bar.at)
    || typeof bar.source !== "string" || !bar.source.trim() || /[\r\n\t]/.test(bar.source)
    || ("interpolated" in bar && bar.interpolated !== false)
    || !Number.isSafeInteger(bar.volume) || bar.volume <= 0
    || ![bar.open, bar.high, bar.low, bar.close].every(price => Number.isFinite(price) && price > 0)
    || bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)) return false;
  const start = new Date(bar.at);
  const local = classifySession(start, bar.minutes, now);
  if (!local || start.toISOString().slice(0, 19) !== bar.at.slice(0, 19)
    || local.date !== bar.date || local.time !== bar.time || local.session !== bar.session) return false;
  if (code) {
    if (cancelledUSPrint(code, local.date, local.time + ":00")) return false;
    if (bar.minutes > 1) {
      const last = exchangeClock("US", new Date(start.valueOf() + bar.minutes * minute - 1));
      if (cancelledUSPrint(code, last.date, last.time)) return false;
    }
  }
  return true;
}
