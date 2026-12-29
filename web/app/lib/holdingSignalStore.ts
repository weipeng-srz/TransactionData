import { auditSignalObservation, describeSignalCoverage, signalTradeDates, type StoredSignalCoverage } from "./holdingSignalCoverage.ts";
import type {
  HoldingSignalHighlights, MinuteReplayPage, SignalObservation, SignalTimelineFilters, SignalTimelineOverview,
  SignalTimelinePage, SignalTimelineStatus, TimelineRecord, TimelineSignal,
} from "./holdingSignalTimeline.ts";
import { isReplaySession, type ObservedBook } from "./minuteReplay.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { signalEventId, signalRules, signalStateLabels, visibleCnMinute } from "./signalEvidence.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { nextUSClose, usMinuteOffset, usMinuteSource } from "./usMinuteSession.ts";
import { cnStockCodePattern, usStockSymbolPattern } from "./security.ts";

const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object");
}

function parseBook(input: unknown, key: string, observedAt: string, receivedAt: string) {
  if (!isObject(input) || key.startsWith("US:") || input.stockKey !== key || input.status !== "trading"
    || typeof input.date !== "string" || !datePattern.test(input.date)
    || typeof input.time !== "string" || !/^\d\d:\d\d:\d\d$/.test(input.time)
    || typeof input.source !== "string" || !input.source.trim() || input.source.length > 120
    || typeof input.at !== "number" || input.at !== Date.parse(input.date + "T" + input.time + "+08:00")
    || typeof input.receivedAt !== "number" || !Number.isSafeInteger(input.receivedAt)
    || input.receivedAt > Math.min(Date.parse(observedAt), Date.parse(receivedAt))
    || typeof input.bid !== "number" || typeof input.ask !== "number" || !(input.bid > 0 && input.bid < input.ask)
    || !Number.isFinite(input.ask) || typeof input.bidSize !== "number" || typeof input.askSize !== "number"
    || ![input.bidSize, input.askSize].every(size => Number.isSafeInteger(size) && size > 0)) return;
  const book: ObservedBook = { stockKey: key, date: input.date, time: input.time, source: input.source, at: input.at,
    receivedAt: input.receivedAt, status: input.status, bid: input.bid, ask: input.ask, bidSize: input.bidSize, askSize: input.askSize };
  return isReplaySession(book) ? book : undefined;
}

