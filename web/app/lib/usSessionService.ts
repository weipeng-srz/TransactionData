import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { equitySessionClose, getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { usStockSymbolPattern } from "./security.ts";
import { validSessionBar } from "./usSessionClock.ts";
import { fetchRobinhoodSessions } from "./usSessionRobinhood.ts";
import { fetchYahooSessions } from "./usSessionYahoo.ts";
import { sessionNames, type USSession, type USSessionBar, type USSessionData } from "./usSessionTypes.ts";

type Provider = (code: string, signal: AbortSignal, now: Date) => Promise<USSessionBar[]>;
type Period = { start: number; end: number; elapsed: number };
const minute = 60_000;
const sessions = Object.keys(sessionNames) as USSession[];

// Compare New York civil dates and minutes, never reinterpret an exchange
// timestamp as UTC. All actual instants and bar durations remain in UTC.
function civilMinute(date: string, time: string) {
  return Date.parse(date) / minute + clockMinuteOfDay(time)!;
}

function latestPeriods(now: Date) {
  const session = getHoldingDailySession("US", now);
  const result = new Map<USSession, Period>();
  if (!session) return result;
  const { date, localDate, localTime } = session;
  const current = civilMinute(localDate, localTime);
  const tomorrow = new Date(Date.parse(localDate) + 86_400_000).toISOString().slice(0, 10);
  // Keep the latest *started* occurrence of each session. A rolling 24-hour
  // response often includes parts of two different overnight sessions.
  function add(key: USSession, start: number, end: number) {
    if (current >= start) result.set(key, { start, end, elapsed: Math.min(end, current) - start });
  }
  for (const day of [...previousEquitySessions("US", date, 1), date, tomorrow]) {
    const close = equitySessionClose("US", day);
    if (!close) continue;
    const midnight = Date.parse(day) / minute;
    const bell = civilMinute(day, close);
    add("overnight", midnight - 240, midnight + 240);
    add("pre", midnight + 240, midnight + 570);
    add("regular", midnight + 570, bell);
    add("post", bell, bell + 240);
  }
  return result;
}

function selectPeriods(rows: USSessionBar[], code: string, now: Date, periods: Map<USSession, Period>, issues: string[]) {
  const groups = new Map<USSession, USSessionBar[]>();
  const conflicts = new Set<USSession>();
  for (const bar of rows.filter(row => validSessionBar(row, now, code)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const period = periods.get(bar.session);
    const start = civilMinute(bar.date, bar.time);
    if (!period || start < period.start || start + bar.minutes > period.end) continue;
    const list = groups.get(bar.session) ?? [];
    const last = list.at(-1);
    if (last && Date.parse(bar.at) < Date.parse(last.at) + last.minutes * minute) {
      if (last.at !== bar.at || last.minutes !== bar.minutes || last.open !== bar.open || last.high !== bar.high
        || last.low !== bar.low || last.close !== bar.close || last.volume !== bar.volume) conflicts.add(bar.session);
      continue;
    }
    list.push(bar);
    groups.set(bar.session, list);
  }
  for (const key of conflicts) {
    groups.delete(key);
    issues.push(sessionNames[key] + "存在重叠或冲突的 K 线，已排除该来源的本场数据");
  }
  return groups;
}

function describeCoverage(groups: Map<USSession, USSessionBar[]>, periods: Map<USSession, Period>, issues: string[]) {
  const missing: string[] = [], gaps: string[] = [];
  for (const key of sessions) {
    const bars = groups.get(key), period = periods.get(key), last = bars?.at(-1);
    if (!bars || !last || !period) {
      missing.push(sessionNames[key]);
      continue;
    }
    const covered = bars.reduce((sum, bar) => sum + bar.minutes, 0);
    if (period.elapsed - covered >= last.minutes) gaps.push(sessionNames[key]);
    const settled = civilMinute(last.date, last.time) + last.minutes;
    if (period.elapsed < period.end - period.start && period.start + period.elapsed - settled >= 20) {
      issues.push(sessionNames[key] + "近 20 分钟未取得新的完整 K 线");
    }
  }
  if (missing.length) issues.push(missing.join("、") + "暂无本场已结束的有量 K 线");
  if (gaps.length) issues.push(gaps.join("、") + "时段有空档，未补价");
}

// Only completed, public values are reusable inside a worker. A pending
// request, its cancellation signal and the underlying response are never shared.
export function createUSSessionLoader(primary: Provider, reserve: Provider, timeout = 8_000) {
  const snapshots = new Map<string, USSessionData>();
  return async (code: string, signal: AbortSignal, now: Date): Promise<USSessionData> => {
    signal.throwIfAborted();
    if (typeof code !== "string" || !usStockSymbolPattern.test(code)) throw new Error("美股代码无效");
    const asOf = now.toISOString(), cached = snapshots.get(code);
    if (cached && asOf >= cached.asOf && asOf.slice(0, 16) === cached.asOf.slice(0, 16)
      && now.valueOf() - Date.parse(cached.asOf) < 10_000) return structuredClone(cached);
    const periods = latestPeriods(now);
    if (!periods.size) return { code, asOf, bars: [], issues: ["美股交易日历待核验"] };
    const issues: string[] = [];
    const deadline = createRequestDeadline(signal, timeout);
    let received = false;
    async function collect(provider: Provider, name: string) {
      try {
        const rows = await deadline.run(() => provider(code, deadline.signal, now));
        const groups = selectPeriods(rows, code, now, periods, issues);
        received = true;
        return groups;
      } catch {
        signal.throwIfAborted();
        issues.push(name + (deadline.signal.aborted ? "请求超时" : "行情暂不可用"));
        return new Map<USSession, USSessionBar[]>();
      }
    }
    try {
      const groups = await collect(primary, "Robinhood");
      // Thinly traded symbols may have no overnight prints. Avoid redundant
      // requests and never combine two venues' volumes within a session.
      if (!groups.has("regular") && !deadline.signal.aborted && (periods.get("regular")?.elapsed ?? 0) >= 5) {
        const fallback = await collect(reserve, "Yahoo Finance");
        for (const [key, rows] of fallback) if (!groups.has(key)) groups.set(key, rows);
      }
      signal.throwIfAborted();
      // A valid response with no qualifying trades can clear a previous
      // session. Transport failures must leave the last visible snapshot intact.
      if (!received) throw new Error("美股时段行情源暂不可用");
      const bars = [...groups.values()].flat().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const reusable = groups.has("regular") && !issues.length;
      describeCoverage(groups, periods, issues);
      const data = { code, asOf, bars, issues };
      const latest = snapshots.get(code);
      if (reusable && (!latest || latest.asOf < asOf)) {
        snapshots.delete(code);
        snapshots.set(code, structuredClone(data));
        if (snapshots.size > 24) snapshots.delete(snapshots.keys().next().value!);
      }
      return data;
    } finally { deadline.dispose(); }
  };
}

export const loadUSSessions = createUSSessionLoader(fetchRobinhoodSessions, fetchYahooSessions);
