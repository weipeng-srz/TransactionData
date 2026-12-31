import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import { turnoverClock, type HoldingTurnoverReading } from "./holdingTurnover.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { civilMinute, latestPeriods, validSessionBar } from "./usSessionClock.ts";
import { fetchRobinhoodSessions } from "./usSessionRobinhood.ts";
import { loadUSSessions } from "./usSessionService.ts";
import { sessionNames, type USSessionBar, type USSessionData } from "./usSessionTypes.ts";

const step = 300_000;
const iso = (ms: number) => new Date(ms).toISOString();
const basisUS = "Robinhood 前 5 个交易日同场同刻累计股数中位数，须 5 日连续完整";
const basisCN = "新浪前 20 个交易日同刻累计股数中位数，须 20 日连续完整";
const empty = { volume: null, amount: null, vwap: null, volumeRatio: null, volumeMedian: null, sampleCount: 0 };

function usWindow(now: Date) {
  const { date, time } = exchangeClock("US", now);
  const current = civilMinute(date, time);
  for (const [session, period] of latestPeriods(now)) {
    if (current < period.start || current >= period.end) continue;
    const day = iso((period.start + 240) * 60_000).slice(0, 10);
    return { session, day, ...period, count: Math.floor(period.elapsed / 5) };
  }
}

function contiguous(rows: USSessionBar[], start: number, count: number) {
  const prefix = rows.slice(0, count);
  return count > 0 && prefix.length === count && prefix.every((b, i) =>
    b.minutes === 5 && civilMinute(b.date, b.time) === start + 5 * i
    && Number.isSafeInteger(b.volume) && b.volume > 0 && b.source === prefix[0].source)
    ? prefix.reduce((n, b) => n + b.volume, 0) : null;
}

// A half-day postmarket starts at a different clock time. Both the opening
// clock and the completed prefix must match before a prior day can count.
export function sessionEvidence(code: string, now: Date, data: USSessionData, history: USSessionBar[]) {
  const window = usWindow(now);
  if (!window || data.code !== code || !(Date.parse(data.asOf) <= now.valueOf())) return;
  const { session, day, start, count } = window;
  const rows = data.bars.filter(b => b.session === session && b.minutes === 5
    && civilMinute(b.date, b.time) >= start && civilMinute(b.date, b.time) + 5 <= start + count * 5
    && validSessionBar(b, new Date(data.asOf), code)).sort((a,b) => a.at.localeCompare(b.at));
  const reasons = data.issues.filter(reason => reason.includes(sessionNames[session]) || /超时|不可用|同刻量价冲突/.test(reason));
  const conflict = reasons.some(reason => /冲突|相隔超过/.test(reason))
    || rows.some((b,i) => b.source !== rows[0].source || (i && b.at === rows[i-1].at));
  const volume = conflict ? null : contiguous(rows, start, count);
  const last = rows.at(-1);
  if (last && civilMinute(last.date, last.time) + 5 < start + count * 5) reasons.push("最新完整截点缺失或延迟");
  const weighted = volume && rows.every(b => b.vwap != null && b.vwap >= b.low && b.vwap <= b.high)
    ? rows.reduce((n,b) => n + b.volume * b.vwap!, 0) / volume : null;
  const samples: number[] = [];
  if (rows[0]?.source.startsWith("Robinhood")) {
    for (const date of previousEquitySessions("US", day, 5)) {
      if (session === "post" && equitySessionClose("US", date) !== equitySessionClose("US", day)) continue;
      const prior = start + (Date.parse(date) - Date.parse(day)) / 60_000;
      const prefix = history.filter(b => b.session === session && b.source.startsWith("Robinhood")
        && civilMinute(b.date, b.time) >= prior && civilMinute(b.date, b.time) < prior + count * 5);
      const shares = contiguous(prefix, prior, count);
      if (shares) samples.push(shares);
    }
  }
  const volumeMedian = samples.length === 5 ? samples.sort((a,b) => a-b)[2] : null;
  if (conflict) reasons.push("时段量价冲突，待复核");
  if (!count) reasons.push("首根尚未结束");
  else if (!volume) reasons.push("缺失或空档，累计量不可核验");
  if (!volumeMedian) reasons.push("缺少同源同刻历史样本");
  reasons.push(weighted ? "按来源各根 VWAP 加权，缺实际成交额" : "来源未提供完整成交额或 VWAP");
  return { code, asOf: data.asOf, day, session, count, conflict, reasons, volume, amount: null, vwap: weighted,
    sampleCount: samples.length, volumeMedian, volumeRatio: volume && volumeMedian ? volume / volumeMedian : null,
    bars: conflict ? [] : rows.slice(-2).map(b => ({ ...b, endAt: iso(Date.parse(b.at) + step) })) };
}

// A previously observed close and volume suffice to flag a revision. Do not
// reconstruct prices that the earlier consumer did not record.
type PriorBar = Pick<USSessionBar, "at" | "source" | "close" | "volume"> & Partial<USSessionBar>;
export function barRevisions(earlier: PriorBar[], newer: USSessionBar[]) {
  return newer.flatMap(b => {
    const p = earlier.find(row => row.at === b.at && row.source === b.source);
    if (!p || !(["open","high","low","close","volume"] as const).some(k => p[k] != null && p[k] !== b[k])) return [];
    return [{ at: b.at, source: b.source, priorClose: p.close, priorVolume: p.volume, close: b.close, volume: b.volume }];
  });
}