export function parseSignalObservations(value: unknown, now: string): SignalObservation[] | null {
  if (!Array.isArray(value) || value.length > 24) return null;
  const seen = new Set<string>();
  const output: SignalObservation[] = [];
  for (const series of value) {
    if (!isObject(series)) return null;
    const { stockKey, period, source, observedAt, bars, audit, availableAt, retried } = series;
    if (availableAt != null && (typeof availableAt !== "string" || !isoTime.test(availableAt)
      || !Number.isFinite(Date.parse(availableAt)))) return null;
    const evaluatedAt = series.evaluatedAt;
    if (evaluatedAt != null && (typeof evaluatedAt !== "string" || !isoTime.test(evaluatedAt)
      || !Number.isFinite(Date.parse(evaluatedAt)))) return null;
    if (retried != null && typeof retried !== "boolean") return null;
    if (typeof stockKey !== "string" || !(cnStockCodePattern.test(stockKey)
      || (stockKey.startsWith("US:") && usStockSymbolPattern.test(stockKey.slice(3)))) || (period !== "1m" && period !== "1d")
      || typeof source !== "string" || !source.length || source.length > 120
      || (stockKey.startsWith("US:") && period === "1m" && !usMinuteSource(source))
      || typeof observedAt !== "string" || !isoTime.test(observedAt) || !Number.isFinite(Date.parse(observedAt))
      || Date.parse(observedAt) > Date.parse(now) + 5 * 60_000 || !Array.isArray(bars) || !bars.length
      || bars.length > (period === "1m" ? stockKey.startsWith("US:") ? 390 : 242 : 5) || (audit !== undefined && audit !== true)) return null;
    if (series.ruleVersion != null && series.ruleVersion !== signalRules[period]) return null;
    if (series.recovered != null && typeof series.recovered !== "boolean") return null;
    const seriesKey = `${stockKey}:${period}`;
    if (seen.has(seriesKey)) return null;
    seen.add(seriesKey);
    const normalized: SignalObservation["bars"] = [];
    const barKeys = new Set<string>();
    const market = stockKey.startsWith("US:") ? "US" : "CN";
    const cutoff = Math.min(Date.parse(observedAt), Date.parse(now));
    const clock = exchangeClock(market, new Date(cutoff));
    for (const bar of bars) {
      if (!isObject(bar)) return null;
      const { date, time, provisional, signal } = bar;
      if (typeof date !== "string" || !datePattern.test(date) || date > clock.date || typeof time !== "string"
        || (period === "1m" ? time.length !== 5 || (stockKey.startsWith("US:")
          ? usMinuteOffset(date, time) == null || (date === clock.date && time + ":00" > clock.time)
          : !visibleCnMinute(date, time, clock, provisional === true, series.ruleVersion == null)) : time !== "")
        || typeof provisional !== "boolean") return null;
      if (period === "1d" && !provisional && date === clock.date) {
        const close = equitySessionClose(market, date);
        if (!close || clock.time < close) return null;
      }
      const key = `${date}:${time}`;
      if (barKeys.has(key)) return null;
      barKeys.add(key);
      if (signal === null) {
        normalized.push({ date, time, provisional, signal });
        continue;
      }
      if (!isObject(signal)) return null;
      const { side, score, state, price = null, reasons, atClose } = signal;
      if ((side !== "B" && side !== "S" && side !== "b") || (state !== "forming" && state !== "confirmed" && state !== "watch")
        || typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > 100
        || (price != null && (typeof price !== "number" || !Number.isFinite(price) || price <= 0))
        || !Array.isArray(reasons) || reasons.length > 36 || reasons.some((reason) => typeof reason !== "string" || reason.length > 240)
        || typeof atClose !== "boolean" || (atClose && state !== "confirmed") || (provisional && state !== "forming")) return null;
      const invalidatedTime = signal.invalidatedTime;
      if (invalidatedTime !== undefined && (typeof invalidatedTime !== "string" || period !== "1m" || state !== "confirmed"
        || !/^\d\d:[0-5][05]$/.test(invalidatedTime) || invalidatedTime <= time || !visibleCnMinute(date, invalidatedTime, clock, false)
        || stockKey.startsWith("US:"))) return null;
      normalized.push({ date, time, provisional, signal: { side, score, state, price: price ?? null, reasons, atClose,
        ...(invalidatedTime ? { invalidatedTime } : {}) } });
    }
    const evaluated = new Set(normalized.filter(bar => !bar.provisional).map(bar => bar.date + bar.time));
    if (normalized.some(bar => bar.signal?.invalidatedTime && !evaluated.has(bar.date + bar.signal.invalidatedTime))) return null;
    // A skewed client clock cannot support a delay measurement. Keep the observation itself.
    const book = period === "1m" ? parseBook(series.book, stockKey, observedAt, now) : undefined;
    output.push({ stockKey, period, source, observedAt, bars: normalized, audit,
      ...(book && normalized.some(bar => bar.date === book.date) ? { book } : {}),
      ruleVersion: series.ruleVersion as string | undefined, recovered: series.recovered === true,
      evaluatedAt: period === "1m" && evaluatedAt && availableAt && observedAt <= evaluatedAt
        && evaluatedAt <= availableAt && availableAt <= now ? evaluatedAt : null,
      availableAt: availableAt && availableAt >= observedAt && availableAt <= now ? availableAt : null,
      receivedAt: now, retried: retried === true });
  }
  return output;
}

export async function startSignalTimeline(db: D1Database, user: string, now: string) {
  await db.prepare("INSERT INTO holding_signal_timelines (user_key, started_at) VALUES (?, ?) ON CONFLICT DO NOTHING").bind(user, now).run();
}

const accountQuery = "SELECT started_at, read_through, revision FROM holding_signal_timelines WHERE user_key = ?";

