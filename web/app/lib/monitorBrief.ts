import { holdingsStorageKey, readPositionBook } from "./holdings.ts";
import { describeSignalCoverage, signalTradeDates, type StoredSignalCoverage } from "./holdingSignalCoverage.ts";
import { currencyOf, marketOf, stockStorageKey } from "./security.ts";
import { monitorCadence } from "./monitorMarket.ts";
import { usScoreEvidence } from "./screenerSession.ts";
import type { MonitorRow, PositionRow } from "./monitorStore.ts";
import type { TimelineSignal } from "./holdingSignalTimeline.ts";

type Change = {
  cursor: string; eventId: string; stockKey: string; period: string; date: string; time: string;
  firstConfirmedAt: string | null; firstAvailableAt: string | null; notifiedAt: string | null; change: string;
};

function event(row: Change) {
  const { change, ...base } = row;
  const item = JSON.parse(change) as TimelineSignal["changes"][number];
  return { ...base, triggeredAt: item.barEndAt ?? null, observedAt: item.at, evaluatedAt: item.evaluatedAt ?? null,
    availableAt: item.availableAt ?? null, receivedAt: item.receivedAt ?? null, retried: item.retried ?? false,
    backfill: item.backfill ?? null, from: item.from, to: item.to, price: item.price, reasons: item.reasons,
    invalidatedTime: item.invalidatedTime, ruleVersion: item.ruleVersion, source: item.source };
}

export const validCursor = (cursor: string) => cursor === "0" || /^\d{16}:[\w.:|-]{1,90}:\d{8}$/.test(cursor);

