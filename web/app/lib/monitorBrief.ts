import { briefSchema, snapshotId, snapshotTTL } from "./monitorContract.ts";
import { signalSummary, latestSignals, type StoredSignal } from "./monitorSignals.ts";
import { projectSettlement } from "./monitorClose.ts";
import { cnTape, usTape } from "./monitorTape.ts";
import { holdingsStorageKey, readPositionBook } from "./holdings.ts";
import { positionDayEvidence } from "./holdingTrades.ts";
import { describeSignalCoverage, signalTradeDates, type StoredSignalCoverage } from "./holdingSignalCoverage.ts";
import { currencyOf, marketOf, stockStorageKey } from "./security.ts";
import { monitorCadence } from "./monitorMarket.ts";
import { dailyReviewSession } from "./holdingDailyLevels.ts";
import { currentExtendedQuote } from "./usMinuteSession.ts";
import { exchangeClock, staleTradingQuote } from "./quoteEvidence.ts";
import { usScoreEvidence } from "./screenerSession.ts";
import type { MonitorRow, PositionRow } from "./monitorStore.ts";
import type { TimelineSignal } from "./holdingSignalTimeline.ts";
import { minuteTiming } from "./holdingSignalLatency.ts";

type Change = {
  cursor: string; eventId: string; stockKey: string; period: string; date: string; time: string;
  firstConfirmedAt: string | null; firstAvailableAt: string | null; notifiedAt: string | null; change: string;
  initial: string; confirmation: string | null;
};

function event(row: Change) {
  const { change, initial, confirmation, ...base } = row;
  const item = JSON.parse(change) as TimelineSignal["changes"][number];
  const first = JSON.parse(initial) as TimelineSignal["changes"][number];
  const confirmed = confirmation ? JSON.parse(confirmation) as TimelineSignal["changes"][number] : undefined;
  const timing = base.period === "1m" ? minuteTiming(Date.parse(first?.barEndAt ?? ""), first,
    confirmed && confirmed.at <= item.at && /^[BS]\d+ 已确认$/.test(confirmed.to) ? confirmed : undefined, base.notifiedAt) : undefined;
  return { ...base, triggeredAt: item.barEndAt ?? null, observedAt: item.at, evaluatedAt: item.evaluatedAt ?? null,
    timing,
    availableAt: item.availableAt ?? null, receivedAt: item.receivedAt ?? null, retried: item.retried ?? false,
    backfill: item.backfill ?? null, from: item.from, to: item.to, price: item.price, reasons: item.reasons,
    invalidatedTime: item.invalidatedTime, ruleVersion: item.ruleVersion, source: item.source };
}

export const validCursor = (cursor: string) => cursor === "0" || /^\d{16}:[\w.:|-]{1,90}:\d{8}$/.test(cursor);

