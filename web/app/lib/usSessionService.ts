import { createRequestDeadline } from "./requestDeadline.ts";
import { usStockSymbolPattern } from "./security.ts";
import { civilMinute, latestPeriods, validSessionBar, type Period } from "./usSessionClock.ts";
import { alpacaSessionSettings, fetchAlpacaSessions } from "./usSessionAlpaca.ts";
import { fetchRobinhoodWithRecovery } from "./usSessionRobinhood.ts";
import { fetchSinaSessions } from "./usSessionSina.ts";
import { fetchYahooSessions } from "./usSessionYahoo.ts";
import { sessionNames, type USSession, type USSessionBar, type USSessionData } from "./usSessionTypes.ts";

type Provider = (code: string, signal: AbortSignal, now: Date) => Promise<USSessionBar[]>;
type Checks = { sina?: Provider; alpaca?: () => ReturnType<typeof alpacaSessionSettings> };
type Groups = Map<USSession, USSessionBar[]>;
const minute = 60_000;
const sessions = Object.keys(sessionNames) as USSession[];

function selectPeriods(rows: USSessionBar[], code: string, now: Date, periods: Map<USSession, Period>, issues: string[]) {
  const groups = new Map<USSession, USSessionBar[]>();
  const conflicts = new Set<USSession>();
  for (const bar of rows.filter(row => validSessionBar(row, now, code)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const period = periods.get(bar.session);
    const start = civilMinute(bar.date, bar.time);
    if (!period || start < period.start || start + bar.minutes > period.end) continue;
    const list = groups.get(bar.session) ?? [];
    const last = list.at(-1);
    if (bar.minutes !== 5 || start % 5 || (last && last.source !== bar.source)) {
      conflicts.add(bar.session);
      continue;
    }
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
    if (period && period.elapsed < 5) {
      issues.push(sessionNames[key] + "首根 5 分钟 K 线尚未结束");
      continue;
    }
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

// A venue may report different lots or auctions. Compare only common intervals.
// A replacement must cover every known timestamp, including the freshest one.
function compareSessions(groups: Groups, candidate: Groups, issues: string[], preferEqual = false) {
  for (const [key, rows] of candidate) {
    const current = groups.get(key);
    if (!current) {
      groups.set(key, rows);
      continue;
    }
    const byTime = new Map(rows.map(row => [row.at, row]));
    let matched = 0, left = 0, right = 0, different = 0, divergent = 0;
    for (const bar of current) {
      const other = byTime.get(bar.at);
      if (!other) continue;
      matched++;
      left += bar.volume;
      right += other.volume;
      if (bar.volume !== other.volume) different++;
      // Disjoint trading ranges separated by over 1% warrant inspection.
      if (Math.max(bar.low, other.low) > Math.min(bar.high, other.high) * 1.01) divergent++;
    }
    const replace = !divergent && matched === current.length && (rows.length > current.length || preferEqual);
    if (replace) groups.set(key, rows);
    const chosen = replace ? rows[0].source : current[0].source;
    const notes = [];
    if (!matched) notes.push("没有同刻 K 线可核对");
    if (divergent) notes.push(divergent + " 根价格区间相隔超过 1%");
    if (different) notes.push(matched + " 根同刻 K 线中 " + different + " 根成交量不同，分别合计 "
      + left.toLocaleString("en-US") + " / " + right.toLocaleString("en-US") + " 股");
    if (notes.length) issues.push(sessionNames[key] + " " + current[0].source + " 与 " + rows[0].source + "，"
      + notes.join("，") + "，本次比较整场保留 " + chosen + "，未叠加成交量");
  }
}

// Only completed, public values are reusable inside a worker. A pending
// request, its cancellation signal and the underlying response are never shared.
export function createUSSessionLoader(primary: Provider, reserve: Provider, timeout = 8_000, checks: Checks = {}) {
  const snapshots = new Map<string, USSessionData>();
  return async (code: string, signal: AbortSignal, now: Date): Promise<USSessionData> => {
    signal.throwIfAborted();
    if (typeof code !== "string" || !usStockSymbolPattern.test(code)) throw new Error("美股代码无效");
    const alpaca = checks.alpaca?.();
    const cacheKey = code + ":" + (alpaca?.mode ?? "public");
    const asOf = now.toISOString(), cached = snapshots.get(cacheKey);
    if (cached && asOf >= cached.asOf && asOf.slice(0, 16) === cached.asOf.slice(0, 16)
      && now.valueOf() - Date.parse(cached.asOf) < 10_000) return structuredClone(cached);
    const periods = latestPeriods(now);
    if (!periods.size) return { code, asOf, bars: [], issues: ["美股交易日历待核验"] };
    const issues: string[] = [];
    const deadline = createRequestDeadline(signal, timeout);
    const available = new Set<USSession>();
    let failed = false;
    async function collect(provider: Provider, name: string, budget = timeout, covers: USSession[] = sessions) {
      const guard = createRequestDeadline(deadline.signal, budget);
      try {
        const rows = await guard.run(() => provider(code, guard.signal, now));
        const groups = selectPeriods(rows, code, now, periods, issues);
        for (const key of covers) available.add(key);
        return groups;
      } catch (error) {
        signal.throwIfAborted();
        failed = true;
        const timedOut = guard.signal.aborted || (error instanceof Error && error.name === "TimeoutError");
        const conflict = error instanceof Error && error.message === "Robinhood 同刻量价冲突";
        issues.push(name + (conflict ? " 同刻量价冲突" : timedOut ? " 请求超时" : " 行情暂不可用"));
        return new Map<USSession, USSessionBar[]>();
      } finally { guard.dispose(); }
    }
    try {
      const startDate = new Date(Math.min(...Array.from(periods.values(), p => p.start)) * minute).toISOString().slice(0, 10);
      const licensed = (feed: "sip" | "boats") => alpaca && collect(
        (symbol, abort, at) => fetchAlpacaSessions(symbol, abort, at, feed, alpaca, startDate),
        "Alpaca " + feed.toUpperCase(), 3000, feed === "boats" ? ["overnight"] : sessions);
      const [groups, regular, sip, boats] = await Promise.all([
        collect(primary, "Robinhood"),
        checks.sina && (periods.get("regular")?.elapsed ?? 0) >= 5 && collect(checks.sina, "新浪美股", 2200, ["regular"]),
        licensed("sip"), licensed("boats"),
      ]);
      if (regular) compareSessions(groups, regular, issues);
      if (sip) compareSessions(groups, sip, issues, true);
      if (boats) compareSessions(groups, boats, issues, true);
      // Yahoo has no verified overnight bars. A good regular session says
      // nothing about pre/post-market coverage, even before today's open.
      if (!deadline.signal.aborted && sessions.some(key => key !== "overnight"
        && Math.floor((periods.get(key)?.elapsed ?? 0) / 5) > (groups.get(key)?.length ?? 0))) {
        compareSessions(groups, await collect(reserve, "Yahoo Finance", 1900, ["pre", "regular", "post"]), issues);
      }
      signal.throwIfAborted();
      // A valid response with no qualifying trades can clear a previous
      // session. Transport failures must leave the last visible snapshot intact.
      if (!available.size) throw new Error(issues.find(issue => issue.endsWith("同刻量价冲突")) ?? "美股时段行情源暂不可用");
      const unavailable = sessions.filter(key => !available.has(key) && !groups.has(key) && (periods.get(key)?.elapsed ?? 0) >= 5);
      const bars = [...groups.values()].flat().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const reusable = groups.has("regular") && !failed;
      describeCoverage(groups, periods, issues);
      const data: USSessionData = { code, asOf, bars, issues };
      if (unavailable.length) data.unavailable = unavailable;
      const latest = snapshots.get(cacheKey);
      if (reusable && (!latest || latest.asOf < asOf)) {
        snapshots.delete(cacheKey);
        snapshots.set(cacheKey, structuredClone(data));
        if (snapshots.size > 24) snapshots.delete(snapshots.keys().next().value!);
      }
      return data;
    } finally { deadline.dispose(); }
  };
}

export const loadUSSessions = createUSSessionLoader(fetchRobinhoodWithRecovery, fetchYahooSessions, 8_000, {
  sina: fetchSinaSessions,
  alpaca: () => typeof process !== "undefined" ? alpacaSessionSettings(process.env) : undefined,
});
