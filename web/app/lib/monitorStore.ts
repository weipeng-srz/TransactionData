import { settleCapture } from "./monitorClose.ts";
import { holdingsStorageKey, readPositionBook } from "./holdings.ts";
import { marketOf, stockStorageKey, type StockMarket } from "./security.ts";
import { collectHolding, monitorCadence } from "./monitorMarket.ts";
import { parseSignalObservations } from "./holdingSignalStore.ts";
import { deliverSignals } from "./signalDelivery.ts";
import { validReceipt } from "./signalReceipt.ts";
import { advanceScan, finishedRanking } from "./monitorScan.ts";
import { sameUSScoreSession, usScoreEvidence } from "./screenerSession.ts";
import type { ScreenerFeed } from "./screenerTypes.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { rechecksCnClose } from "./quoteEvidence.ts";
import { planTurnovers } from "./monitorTurnover.ts";
import { closeDate, evidenceDate, finalizeMonitorEarnings, newUSCorrection } from "./monitorEarnings.ts";

export type MonitorRow = { key: string; captured_at: string; revision: number; payload: string; delivery_id: string | null };
export type PositionRow = { value: string | null; revision: number };

async function positions(db: D1Database, user: string) {
  const account = await db.prepare("SELECT value,revision FROM account_data WHERE user_key=? AND key=?")
    .bind(user, holdingsStorageKey).first<PositionRow>();
  return { revision: account?.revision ?? 0, stocks: readPositionBook(account?.value ?? null).active };
}

export async function drainMonitor(db: D1Database, user: string, key: string, original?: string) {
  const row = await db.prepare("SELECT delivery_id,pending FROM monitor_snapshots WHERE user_key=? AND key=? AND pending IS NOT NULL")
    .bind(user, key).first<{ delivery_id: string; pending: string }>();
  if (!row) return;
  const receipt = await deliverSignals(db, user, row.delivery_id, JSON.parse(row.pending), new Date().toISOString(),
    row.delivery_id !== original);
  if (!validReceipt(receipt, user, row.delivery_id)) throw new Error("待投递信号未获确认");
  await db.prepare("UPDATE monitor_snapshots SET pending=NULL,delivery_id=NULL WHERE user_key=? AND key=? AND delivery_id=?")
    .bind(user, key, row.delivery_id).run();
}