const applyObservations = `
WITH observations AS (
  SELECT series.value AS series, prior.observed_at AS prior_observed_at
  FROM json_each(?2) series
  LEFT JOIN holding_signal_series prior
    ON prior.user_key = ?1 AND prior.stock_key = series.value->>'stockKey' AND prior.period = series.value->>'period'
), next_rows AS (
  SELECT
    series->>'stockKey' AS stock_key, series->>'period' AS period, bar.value->>'date' AS trade_date,
    bar.value->>'time' AS bar_time, bar.value->>'timelineKey' AS timeline_key, series->>'observedAt' AS observed_at,
    series->>'ruleVersion' AS rule_version, bar.value->>'barEndAt' AS bar_end,
    CASE WHEN series->>'recovered' = 1 AND rec.timeline_key IS NOT NULL AND rec.payload->>'state' = 'confirmed'
      AND bar.value->>'$.signal.state' = 'confirmed' THEN 1 ELSE 0 END AS recovered,
    series->>'evaluatedAt' AS evaluated_at, series->>'availableAt' AS available_at, series->>'receivedAt' AS received_at, series->'retried' AS retried,
    CASE WHEN rec.timeline_key IS NULL AND bar.value->>'recoverable' = 1 AND series->>'period' = '1m' THEN
      CASE WHEN bar.value->>'beforeStart' = 1 THEN 'initial'
        WHEN coverage.evaluated IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM json_each(coverage.evaluated) WHERE key = bar.value->>'clockTime')
          AND EXISTS (SELECT 1 FROM json_each(coverage.evaluated) WHERE key > bar.value->>'clockTime')
          THEN 'gap' END
    END AS backfill,
    CASE WHEN rec.payload->>'atClose' = 1 AND bar.value->>'retainVerifiedHistory' = 1 THEN rec.payload
      WHEN rec.payload->>'invalidatedTime' IS NOT NULL AND rec.payload->>'side' = bar.value->>'$.signal.side'
        THEN rec.payload
      WHEN rec.payload->>'state' = 'withdrawn' AND series->>'recovered' = 1
        AND rec.payload->>'side' = bar.value->>'$.signal.side' THEN rec.payload
      WHEN bar.value->>'signal' IS NOT NULL THEN json(bar.value->'signal')
      ELSE json_set(rec.payload, '$.state', 'withdrawn', '$.atClose', json('false'),
        '$.label', (rec.payload->>'side') || (rec.payload->>'score') || ' 已撤销')
    END AS payload,
    rec.payload AS previous_payload,
    rec.changes AS previous_changes,
    rec.first_confirmed_at AS first_confirmed_at
  FROM observations, json_each(observations.series, '$.bars') bar
  LEFT JOIN holding_signal_records rec ON rec.user_key = ?1 AND rec.timeline_key = bar.value->>'timelineKey'
  LEFT JOIN holding_signal_daily_coverage coverage ON coverage.user_key = ?1 AND coverage.stock_key = series->>'stockKey'
    AND coverage.period = series->>'period' AND coverage.trade_date = bar.value->>'date'
  WHERE (rec.timeline_key IS NOT NULL OR (bar.value->>'newEligible' = 1 AND bar.value->>'signal' IS NOT NULL))
    AND (rec.payload->>'state' IS NOT 'confirmed' OR bar.value->>'provisional' = 0)
    AND (prior_observed_at IS NULL OR prior_observed_at < series->>'observedAt'
      OR (rec.timeline_key IS NULL AND bar.value->>'recoverable' = 1 AND NOT EXISTS (
        SELECT 1 FROM json_each(coverage.evaluated) WHERE key = bar.value->>'clockTime' AND value = 1
      )))
)
INSERT INTO holding_signal_records
  (user_key, stock_key, period, trade_date, bar_time, timeline_key, payload, changes, updated_at, revision, first_confirmed_at, last_reviewed_at)
SELECT ?1, stock_key, period, trade_date, bar_time, timeline_key, payload,
  json_insert(coalesce(previous_changes, '[]'), '$[#]', json_object(
    'revision', (SELECT revision FROM holding_signal_timelines WHERE user_key = ?1),
    'captureVersion', CASE WHEN period = '1m' THEN 'forward-v1' END,
    'at', observed_at, 'from', coalesce(previous_payload->>'label', ''), 'to', payload->>'label',
    'ruleVersion', rule_version, 'barEndAt', bar_end, 'recovered', json(CASE WHEN recovered THEN 'true' ELSE 'false' END),
    'invalidatedTime', payload->>'invalidatedTime',
    'evaluatedAt', evaluated_at, 'availableAt', available_at, 'receivedAt', received_at, 'retried', json(retried), 'backfill', backfill,
    'source', payload->>'source', 'price', payload->>'price', 'reasons', json(payload->'reasons'), 'atClose', json(payload->'atClose'))),
  observed_at, (SELECT revision FROM holding_signal_timelines WHERE user_key = ?1),
  coalesce(first_confirmed_at, CASE WHEN payload->>'state' = 'confirmed' AND payload->>'side' IN ('B', 'S') AND (
    previous_payload IS NULL OR (
      previous_payload->>'state' <> 'confirmed' AND previous_changes->0->>'from' = ''
      AND NOT EXISTS (SELECT 1 FROM json_each(previous_changes) WHERE
        value->>'to' LIKE '% 已确认' OR value->>'from' LIKE '% 已确认')
    )
  ) THEN observed_at END),
  observed_at
FROM next_rows
WHERE true
ON CONFLICT (user_key, stock_key, period, trade_date, bar_time) DO UPDATE SET
  payload = excluded.payload,
  changes = CASE WHEN excluded.payload <> holding_signal_records.payload
    THEN excluded.changes ELSE holding_signal_records.changes END,
  updated_at = CASE WHEN excluded.payload <> holding_signal_records.payload THEN excluded.updated_at ELSE holding_signal_records.updated_at END,
  revision = CASE WHEN excluded.payload <> holding_signal_records.payload THEN excluded.revision ELSE holding_signal_records.revision END,
  first_confirmed_at = coalesce(holding_signal_records.first_confirmed_at, excluded.first_confirmed_at),
  last_reviewed_at = excluded.last_reviewed_at
WHERE excluded.last_reviewed_at > coalesce(holding_signal_records.last_reviewed_at, holding_signal_records.updated_at)
`;

