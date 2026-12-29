import { parseCnStockCode } from "./cnMarketValidation.ts";
import { holdingsStorageKey, readPositionBook, type StockHolding } from "./holdings.ts";
import { turnoverClock, type HoldingTurnoverReading, type TurnoverFreshness } from "./holdingTurnover.ts";
import { fetchHoldingTurnover } from "./holdingTurnoverSource.ts";
import type { MonitorRow, PositionRow } from "./monitorStore.ts";
import { stockStorageKey } from "./security.ts";

type Clock = ReturnType<typeof turnoverClock>;
type Schedule = { target: string; retryAt: string | null };
type Stored = { schedule: Schedule; reading?: HoldingTurnoverReading; error?: string };
const keyOf = (code: string) => "turnover-" + code;
const target = (clock: Clock) => clock.tradeDate + "T" + clock.expectedTime;

export function validTurnoverCode(code: string | null): code is string {
  return !!code && /^[036]\d{5}$/.test(code) && !!parseCnStockCode(code);
}

function eligibleCodes(stocks: StockHolding[]) {
  return stocks.map(stockStorageKey).filter(validTurnoverCode);
}

function due(schedule: Schedule | undefined, clock: Clock, now: Date) {
  if (!clock.expectedTime) return false;
  if (schedule?.target !== target(clock)) return true;
  return schedule.retryAt !== null && !(Date.parse(schedule.retryAt) > now.getTime());
}

// planMonitor projects just the schedule for these rows, never the 20-day samples.
export function planTurnovers(stocks: StockHolding[], revision: number, saved: Map<string, MonitorRow>, now: Date) {
  const clock = turnoverClock(now);
  return eligibleCodes(stocks).filter(code => {
    const row = saved.get(keyOf(code));
    const schedule = row?.revision === revision && row.payload ? JSON.parse(row.payload) : undefined;
    return due(schedule, clock, now);
  });
}

export function turnoverStatus(reading: HoldingTurnoverReading | undefined, clock: Clock): TurnoverFreshness["status"] {
  if (!clock.tradeDate) return "unavailable";
  if (!clock.expectedTime) return "waiting";
  if (!reading || reading.turnoverFailed || reading.turnover.date !== clock.tradeDate) return "unavailable";
  const value = reading.turnover;
  if (value.time !== clock.expectedTime || value.delayed) return "delayed";
  if (value.ratio == null || value.volumeRatio == null || value.vwap == null || value.turnoverPct == null) return "partial";
  return "ready";
}

function currentReading(reading: HoldingTurnoverReading | undefined, clock: Clock, now: Date) {
  if (!reading || !(Date.parse(reading.updatedAt) <= now.getTime())) return;
  const value = reading.turnover;
  if (value.date !== clock.tradeDate || !value.time || value.time > clock.expectedTime) return;
  return { ...reading, turnover: { ...value, delayed: value.time < clock.expectedTime,
    lunchBreak: clock.latest >= "11:30" && clock.latest < "13:00" } };
}

async function load(db: D1Database, user: string, code?: string) {
  const [book, snapshots] = await db.batch([
    db.prepare("SELECT value,revision FROM account_data WHERE user_key=? AND key=?").bind(user, holdingsStorageKey),
    db.prepare(`SELECT key,revision,captured_at,payload FROM monitor_snapshots WHERE user_key=? AND ${code ? "key=?" : "key LIKE 'turnover-%'"}`)
      .bind(user, ...(code ? [keyOf(code)] : [])),
  ]);
  const account = book.results?.[0] as PositionRow | undefined;
  const positions = readPositionBook(account?.value ?? null).active;
  const codes = eligibleCodes(positions).filter(item => !code || item === code);
  const rows = new Map((snapshots.results as MonitorRow[]).map(row => [row.key, row]));
  const revision = account?.revision ?? 0;
  const holdings = codes.map(code => {
    const row = rows.get(keyOf(code));
    const stored: Stored | undefined = row?.revision === revision ? JSON.parse(row.payload) : undefined;
    return { code, row, stored };
  });
  return { revision, totalPositions: positions.length, holdings };
}

// The browser passes a single code. The AI reader gets all eligible holdings
// at the same account revision and cutoff without initiating provider calls.
export async function readMonitorTurnovers(db: D1Database, user: string, now: Date, onlyCode?: string) {
  const clock = turnoverClock(now);
  const { revision, totalPositions, holdings: records } = await load(db, user, onlyCode);
  const holdings = records.map(({ code, row, stored }) => {
    const sameDate = stored?.schedule?.target?.slice(0, 10) === clock.tradeDate;
    const reading = currentReading(stored?.reading, clock, now);
    const status = turnoverStatus(reading, clock);
    const attemptedAt = sameDate ? row?.captured_at : null;
    return { code, status, attemptedAt, reading, error: sameDate ? stored?.error : undefined };
  });
  return { asOf: now.toISOString(), market: "CN", timeZone: "Asia/Shanghai", currency: "CNY",
    scope: "沪深 A 股持仓，不含美股", holdingsRevision: revision, totalPositions,
    tradeDate: clock.tradeDate, expectedTime: clock.expectedTime, validUntil: clock.validUntil,
    eligible: holdings.length, covered: holdings.filter(item => item.status === "ready").length, holdings };
}

export async function captureTurnover(db: D1Database, user: string, code: string, signal: AbortSignal,
  fetchReading = fetchHoldingTurnover, now = new Date()) {
  if (!validTurnoverCode(code)) return;
  const clock = turnoverClock(now);
  if (!clock.expectedTime) return;
  const { revision, holdings: [record] } = await load(db, user, code);
  if (!record || !due(record.stored?.schedule, clock, now)) return;
  const previous = currentReading(record.stored?.reading, clock, now);
  const result = await fetchReading(code, now, signal).catch(() => undefined);
  signal.throwIfAborted();
  const candidate = currentReading(result, clock, now);
  const regressed = previous && (!candidate || candidate.turnover.time < previous.turnover.time
    || (candidate.turnover.time === previous.turnover.time && candidate.updatedAt < previous.updatedAt));
  const reading = regressed || result?.turnoverFailed ? previous : candidate;
  const error = result?.turnoverError || (!result ? "同刻量额拉取失败" : regressed ? "未取得更新截点"
    : !candidate ? result.turnover.reason || "无有效截点" : undefined);
  const ready = !error && turnoverStatus(reading, clock) === "ready";
  // Retry an unpublished bar promptly. Slow down on holidays and after the
  // provider's settling window. A new cutoff always overrides the backoff.
  const slow = clock.session?.localDate !== clock.tradeDate || clock.latest >= "15:20"
    || (clock.latest >= "11:40" && clock.latest < "13:00");
  const retryAt = ready ? null : new Date(now.getTime() + (slow ? 15 * 60_000 : 60_000)).toISOString();
  const payload: Stored = { reading, error, schedule: { target: target(clock), retryAt } };
  // A late response cannot replace another capture or follow an account edit.
  await db.prepare(`INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload)
    SELECT ?1,?2,?3,?4,?5 WHERE EXISTS
      (SELECT 1 FROM account_data WHERE user_key=?1 AND key=?6 AND revision=?3)
    ON CONFLICT(user_key,key) DO UPDATE SET revision=excluded.revision,captured_at=excluded.captured_at,payload=excluded.payload
    WHERE monitor_snapshots.captured_at=?7 AND monitor_snapshots.captured_at<excluded.captured_at`)
    .bind(user, keyOf(code), revision, now.toISOString(), JSON.stringify(payload), holdingsStorageKey, record.row?.captured_at ?? "").run();
}