export async function monitorBrief(db: D1Database, user: string, now: Date, after: string | null, deployedAt?: string) {
  const dates = signalTradeDates(now);
  // Use the immutable per-transition revision. Reading only the current record
  // would skip confirmations withdrawn between two reads. Break batch ties by
  // event and change index, so a page boundary never drops the rest of a batch.
  const [account, snapshots, timeline, events, coverage, notices, history, earnings, states] = await db.batch([
    db.prepare("SELECT value,revision FROM account_data WHERE user_key=? AND key=?").bind(user, holdingsStorageKey),
    db.prepare(`SELECT key,revision,captured_at,json_remove(payload,'$.risk','$.earnings','$.settlement.mark.risk','$.settlement.mark.earnings',
      '$.progress','$.lastFinished','$.reading.turnover.samples') AS payload,
      delivery_id FROM monitor_snapshots WHERE user_key=? ORDER BY key`).bind(user),
    db.prepare("SELECT revision,started_at FROM holding_signal_timelines WHERE user_key=?").bind(user),
    db.prepare(`WITH history AS (
      SELECT printf('%016d:%s:%08d',c.value->>'revision',r.timeline_key,c.key) AS cursor,
        r.timeline_key AS eventId,r.stock_key AS stockKey,r.period,r.trade_date AS date,r.bar_time AS time,
        r.first_confirmed_at AS firstConfirmedAt,r.changes->>'$[0].availableAt' AS firstAvailableAt,
        n.notified_at AS notifiedAt,c.value AS change
      FROM holding_signal_records r JOIN json_each(r.changes) c
      LEFT JOIN signal_notices n ON n.user_key=r.user_key AND n.event_id=r.timeline_key
      WHERE r.user_key=?1 AND r.revision>=?2 AND c.value->>'revision' IS NOT NULL
    ), page AS (
      SELECT * FROM history WHERE cursor>?3 ORDER BY cursor ${after === null ? "DESC" : "ASC"} LIMIT 101
    ) SELECT p.*, r.changes->0 AS initial,
      CASE WHEN p.period='1m' AND p.firstConfirmedAt IS NOT NULL THEN
        (SELECT value FROM json_each(r.changes) WHERE value->>'at'=p.firstConfirmedAt
          AND value->>'to' GLOB '[BS][0-9]* 已确认' ORDER BY key LIMIT 1) END AS confirmation
      FROM page p JOIN holding_signal_records r ON r.user_key=?1 AND r.timeline_key=p.eventId
      ORDER BY p.cursor ${after === null ? "DESC" : "ASC"}`)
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
    db.prepare(`SELECT market,trade_date AS tradeDate,holdings_revision AS holdingsRevision,
      calendar_revision AS calendarRevision,payload->>'currency' AS currency,payload->>'status' AS status,
      payload->>'closeVerified' IS 1 AS verified,payload->>'profit' AS profit,payload->>'priced' AS priced,
      payload->>'positions' AS positions,payload->>'observedAt' AS observedAt,payload->>'priceIssueReason' AS issue
      FROM monitor_earnings WHERE user_key=? ORDER BY trade_date DESC,calendar_revision DESC LIMIT 20`).bind(user),
    db.prepare(latestSignals).bind(user, dates.US, dates.CN),
  ]);
  // Exclude the cursor page: its source is pinned by the timeline revision.
  const snapshot_id = await snapshotId(now, [user, deployedAt, account.results, snapshots.results, timeline.results,
    coverage.results, notices.results, history.results, earnings.results, states.results]);
  const totals = history.results![0] as Record<string, number>;
  const complete = totals.missingRecords === 0 && totals.missingChanges === 0;
  const book = account.results?.[0] as PositionRow | undefined;
  const stored = new Map((snapshots.results as MonitorRow[]).map(row => [row.key, row]));
  const usRegular = dailyReviewSession("US", now);
  const spans = new Map((coverage.results as StoredSignalCoverage[]).map(row => [row.stock_key, describeSignalCoverage(row, now)]));
  const holdings = readPositionBook(book?.value ?? null).active.map(stock => {
    const stockKey = stockStorageKey(stock), market = marketOf(stock);
    const row = stored.get(stockKey);
    const cadence = monitorCadence(market, now);
    const matched = row && row.revision === book?.revision;
    const capturedMs = matched ? Date.parse(row.captured_at) : NaN;
    const age = now.getTime() - capturedMs;
    const storedData = matched ? JSON.parse(row.payload) : null;
    const data = storedData?.settlement ? projectSettlement(storedData, market, now) : storedData;
    // Recheck pre-upgrade snapshots as well. A fresh capture time cannot
    // turn a same-day imported balance into an overnight position.
    if (data?.date) {
      data.attribution = positionDayEvidence(stock, data.date);
      if (data.attribution.issue) {
        data.profit = data.estimatedProfit = null;
        data.profitIssue = data.attribution.issue;
        data.quality.dayProfit = "unavailable";
      }
    }
    const captureStale = !Number.isFinite(age) || age < 0 || age > Math.max(60_000, cadence.interval * 2);
    const ext = data?.usExtended;
    const sessionQuote = market === "US" ? currentExtendedQuote({ code: stock.code, fetchedAt: data?.fetchedAt,
      usExtended: Date.parse(ext?.fetchedAt ?? data?.fetchedAt) <= capturedMs ? ext : undefined }, captureStale, now) : null;
    const regularStale = (market === "CN" && data?.date !== cadence.date) || captureStale || !data?.fetchedAt || !(Date.parse(data.fetchedAt) <= capturedMs) || (market === "US"
      ? !usRegular || data.date !== usRegular.date
        || (cadence.active && (data.quoteKind !== "delayed" || !data.time || !data.price || staleTradingQuote(data, market, now)))
      : (cadence.active || cadence.session === "午休") && (data.date !== cadence.date || !data.time || staleTradingQuote(data, market, now)));
    const stale = sessionQuote?.stale ?? regularStale;
    // session describes snapshot.price. marketSession describes the clock.
    const session = market !== "US" ? cadence.session : !data?.date ? null
      : data.quoteKind === "daily-close" || data.quoteKind === "daily-bar" ? "日 K 备用" : "常规盘";
    const turnover = stored.get("turnover-" + stockKey);
    const sample = turnover && turnover.revision === book?.revision && Date.parse(turnover.captured_at) <= now.valueOf()
      ? JSON.parse(turnover.payload) : null;
    const tape = market === "US" ? usTape(data?.tape?.code === stock.code ? data.tape : undefined, now)
      : cnTape(sample?.reading, now, sample?.error);
    const trade = tape.session === "regular" ? data?.regularTrade : sessionQuote;
    const tradeMs = Date.parse(trade?.tradedAt ?? "");
    const validTrade = market === "US" && tape.session && trade?.price > 0 && tradeMs <= Date.parse(trade.fetchedAt)
      && Date.parse(trade.fetchedAt) <= capturedMs && capturedMs <= now.valueOf()
      && (tape.session !== "regular" || trade.tradedAt.slice(0,10) === tape.day);
    const delay = validTrade ? Math.floor((now.valueOf() - tradeMs) / 1000) : null;
    const conflict = data?.evidence?.close?.conflict || data?.settlementStatus?.review
      || data?.evidence?.crossCheck?.status === "conflict";
    const latestTrade = validTrade ? { price: trade.price, tradedAt: trade.tradedAt, fetchedAt: trade.fetchedAt,
      source: trade.source, session: tape.session, ageSeconds: delay, stale: captureStale || delay! > 120 || !!trade.stale,
      delaySeconds: Math.floor((Date.parse(trade.fetchedAt) - tradeMs) / 1000) } : null;
    const reasons = [...new Set([...tape.reasons,
      ...(data?.date && data.date !== cadence.date ? ["常规报价非当地当日"] : []), ...(!matched ? [row ? "持仓版本过期" : "尚未采集"] : []),
      ...(!validTrade ? [sessionQuote?.price || data?.price ? "仅报价，无可核验的本场末笔时间" : "本场末笔缺失"] : []),
      ...(captureStale || latestTrade?.stale ? ["采集或成交延迟"] : []), ...(conflict ? ["数据冲突，待复核"] : []),
      ...(data?.settlementStatus?.volumeDisputedAt ? [data.settlementStatus.volumeIssue] : []),
      ...(data?.settlementStatus?.amountDisputedAt ? [data.settlementStatus.amountIssue] : []),
      ...(data?.quality?.issues ?? [])])];
    const ready = !regularStale && !conflict && !tape.reasons.some(r => /冲突|待复核/.test(r)) && !row?.delivery_id && data?.quality.valuation === "verified";
    const clock = exchangeClock(market, now);
    const lag = Date.parse(clock.date + "T" + clock.time + "Z") - Date.parse(data?.date + "T" + data?.time + "Z");
    const timely = lag >= 0 && lag <= 120_000;
    if (cadence.active && !timely) reasons.push("常规报价超过两分钟或时刻缺失，暂停当前分钟确认");
    const bs = signalSummary(states.results as StoredSignal[], stockKey, now,
      ready && cadence.active && timely && data.quality.minuteSignal, ready && data.quality.dailySignal && data.evidence.close?.verified);
    if (data) { delete data.tape; delete data.regularTrade; }
    return {
      positionSource: { ledger: holdingsStorageKey, revision: book?.revision, origin: stock.origin ?? "unknown",
        recordRevision: stock.recordRevision ?? null, lastBalanceChange: stock.balanceChanges?.at(-1) ?? null },
      marketEvidence: { latestTrade, tape, bs, reasons },
      stockKey, market, currency: currencyOf(stock), name: stock.name, shares: stock.shares, cost: stock.cost,
      positionUpdatedAt: stock.updatedAt, marketSession: cadence.session, session, sessionQuote,
      capturedAt: matched ? row.captured_at : null, captureStale, regularStale,
      stale, pending: !!row?.delivery_id, coverage: spans.get(stockKey) ?? null,
      snapshot: data,
    };
  });
  const candidates = (["CN", "US"] as const).map(market => {
    const row = stored.get("scan-" + market);
    const result = row && JSON.parse(row.payload);
    const age = now.getTime() - Date.parse(result?.batch?.fetchedAt);
    const dates = market === "US" ? usScoreEvidence(result?.batch?.tradeDate, now) : null;
    const batch = result?.batch;
    const refresh = market === "CN" && batch?.tradeDate === monitorCadence(market, now).date
      && !batch.resumed && /^[a-f0-9-]{36}$/.test(batch.version);
    return { market, capturedAt: row?.captured_at ?? null, status: result?.status ?? "not-collected",
      ...dates,
      stale: !Number.isFinite(age) || age < 0 || age >= 300_000 || result?.status === "unavailable"
        || (dates && dates.scoreDateStatus !== "aligned")
        || result?.batch?.resumed || result?.batch?.snapshotKind === "post-close"
        || result?.batch?.tradeDate !== monitorCadence(market, now).date,
      batch: refresh ? { ...batch, priceBasis: "rows.price 为评分时点原价，另取 finalists 核对入围股量价",
        refreshPath: "/api/ai/candidates?market=CN&cursor=" + batch.version + ":0&refresh=1" } : batch ?? null };
  });
  const rows = events.results as Change[];
  const changes = rows.slice(0, 100).map(event);
  if (after === null) changes.reverse();
  // Valuation, returns and minute coverage remain regular-session metrics.
  const fresh = holdings.filter(row => !row.regularStale && row.snapshot);
  // Closed evidence can outlive the scheduler freshness window. Preserve
  // the original live counters and never promote a stale row to a fresh one.
  const settled = (["CN", "US"] as const).flatMap(market => {
    const group = holdings.filter(row => row.market === market);
    if (!group.length) return [];
    const marks = group.filter(row => row.snapshot?.settlementStatus?.priceVerified
      && Date.parse(row.snapshot.settlementStatus.capturedAt) <= Date.parse(row.capturedAt!)
      && Date.parse(row.capturedAt!) <= now.valueOf());
    return [{ market, date: marks[0]?.snapshot.settlementStatus.date ?? null, holdings: group.length,
      valuations: marks.length, dailyFinal: marks.filter(row => row.snapshot.settlementStatus.dailyFinal).length,
      dayProfits: marks.filter(row => row.snapshot.settlementStatus.profitVerified && row.snapshot.quality.dayProfit === "verified").length,
      review: group.filter(row => row.snapshot?.settlementStatus?.review).length }];
  });
  const heartbeat = stored.get("heartbeat")?.captured_at ?? null;
  const age = now.valueOf() - Date.parse(heartbeat ?? "");
  return {
    schema: briefSchema, version: 2, snapshot_id, expiresAt: new Date(now.valueOf() + snapshotTTL).toISOString(),
    asOf: now.toISOString(), tradeDates: dates, holdingsRevision: book?.revision ?? 0,
    monitor: { heartbeat, running: age >= 0 && age <= 90_000 },
    counts: { holdings: holdings.length, settled, fresh: holdings.filter(row => !row.stale).length,
      extendedFresh: holdings.filter(row => row.sessionQuote?.stale === false).length,
      valuations: fresh.filter(row => row.snapshot.quality.valuation === "verified").length,
      dayProfits: fresh.filter(row => row.snapshot.quality.dayProfit === "verified").length,
      accountedMinutes: fresh.filter(row => row.snapshot.evidence.minuteCoverage?.unknown === 0).length,
      continuousMinutes: fresh.filter(row => row.snapshot.quality.continuous).length,
      minutes: fresh.filter(row => row.snapshot.quality.continuous && ["ready", "close"].includes(row.snapshot.quality.minute)).length,
      books: fresh.filter(row => row.snapshot.quality.book === "observed").length,
      signalEligible: fresh.filter(row => row.snapshot.quality.minuteSignal).length,
      pending: [...stored.values()].filter(row => row.delivery_id).length },
    holdings, candidates, notices: notices.results, closeObservations: earnings.results,
    signals: { history: { ...totals, complete, snapshot: "/api/ai/history",
        note: complete ? "增量仅含带版本的变更" : "部分历史缺少变更版本，游标从 0 读完仍不等于全量。原始快照保留这些记录及未编号变更。" },
      revision: (timeline.results?.[0] as { revision: number } | undefined)?.revision ?? 0, changes, next: changes.at(-1)?.cursor ?? after ?? "0",
      hasMore: after !== null && rows.length > 100, olderOmitted: after === null && rows.length > 100 },
  };
}