function materializeObservations(startedAt: string, observations: SignalObservation[]) {
  return observations.map((observation) => {
    const { stockKey, period, observedAt, source } = observation;
    const market = stockKey.startsWith("US:") ? "US" : "CN";
    const start = exchangeClock(market, new Date(startedAt));
    const observed = exchangeClock(market, new Date(observedAt));
    const coverage = auditSignalObservation(observation);
    const { availableAt, receivedAt, retried } = observation;
    const offset = Date.parse(observed.date + "T" + observed.time + "Z") - Math.floor(Date.parse(observedAt) / 1000) * 1000;
    return { stockKey, period, observedAt, evaluatedAt: observation.evaluatedAt, availableAt, receivedAt, retried, coverage,
      ruleVersion: observation.ruleVersion, recovered: observation.recovered, bars: observation.bars.flatMap((bar) => {
      const closeTime = equitySessionClose(market, bar.date);
      if (!closeTime) return [];
      const time = bar.time || closeTime.slice(0, 5);
      const afterStart = `${bar.date} ${time}:00` >= `${start.date} ${start.time}`;
      const recoverable = coverage?.date === bar.date && !!coverage.evaluated[time] && time <= coverage.verifiedThrough;
      const newEligible = bar.date === observed.date && (recoverable || (observedAt >= startedAt && afterStart));
      const retainVerifiedHistory = period === "1d" && bar.date < observed.date && !bar.signal?.atClose;
      const timelineKey = signalEventId(stockKey, period, bar.date, time);
      // Keep invalidation last, matching SQLite json_set when a later
      // observation cannot re-evaluate a previously recorded failure.
      const signal = bar.signal ? {
        side: bar.signal.side, score: bar.signal.score, state: bar.signal.state,
        price: bar.signal.price, reasons: bar.signal.reasons,
        atClose: bar.signal.atClose && (period === "1d" || time === closeTime.slice(0, 5)),
        source,
        label: `${bar.signal.side}${bar.signal.score} ${signalStateLabels[bar.signal.state]}`,
        invalidatedTime: bar.signal.invalidatedTime,
      } : null;
      const barEndAt = period === "1m" && bar.date === observed.date
        ? new Date(Date.parse(bar.date + "T" + time + ":00Z") - offset).toISOString() : undefined;
      return [{ ...bar, timelineKey, barEndAt, newEligible, recoverable, beforeStart: !afterStart, clockTime: time, retainVerifiedHistory, signal }];
    }) };
  });
}

export async function saveSignalObservations(db: D1Database, user: string, observations: SignalObservation[],
  receipt?: D1PreparedStatement) {
  const account = await db.prepare(accountQuery).bind(user).first<{ started_at: string }>();
  if (!account) throw new Error("Signal timeline has not been initialized");
  const updates = materializeObservations(account.started_at, observations);
  const books = observations.flatMap(row => row.book ? [row.book] : []);
  await db.batch([
    // A duplicate receipt aborts the whole batch, including the revision bump.
    ...(receipt ? [receipt] : []),
    db.prepare("UPDATE holding_signal_timelines SET revision = revision + 1 WHERE user_key = ?").bind(user),
    db.prepare(applyObservations).bind(user, JSON.stringify(updates)),
    ...(books.length ? [db.prepare(`INSERT OR IGNORE INTO holding_signal_books
      (user_key,stock_key,trade_date,slot,revision,payload)
      SELECT ?1, value->>'stockKey', value->>'date', cast((value->>'at') / 30000 AS INTEGER),
        (SELECT revision FROM holding_signal_timelines WHERE user_key = ?1), value
      FROM json_each(?2)`).bind(user, JSON.stringify(books))] : []),
    db.prepare(`INSERT INTO holding_signal_daily_coverage
      (user_key, stock_key, period, trade_date, observed_at, evaluated, verified_through)
      SELECT ?1, value->>'stockKey', value->>'period', value->>'$.coverage.date', value->>'observedAt',
        value->'$.coverage.evaluated', value->>'$.coverage.verifiedThrough'
      FROM json_each(?2) WHERE value->>'$.coverage.date' IS NOT NULL
      ON CONFLICT (user_key, stock_key, period, trade_date) DO UPDATE SET
        observed_at = max(holding_signal_daily_coverage.observed_at, excluded.observed_at),
        evaluated = (
          SELECT json_group_object(key, strength) FROM (
            SELECT key, max(value) AS strength FROM (
              SELECT key, value FROM json_each(holding_signal_daily_coverage.evaluated)
              UNION ALL SELECT key, value FROM json_each(excluded.evaluated)
            ) GROUP BY key
          )
        ),
        verified_through = max(holding_signal_daily_coverage.verified_through, excluded.verified_through)
      WHERE excluded.observed_at > holding_signal_daily_coverage.observed_at
        OR excluded.verified_through > holding_signal_daily_coverage.verified_through
        OR EXISTS (SELECT 1 FROM json_each(excluded.evaluated) incoming
          LEFT JOIN json_each(holding_signal_daily_coverage.evaluated) previous USING (key)
          WHERE previous.key IS NULL OR incoming.value > previous.value)`).bind(user, JSON.stringify(updates)),
    db.prepare(`INSERT INTO holding_signal_series (user_key, stock_key, period, observed_at)
      SELECT ?1, value->>'stockKey', value->>'period', value->>'observedAt'
      FROM json_each(?2) WHERE true
      ON CONFLICT (user_key, stock_key, period) DO UPDATE SET observed_at = excluded.observed_at
      WHERE excluded.observed_at > holding_signal_series.observed_at`).bind(user, JSON.stringify(updates)),
  ]);
}

