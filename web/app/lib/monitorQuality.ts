import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { equitySessionClose, equitySessionLabel } from "./equitySessions.ts";
import { describeSignalCoverage, type StoredSignalCoverage } from "./holdingSignalCoverage.ts";
import { minuteTiming } from "./holdingSignalLatency.ts";
import type { TimelineSignal } from "./holdingSignalTimeline.ts";
import { holdingsStorageKey, readPositionBook } from "./holdings.ts";
import type { PositionRow } from "./monitorStore.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { marketOf, stockStorageKey, type StockMarket } from "./security.ts";

type Snapshot = {
  key: string; revision: number; captured_at: string; date: string | null; eligible: number | null;
  daily: string | null; quote: string | null; valuation: string | null; pending: number;
};
type Delivery = {
  market: StockMarket; initial: string; confirmation: string | null;
  notified: string | null; withdrawn: number; recovered: number;
};

function deliverySummary(rows: Delivery[], now: Date) {
  const counts = { records: rows.length, confirmed: 0, onTime: 0, late: 0, unknown: 0, initial: 0, gap: 0,
    retried: 0, withdrawn: 0, recovered: 0, noticeOnTime: 0, noticeLate: 0, noticeUnknown: 0 };
  for (const row of rows) {
    if (!row.confirmation) continue;
    const first: TimelineSignal["changes"][number] = JSON.parse(row.initial);
    const confirmed: TimelineSignal["changes"][number] = JSON.parse(row.confirmation);
    if (!/^[BS]\d+ 已确认$/.test(confirmed.to)) continue;
    const notified = row.notified && Date.parse(row.notified) <= now.valueOf() ? row.notified : null;
    const timing = minuteTiming(Date.parse(first.barEndAt ?? ""), first, confirmed, notified);
    counts.confirmed++;
    counts[timing.status === "on-time" ? "onTime" : timing.status]++;
    if (timing.retried) counts.retried++;
    if (row.withdrawn) counts.withdrawn++;
    if (row.recovered) counts.recovered++;
    if (timing.noticeLate === null) counts.noticeUnknown++;
    else if (timing.noticeLate) counts.noticeLate++;
    else counts.noticeOnTime++;
  }
  return counts;
}

function coverageSummary(keys: string[], date: string, now: Date, evidence: Map<string, StoredSignalCoverage>) {
  const totals = { expected: 0, verified: 0, missing: 0, unknown: 0, withoutAudit: 0 };
  const gaps = new Map<string, { from: string; through: string; state: "unknown" | "missing"; count: number }>();
  let lastVerifiedThrough: string | null = null;
  for (const key of keys) {
    const row = evidence.get(key);
    const audited = row && Date.parse(row.observed_at) <= now.valueOf();
    if (!audited) totals.withoutAudit++;
    // Use a pre-open local time for empty audits. The coverage helper checks
    // the clock as well as the date when distinguishing missing from unknown.
    const { spans } = describeSignalCoverage(audited ? row : {
      stock_key: key, period: "1m", trade_date: date,
      observed_at: date + (key.startsWith("US:") ? "T12:00:00Z" : "T00:00:00Z"),
      evaluated: "{}", verified_through: "", events: "[]",
    }, now);
    for (const { from, through, state } of spans) {
      const slots = clockMinuteOfDay(through)! - clockMinuteOfDay(from)! + 1;
      totals.expected += slots;
      if (state === "missing" || state === "unknown") {
        totals[state] += slots;
        const id = [from, through, state].join("/");
        const group = gaps.get(id) ?? { from, through, state, count: 0 };
        group.count++;
        gaps.set(id, group);
      } else {
        totals.verified += slots;
        if (!lastVerifiedThrough || through > lastVerifiedThrough) lastVerifiedThrough = through;
      }
    }
  }
  return { ...totals, lastVerifiedThrough, gaps: [...gaps.values()].sort((a, b) => a.from.localeCompare(b.from)) };
}

function captures(market: StockMarket, date: string, keys: string[], snapshots: Map<string, Snapshot>,
  revision: number, now: Date) {
  const counts = { sampled: 0, dailyMissing: 0, quoteMissing: 0, valuationBlocked: 0, feedUnknown: 0,
    eligible: 0, failed: 0 };
  let lastEligibleAt: string | null = null;
  for (const key of keys) {
    const row = snapshots.get(key);
    if (!row || row.revision !== revision || !(Date.parse(row.captured_at) <= now.valueOf())
      || exchangeClock(market, new Date(row.captured_at)).date !== date) continue;
    counts.sampled++;
    if (row.daily === "error") counts.dailyMissing++;
    if (row.quote === "error") counts.quoteMissing++;
    if (row.valuation === "unavailable") counts.valuationBlocked++;
    if (!row.daily || !row.quote || !row.valuation) counts.feedUnknown++;
    if (row.daily === "error" || row.quote === "error") counts.failed++;
    if (row.date === date && row.eligible === 1) {
      counts.eligible++;
      if (!lastEligibleAt || row.captured_at > lastEligibleAt) lastEligibleAt = row.captured_at;
    }
  }
  return { ...counts, notCollected: keys.length - counts.sampled, lastEligibleAt };
}