export async function capturePosition(db: D1Database, user: string, key: string, signal: AbortSignal, collect = collectHolding) {
  // Removed positions can still have a pre-removal delivery awaiting its receipt.
  await drainMonitor(db, user, key);
  const { revision, stocks } = await positions(db, user);
  const stock = stocks.find(item => stockStorageKey(item) === key);
  if (!stock) return;
  const prior = await db.prepare("SELECT payload,captured_at,revision FROM monitor_snapshots WHERE user_key=? AND key=?")
    .bind(user, key).first<MonitorRow>();
  const previous = prior && JSON.parse(prior.payload);
  const { observations, snapshot } = await collect(stock, signal, previous?.watermark, previous?.tape);
  const now = new Date().toISOString();
  // HTTP success can still leave a missing feed. Give each new outage one
  // early retry, without polling every 30 seconds during a prolonged failure.
  const previousRisk = prior?.revision === revision ? previous?.risk : undefined;
  const retryFeed = (snapshot.risk?.dailyFetch === "error" && previousRisk?.dailyFetch !== "error")
    || (snapshot.risk?.realtimeFetch === "error" && previousRisk?.realtimeFetch !== "error")
    || (snapshot.closeMinutePending && (prior?.revision !== revision || previous?.date !== snapshot.date
      || !previous?.closeMinutePending));
  const priorClose = prior?.revision === revision ? previous?.earnings : undefined;
  const watermark = previous?.watermark;
  const sameDay = !!watermark && watermark.date === snapshot.date;
  const rechecked = sameDay && rechecksCnClose(watermark.time, { ...snapshot, crossCheck: snapshot.evidence.crossCheck });
  const olderCapture = sameDay && !(Date.parse(snapshot.fetchedAt ?? "") >= Date.parse(watermark.fetchedAt));
  const regressed = watermark && snapshot.date && (snapshot.date < watermark.date || olderCapture
    || (sameDay && snapshot.time < watermark.time && !rechecked));
  const minuteBack = sameDay && (snapshot.evidence.lastMinute && snapshot.evidence.lastMinute < watermark.lastMinute
    || snapshot.evidence.minuteFetchedAt && snapshot.evidence.minuteFetchedAt < watermark.minuteFetchedAt);
  if (regressed) {
    snapshot.quality.issues.push("报价时点倒退");
    snapshot.quality.minuteSignal = snapshot.quality.dailySignal = false;
    snapshot.quality.valuation = snapshot.quality.dayProfit = "unavailable";
    snapshot.profitIssue = "报价时点倒退";
    snapshot.estimatedProfit = snapshot.profit = snapshot.price = null;
    snapshot.evidence.valuation = undefined;
    snapshot.evidence.dayProfit = undefined;
    if (snapshot.risk) snapshot.risk.quoteRefreshFailed = true;
    snapshot.evidence.distribution = undefined;
    observations.length = 0;
  } else if (minuteBack) {
    snapshot.quality.issues.push("分钟时点倒退");
    snapshot.quality.minute = "delayed";
    snapshot.quality.minuteSignal = snapshot.quality.continuous = false;
  }
  const advance = !minuteBack && snapshot.quality.continuous;
  // Keep the actual verification timestamps during transient errors. A newly
  // observed dispute replaces the pair, even if the latest price is blocked.
  if (regressed || !snapshot.earnings) {
    snapshot.earnings = priorClose?.date === evidenceDate(marketOf(stock), new Date(now)) ? priorClose : undefined;
  }
  const settlement = settleCapture(snapshot, prior?.revision === revision ? previous?.settlement : undefined,
    marketOf(stock), new Date(now), Boolean(regressed));
  if (settlement?.volumeDisputedAt || settlement?.amountDisputedAt) {
    observations.length = 0;
    snapshot.quality.dailySignal = snapshot.quality.minuteSignal = false;
  }
  if (settlement?.review) {
    observations.length = 0;
    snapshot.quality.dailySignal = snapshot.quality.minuteSignal = false;
    if (!snapshot.earnings?.priceReview?.issue && snapshot.earnings?.crossCheck?.status !== "conflict") {
      snapshot.earnings = priorClose && { ...priorClose, crossCheck: { status: "conflict" } };
    }
  } else if (settlement?.mark.earnings && !snapshot.earnings?.priceReview?.issue) {
    snapshot.earnings = settlement.mark.earnings;
  }
  const next = regressed || !snapshot.fetchedAt ? watermark : {
    date: snapshot.date, time: snapshot.time, fetchedAt: snapshot.fetchedAt,
    ...(snapshot.evidence.crossCheck?.status === "conflict" ? { crossCheck: snapshot.evidence.crossCheck, quoteKind: snapshot.quoteKind } : {}),
    lastMinute: advance ? snapshot.evidence.lastMinute : sameDay ? watermark.lastMinute : undefined,
    minuteFetchedAt: advance ? snapshot.evidence.minuteFetchedAt : sameDay ? watermark.minuteFetchedAt : undefined,
  };
  const batch = observations.filter(entry => !minuteBack || entry.period !== "1m").map(entry => ({ ...entry, availableAt: now,
    recovered: entry.period === "1m" && !!previous && !previous.quality.minuteSignal && previous.date === snapshot.date }));
  if (!parseSignalObservations(batch, now)) throw new Error("采集证据无效");
  const id = batch.length ? crypto.randomUUID() : undefined;
  const book = !regressed && snapshot.evidence.book?.stockKey === key ? snapshot.evidence.book : undefined;
  // Millisecond timestamps can collide, even without a book or any signals.
  const captureId = id ?? crypto.randomUUID();
  // Compare both versions in the write itself. A late response cannot overwrite
  // a newer observation, a pending delivery or a changed position book.
  const write = db.prepare(`INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload,pending,delivery_id)
    SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE EXISTS
      (SELECT 1 FROM account_data WHERE user_key=?1 AND key=?8 AND revision=?3)
    ON CONFLICT(user_key,key) DO UPDATE SET revision=excluded.revision,captured_at=excluded.captured_at,
      payload=excluded.payload,pending=excluded.pending,delivery_id=excluded.delivery_id
    WHERE monitor_snapshots.pending IS NULL AND monitor_snapshots.captured_at=?9
      AND (monitor_snapshots.payload->>'captureId') IS ?10
    RETURNING captured_at`)
    .bind(user, key, revision, now, JSON.stringify({ ...snapshot, settlement, watermark: next, captureId, retryFeed: retryFeed || undefined }), id ? JSON.stringify(batch) : null, id ?? null,
      holdingsStorageKey, prior?.captured_at ?? "", previous?.captureId ?? null);
  let acceptedAt: string | undefined;
  if (!book) acceptedAt = (await write.all<{ captured_at: string }>()).results?.[0]?.captured_at;
  else {
    // Separate server and browser slots preserve both first observations.
    // Guard on the winning snapshot, including when two polls end in the same ms.
    const slot = -Math.floor(book.at / 30_000);
    const accepted = `EXISTS (SELECT 1 FROM monitor_snapshots WHERE user_key=?1 AND key=?2 AND payload->>'captureId'=?3)`;
    const [saved] = await db.batch<{ captured_at: string }>([
      write,
      db.prepare(`INSERT INTO holding_signal_timelines(user_key,started_at,revision)
        SELECT ?1,?6,1 WHERE ${accepted} AND NOT EXISTS (SELECT 1 FROM holding_signal_books
          WHERE user_key=?1 AND stock_key=?2 AND trade_date=?4 AND slot=?5)
        ON CONFLICT(user_key) DO UPDATE SET revision = revision + 1`)
        .bind(user, key, captureId, book.date, slot, now),
      db.prepare(`INSERT OR IGNORE INTO holding_signal_books(user_key,stock_key,trade_date,slot,revision,payload)
        SELECT ?1,?2,?4,?5,revision,?6 FROM holding_signal_timelines WHERE user_key=?1 AND ${accepted}`)
        .bind(user, key, captureId, book.date, slot, JSON.stringify(book)),
    ]);
    acceptedAt = saved.results?.[0]?.captured_at;
  }
  if (acceptedAt !== now) return { stored: false } as const;
  if (id) await drainMonitor(db, user, key, id);
  if (!regressed && marketOf(stock) === "US" && newUSCorrection(priorClose, snapshot.earnings, new Date(now))) {
    await finalizeMonitorEarnings(db, user, "US", new Date(now));
  }
  return { stored: true, dailyMissing: snapshot.risk?.dailyFetch === "error",
    quoteMissing: snapshot.risk?.realtimeFetch === "error", valuationBlocked: snapshot.quality.valuation !== "verified" };
}