export async function markSignalTimelineRead(db: D1Database, user: string, through: number) {
  // The request may only mark the exact revision shown before the user clicked.
  await db.prepare(`UPDATE holding_signal_timelines SET read_through = max(read_through, min(?, revision))
    WHERE user_key = ?`).bind(through, user).run();
}

const pageSize = 150;

export type MinuteReplayFilters = {
  date?: string | null;
  stock?: string | null;
  ruleVersion?: string | null;
};

// The account revision and append-only changes are written in the same D1 batch.
// Older, unstamped changes precede every snapshot issued by this endpoint.
export async function readMinuteReplayPage(
  db: D1Database, user: string, before: string, version: string,
  filters: MinuteReplayFilters = {}, offset = 0,
): Promise<MinuteReplayPage | null> {
  const account = await db.prepare(accountQuery).bind(user).first<{ started_at: string; revision: number }>();
  const prefix = "m1." + (account ? Date.parse(account.started_at) : 0) + ".";
  const latest = account?.revision ?? 0;
  const revision = version ? Number(version.slice(prefix.length)) : latest;
  if (version && (version !== prefix + revision || !Number.isSafeInteger(revision) || revision < 0 || revision > latest)) return null;
  const args: (string | number)[] = [user, revision];
  let eligible = `user_key = ?1 AND period = '1m' AND
    (revision <= ?2 OR coalesce(changes->>'$[0].revision', 0) <= ?2
      OR changes->>'$[0].from' <> '')`;
  if (filters.date) eligible += ` AND trade_date = ?${args.push(filters.date)}`;
  if (filters.stock) eligible += ` AND stock_key = ?${args.push(filters.stock)}`;
  if (filters.ruleVersion) {
    // Match monitorVersions: only the first observation identifies the rule.
    // A later, versioned review must never promote an unversioned signal.
    const rule = `CASE WHEN changes->>'$[0].from' = ''
      AND typeof(changes->>'$[0].ruleVersion') = 'text'
      AND length(trim(changes->>'$[0].ruleVersion')) BETWEEN 1 AND 128
      AND lower(trim(changes->>'$[0].ruleVersion')) NOT IN ('unknown','未知')
      THEN trim(changes->>'$[0].ruleVersion') END`;
    eligible += filters.ruleVersion === "unknown" ? ` AND (${rule}) IS NULL`
      : ` AND (${rule}) = ?${args.push(filters.ruleVersion)}`;
  }
  // Skip a previously consumed prefix only at a window boundary. Subsequent
  // pages use the private timeline key, which never leaves the reader.
  const [count, page] = await db.batch([
    db.prepare(`SELECT count(*) AS total FROM holding_signal_records WHERE ${eligible}`).bind(...args),
    db.prepare(`SELECT stock_key, trade_date, bar_time, timeline_key, first_confirmed_at, changes,
        payload->>'state' AS state,
        CASE WHEN revision <= ?2 AND changes->>'$[#-1].revision' IS NOT NULL THEN json_object(
          'revision', revision, 'state', payload->>'state', 'side', payload->>'side',
          'score', payload->>'score', 'price', payload->>'price',
          'invalidatedTime', payload->>'invalidatedTime', 'observedAt', updated_at) END AS stored
        FROM holding_signal_records WHERE ${eligible}
        AND timeline_key < ?${args.length + 1} ORDER BY timeline_key DESC
        LIMIT ?${args.length + 2} OFFSET ?${args.length + 3}`).bind(...args, before || "~", pageSize + 1, offset),
  ]);
  const rows = page.results as (Pick<StoredSignal, "stock_key" | "trade_date" | "bar_time" | "timeline_key" | "first_confirmed_at" | "changes">
    & { state: TimelineSignal["state"]; stored: string | null })[];
  const records: MinuteReplayPage["records"] = rows.slice(0, pageSize).map(row => {
    const all = JSON.parse(row.changes) as TimelineSignal["changes"];
    const changes = all.filter(change => (change.revision ?? 0) <= revision);
    // An older record with an empty audit trail acquires a non-empty
    // "from" on its first later change. Never leak the new state backwards.
    const last = changes.at(-1)?.to ?? all[0]?.from;
    const state = last ? last.endsWith(" 已确认") ? "confirmed" : last.endsWith(" 已撤销") ? "withdrawn"
      : last.endsWith(" 观察") ? "watch" : "forming" : row.state;
    const first = changes.some(change => change.at === row.first_confirmed_at && /^[BS]\d+ 已确认$/.test(change.to))
      ? row.first_confirmed_at : null;
    // Never synthesize this independent cross-check from the replay itself.
    return { stockKey: row.stock_key, timelineKey: row.timeline_key,
      ...(row.stored && all.length === changes.length ? { stored: JSON.parse(row.stored) } : {}), record: {
      period: "1m", date: row.trade_date, time: row.bar_time, state, changes,
      firstConfirmedAt: first, confirmedAt: first, confirmationSource: first ? "recorded" : "unknown",
    } };
  });
  if (!count.results?.length) throw new Error("回放记录计数不可用");
  // Restrict reads to the page's distinct securities and 16-minute post-confirmation windows.
  const windows = records.flatMap(({ stockKey, record }) => {
    const confirmation = record.changes.find(c => c.at === record.firstConfirmedAt);
    if (stockKey.startsWith("US:") || !confirmation?.receivedAt || !confirmation.ruleVersion || record.changes[0].backfill) return [];
    return [{ key: stockKey, date: record.date, slot: Math.floor(Date.parse(confirmation.receivedAt) / 30_000) }];
  });
  // Each source keeps its original revision. Two signed index ranges avoid
  // scanning every slot on the day and leave existing browser samples intact.
  const books = windows.length ? ((await db.prepare(`WITH windows AS (
    SELECT DISTINCT value->>'key' AS stock_key, value->>'date' AS trade_date, value->>'slot' AS slot FROM json_each(?2)
  ), ranges AS (
    SELECT stock_key,trade_date,slot AS lo,slot + 34 AS hi FROM windows
    UNION ALL SELECT stock_key,trade_date,-slot - 34,-slot FROM windows
  )
  SELECT DISTINCT b.payload FROM ranges w JOIN holding_signal_books b
    ON b.user_key = ?1 AND b.stock_key = w.stock_key AND b.trade_date = w.trade_date
      AND b.slot BETWEEN w.lo AND w.hi AND b.revision <= ?3`)
    .bind(user, JSON.stringify(windows), revision).all<{ payload: string }>()).results ?? []).map(row => JSON.parse(row.payload) as ObservedBook) : [];
  return { ...(books.length ? { books } : {}), version: prefix + revision, total: (count.results[0] as { total: number }).total,
    records, next: rows.length > pageSize ? records.at(-1)!.timelineKey : null };
}