export type SessionEvidence = NonNullable<ReturnType<typeof sessionEvidence>> & { revisions?: ReturnType<typeof barRevisions> };
// Completed public history only. Never reuse an in-flight Worker request.
const weeks = new Map<string, { day: string; expires: number; bars: USSessionBar[] }>();

export async function collectSession(code: string, signal: AbortSignal, previous?: SessionEvidence, now = new Date()) {
  const window = usWindow(now);
  if (!window?.count) return;
  const prior = previous?.code === code && previous.day === window.day && previous.session === window.session
    && Date.parse(previous.asOf) <= now.valueOf() ? previous : undefined;
  if (prior?.count === window.count && (prior.volume || now.valueOf() - Date.parse(prior.asOf) < 60_000)) return prior;
  const data = await loadUSSessions(code, signal, now).catch((error): USSessionData => ({
    code, asOf: now.toISOString(), bars: [],
    issues: [error instanceof Error && error.message === "Robinhood 同刻量价冲突" ? error.message : "时段源暂不可用"],
  }));
  let cached = weeks.get(code);
  if (data.bars.some(b => b.session === window.session && b.source.startsWith("Robinhood"))
    && (cached?.day !== window.day || cached.expires <= now.valueOf())) {
    const bars = await fetchRobinhoodSessions(code, signal, now, "week").catch(() => []);
    cached = { day: window.day, expires: now.valueOf() + (bars.length ? 86400_000 : 1800_000), bars };
    if (weeks.size >= 32) weeks.delete(weeks.keys().next().value!);
    weeks.set(code, cached);
  }
  const next: SessionEvidence | undefined = sessionEvidence(code, now, data, cached?.day === window.day ? cached.bars : []);
  if (prior && next && !next.conflict) {
    const last = prior.bars.at(-1);
    if (last && (!next.bars.length || last.at > next.bars.at(-1)!.at))
      return { ...prior, reasons: [...new Set([...prior.reasons, ...next.reasons, "时段 K 线倒退或暂缺"])] };
    const revisions = barRevisions(prior.bars, next.bars);
    if (revisions.length) {
      next.revisions = revisions;
      next.reasons.push("同源 K 线修订，待复核");
    }
  }
  return next;
}

export function usTape(data: SessionEvidence | undefined, now: Date) {
  const window = usWindow(now);
  const base = { ...empty, basis: basisUS, session: window?.session ?? null, day: window?.day ?? null,
    asOf: null, bars: [], complete: false };
  if (!window) return { ...base, reasons: ["休市或交易日历未覆盖"] };
  if (!data || data.day !== window.day || data.session !== window.session || data.count > window.count
    || !(Date.parse(data.asOf) <= now.valueOf()))
    return { ...base, reasons: [!window.count ? "首根尚未结束" : data ? "非当前交易日或时段，或采集时钟异常" : "未取得本场 K 线，待后台采集"] };
  const reasons = [...data.reasons];
  const delayed = data.count !== window.count;
  if (delayed) reasons.push("未取得最新截点，累计量已过期");
  if (data.bars.length < 2) reasons.push("不足两根已完成 K 线");
  return { ...data, ...(delayed ? empty : {}), basis: basisUS, reasons,
    complete: !delayed && !!data.volume && data.bars.length === 2 && !reasons.some(r => r.includes("待复核")) };
}

export function cnTape(reading: HoldingTurnoverReading | undefined, now: Date, error?: string) {
  const { tradeDate: day, expectedTime, session } = turnoverClock(now);
  const base = { ...empty, basis: basisCN, session: "regular" as const, day, asOf: null, bars: [], complete: false };
  const value = reading?.turnover;
  if (!day || day !== session?.localDate || !expectedTime || !value || !reading || value.date !== day
    || value.time > expectedTime || !(Date.parse(reading.updatedAt) <= now.valueOf()) || reading.turnoverFailed)
    return { ...base, reasons: [error || (value ? "非当前交易日或截点不可核验" : "没有同刻量额快照")] };
  const rows = reading.bars5m ?? [];
  const times = new Set(rows.map(b => b.time));
  const bars = rows.flatMap(b => {
    const end = Date.parse(b.date + "T" + b.time + ":00+08:00");
    if (b.date !== day || b.time > expectedTime || !(end <= Date.parse(reading.updatedAt))
      || !(b.open && b.high && b.low && b.volume && b.volume > 0) || rows.some(x => x !== b && x.time === b.time)) return [];
    return [{ ...b, time: iso(end - step + 28800_000).slice(11,16), at: iso(end-step), endAt: iso(end),
      minutes: 5, session: "regular", source: reading.source }];
  }).sort((a,b) => a.at.localeCompare(b.at)).slice(-2);
  const current = value.time === expectedTime && !value.delayed && times.size === rows.length;
  const reasons = [error, times.size !== rows.length && "同刻 K 线冲突", value.volumeReason, value.reason, !current && "同刻量额延迟",
    bars.length < 2 && "不足两根有量 K 线或同刻数据冲突", !value.vwap && "成交量额不完整"].filter((s): s is string => !!s);
  return { ...base, asOf: reading.updatedAt, bars, reasons, complete: current && bars.length === 2 && !!value.volume
      && bars[1].endAt === iso(Date.parse(day + "T" + expectedTime + ":00+08:00")),
    ...(current ? { volume: value.volume, amount: value.amount, vwap: value.vwap,
      volumeRatio: value.volumeRatio, sampleCount: value.volumeSampleCount, volumeMedian: value.volumeMedian } : {}) };
}