export function candidateEvidence(feed: ScreenerFeed) {
  const { diagnostics: d } = feed;
  return {
    market: feed.market, tradeDate: feed.tradeDate, fetchedAt: feed.fetchedAt, source: feed.source,
    model: d.modelVersion, scanned: d.scannedCount, scored: d.analyzedCount, incomplete: d.incomplete,
    eligible: feed.market === "US" ? d.expandedQualityCount : d.scannedCount,
    failed: d.sampling?.failedHistory.length, excluded: d.sampling && d.sampling.shortHistory.length + d.sampling.basisExcluded.length,
    startedAt: d.round?.startedAt, expiresAt: d.round?.expiresAt, snapshotKind: d.round?.snapshotKind,
    resumed: !!d.resumedFrom, completedPages: d.round?.completedPages, totalPages: d.round?.totalPages,
    warnings: d.warnings, strategyEvidence: feed.strategyEvidence,
    rows: feed.opportunities.slice(0, 12).map(({ symbol, name, score, strategies, risk, reasons, risks,
      quoteEvidence, price, currency, scoreContributions, factorScores }) =>
      ({ symbol, name, score, strategies, risk, reasons, risks, quoteEvidence, price, currency, scoreContributions, factorScores })),
  };
}

export async function captureCandidates(db: D1Database, user: string, market: StockMarket, signal: AbortSignal,
  advance = advanceScan) {
  const deadline = createRequestDeadline(signal, 25_000);
  const key = "scan-" + market;
  const at = new Date().toISOString();
  const row = await db.prepare("SELECT payload,captured_at FROM monitor_snapshots WHERE user_key=? AND key=?")
    .bind(user, key).first<MonitorRow>();
  const prior = row && JSON.parse(row.payload);
  let progress = prior?.progress;
  let result;
  try {
    const now = new Date(at);
    const clock = monitorCadence(market, now);
    // A continuation freezes the old daily ceiling as well as the quote list.
    // After the close, even a still-valid checkpoint cannot reach today's bar.
    const crossedClose = market === "US" && progress
      && !sameUSScoreSession(prior.batch?.startedAt ?? prior.batch?.fetchedAt, now);
    if (crossedClose || (clock.active && !prior?.startedActive)) progress = undefined;
    const scan = await deadline.run(() => advance(db, user, market, deadline.signal, progress));
    const batch = candidateEvidence(scan.feed);
    const dates = market === "US" ? usScoreEvidence(batch.tradeDate, now) : null;
    if (dates && (dates.scoreDateStatus === "future" || (prior?.batch?.tradeDate
      && prior.batch.tradeDate > batch.tradeDate && prior.batch.tradeDate <= (dates.expectedTradeDate ?? "")))) {
      throw new Error("美股评分交易日异常，保留上次候选");
    }
    // Repeating a frozen stale benchmark never catches up. Preserve its date,
    // but retry a new sample instead of extending it with different-day rows.
    const lagging = dates?.scoreDateStatus === "lagging";
    const next = lagging ? undefined : scan.progress;
    // Keep only the previous version pointer. The original batches already
    // have a scoped /parts index, and this pointer must win the same CAS.
    const lastFinished = finishedRanking(prior);
    result = { status: next ? "scoring" : lagging || scan.pending || batch.incomplete ? "partial" : "ready",
      lastFinished,
      progress: next, parts: scan.parts, startedActive: monitorCadence(market, new Date(batch.fetchedAt)).active,
      batch: { ...batch, pending: scan.pending, version: scan.version, batches: scan.parts.length,
        incomplete: lagging || !!next || !!scan.pending || batch.incomplete,
        evidenceRecords: scan.feed.opportunities.length, evidencePath: "/api/ai/candidates?market=" + market + "&cursor=" + scan.version + ":0" } };
  } catch {
    const failures = (prior?.failures ?? 0) + 1;
    result = { ...prior, status: "unavailable", failures, progress: failures < 3 ? progress : undefined,
      batch: prior?.batch ?? null };
  } finally { deadline.dispose(); }
  await db.prepare(`INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES (?,?,0,?,?)
    ON CONFLICT(user_key,key) DO UPDATE SET captured_at=excluded.captured_at,payload=excluded.payload
    WHERE monitor_snapshots.captured_at=?`).bind(user, key, at, JSON.stringify(result), row?.captured_at ?? "").run();
}