type StoredSignal = {
  notified_at?: string | null;
  stock_key: string;
  period: TimelineSignal["period"];
  trade_date: string;
  bar_time: string;
  timeline_key: string;
  payload: string;
  changes: string;
  updated_at: string;
  first_confirmed_at: string | null;
  last_reviewed_at: string | null;
  revision: number;
  prior_side: string | null;
  prior_key: string | null;
  total?: number;
  matching_unread?: number;
  highlight?: keyof HoldingSignalHighlights;
};

// One category per unread record, across all pages. As in signalArrival, a
// later score revision must not turn a timely first confirmation into a late one.
const statusQuery = `WITH totals AS (
  SELECT count(*) AS account_total, coalesce(max(r.revision), 0) AS record_version,
    max(r.last_reviewed_at) AS reviewed_at, count(*) FILTER (WHERE r.revision > t.read_through) AS unread,
    count(*) FILTER (WHERE r.trade_date = CASE WHEN r.stock_key LIKE 'US:%' THEN ?3 ELSE ?2 END) AS today_total,
    count(*) FILTER (WHERE r.revision > t.read_through
      AND r.trade_date = CASE WHEN r.stock_key LIKE 'US:%' THEN ?3 ELSE ?2 END) AS today_unread
  FROM holding_signal_records r JOIN holding_signal_timelines t USING (user_key) WHERE r.user_key = ?1
), changeset AS (
  SELECT payload, first_confirmed_at, changes->0 AS initial, changes->'$[#-1]' AS latest, updated_at,
    CASE WHEN first_confirmed_at IS NULL OR first_confirmed_at = changes->>'$[0].at' THEN changes->0
      ELSE (SELECT value FROM json_each(changes) WHERE value->>'at' = first_confirmed_at
        AND value->>'to' LIKE '% 已确认' LIMIT 1) END AS arrival
  FROM holding_signal_records WHERE user_key = ?1 AND revision > (
    SELECT read_through FROM holding_signal_timelines WHERE user_key = ?1)
), kinds AS (
  SELECT CASE
    WHEN payload->>'state' = 'withdrawn' THEN 'withdrawn'
    WHEN payload->>'invalidatedTime' IS NOT NULL THEN 'invalid'
    WHEN latest->>'recovered' = 1 OR latest->>'from' LIKE '% 已撤销' THEN 'recovery'
    WHEN initial->>'backfill' IS NOT NULL OR round((julianday(coalesce(arrival->>'receivedAt', arrival->>'at'))
      - julianday(initial->>'barEndAt')) * 86400000) > 120000 THEN 'history'
    WHEN payload->>'state' = 'confirmed' AND first_confirmed_at = updated_at
      AND latest->>'receivedAt' >= latest->>'barEndAt' AND latest->>'availableAt' IS NOT NULL
      AND initial->>'from' = '' AND initial->>'ruleVersion' = latest->>'ruleVersion' THEN 'fresh'
    ELSE 'other' END AS kind FROM changeset
)
SELECT started_at, read_through, revision, totals.*,
  (SELECT count(*) FROM signal_notices WHERE user_key = ?1) AS notice_count,
  (SELECT json_group_object(kind, n) FROM (SELECT kind, count(*) AS n FROM kinds GROUP BY kind)) AS counts
  FROM holding_signal_timelines t CROSS JOIN totals WHERE user_key = ?1`;