// A single read snapshot. Neither the brief's latest 100 changes nor the UI
// page is a reliable denominator for an exchange day.
export async function readMonitorQuality(db: D1Database, user: string, now: Date) {
  const cn = exchangeClock("CN", now), us = exchangeClock("US", now);
  const [account, snapshots, coverage, signals] = await db.batch([
    db.prepare("SELECT value,revision FROM account_data WHERE user_key=? AND key=?").bind(user, holdingsStorageKey),
    db.prepare(`SELECT key, revision, captured_at, delivery_id IS NOT NULL AS pending, payload->>'date' AS date,
      payload->>'$.quality.minuteSignal' AS eligible, payload->>'$.quality.valuation' AS valuation,
      payload->>'$.risk.dailyFetch' AS daily, payload->>'$.risk.realtimeFetch' AS quote
      FROM monitor_snapshots WHERE user_key=? AND key NOT LIKE 'turnover-%' AND key NOT LIKE 'scan-%'`).bind(user),
    db.prepare(`SELECT stock_key, period, trade_date, observed_at, evaluated, verified_through, '[]' AS events
      FROM holding_signal_daily_coverage WHERE user_key=? AND period='1m'
      AND trade_date=CASE WHEN stock_key LIKE 'US:%' THEN ? ELSE ? END`).bind(user, us.date, cn.date),
    db.prepare(`SELECT CASE WHEN r.stock_key LIKE 'US:%' THEN 'US' ELSE 'CN' END AS market,
      r.changes->0 AS initial, n.notified_at AS notified,
      (SELECT value FROM json_each(r.changes) WHERE value->>'at'=r.first_confirmed_at
        AND value->>'to' GLOB '[BS][0-9]* 已确认' ORDER BY key LIMIT 1) AS confirmation,
      EXISTS(SELECT 1 FROM json_each(r.changes) WHERE value->>'at'>r.first_confirmed_at
        AND value->>'to' LIKE '% 已撤销') AS withdrawn,
      EXISTS(SELECT 1 FROM json_each(r.changes) WHERE value->>'recovered'=1) AS recovered
      FROM holding_signal_records r LEFT JOIN signal_notices n ON n.user_key=r.user_key AND n.event_id=r.timeline_key
      WHERE r.user_key=? AND r.period='1m' AND r.trade_date=CASE WHEN r.stock_key LIKE 'US:%' THEN ? ELSE ? END`)
      .bind(user, us.date, cn.date),
  ]);
  if (!account.results || !snapshots.results || !coverage.results || !signals.results) {
    throw new Error("盯盘质量证据读取不完整");
  }
  const book = account.results[0] as PositionRow | undefined;
  const active = readPositionBook(book?.value ?? null).active;
  const saved = new Map((snapshots.results as Snapshot[]).map(row => [row.key, row]));
  const audits = new Map((coverage.results as StoredSignalCoverage[]).map(row => [row.stock_key, row]));
  const heartbeat = saved.get("heartbeat")?.captured_at ?? null;
  const age = now.valueOf() - Date.parse(heartbeat ?? "");
  const markets = (["CN", "US"] as const).map(market => {
    const { date, time } = market === "CN" ? cn : us;
    const close = equitySessionClose(market, date);
    const keys = active.filter(stock => marketOf(stock) === market).map(stockStorageKey);
    const sessions = !close ? [] : market === "CN" ? ["09:30–11:30", "13:00–15:00"] : ["09:30–" + close.slice(0, 5)];
    const capture = captures(market, date, keys, saved, book?.revision ?? 0, now);
    const minutes = close ? coverageSummary(keys, date, now, audits) : null;
    const delivery = deliverySummary((signals.results as Delivery[]).filter(row => row.market === market), now);
    const status = close === undefined ? "日历未覆盖" : !close ? "休市" : !keys.length ? "无在持样本"
      : !minutes?.expected ? "尚无到期分钟" : capture.failed ? "采集失败" : !capture.sampled ? "未采集"
        : minutes.verified < minutes.expected ? "覆盖有缺口" : "到期分钟已核验";
    return { market, date, time, session: equitySessionLabel(market, date, time), sessions, status,
      positions: keys.length, capture, minutes, delivery };
  });
  return { format: "trendsight-monitor-quality-v1", asOf: now.toISOString(),
    monitor: { heartbeat, state: !heartbeat ? "未记录心跳" : age >= 0 && age <= 90_000 ? "心跳正常" : "心跳过期或异常",
      pending: [...saved.values()].filter(row => row.pending).length },
    markets, scope: [
      "按北京和美东当地日期统计。采集仅看当前持仓版本的当日最新快照，缺失历史成功时点无从追溯。",
      "覆盖按当前在持证券 × 已到期常规分钟计，包含页面及后台审计。缺记录为未知，补采可补齐覆盖，不能证明持续在线。",
      "送达统计当日全账户分钟记录，含自选。120 秒内账户首确接收与系统通知回执分列，无回执则送达未知。撤销、恢复、重传可重叠。",
    ] };
}