export async function planMonitor(db: D1Database, user: string, now: Date, recover = false) {
  const { revision, stocks } = await positions(db, user);
  const current = await db.prepare(`SELECT key,revision,captured_at,delivery_id,
    CASE WHEN key LIKE 'scan-%' THEN json_object('continuing',json_type(payload,'$.progress')='object',
    'active',payload->>'startedActive','status',payload->>'status','stamp',payload->>'$.batch.fetchedAt','version',payload->>'$.batch.version',
    'startedAt',payload->>'$.batch.startedAt','tradeDate',payload->>'$.batch.tradeDate')
    WHEN key LIKE 'turnover-%' THEN payload->>'schedule'
    WHEN payload->>'retryFeed' = 1 THEN 'retry'
    ELSE json_type(payload,'$.quality.dayProfit') END AS payload FROM monitor_snapshots WHERE user_key=?`)
    .bind(user).all<MonitorRow>();
  const saved = new Map(current.results?.map(row => [row.key, row]));
  const previous = saved.get("heartbeat");
  const heartbeatDue = !previous || now.valueOf() - Date.parse(previous.captured_at) >= 30_000;
  if (heartbeatDue) {
    await db.prepare(`INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES (?,'heartbeat',0,?,'{}')
      ON CONFLICT(user_key,key) DO UPDATE SET captured_at=excluded.captured_at
      WHERE monitor_snapshots.captured_at<excluded.captured_at`).bind(user, now.toISOString()).run();
  }
  const due = new Set([...saved.values()].filter(row => row.delivery_id).map(row => row.key));
  const cadence = { CN: monitorCadence("CN", now), US: monitorCadence("US", now) };
  for (const stock of stocks) {
    const key = stockStorageKey(stock), row = saved.get(key);
    const elapsed = now.getTime() - Date.parse(row?.captured_at ?? "");
    if (recover || !row || !row.payload || row.revision !== revision || (row.payload === "retry" && elapsed >= 30_000)
      || elapsed >= cadence[marketOf(stock)].interval) due.add(key);
  }
  const scans = (["CN", "US"] as const).filter(market => {
    const row = saved.get("scan-" + market);
    if (!row) return true;
    const state = JSON.parse(row.payload);
    const elapsed = now.getTime() - Date.parse(row.captured_at);
    if (state.status === "unavailable") return elapsed >= (state.continuing ? 15_000 : 120_000);
    if (state.continuing || !state.version) return true;
    const { active, settling } = cadence[market];
    if (active && !state.active) return true;
    if (market === "US") {
      const dates = usScoreEvidence(state.tradeDate, now);
      if (dates.expectedTradeDate && !sameUSScoreSession(state.startedAt ?? state.stamp, now)) return true;
      if (dates.expectedTradeDate && dates.scoreDateStatus !== "aligned") {
        // Allow the provider to finish publishing. Never poll a market-wide
        // scan on every five-second scheduler tick while its source is late.
        return elapsed >= (settling ? 120_000 : 15 * 60_000);
      }
    }
    const interval = active ? 15 * 60_000 : 6 * 3600_000;
    return now.getTime() - Date.parse(state.stamp ?? row.captured_at) >= interval;
  });
  const since = new Date(now.getTime() - 120_000).toISOString();
  // Scores may change between planning ticks. Keep the original confirmation
  // window and direction, and never revive a withdrawn or reversed event.
  const notices = await db.prepare(`SELECT r.timeline_key AS id,r.stock_key AS stock,r.bar_time AS time,
    r.payload->>'label' AS label FROM holding_signal_records r
    LEFT JOIN signal_notices n ON n.user_key=r.user_key AND n.event_id=r.timeline_key
    WHERE r.user_key=?1 AND r.period='1m' AND r.first_confirmed_at >= ?2 AND r.first_confirmed_at <= ?3
      AND r.payload->>'state'='confirmed' AND r.payload->>'invalidatedTime' IS NULL AND n.event_id IS NULL
      AND r.payload->>'side' IN ('B','S')
      AND r.changes->>'$[0].from' = '' AND r.changes->>'$[0].backfill' IS NULL
      AND EXISTS (SELECT 1 FROM json_each(r.changes) c WHERE c.value->>'at'=r.first_confirmed_at
        AND c.value->>'barEndAt' >= ?2 AND c.value->>'barEndAt' <= r.first_confirmed_at
        AND c.value->>'backfill' IS NULL AND c.value->>'availableAt'>=r.first_confirmed_at
        AND c.value->>'availableAt'<=c.value->>'receivedAt' AND c.value->>'receivedAt' <= ?3
        AND substr(c.value->>'to',1,1)=r.payload->>'side' AND c.value->>'to' GLOB '[BS][0-9]* 已确认'
        AND NOT EXISTS (SELECT 1 FROM json_each(r.changes) later WHERE later.key>c.key
          AND (substr(later.value->>'to',1,1) IS NOT r.payload->>'side'
            OR later.value->>'to' NOT GLOB '[BS][0-9]* 已确认' OR later.value->>'invalidatedTime' IS NOT NULL)))
    ORDER BY r.first_confirmed_at LIMIT 50`).bind(user, since, now.toISOString()).all<{ id: string; stock: string }>();
  const active = new Set(stocks.map(stockStorageKey));
  const closes = heartbeatDue ? (["CN", "US"] as const).filter(market => closeDate(market, now)) : [];
  return { due: [...due], scans, closes, turnovers: planTurnovers(stocks, revision, saved, now),
    notices: notices.results?.filter(item => active.has(item.stock)) ?? [] };
}
