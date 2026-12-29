import type { RealtimeSnapshot } from "./realtimeMarket.ts";
import type { USMinuteResult } from "./usMinuteMarket.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { nextUSClose, usableUSMinute, usMinuteOffset, usMinuteSources } from "./usMinuteSession.ts";
import { usMinuteGaps } from "./minuteQuality.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

// A provider response can serve many quote polls on the same Worker. A cached
// response is not a new capture and must not renew the archive timestamp.
const persisted = new WeakSet<USMinuteResult>();

function occupied(row: USMinuteResult) {
  return new Set([...row.candles.map(bar => bar.time), ...row.noTradeMinutes]);
}

// Never promote historical observations to a fresh signal source, even when all slots are covered.
export function supplementArchived(current: USMinuteResult, saved: USMinuteResult) {
  if (current.date !== saved.date || saved.fetchedAt > current.fetchedAt) return current;
  const clock = exchangeClock("US", new Date(saved.fetchedAt));
  const bars = new Map(current.candles.map(bar => [bar.time, bar]));
  const existing = occupied(current);
  const known = saved.candles.filter(bar => usableUSMinute(saved.date, bar, clock));
  const conflicts = known.find(bar => bars.has(bar.time) && bars.get(bar.time)!.close.toFixed(4) !== bar.close.toFixed(4));
  if (conflicts) return { ...current, minuteBackupNote: "归档 " + conflicts.time + " 收价冲突，未补入" };
  if (current.source !== saved.source && existing.size && !known.some(bar => bars.has(bar.time))) return current;
  const added = known.filter(bar => !existing.has(bar.time));
  const zero = saved.noTradeMinutes.filter(time => !existing.has(time) && usMinuteOffset(saved.date, time)
    && saved.date + " " + time + ":00" <= clock.date + " " + clock.time);
  if (!added.length && !zero.length) return current;
  return { ...current, source: usMinuteSources.archive,
    candles: [...current.candles, ...added].sort((a, b) => a.time.localeCompare(b.time)),
    noTradeMinutes: [...current.noTradeMinutes, ...zero].sort(),
    minuteSupplement: undefined,
    minuteBackupNote: [current.minuteBackupNote, saved.source + " · " + saved.fetchedAt
      + " 归档补入有量 " + added.length + " 根、零成交 " + zero.length + " 分钟，仅供查看"].filter(Boolean).join(" · "),
  };
}

// Archiving adds display evidence only. Never hold a valid provider response
// hostage to D1, or start a new write after a timed-out read returns.
export async function tryArchiveUSMinutes(open: () => Promise<D1Database>, quote: RealtimeSnapshot,
  incoming: USMinuteResult | undefined, signal: AbortSignal) {
  const deadline = createRequestDeadline(signal, 1200);
  try {
    return await deadline.run(async () => archiveUSMinutes(await open(), quote, incoming, deadline.signal));
  } catch {
    signal.throwIfAborted();
    return incoming;
  } finally {
    deadline.dispose();
  }
}

export async function archiveUSMinutes(db: D1Database, quote: RealtimeSnapshot, incoming?: USMinuteResult, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { code, date } = quote;
  if (incoming?.code && incoming.code !== code) return;
  const close = nextUSClose(date);
  if (!close) return incoming;
  const current: USMinuteResult = incoming?.date === date ? incoming : {
    date, source: usMinuteSources.unavailable, candles: [], noTradeMinutes: [], fetchedAt: quote.fetchedAt,
  };
  const key = "US:" + code;
  const clock = exchangeClock("US", new Date(current.fetchedAt));
  const through = clock.date > date || clock.time >= close ? close : clock.time.slice(0, 5);
  const gaps = usMinuteGaps(date, through, occupied(current));
  let result = current;
  if (gaps.length) {
    const rows = await db.prepare("SELECT payload FROM market_minute_sessions WHERE stock_key = ? AND trade_date = ? AND captured_at <= ? ORDER BY captured_at DESC")
      .bind(key, date, current.fetchedAt).all<{ payload: string }>();
    signal?.throwIfAborted();
    for (const row of rows.results ?? []) {
      const saved = JSON.parse(row.payload) as USMinuteResult;
      if (!saved.code || saved.code === code) result = supplementArchived(result, saved);
    }
  }
  if (occupied(current).size && !persisted.has(current)) {
    // Persist provider evidence and the best available display union separately.
    const write = (row: USMinuteResult) => db.prepare(`INSERT INTO market_minute_sessions
      (stock_key, trade_date, source, captured_at, payload) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(stock_key, trade_date, source) DO UPDATE SET captured_at=excluded.captured_at, payload=excluded.payload
      WHERE excluded.captured_at > captured_at AND
        json_array_length(excluded.payload,'$.candles') >= json_array_length(payload,'$.candles')
        AND json_array_length(excluded.payload,'$.candles') + json_array_length(excluded.payload,'$.noTradeMinutes')
          >= json_array_length(payload,'$.candles') + json_array_length(payload,'$.noTradeMinutes')`)
      .bind(key, date, row.source, row.fetchedAt, JSON.stringify(row));
    await db.batch(result.source === usMinuteSources.archive ? [write(current), write(result)] : [write(current)]);
    persisted.add(current);
  }
  return occupied(result).size ? result : incoming;
}