type StoredTimelineStatus = {
  notice_count: number;
  counts: string; started_at: string; read_through: number; revision: number; record_version: number;
  account_total: number; today_total: number; today_unread: number; unread: number; reviewed_at: string | null;
};

function timelineStatus(row: unknown, tradeDates: SignalTimelineStatus["tradeDates"]): SignalTimelineStatus {
  const account = row as StoredTimelineStatus | undefined;
  const readThrough = account?.read_through ?? 0;
  return {
    startedAt: account?.started_at ?? "", readThrough, revision: account?.revision ?? 0,
    version: `${account?.record_version ?? 0}:${readThrough}:${tradeDates.CN}:${tradeDates.US}:${account?.notice_count ?? 0}`,
    reviewedAt: account?.reviewed_at ?? null,
    accountTotal: account?.account_total ?? 0, todayTotal: account?.today_total ?? 0, todayUnread: account?.today_unread ?? 0,
    unread: account?.unread ?? 0, tradeDates,
    unreadByKind: { fresh: 0, recovery: 0, history: 0, invalid: 0, withdrawn: 0, other: 0, ...JSON.parse(account?.counts || "{}") },
  };
}

function deserializeSignal(row: StoredSignal): TimelineRecord {
  const { source, atClose, side, score, state, price, reasons } = JSON.parse(row.payload) as
    Pick<TimelineSignal, "side" | "score" | "state" | "price" | "reasons"> & { source: string; atClose: boolean };
  const changes = JSON.parse(row.changes) as TimelineSignal["changes"];
  const confirmation = /^[BS]\d+ 已确认$/;
  const firstChange = row.first_confirmed_at ? undefined : changes.find((change) => confirmation.test(change.from) || confirmation.test(change.to));
  const firstConfirmedAt = row.first_confirmed_at ?? (firstChange && confirmation.test(firstChange.to) && !confirmation.test(firstChange.from)
    && isoTime.test(firstChange.at) && Number.isFinite(Date.parse(firstChange.at)) ? firstChange.at : null);
  const reversal = side === "S" && row.prior_side === "B" ? "B→S" : side === "B" && row.prior_side === "S" ? "S→B" : "";
  return {
    stockKey: row.stock_key, timelineKey: row.timeline_key, revision: row.revision, source,
    ...(row.notified_at ? { notifiedAt: row.notified_at } : {}),
    atClose: atClose && state === "confirmed" && (row.period === "1d"
      || row.bar_time === (row.stock_key.startsWith("US:") ? nextUSClose(row.trade_date) : "15:00")),
    reversal, sameDirection: side === row.prior_side, previousKey: row.prior_key,
    record: {
      key: `${row.period}:${row.trade_date}:${row.bar_time}`, period: row.period, date: row.trade_date,
      time: row.bar_time, side, score, state, price: price ?? null, reasons, observedAt: row.updated_at, changes,
      eventId: row.timeline_key, ruleVersion: changes[0]?.from === "" ? changes[0].ruleVersion ?? undefined : undefined,
      confirmationSource: row.first_confirmed_at ? "recorded" : firstConfirmedAt ? "derived" : "unknown",
      invalidatedTime: changes.at(-1)?.invalidatedTime ?? undefined,
      recoveredAt: changes.findLast(change => change.recovered)?.at,
      quality: changes.at(-1)?.recovered ? "recovered" : changes.at(-1)?.ruleVersion ? "continuous" : undefined,
      confirmedAt: firstConfirmedAt, firstConfirmedAt, lastReviewedAt: row.last_reviewed_at,
      evidenceScope: "account", firstSeenAt: changes[0]?.from === "" ? changes[0].at : null,
      firstAvailableAt: changes[0]?.from === "" ? changes[0].availableAt ?? null : null,
      firstReceivedAt: changes[0]?.from === "" ? changes[0].receivedAt ?? null : null,
      withdrawnAt: changes.findLast(change => change.to.endsWith(" 已撤销"))?.at ?? null,
    },
  };
}

const marketScope = `(?2 = 'all' OR r.trade_date = CASE WHEN r.stock_key LIKE 'US:%' THEN ?4 ELSE ?3 END)
  AND (?5 = '' OR (r.stock_key LIKE 'US:%') = (?5 = 'US'))
  AND (?6 = '' OR r.stock_key = ?6) AND (?7 = '' OR r.period = ?7)`;
const storedDirection = "payload->>'side'";
const confirmedTimeline = `SELECT timeline_key, lag(${storedDirection}) OVER series AS prior_side,
  lag(timeline_key) OVER series AS prior_key FROM eligible
  WHERE payload->>'state' = 'confirmed' AND ${storedDirection} IN ('B', 'S')
  WINDOW series AS (PARTITION BY stock_key, period, trade_date ORDER BY bar_time)`;