export async function monitorBrief(db: D1Database, user: string, now: Date, after: string | null) {
  const dates = signalTradeDates(now);
  // Use the immutable per-transition revision. Reading only the current record
  // would skip confirmations withdrawn between two reads. Break batch ties by
  // event and change index, so a page boundary never drops the rest of a batch.
  const [account, snapshots, timeline, events, coverage, notices, history] = await db.batch([
    db.prepare("SELECT value,revision FROM account_data WHERE user_key=? AND key=?").bind(user, holdingsStorageKey),
    db.prepare(`SELECT key,revision,captured_at,json_remove(payload,'$.risk','$.progress','$.lastFinished') AS payload,
      delivery_id FROM monitor_snapshots WHERE user_key=? AND key NOT LIKE 'turnover-%'`).bind(user),
    db.prepare("SELECT revision,started_at FROM holding_signal_timelines WHERE user_key=?").bind(user),
    db.prepare(`WITH history AS (
      SELECT printf('%016d:%s:%08d',c.value->>'revision',r.timeline_key,c.key) AS cursor,
        r.timeline_key AS eventId,r.stock_key AS stockKey,r.period,r.trade_date AS date,r.bar_time AS time,
        r.first_confirmed_at AS firstConfirmedAt,r.changes->>'$[0].availableAt' AS firstAvailableAt,
        n.notified_at AS notifiedAt,c.value AS change
      FROM holding_signal_records r JOIN json_each(r.changes) c
      LEFT JOIN signal_notices n ON n.user_key=r.user_key AND n.event_id=r.timeline_key
      WHERE r.user_key=?1 AND r.revision>=?2 AND c.value->>'revision' IS NOT NULL
    ) SELECT * FROM history WHERE cursor>?3 ORDER BY cursor ${after === null ? "DESC" : "ASC"} LIMIT 101`)
      .bind(user, after ? Number(after.split(":")[0]) : 0, after ?? ""),
    db.prepare(`SELECT r.*,(SELECT json_group_array(bar_time) FROM holding_signal_records s
      WHERE s.user_key=r.user_key AND s.stock_key=r.stock_key AND s.period=r.period AND s.trade_date=r.trade_date) AS events
      FROM holding_signal_daily_coverage r WHERE user_key=? AND period='1m' AND trade_date=CASE
        WHEN stock_key LIKE 'US:%' THEN ? ELSE ? END`).bind(user, dates.US, dates.CN),
    db.prepare("SELECT event_id AS eventId,notified_at AS notifiedAt FROM signal_notices WHERE user_key=? ORDER BY notified_at DESC LIMIT 100").bind(user),
    db.prepare(`WITH per_signal AS (
      SELECT r.timeline_key, count(c.key) AS total, count(c.value->>'revision') AS versioned
      FROM holding_signal_records r LEFT JOIN json_each(r.changes) c WHERE r.user_key=?1
      GROUP BY r.timeline_key), groups AS (
      SELECT stock_key,period,trade_date FROM holding_signal_records WHERE user_key=?1 AND period='1m'
      UNION SELECT stock_key,period,trade_date FROM holding_signal_daily_coverage WHERE user_key=?1 AND period='1m')
      SELECT (SELECT count(*) FROM holding_signal_daily_coverage WHERE user_key=?1) AS coverageGroups,
        (SELECT count(*) FROM groups) AS minuteGroups,
        (SELECT count(*) FROM groups g WHERE NOT EXISTS (SELECT 1 FROM holding_signal_daily_coverage d
          WHERE d.user_key=?1 AND d.stock_key=g.stock_key AND d.period=g.period AND d.trade_date=g.trade_date)) AS unknownMinuteGroups,
        count(*) AS records, count(*) FILTER (WHERE versioned>0) AS versionedRecords,
        count(*) FILTER (WHERE versioned=0) AS missingRecords,
        count(*) FILTER (WHERE total>versioned AND versioned>0) AS mixedRecords,
        coalesce(sum(versioned),0) AS versionedChanges,coalesce(sum(total-versioned),0) AS missingChanges FROM per_signal`).bind(user),
  ]);
  const totals = history.results![0] as Record<string, number>;
  const complete = totals.missingRecords === 0 && totals.missingChanges === 0;
  const book = account.results?.[0] as PositionRow | undefined;
  const stored = new Map((snapshots.results as MonitorRow[]).map(row => [row.key, row]));
  const spans = new Map((coverage.results as StoredSignalCoverage[]).map(row => [row.stock_key, describeSignalCoverage(row, now)]));
  const holdings = readPositionBook(book?.value ?? null).active.map(stock => {
    const stockKey = stockStorageKey(stock), market = marketOf(stock);
    const row = stored.get(stockKey);
    const cadence = monitorCadence(market, now);
    const matched = row && row.revision === book?.revision;
    const age = matched ? now.getTime() - Date.parse(row.captured_at) : NaN;
    const data = matched ? JSON.parse(row.payload) : null;
    const stale = !Number.isFinite(age) || age < 0 || age > Math.max(60_000, cadence.interval * 2)
      || !data?.fetchedAt || (cadence.active && data.date !== cadence.date);
    return {
      stockKey, market, currency: currencyOf(stock), name: stock.name, shares: stock.shares, cost: stock.cost,
      positionUpdatedAt: stock.updatedAt, session: cadence.session, capturedAt: matched ? row.captured_at : null,
      stale, pending: !!row?.delivery_id, coverage: spans.get(stockKey) ?? null,
      snapshot: data,
    };
  });
  const candidates = (["CN", "US"] as const).map(market => {
    const row = stored.get("scan-" + market);
    const result = row && JSON.parse(row.payload);
    const age = now.getTime() - Date.parse(result?.batch?.fetchedAt);
    const dates = market === "US" ? usScoreEvidence(result?.batch?.tradeDate, now) : null;
    return { market, capturedAt: row?.captured_at ?? null, status: result?.status ?? "not-collected",
      ...dates,
      stale: !Number.isFinite(age) || age < 0 || age >= 300_000 || result?.status === "unavailable"
        || (dates && dates.scoreDateStatus !== "aligned")
        || result?.batch?.resumed || result?.batch?.snapshotKind === "post-close"
        || result?.batch?.tradeDate !== monitorCadence(market, now).date, batch: result?.batch ?? null };
  });
  const rows = events.results as Change[];
  const changes = rows.slice(0, 100).map(event);
  if (after === null) changes.reverse();
  const fresh = holdings.filter(row => !row.stale && row.snapshot);
  const heartbeat = stored.get("heartbeat")?.captured_at ?? null;
  const age = now.valueOf() - Date.parse(heartbeat ?? "");
  return {
    asOf: now.toISOString(), tradeDates: dates, holdingsRevision: book?.revision ?? 0,
    monitor: { heartbeat, running: age >= 0 && age <= 90_000 },
    counts: { holdings: holdings.length, fresh: fresh.length,
      valuations: fresh.filter(row => row.snapshot.quality.valuation === "verified").length,
      dayProfits: fresh.filter(row => row.snapshot.quality.dayProfit === "verified").length,
      accountedMinutes: fresh.filter(row => row.snapshot.evidence.minuteCoverage?.unknown === 0).length,
      continuousMinutes: fresh.filter(row => row.snapshot.quality.continuous).length,
      minutes: fresh.filter(row => row.snapshot.quality.continuous && ["ready", "close"].includes(row.snapshot.quality.minute)).length,
      books: fresh.filter(row => row.snapshot.quality.book === "observed").length,
      signalEligible: fresh.filter(row => row.snapshot.quality.minuteSignal).length,
      pending: [...stored.values()].filter(row => row.delivery_id).length },
    holdings, candidates, notices: notices.results,
    signals: { history: { ...totals, complete, snapshot: "/api/ai/history",
        note: complete ? "增量仅含带版本的变更" : "部分历史缺少变更版本，游标从 0 读完仍不等于全量。原始快照保留这些记录及未编号变更。" },
      revision: (timeline.results?.[0] as { revision: number } | undefined)?.revision ?? 0, changes, next: changes.at(-1)?.cursor ?? after ?? "0",
      hasMore: after !== null && rows.length > 100, olderOmitted: after === null && rows.length > 100 },
  };
}