export async function readSignalTimeline(
  db: D1Database, user: string, filters: SignalTimelineFilters, before: string, now: Date,
): Promise<SignalTimelinePage> {
  const tradeDates = signalTradeDates(now);
  const scope = [user, filters.scope, tradeDates.CN, tradeDates.US, filters.market, filters.stockKey, filters.period];
  const [account, page, cover, securities] = await db.batch([
    db.prepare(statusQuery).bind(user, tradeDates.CN, tradeDates.US),
    db.prepare(`WITH eligible AS (
      SELECT r.* FROM holding_signal_records r WHERE r.user_key = ?1 AND ${marketScope}
    ), confirmed AS (${confirmedTimeline}), matching AS (
      SELECT r.*, c.prior_side, c.prior_key, count(*) OVER () AS total,
        count(*) FILTER (WHERE r.revision > (SELECT read_through FROM holding_signal_timelines WHERE user_key = ?1))
          OVER () AS matching_unread
      FROM eligible r LEFT JOIN confirmed c USING (timeline_key)
      WHERE (?8 = '' OR r.payload->>'side' = ?8) AND (?9 = '' OR r.payload->>'state' = ?9)
        AND (?10 <> 'unread' OR r.revision > (SELECT read_through FROM holding_signal_timelines WHERE user_key = ?1))
        AND (?10 <> 'important' OR (c.prior_side <> r.payload->>'side')
          OR (r.payload->>'state' = 'confirmed' AND r.payload->>'atClose' = 1 AND (r.period = '1d'
            OR (r.stock_key LIKE 'US:%' AND r.bar_time IN ('13:00', '16:00'))
            OR (r.stock_key NOT LIKE 'US:%' AND r.bar_time = '15:00'))))
    )
    SELECT m.*, n.notified_at FROM matching m LEFT JOIN signal_notices n
      ON n.user_key=m.user_key AND n.event_id=m.timeline_key
      WHERE (?11 = '' OR timeline_key < ?11) ORDER BY timeline_key DESC LIMIT ?12`)
      .bind(...scope, filters.side, filters.state, filters.view, before, pageSize + 1),
    db.prepare(`SELECT r.*, (SELECT json_group_array(bar_time) FROM holding_signal_records s
      WHERE s.user_key = r.user_key AND s.stock_key = r.stock_key AND s.period = r.period AND s.trade_date = r.trade_date) AS events
      FROM holding_signal_daily_coverage r WHERE r.user_key = ?1 AND ${marketScope} AND ?2 = 'today' AND ?8 = ''
      ORDER BY r.stock_key, r.period`).bind(...scope, before),
    db.prepare(`SELECT DISTINCT stock_key FROM holding_signal_records WHERE user_key = ?1 AND ?2 = '' ORDER BY stock_key`)
      .bind(user, before),
  ]);
  const rows = page.results as StoredSignal[];
  const records = rows.slice(0, pageSize).map(deserializeSignal);
  return {
    ...timelineStatus(account.results?.[0], tradeDates),
    next: rows.length > pageSize ? records.at(-1)!.timelineKey : null,
    total: rows[0]?.total ?? 0, matchingUnread: rows[0]?.matching_unread ?? 0, records,
    stockKeys: (securities.results as { stock_key: string }[]).map((row) => row.stock_key),
    coverage: (cover.results as StoredSignalCoverage[]).map((row) => describeSignalCoverage(row, now)),
  };
}

export async function readSignalHighlights(db: D1Database, user: string, now: Date): Promise<SignalTimelineOverview> {
  const tradeDates = signalTradeDates(now);
  const [account, rows] = await db.batch([
    db.prepare(statusQuery).bind(user, tradeDates.CN, tradeDates.US),
    db.prepare(`WITH eligible AS (
      SELECT r.* FROM holding_signal_records r WHERE user_key = ? AND period = '1m'
    ), confirmed AS (${confirmedTimeline}), ranked AS (
      SELECT r.*, c.prior_side, c.prior_key,
        row_number() OVER (PARTITION BY stock_key ORDER BY r.timeline_key DESC) AS last_confirmed,
        row_number() OVER (PARTITION BY stock_key, (c.prior_side IS NOT NULL AND c.prior_side <> r.payload->>'side')
          ORDER BY r.timeline_key DESC) AS last_direction
      FROM eligible r LEFT JOIN confirmed c USING (timeline_key)
      WHERE c.timeline_key IS NOT NULL OR (r.payload->>'state' = 'withdrawn' AND r.payload->>'side' IN ('B', 'S'))
    ) SELECT ranked.*, 'latest' AS highlight FROM ranked WHERE last_confirmed = 1
    UNION ALL SELECT ranked.*, 'reversal' FROM ranked
      WHERE last_direction = 1 AND prior_side <> payload->>'side'`).bind(user),
  ]);
  const highlights: SignalTimelineOverview["highlights"] = {};
  for (const row of rows.results as StoredSignal[]) {
    (highlights[row.stock_key] ??= {})[row.highlight!] = deserializeSignal(row);
  }
  return { ...timelineStatus(account.results?.[0], tradeDates), highlights };
}
