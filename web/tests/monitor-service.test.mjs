import { Readable } from "node:stream";
import { verifySignalArchive } from "../scripts/verify-signal-archive.mjs";
import { signalArchive } from "../app/lib/signalArchive.ts";
import { explainSinaZeros } from "../app/lib/usMinuteMarket.ts";
import { minuteCoverage } from "../app/lib/minuteCoverage.ts";
import { advanceScan, candidatePage } from "../app/lib/monitorScan.ts";
import { sharedQuote, sharedDaily } from "../app/lib/marketSnapshotCache.ts";
import { pollInterval } from "../app/lib/marketCadence.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createHoldingSignalHandlers } from "../app/api/holding-signals/route.ts";
import { exportHoldingSignalCsv } from "../app/features/portfolio/holdingSignalCsv.ts";
import { parseCsvRecords } from "../app/lib/csv.ts";
import { evaluateHolding, monitorCadence } from "../app/lib/monitorMarket.ts";
import { captureCandidates, capturePosition, drainMonitor, planMonitor, candidateEvidence } from "../app/lib/monitorStore.ts";
import { usScoreDate } from "../app/lib/screenerSession.ts";
import { monitorBrief } from "../app/lib/monitorBrief.ts";
import { monitorService } from "../app/lib/monitorService.ts";
import { deliverSignals } from "../app/lib/signalDelivery.ts";
import { validReceipt } from "../app/lib/signalReceipt.ts";
import { holdingsStorageKey } from "../app/lib/holdings.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";

const date = "2026-12-21", key = "600000";
const time = value => date + "T" + value + ".000Z";
const now = time("01:34:12");
const position = { code: key, shares: 100, cost: 10, updatedAt: "2026-12-18T02:00:00.000Z" };
const buy = { side: "B", score: 4, state: "confirmed", price: 11, reasons: ["fixture"], atClose: false };
const bar = (time, signal = buy) => ({ date, time, provisional: false, signal });
const sample = { stockKey: key, period: "1m", observedAt: time("01:33:10"), availableAt: time("01:33:11"),
  source: "测试", audit: true, bars: [bar("09:31", null), bar("09:32")] };

function fixture(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const dir = new URL("../drizzle/", import.meta.url);
  for (const name of readdirSync(dir).filter(s => s.endsWith(".sql")).sort())
    sql.exec(readFileSync(new URL(name, dir), "utf8"));
  for (const id of ["alice", "bob"]) {
    sql.prepare("INSERT INTO users(id,email,display_name,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run(id, id + "@example.test", id, "-", now, now);
    sql.prepare("INSERT INTO account_data(user_key,key,value,mutation_id,updated_at) VALUES (?,?,?,?,?)")
      .run(id, holdingsStorageKey, JSON.stringify([position]), "init", now);
    sql.prepare("INSERT INTO holding_signal_timelines(user_key,started_at) VALUES (?,?)").run(id, time("01:28:00"));
  }
  const db = {
    prepare(text) {
      return { bind(...args) {
        const query = sql.prepare(text);
        const params = text.includes("?1") ? [Object.fromEntries(args.map((x,i) => ["?" + (i + 1), x]))] : args;
        return { run: () => query.run(...params), first: () => query.get(...params) ?? null,
          all: () => ({ results: query.all(...params) }) };
      } };
    },
    async batch(statements) {
      sql.exec("BEGIN");
      try {
        const result = statements.map(s => s.all());
        sql.exec("COMMIT");
        return result;
      } catch (error) { sql.exec("ROLLBACK"); throw error; }
    },
  };
  return { db, sql };
}

test("a same-side rescore preserves the notification window, latest label and single acknowledgement", async t => {
  const { db, sql } = fixture(t);
  async function observe(signal, stamp) {
    const observedAt = time(stamp);
    const input = { ...sample, observedAt, availableAt: observedAt, bars: [bar("09:31", null), bar("09:32", signal)] };
    assert.ok(await deliverSignals(db, "alice", crypto.randomUUID(), [input], observedAt));
    return (await planMonitor(db, "alice", new Date(observedAt))).notices;
  }
  const [first] = await observe(buy, "01:32:12");
  assert.equal(first.label, "B4 已确认");
  const second = await observe({ ...buy, score: 5 }, "01:32:14");
  assert.deepEqual(second.map(row => [row.id, row.label]), [[first.id, "B5 已确认"]]);
  assert.equal(sql.prepare("SELECT first_confirmed_at FROM holding_signal_records").get().first_confirmed_at, time("01:32:12"));
  assert.equal((await planMonitor(db, "alice", new Date(time("01:34:01")))).notices.length, 0, "bar expired");
  const token = "a".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_WRITER_SHA256: createHash("sha256").update(token).digest("hex") };
  for (const stamp of ["01:32:15", "01:32:16"]) {
    const request = new Request("http://127.0.0.1/api/monitor/tick?notified=" + encodeURIComponent(first.id), {
      method: "POST", headers: { Authorization: "Bearer " + token, "X-Notice-Time": time(stamp) },
    });
    assert.equal((await monitorService(request, env)).status, 200);
  }
  assert.deepEqual(sql.prepare("SELECT notified_at FROM signal_notices").all().map(row => row.notified_at), [time("01:32:15")]);
  assert.deepEqual(await observe({ ...buy, score: 6 }, "01:32:17"), []);
});

test("notifications exclude backfill, invalidation, reversal and a withdrawn event that later returns", async t => {
  for (const changed of [null, { ...buy, side: "S" }]) {
    const { db, sql } = fixture(t);
    async function observe(signal, stamp) {
      const observedAt = time(stamp);
      const input = { ...sample, observedAt, availableAt: observedAt, bars: [bar("09:31", null), bar("09:32", signal)] };
      assert.ok(await deliverSignals(db, "alice", crypto.randomUUID(), [input], observedAt));
      return (await planMonitor(db, "alice", new Date(observedAt))).notices.length;
    }
    assert.equal(await observe(buy, "01:32:12"), 1);
    sql.exec("UPDATE holding_signal_records SET changes=json_set(changes,'$[0].backfill','gap')");
    assert.equal((await planMonitor(db, "alice", new Date(time("01:32:13")))).notices.length, 0);
    sql.exec("UPDATE holding_signal_records SET changes=json_remove(changes,'$[0].backfill'), payload=json_set(payload,'$.invalidatedTime','09:35')");
    assert.equal((await planMonitor(db, "alice", new Date(time("01:32:13")))).notices.length, 0);
    sql.exec("UPDATE holding_signal_records SET payload=json_remove(payload,'$.invalidatedTime')");
    assert.equal(await observe(changed, "01:32:14"), 0);
    assert.equal(await observe(buy, "01:32:15"), 0);
  }
});

test("reader keeps the original confirmation trace across revisions and notice-only increments", async t => {
  const { db, sql } = fixture(t);
  async function observe(signal, stamp, evaluated, queued, received, retried = false) {
    const input = { ...sample, observedAt: time(stamp), evaluatedAt: time(evaluated), availableAt: time(queued),
      bars: [bar("09:31", null), { ...bar("09:32", signal), provisional: signal.state === "forming" }] };
    assert.ok(await deliverSignals(db, "alice", crypto.randomUUID(), [input], time(received), retried));
  }
  await observe({ ...buy, state: "forming" }, "01:32:01", "01:32:02", "01:32:03", "01:32:04");
  await observe(buy, "01:32:10", "01:32:11", "01:32:12", "01:32:14", true);
  const read = after => monitorBrief(db, "alice", new Date(now), after);
  const prior = await read("0");
  const event = prior.signals.changes.at(-1);
  assert.equal(prior.signals.changes[0].timing.firstConfirmedAt, null, "forming change cannot use later confirmation");
  assert.equal(event.timing.firstSeenAt, time("01:32:01"));
  assert.equal(event.timing.firstEvaluatedAt, time("01:32:02"));
  assert.equal(event.timing.firstSeenToCalculationMs, 1000);
  assert.equal(event.timing.retried, true);
  assert.equal(event.timing.notifiedAt, null);
  const writer = "e".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_WRITER_SHA256: createHash("sha256").update(writer).digest("hex") };
  const acknowledge = stamp => monitorService(new Request(
    "http://127.0.0.1/api/monitor/tick?notified=" + encodeURIComponent(event.eventId), {
      method: "POST", headers: { Authorization: "Bearer " + writer, "X-Notice-Time": time(stamp) },
    }), env);
  assert.equal((await acknowledge("01:32:13")).status, 400, "before account receipt");
  assert.equal((await acknowledge("01:32:15")).status, 200);
  const notice = await read(prior.signals.next);
  assert.equal(notice.signals.changes.length, 0);
  assert.equal(notice.notices[0].eventId, event.eventId);
  await observe({ ...buy, score: 5 }, "01:34:01", "01:34:02", "01:34:03", "01:34:04");
  const latest = (await read(prior.signals.next)).signals.changes[0];
  assert.equal(latest.retried, false);
  assert.equal(latest.timing.retried, true);
  assert.equal(latest.timing.status, "on-time");
  assert.equal(latest.timing.evaluatedAt, time("01:32:11"));
  assert.equal(latest.timing.triggerToReceiptMs, 14_000);
  assert.equal(latest.timing.receiptToNoticeMs, 1000);
  sql.exec("DELETE FROM signal_notices; UPDATE holding_signal_records SET changes=json_set(changes,'$[0].backfill','gap')");
  assert.equal((await planMonitor(db, "alice", new Date(time("01:32:20")))).notices.length, 0);
  assert.equal((await read("0")).signals.changes.at(-1).timing.status, "gap");
});

test("account-bound key and receipt, duplicate retry and payload substitution", async t => {
  const { db, sql } = fixture(t);
  let user = "alice";
  const handler = createHoldingSignalHandlers({ identifyUser: async () => user, getDatabase: async () => db, now: () => now });
  const post = payload => handler.POST(new Request("https://example.test/api/holding-signals", {
    method: "POST", headers: { Origin: "https://example.test" }, body: JSON.stringify({ userId: user, ...payload }),
  }));
  const key = async () => (await (await post({ transportKey: true })).json()).secret;
  const secret = await key();
  assert.equal(atob(secret).length, 32);
  assert.equal(await key(), secret);
  const deliveryId = crypto.randomUUID();
  const receipt = await (await post({ deliveryId, observations: [sample] })).json();
  assert.ok(validReceipt(receipt, user, deliveryId));
  assert.equal(validReceipt(receipt, "bob", deliveryId), false);
  const retry = await (await post({ deliveryId, observations: [{ ...sample, retried: true }] })).json();
  assert.deepEqual(retry, receipt);
  assert.equal((await post({ deliveryId, observations: [{ ...sample, source: "不同内容" }] })).status, 400);
  assert.equal(sql.prepare("SELECT revision FROM holding_signal_timelines WHERE user_key='alice'").get().revision, 1);
  user = "bob";
  assert.notEqual(await key(), secret);
  assert.equal((await post({ userId: "alice", deliveryId, observations: [sample] })).status, 401);
  assert.equal((await post({ deliveryId, observations: [sample] })).status, 200);
  assert.equal(sql.prepare("SELECT count(*) n FROM signal_receipts").get().n, 2);
});

test("a failed D1 batch rolls back the receipt, restart drains even after position removal, lost ACK cannot bump revision", async t => {
  const { db, sql } = fixture(t);
  const collect = async () => ({ observations: [sample], snapshot: { date, time: "09:34", fetchedAt: now,
    quality: { minuteSignal: true }, evidence: {} } });
  sql.exec("CREATE TRIGGER offline BEFORE INSERT ON holding_signal_records BEGIN SELECT RAISE(ABORT,'offline'); END");
  await assert.rejects(capturePosition(db, "alice", key, new AbortController().signal, collect), /offline/);
  const queued = sql.prepare("SELECT pending,delivery_id FROM monitor_snapshots").get();
  assert.ok(queued.pending);
  assert.equal(sql.prepare("SELECT count(*) n FROM signal_receipts").get().n, 0);
  sql.exec("DROP TRIGGER offline; UPDATE account_data SET revision=2,value='[]'");
  assert.deepEqual((await planMonitor(db, "alice", new Date(now))).due, [key]);
  await drainMonitor(db, "alice", key);
  assert.equal(sql.prepare("SELECT pending FROM monitor_snapshots").get().pending, null);
  sql.prepare("UPDATE monitor_snapshots SET pending=?,delivery_id=?").run(queued.pending, queued.delivery_id);
  await drainMonitor(db, "alice", key);
  const brief = await monitorBrief(db, "alice", new Date(now), null);
  assert.equal(brief.signals.revision, 1);
  assert.equal(brief.signals.changes[0].retried, true);
  assert.equal(brief.signals.changes[0].availableAt, JSON.parse(queued.pending)[0].availableAt);
  assert.equal(brief.holdings.length, 0);
});

test("incremental cursor retains batch ties, later reversal of state and notification receipts without marking read", async t => {
  const { db, sql } = fixture(t);
  const bars = Array.from({ length: 105 }, (_, i) => {
    const minute = i + 571;
    return bar(String(Math.floor(minute / 60)).padStart(2,"0") + ":" + String(minute % 60).padStart(2,"0"));
  });
  const observedAt = time("03:25:00");
  await deliverSignals(db, "alice", crypto.randomUUID(), [{ ...sample, observedAt, availableAt: observedAt, bars }], observedAt);
  const first = await monitorBrief(db, "alice", new Date(observedAt), "0");
  assert.equal(first.signals.changes.length, 100);
  assert.equal(first.signals.hasMore, true);
  await deliverSignals(db, "alice", crypto.randomUUID(), [{ ...sample, observedAt: time("03:26:00"), bars: [bar("09:31", null)] }], time("03:26:01"));
  const next = await monitorBrief(db, "alice", new Date(time("03:27:00")), first.signals.next);
  assert.equal(next.signals.changes.length, 6);
  assert.equal(next.signals.hasMore, false);
  assert.match(next.signals.changes.at(-1).to, /撤销/);
  assert.equal(new Set([...first.signals.changes, ...next.signals.changes].map(row => row.cursor)).size, 106);
  assert.equal(next.signals.changes.at(-1).firstConfirmedAt, observedAt);
  assert.equal(next.signals.changes.at(-1).notifiedAt, null);
  assert.equal((await monitorBrief(db, "bob", new Date(now), null)).signals.changes.length, 0);
  assert.equal(sql.prepare("SELECT max(read_through) n FROM holding_signal_timelines").get().n, 0);
});

test("loopback service strictly separates read, collect, browser sessions and notification timestamps", async t => {
  const { db } = fixture(t);
  const digest = value => createHash("sha256").update(value).digest("hex");
  const read = "a".repeat(64), write = "b".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_READER_SHA256: digest(read), MONITOR_WRITER_SHA256: digest(write) };
  const api = (path, token, method = "GET", headers = {}, host = "127.0.0.1") => monitorService(
    new Request("http://" + host + path, { method, headers: { Authorization: "Bearer " + token, ...headers } }), env);
  const summary = "/api/ai/brief", trigger = "/api/monitor/tick";
  assert.equal((await api(summary, read, "POST")).status, 405);
  assert.equal((await api(summary, write)).status, 401);
  assert.equal((await api(summary, read, "GET", { Cookie: "ts_session=other" })).status, 401);
  assert.equal((await api(trigger, read, "POST")).status, 401);
  assert.equal((await api(summary, read, "GET", {}, "example.test")).status, 404);
  assert.equal((await api(summary + "?user=bob", read)).status, 400);
  assert.equal((await api(summary + "?after=NaN", read)).status, 400);
  await deliverSignals(db, "alice", crypto.randomUUID(), [sample], now);
  const response = await api(summary, read);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const brief = await response.json();
  assert.equal(brief.holdings[0].snapshot, null);
  const change = brief.signals.changes[0];
  assert.deepEqual([change.triggeredAt, change.firstConfirmedAt, change.availableAt, change.receivedAt, change.notifiedAt],
    [time("01:32:00"), sample.observedAt, sample.availableAt, now, null]);
  const ack = trigger + "?notified=" + encodeURIComponent(change.eventId);
  const { GET } = createHoldingSignalHandlers({ getDatabase: async () => db, identifyUser: async () => "alice" });
  const timeline = async () => (await GET(new Request("http://localhost/api/holding-signals?userId=alice"))).json();
  const before = await timeline();
  assert.equal((await api(ack, read, "POST", { "X-Notice-Time": now })).status, 401);
  assert.equal((await api(ack, write, "POST", { "X-Notice-Time": time("01:30:00") })).status, 400);
  assert.equal((await api(ack, write, "POST", { "X-Notice-Time": now })).status, 200);
  const delta = await (await api(summary + "?after=" + encodeURIComponent(brief.signals.next), read)).json();
  assert.equal(delta.signals.changes.length, 0);
  assert.deepEqual(delta.notices, [{ eventId: change.eventId, notifiedAt: now }]);
  const updated = await timeline();
  assert.equal(updated.records[0].notifiedAt, now);
  assert.equal(updated.revision, before.revision);
  assert.equal(updated.unread, before.unread);
  assert.notEqual(updated.version, before.version);
  const csv = parseCsvRecords(exportHoldingSignalCsv(updated, {}));
  assert.equal(csv[6][csv[5].indexOf("通知送达（UTC）")], now);
});

test("mid-flight position changes discard stale captures and stale revisions hide old snapshots", async t => {
  const { db, sql } = fixture(t);
  const capture = async () => ({ observations: [], snapshot: { date, fetchedAt: now, time: "09:34:10",
    evidence: {}, quality: { minuteSignal: false } } });
  const signal = new AbortController().signal;
  await capturePosition(db, "alice", key, signal, capture);
  await capturePosition(db, "alice", key, signal, async () => {
    sql.exec("UPDATE account_data SET revision=revision+1");
    return { ...await capture(), observations: [sample] };
  });
  const brief = await monitorBrief(db, "alice", new Date(now), null);
  assert.equal(brief.holdings[0].snapshot, null);
  assert.equal(brief.signals.revision, 0);
  assert.deepEqual((await planMonitor(db, "alice", new Date(now))).due, [key]);
});

test("the trading clock slows for lunch, US holidays and early closes and uses daylight saving", () => {
  const interval = (market, iso) => monitorCadence(market, new Date(iso)).interval;
  assert.equal(interval("CN", now), 15000);
  assert.equal(interval("CN", time("04:10:00")), 900000);
  assert.equal(interval("US", "2026-12-24T18:10:00Z"), 60000);
  assert.equal(interval("US", "2026-12-25T16:00:00Z"), 900000);
  assert.equal(interval("US", "2026-07-01T13:35:00Z"), 15000);
});

test("US reader measures the extended trade clock independently of captures and verified regular valuations", async t => {
  const { db, sql } = fixture(t);
  const stock = { ...position, code: "SOXL", market: "US", currency: "USD" };
  const at = "2026-12-29T09:16:30.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  sql.prepare("UPDATE account_data SET value=? WHERE user_key='alice'").run(JSON.stringify([stock]));
  const quote = { code: "SOXL", date: "2026-12-28", time: "16:00:00", price: 39.64, previousClose: 38.77,
    fetchedAt: at, source: "常规报价", quoteKind: "delayed", minuteCandles: [], minuteStatus: "error" };
  const usExtended = { date: "2026-12-29", time: "04:16:00", session: "盘前", price: 39.19, source: "交易场所末笔",
    volumeVerified: false, tradedAt: "2026-12-29T09:16:00.000Z", fetchedAt: "2026-12-29T09:16:20.000Z" };
  const observe = async ext => {
    await capturePosition(db, "alice", "US:SOXL", new AbortController().signal, async () =>
      evaluateHolding(stock, { ...quote, fetchedAt: new Date().toISOString(), usExtended: ext }, null, new Date()));
    return monitorBrief(db, "alice", new Date(), null);
  };
  const missing = await observe(undefined);
  assert.equal(missing.counts.fresh, 0);
  assert.equal(missing.counts.valuations, 1);
  const reader = missing.holdings[0];
  assert.equal(reader.marketSession, "盘前");
  assert.equal(reader.session, "常规盘");
  assert.equal(reader.sessionQuote.price, null);
  assert.equal(reader.stale, true);
  assert.equal(reader.captureStale, false);
  const live = await observe(usExtended);
  assert.equal(live.counts.extendedFresh, 1);
  assert.equal(live.holdings[0].sessionQuote.price, 39.19);
  assert.equal(live.holdings[0].sessionQuote.tradedAt, usExtended.tradedAt);
  assert.equal(live.holdings[0].snapshot.price, 39.64);
  assert.equal(live.holdings[0].snapshot.profit, null);
  t.mock.timers.tick(60_000);
  assert.deepEqual((await planMonitor(db, "alice", new Date())).due, ["US:SOXL"]);
  t.mock.timers.tick(31_000);
  const late = await observe({ ...usExtended, fetchedAt: new Date().toISOString() });
  assert.equal(late.holdings[0].sessionQuote.ageSeconds, 121);
  assert.equal(late.holdings[0].stale, true);
  assert.equal(late.holdings[0].regularStale, false);
  assert.equal(late.counts.valuations, 1);
  assert.equal(late.counts.extendedFresh, 0);
  const unverified = await observe({ ...usExtended, time: "04:17:00", tradedAt: undefined, fetchedAt: new Date().toISOString() });
  assert.equal(unverified.holdings[0].sessionQuote.tradedAt, null);
  assert.equal(unverified.holdings[0].stale, true);
});

test("same-session entry uses actual purchase cost; a gap blocks minute signals but keeps valuation and book", () => {
  const previous = { date: "2026-12-18", open: 9, high: 10, low: 8, close: 10, volume: 10000 };
  const daily = { history: { code: key, priceBasis: "不复权", covered: true, dataAt: previous.date,
    observedAt: date + " 09:34:11", source: "fixture", bars: new Map([[previous.date,previous]]) }, candles: [previous], guides: [] };
  const stock = { ...position, cost: 10.8, updatedAt: now, trades: [{ date, side: "buy", before: 0, shares: 100, price: 10.8, priorCost: 0 }] };
  const quote = { code: key, date, time: "09:34:10", fetchedAt: now, marketStatus: "交易中", price: 11, previousClose: 10,
    volume: 500, open: 10, high: 11, low: 10, amount: 5200, change: 1, changePct: 10, source: "报价",
    bids: [{ level: 1, price: 10.99, volume: 100 }], asks: [{ level: 1, price: 11, volume: 200 }],
    minuteStatus: "ready", minuteCandles: ["09:31", "09:32", "09:33", "09:34"].map(time =>
      ({ time, open: 10, high: 11, low: 10, close: 11, volume: 100, amount: 1100 })) };
  const good = evaluateHolding(stock, quote, daily, new Date(now));
  assert.equal(good.snapshot.quality.minuteSignal, true);
  assert.equal(good.observations[0].bars.at(-1).provisional, true);
  const gap = evaluateHolding(stock, { ...quote, minuteCandles: quote.minuteCandles.filter(bar => bar.time !== "09:32") }, daily, new Date(now));
  assert.equal(gap.snapshot.profit, 20);
  assert.equal(gap.snapshot.quality.valuation, "verified");
  assert.equal(gap.snapshot.quality.book, "observed");
  assert.equal(gap.snapshot.quality.minuteSignal, false);
  assert.equal(gap.observations.length, 0);
});

test("reader rejects old and newly captured same-day balances without sacrificing the quote or inventing fills", async t => {
  const { db, sql } = fixture(t);
  const stock = { ...position, origin: "csv", shares: 800, updatedAt: now };
  const previous = { date: "2026-12-18", open: 44, high: 45, low: 43, close: 44.22, volume: 10000 };
  const daily = { history: { code: key, priceBasis: "不复权", covered: true, dataAt: previous.date,
    observedAt: date + " 09:34:11", source: "fixture", bars: new Map([[previous.date, previous]]) }, candles: [previous], guides: [] };
  const quote = { code: key, date, time: "09:34:10", fetchedAt: now, marketStatus: "交易中", price: 44.75, previousClose: 44.22,
    volume: 500, open: 44, high: 45, low: 43, amount: 22000, change: .53, changePct: 1.2, source: "报价",
    bids: [], asks: [], minuteStatus: "error", minuteCandles: [] };
  const { snapshot } = evaluateHolding(stock, quote, daily, new Date(now));
  assert.equal(snapshot.quality.valuation, "verified");
  assert.equal(snapshot.quality.dayProfit, "unavailable");
  assert.equal(snapshot.profit, null);
  assert.equal(snapshot.estimatedProfit, null);
  assert.equal(snapshot.attribution.unexplainedShares, null);
  const confirmed = { ...stock, trades: [{ date, side: "buy", shares: 200, price: 44.77, before: 600, priorCost: 42 }] };
  const filled = evaluateHolding(confirmed, quote, daily, new Date(now)).snapshot;
  assert.equal(filled.quality.dayProfit, "verified");
  assert.equal(filled.profit.toFixed(2), "314.00");
  assert.equal(filled.attribution.bought, 200);
  const legacy = { ...snapshot, attribution: undefined, quality: { ...snapshot.quality, dayProfit: "verified" }, profit: 424 };
  sql.prepare("UPDATE account_data SET value=? WHERE user_key='alice' AND key=?").run(JSON.stringify([stock]), holdingsStorageKey);
  sql.prepare("INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload) SELECT user_key,?,revision,?,? FROM account_data WHERE user_key='alice' AND key=?")
    .run(key, now, JSON.stringify(legacy), holdingsStorageKey);
  const brief = await monitorBrief(db, "alice", new Date(now), null);
  assert.equal(brief.counts.valuations, 1);
  assert.equal(brief.counts.dayProfits, 0);
  assert.equal(brief.holdings[0].snapshot.profit, null);
  assert.equal(brief.holdings[0].snapshot.attribution.basis, "unexplained");
});

test("synthetic SOXL close dispute preserves minute evidence while blocking all signal issuance", () => {
  const date = "2026-12-24", at = date + "T18:04:00.000Z";
  const stock = { ...position, code: "SOXL", market: "US", currency: "USD" };
  const bar = { date, open: 39, high: 40, low: 37, close: 38.84, volume: 3000 };
  const prior = { ...bar, date: "2026-12-23", close: 39 };
  const daily = { history: { code: stock.code, priceBasis: "不复权", covered: true, dataAt: date,
    observedAt: date + " 13:03:00", source: "日线", bars: new Map([[prior.date, prior],[date, bar]]) }, candles: [prior,bar], guides: [] };
  const quote = { ...bar, code: stock.code, time: "13:00:00", price: 38.77, previousClose: 39,
    source: "独立报价", fetchedAt: at, quoteKind: "delayed", minuteSource: usMinuteSources.sina, minuteStatus: "ready",
    minuteCandles: Array.from({length: 210}, (_,i) => {
      const m = i + 571;
      return { ...bar, time: String(Math.floor(m / 60)).padStart(2,"0")+":"+String(m % 60).padStart(2,"0"), amount: 3000 };
    }) };
  const { observations, snapshot } = evaluateHolding(stock, quote, daily, new Date(at));
  assert.equal(snapshot.quality.continuous, true);
  assert.equal(snapshot.evidence.close.conflict, true);
  assert.equal(snapshot.rawPrice, 38.77);
  assert.equal(snapshot.evidence.close.dailyPrice, 38.84);
  assert.equal(snapshot.profit, null);
  assert.equal(observations.length, 0);
});

test("candidate snapshot exposes model, actual scoring scope and evidence without session tokens", () => {
  const batch = candidateEvidence({ market: "CN", diagnostics: { modelVersion: "v3", scannedCount: 3186,
    analyzedCount: 36, incomplete: true, round: { token: "hidden" } }, opportunities: [{ symbol: key, reasons: ["test"] }] });
  assert.equal(batch.scored, 36);
  assert.deepEqual(batch.rows[0].reasons, ["test"]);
  assert.equal(JSON.stringify(batch).includes("hidden"), false);
});

test("US score day advances strictly after the regular or early close and skips holidays", () => {
  for (const [clock, expected] of [
    ["2026-12-24T18:00:00.999Z", "2026-12-23"], ["2026-12-24T18:00:01Z", "2026-12-24"],
    ["2026-12-25T21:01:00Z", "2026-12-24"], ["2026-12-27T21:01:00Z", "2026-12-24"],
    ["2026-12-28T14:28:01Z", "2026-12-24"], ["2026-12-28T21:00:00Z", "2026-12-24"],
    ["2026-12-28T21:00:01Z", "2026-12-28"], ["2026-12-29T06:00:00Z", "2026-12-28"],
    ["2026-07-01T20:00:00Z", "2026-06-30"], ["2026-07-01T20:00:01Z", "2026-07-01"],
    ["2099-12-28T21:01:00Z", null],
  ]) assert.equal(usScoreDate(new Date(clock)), expected, clock);
});

test("US monitor reopens Dec 24 scores after Dec 28 close, backs off for late data and keeps verified dates", async t => {
  const { db } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T20:59:00Z") });
  const due = async () => (await planMonitor(db, "alice", new Date())).scans.includes("US");
  const brief = async () => (await monitorBrief(db, "alice", new Date(), null)).candidates.find(r => r.market === "US");
  const capture = async (tradeDate, more = false) => captureCandidates(db, "alice", "US", new AbortController().signal,
    async (_db, _user, _market, _signal, progress) => {
      assert.equal(progress, undefined, "do not resume an earlier score day");
      const fetchedAt = new Date().toISOString();
      return { version: fetchedAt, parts: ["first"], pending: Number(more),
        progress: more ? { parts: ["first"], expiresAt: new Date(Date.now() + 300000).toISOString() } : undefined,
        feed: { market: "US", tradeDate, fetchedAt, opportunities: [],
          diagnostics: { modelVersion: "fixture", incomplete: false, round: { startedAt: fetchedAt } } } };
    });
  await capture("2026-12-24");
  assert.equal((await brief()).scoreDateStatus, "aligned");
  t.mock.timers.tick(60_000);
  assert.equal(await due(), false, "do not request an unfinished close");
  t.mock.timers.tick(1000);
  assert.equal(await due(), true, "do not wait the six-hour off-hours interval");
  const old = await brief();
  assert.equal(old.expectedTradeDate, "2026-12-28");
  assert.equal(old.scoreDateStatus, "lagging");
  assert.equal(old.batch.tradeDate, "2026-12-24");
  assert.equal(old.stale, true);
  await capture("2026-12-24", true);
  assert.equal((await brief()).status, "partial");
  t.mock.timers.tick(119_999);
  assert.equal(await due(), false);
  t.mock.timers.tick(1);
  assert.equal(await due(), true);
  await capture("2026-12-28");
  const updated = await brief();
  assert.equal(updated.batch.tradeDate, "2026-12-28");
  assert.equal(updated.scoreDateStatus, "aligned");
  assert.equal(updated.stale, false);
  assert.equal(await due(), false);
  t.mock.timers.tick(5_000);
  await capture("2026-12-24");
  const regressed = await brief();
  assert.equal(regressed.status, "unavailable");
  assert.deepEqual(regressed.batch, updated.batch);
  assert.equal(regressed.stale, true);
});

test("a still-valid US checkpoint from before the close cannot continue a previous-day ranking", async t => {
  const { db } = fixture(t);
  const stamp = "2026-12-24T17:59:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T18:00:01Z") });
  await db.prepare("INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES (?,?,?,?,?)")
    .bind("alice", "scan-US", 0, stamp, JSON.stringify({ status:"scoring", startedActive:true,
      progress:{parts:["old"],expiresAt:"2026-12-24T18:04:00.000Z"},
      batch:{version:"old",tradeDate:"2026-12-23",fetchedAt:stamp} })).run();
  let checkpoint = "not called";
  await captureCandidates(db, "alice", "US", new AbortController().signal, async (...args) => {
    checkpoint = args[4];
    throw new Error("source offline");
  });
  assert.equal(checkpoint, undefined);
  const us = (await monitorBrief(db, "alice", new Date(), null)).candidates.find(r => r.market === "US");
  assert.equal(us.batch.tradeDate, "2026-12-23");
  assert.equal(us.status, "unavailable");
  t.mock.timers.tick(15_000);
  assert.equal((await planMonitor(db, "alice", new Date())).scans.includes("US"), false,
    "the discarded checkpoint must not cause an immediate continuation retry");
});

test("price remains available without return evidence, only estimates use the unverified price change", () => {
  const data = evaluateHolding(position, { code: key, date, time: "09:34:10", fetchedAt: now, marketStatus: "交易中",
    price: 11, previousClose: 10, volume: 500, open: 10, high: 11, low: 10, amount: 5200, change: 1,
    changePct: 10, source: "报价", bids: [], asks: [], minuteStatus: "error", minuteCandles: [] }, null, new Date(now));
  assert.equal(data.snapshot.quality.valuation, "verified");
  assert.equal(data.snapshot.quality.dayProfit, "provisional");
  assert.equal(data.snapshot.profit, null);
  assert.equal(data.snapshot.estimatedProfit, 100);
  assert.equal(data.snapshot.price, 11);
  assert.deepEqual(data.observations, []);
});

test("raw reader covers pre-revision records and mixed histories without inventing cursor entries", async t => {
  const { db, sql } = fixture(t);
  await deliverSignals(db, "alice", crypto.randomUUID(), [sample], now);
  sql.exec(`UPDATE holding_signal_records SET changes=json_insert(changes,'$[#]',json('{"to":"original"}'));
    INSERT INTO holding_signal_records(user_key,stock_key,period,trade_date,bar_time,timeline_key,payload,changes,updated_at,revision)
    VALUES ('alice','600001','1m','2026-12-18','11:00','legacy','{}','[{"to":"legacy"}]','2026-12-18',0)`);
  const reader = "a".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_READER_SHA256: createHash("sha256").update(reader).digest("hex") };
  const request = (path, token = reader) => monitorService(new Request("http://127.0.0.1/api/ai/" + path, {
    headers: { Authorization: "Bearer " + token },
  }), env);
  for (const path of ["history", "candidates?market=CN"]) {
    assert.equal((await request(path, "b".repeat(64))).status, 401);
    assert.equal((await request(path + (path.includes("?") ? "&" : "?") + "user=bob")).status, 400);
  }
  const { signals } = await (await request("brief?after=0")).json();
  assert.equal(signals.changes.length, 1);
  assert.deepEqual(signals.history, { records: 2, versionedRecords: 1, missingRecords: 1, mixedRecords: 1,
    missingChanges: 2, versionedChanges: 1, complete: false, coverageGroups: 1, minuteGroups: 2, unknownMinuteGroups: 1,
    note: signals.history.note, snapshot: "/api/ai/history" });
  const { page, next } = await (await request("history")).json();
  assert.equal(page.rows.length, 2);
  assert.equal(page.rows.find(row => row.timeline_key === "legacy").changes, '[{"to":"legacy"}]');
  assert(!page.rows.some(row => "user_key" in row));
  assert.equal((await signalArchive(db, "bob", next)).status, 409);
  assert.equal((await request("history?cursor=bad")).status, 400);
  assert.equal((await request("history?cursor=" + next)).status, 200);
  sql.exec("UPDATE holding_signal_timelines SET revision=revision+1 WHERE user_key='alice'");
  assert.equal((await request("history?cursor=" + next)).status, 409);
  assert.equal(sql.prepare("SELECT max(read_through) n FROM holding_signal_timelines").get().n, 0);
});

test("server export binds all pages, detects corruption, truncation, account changes and mid-stream drift", async t => {
  const { db, sql } = fixture(t);
  await deliverSignals(db, "alice", crypto.randomUUID(), [sample], now);
  const { GET } = createHoldingSignalHandlers({ getDatabase: async () => db, identifyUser: async () => "alice" });
  const archive = (id = "alice") => GET(new Request("http://localhost/api/holding-signals?archive=1&userId=" + id));
  assert.equal((await archive("bob")).status, 401);
  assert.equal((await archive("alice&scope=today")).status, 400);
  const response = await archive();
  assert.match(response.headers.get("Content-Disposition"), /attachment/);
  const text = await response.text();
  const verify = body => verifySignalArchive(Readable.from([body]));
  const manifest = await verify(text);
  assert.equal(manifest.holding_signal_records, 1);
  assert.equal(manifest.pages, 3);
  await assert.rejects(verify(text.replace(key,"600999")));
  await assert.rejects(verify(text.split("\n").slice(0,-2).join("\n")));
  const pending = await archive();
  sql.exec("UPDATE holding_signal_timelines SET read_through=1 WHERE user_key='alice'");
  await assert.rejects(verify(await pending.text()));
});

test("Sina minute starts explain zeros without filling bars, extending a half day, or accepting a contradictory source", () => {
  const date = "2026-12-24";
  const primary = { date, code: "THIN", source: usMinuteSources.sina, fetchedAt: date + "T18:01:00Z", noTradeMinutes: [],
    candles: ["09:31", "13:00"].map(time => ({ time, close: 2, volume: 100 })) };
  const row = { first_min: [date, "09:30:00", "1.9", "2", 100],
    other_min: Array.from({ length: 390 }, (_,i) => [2, i === 208 ? 100 : 0]) };
  const read = () => explainSinaZeros(JSON.stringify({ minline_1: [row] }), "THIN", primary);
  const data = read();
  assert.equal(data.candles, primary.candles);
  assert.equal(data.noTradeMinutes.length, 208);
  const coverage = minuteCoverage("US", { ...data, time: "13:00", minuteCandles: data.candles });
  assert.deepEqual([coverage.expected,coverage.traded,coverage.noTrade,coverage.unknown], [210,2,208,0]);
  row.other_min[208][0] = 3;
  assert.equal(read().noTradeMinutes.length, 0);
  row.first_min[0] = "2026-12-23";
  assert.equal(read(), primary);
  row.first_min[0] = date;
  row.other_min[2] = [2,null];
  assert.equal(read(), primary);
});

test("explicit snapshot reuse preserves capture time, isolates markets and expires across the open", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(time("01:29:58")) });
  const request = new Request("https://example.test", { headers: { "X-TrendSight-Snapshot": "shared" } });
  let quotes = 0;
  const load = async () => ({ price: ++quotes, fetchedAt: new Date().toISOString() });
  const first = await sharedQuote("CN", key, request, load);
  t.mock.timers.tick(1000);
  assert.deepEqual(await sharedQuote("CN", key, request, load), first);
  assert.equal((await sharedQuote("US", key, request, load)).price, 2);
  assert.equal(pollInterval("CN", 15000), 1000);
  t.mock.timers.tick(1000);
  assert.equal((await sharedQuote("CN", key, request, load)).price, 3);
  assert.equal(pollInterval("CN", 15000), 15000);
  assert.equal(pollInterval("CN", 15000, new Date(time("04:03:00"))), 300000);
  assert.equal(pollInterval("US", 15000, new Date("2026-12-24T18:10:00Z")), 15000);
  assert.equal(pollInterval("US", 15000, new Date("2026-12-25T18:10:00Z")), 300000);
  const daily = { code:key, days:180 };
  await sharedDaily("CN", daily, request.signal, async () => "first");
  assert.equal(await sharedDaily("CN", daily, request, async () => "repeat"), "first");
  assert.equal(await sharedDaily("CN", { ...daily, kind:"index" }, request, async () => "index"), "index");
  await assert.rejects(sharedQuote("CN", key, new Request("https://example.test"), async () => { throw Error("offline"); }));
});

for (const market of ["CN", "US"]) test(market + " continues a frozen ranking with cumulative samples and readable earlier pages", async t => {
  const { db } = fixture(t);
  const symbols = Array.from({ length: 75 }, (_,i) => market === "CN" ? String(600000+i) : "TK" + i);
  const strategy = market === "CN" ? "趋势突破" : "Momentum";
  const cap = market === "CN" ? 36 : 32;
  const round = { token: crypto.randomUUID(), startedAt: new Date().toISOString(), expiresAt: new Date(Date.now()+300000).toISOString(),
    completedPages: 2, totalPages: 2 };
  const loader = async (region, signal, force, report, requested, request) => {
    assert.equal(request.headers.get("X-TrendSight-Round"), requested ? round.token : "new");
    const selected = requested ?? symbols.slice(0,cap);
    const waiting = symbols.filter(s => !selected.includes(s));
    return { market, tradeDate: date, fetchedAt: round.startedAt,
      opportunities: selected.map(symbol => ({ symbol, market, score: Number(symbol.slice(-1)), strategies: [], chart: { dates: [date], prices:[7], volumes:[400] },
        phaseAnalysis: { mainUptrend: {}, accumulation: {} } })),
      strategySamples: { [strategy]: selected.map(security => ({security,date,return1:1,return3:1,mfe3:2,mae3:-1})) },
      diagnostics: { modelVersion:"test", round, analyzedCount:selected.length, scannedCount:75, expandedQualityCount:75,
        warnings:[], sampling: { requested, cap, failedHistory:[], shortHistory:[], basisExcluded:[],
          groups:[{label:"first",count:cap}], excluded:[{eligible:true,count:waiting.length,symbols:waiting}] } } };
  };
  const step = progress => advanceScan(db,"alice",market,new AbortController().signal,progress,loader);
  const first = await step();
  const second = await step(first.progress);
  const save = async r => db.prepare("INSERT OR REPLACE INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES (?,?,?,?,?)")
    .bind("alice","scan-"+market,0,new Date().toISOString(),JSON.stringify({status:r.progress?"scoring":"ready",parts:r.parts,
      progress:r.progress,batch:{version:r.version,fetchedAt:round.startedAt}})).run();
  await save(second);
  assert.ok((await planMonitor(db,"alice",new Date())).scans.includes(market));
  const page = await candidatePage(db,"alice",market,null);
  assert.equal(page.rows.length,36);
  const last = await step(second.progress);
  await save(last);
  assert.equal(last.progress, undefined);
  assert.equal(last.feed.strategyEvidence[0].securityCount,75);
  assert.equal(last.feed.strategyEvidence[0].sampleSize,75);
  assert.equal((await candidatePage(db,"alice",market,null)).total,75);
  const rest = await candidatePage(db,"alice",market,page.next);
  assert.equal(rest.total, 2*cap);
  assert.deepEqual(rest.rows[0].chart, { dates:[date],prices:[7],volumes:[400] });
  assert.equal(rest.version,second.version);
  assert.equal(new Set([...page.rows,...rest.rows].map(item=>item.symbol)).size,2*cap);
  assert.equal(await candidatePage(db,"bob",market,page.next),null);
  assert(!JSON.stringify(rest).includes(round.token));
});

test("unchanged CN cumulative volume and amount explain a gap only across matching prints and never fill a signal bar", async () => {
  const { explainCNGap } = await import("../app/lib/cnMinuteEvidence.ts");
  const { minuteRefreshIssue } = await import("../app/lib/minuteQuality.ts");
  const data = { date: "20261221", data: ["0931 10.00 50 50000.00","0932 10.00 50 50000.00","0933 10.10 51 51010.00"] };
  const quote = { code: key,date,time:"09:33:00",fetchedAt:now,minuteStatus:"ready",
    minuteCandles: [{time:"09:31",close:10,volume:100},{time:"09:33",close:10.1,volume:100}] };
  const read = () => explainCNGap(quote,["09:32"],JSON.stringify({data:{sh600000:{data}}}));
  assert.deepEqual(read().noTradeMinutes,["09:32"]);
  assert.equal(minuteCoverage("CN",read()).unknown,0);
  assert.equal(minuteRefreshIssue(read(),"CN"),"gap");
  assert.equal(read().minuteCandles,quote.minuteCandles);
  data.date = "20261220";
  assert.equal(read(),quote);
  data.date = "20261221";
  data.data[1] = "0932 10.00 50 50001.00";
  assert.equal(read(),quote);
  data.data[1] = "0932 10.00 50 50000.00";
  data.data[2] = "0933 10.02 51 51010.00";
  assert.equal(read(),quote);
});

test("scheduled captures keep disputed quote evidence through failed polls and single-source retries", async t => {
  const { db, sql } = fixture(t);
  const signal = new AbortController().signal;
  const prior = { date: "2026-12-18", open: 9, high: 10, low: 8, close: 10, volume: 10000 };
  const daily = { history: { code: key, priceBasis: "不复权", covered: true, dataAt: prior.date,
    observedAt: date + " 09:34:11", source: "fixture", bars: new Map([[prior.date,prior]]) }, candles: [prior], guides: [] };
  const quote = { code: key, date, time: "09:34:10", fetchedAt: now, marketStatus: "交易中", price: 11, previousClose: 10,
    volume: 500, open: 10, high: 11, low: 10, amount: 5200, change: 1, changePct: 10, source: "报价",
    bids: [{ level: 1, price: 10.99, volume: 100 }], asks: [{ level: 1, price: 11, volume: 200 }],
    minuteStatus: "ready", minuteCandles: ["09:31", "09:32", "09:33", "09:34"].map(time =>
      ({ time, open: 10, high: 11, low: 10, close: 11, volume: 100, amount: 1100 })) };
  const capture = async incoming => {
    await capturePosition(db, "alice", key, signal, async (stock, _, watermark) => evaluateHolding(stock, incoming, daily, new Date(now), watermark));
    return JSON.parse(sql.prepare("SELECT payload FROM monitor_snapshots WHERE user_key=? AND key=?").get("alice", key).payload);
  };
  const conflict = { status: "conflict", detail: "多源报价冲突", primary: { price: 11 }, secondary: { price: 10.5 } };
  const disputed = await capture({ ...quote, crossCheck: conflict });
  assert.equal(disputed.price, null);
  assert.equal(disputed.watermark.crossCheck.status, "conflict");
  await capture(null);
  const retry = await capture({ ...quote, crossCheck: { status: "unavailable" } });
  assert.equal(retry.evidence.crossCheck.secondary.price, 10.5);
  assert.equal(retry.evidence.feeds.quote.state, "unavailable");
  assert.equal(retry.quality.book, "unavailable");
  assert.equal(retry.quality.minuteSignal, false);
  assert.equal(retry.price, null);
  assert.equal(retry.profit, null);
  assert.equal((await monitorBrief(db, "alice", new Date(now), null)).signals.revision, 0);
  const corrected = await capture({ ...quote, crossCheck: { status: "matched" } });
  assert.equal(corrected.watermark.crossCheck, undefined);
  assert.equal(corrected.quality.minuteSignal, true);
  assert.equal(corrected.price, 11);
  assert.equal(corrected.profit, 100);
});

test("a newer check of the same CN close may move the display clock back to 15:00 but never the capture time", async t => {
  const { db, sql } = fixture(t);
  const signal = new AbortController().signal;
  const candle = { date, open: 10, high: 11, low: 10, close: 11, volume: 5000, amount: 53000 };
  const quote = { ...candle, code: key, price: 11, change: 1, changePct: 10, previousClose: 10, source: "报价",
    minuteStatus: "ready", minuteFetchedAt: time("07:31:00"), minuteCandles: [{ ...candle, time: "15:00" }], bids: [], asks: [] };
  const daily = { history: { code: key, priceBasis: "不复权", covered: true, dataAt: date,
    observedAt: date + " 15:30:00", source: "fixture", bars: new Map([[date,candle]]) }, candles: [candle], guides: [] };
  const capture = async (clock, fetchedAt, status) => {
    const incoming = { ...quote, time: clock, fetchedAt, crossCheck: { status, detail: status } };
    await capturePosition(db, "alice", key, signal, async (stock, _, watermark) =>
      evaluateHolding(stock, incoming, daily, new Date(time("07:40:00")), watermark));
    return JSON.parse(sql.prepare("SELECT payload FROM monitor_snapshots WHERE user_key=? AND key=?").get("alice", key).payload);
  };
  assert.equal((await capture("15:31:02", time("07:31:10"), "unavailable")).price, 11);
  const disputed = await capture("15:00:00", time("07:33:00"), "conflict");
  assert.equal(disputed.price, null);
  assert.equal(disputed.watermark.crossCheck.status, "conflict");
  const old = await capture("15:31:02", time("07:32:00"), "matched");
  assert.equal(old.price, null);
  assert.equal(old.watermark.crossCheck.status, "conflict");
  assert.equal((await capture("15:31:02", time("07:34:00"), "unavailable")).price, null);
  assert.equal((await capture("15:00:00", time("07:35:00"), "matched")).price, 11);
});

test("turnover planner preheats only open Shanghai/Shenzhen equities and the page reuses the same cutoff", async t => {
  const { captureTurnover, readMonitorTurnovers } = await import("../app/lib/monitorTurnover.ts");
  const { readHoldingTurnover } = await import("../app/api/holding-turnover/route.ts");
  const { previousEquitySessions } = await import("../app/lib/equitySessions.ts");
  const { db, sql } = fixture(t);
  const stamp = new Date(time("01:35:12"));
  const stocks = [position, { ...position, code: "000001" }, { ...position, code: "510300" },
    { ...position, market: "US", code: "AAPL" }];
  sql.prepare("UPDATE account_data SET value=? WHERE user_key='alice'").run(JSON.stringify(stocks));
  const plan = async at => (await planMonitor(db, "alice", new Date(at))).turnovers;
  assert.deepEqual(await plan(now), []);
  assert.deepEqual(await plan(stamp), [key, "000001"]);
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(url.hostname);
    if (url.hostname === "qt.gtimg.cn") {
      const fields = Array(77).fill("");
      fields[2] = key;
      fields[30] = "20261221093505";
      fields[38] = "2";
      fields[76] = "10000";
      return new Response(`v_sh${key}="${fields.join("~")}";`);
    }
    if (url.hostname === "quotes.sina.cn") return Response.json([date, ...previousEquitySessions("CN", date, 20)]
      .map(day => ({ symbol: "sh" + key, day: day + " 09:35:00", close: "10", amount: day === date ? 2000 : 1000,
        volume: day === date ? 200 : 100 })));
    return new Response(null, { status: 503 });
  });
  const signal = new AbortController().signal;
  for (const code of ["AAPL", "399001", "510300", "600001", key, key]) {
    await captureTurnover(db, "alice", code, signal, undefined, stamp);
  }
  assert.equal(requests.length, 2);
  assert.deepEqual(await plan(stamp), ["000001"]);
  const snapshot = await readMonitorTurnovers(db, "alice", stamp);
  assert.equal(snapshot.eligible, 2);
  assert.equal(snapshot.covered, 1);
  const { turnover } = snapshot.holdings[0].reading;
  assert.deepEqual([turnover.ratio, turnover.volumeRatio, turnover.vwap, turnover.turnoverPct], [2, 2, 10, 2]);
  assert.equal((await readMonitorTurnovers(db, "bob", stamp)).covered, 0);
  const page = async (user, scope = "&scope=amount") => {
    const request = new Request("http://localhost/api/holding-turnover?code=" + key + scope);
    const response = await readHoldingTurnover(request, async () => user, async () => db, new Date(time("01:37:00")));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Vary"), "Cookie");
    return response.json();
  };
  assert.deepEqual((await page("alice")).freshness, {
    origin: "monitor", status: "ready", expectedTime: "09:35", validUntil: time("01:40:00"),
  });
  assert.equal(requests.length, 2, "a page two minutes later does not query providers for an already captured cutoff");
  assert.equal((await page("alice", "")).freshness.origin, "monitor");
  assert.deepEqual(requests.slice(2), ["datacenter-web.eastmoney.com"], "peer reports reuse the prepared stock bars");
  assert.equal((await page("bob")).freshness.origin, "provider");
  assert.deepEqual(await plan(time("01:40:00")), [key, "000001"]);
  const failed = async () => { throw new Error("offline"); };
  await captureTurnover(db, "alice", key, signal, failed, new Date(time("01:40:01")));
  assert.deepEqual(await plan(time("01:40:59")), ["000001"]);
  assert.deepEqual(await plan(time("01:41:01")), [key, "000001"]);
  const old = await readMonitorTurnovers(db, "alice", new Date(time("01:41:10")));
  assert.equal(old.covered, 0);
  assert.equal(old.holdings[0].status, "delayed");
  assert.equal(old.holdings[0].reading.turnover.time, "09:35");
  assert.equal(old.holdings[0].reading.turnover.delayed, true);
  assert.equal(old.holdings[0].reading.updatedAt, stamp.toISOString());
  assert.match(old.holdings[0].error, /失败/);
  assert.equal((await readMonitorTurnovers(db, "alice", new Date("2026-12-22T01:35:00Z"))).holdings[0].reading, undefined);
});

test("turnover updates reject an in-flight position revision change and keep incomplete ratios out of coverage", async t => {
  const { captureTurnover, readMonitorTurnovers } = await import("../app/lib/monitorTurnover.ts");
  const { compareHoldingTurnover, turnoverClock } = await import("../app/lib/holdingTurnover.ts");
  const { db, sql } = fixture(t);
  const stamp = new Date(time("01:35:02"));
  const signal = new AbortController().signal;
  const sample = { turnover: compareHoldingTurnover([{ date, time: "09:35", amount: 2000, volume: 200, close: 10 }], date, "09:35"),
    turnoverFailed: false, updatedAt: stamp.toISOString(), source: "fixture" };
  await captureTurnover(db, "alice", key, signal, async () => {
    sql.exec("UPDATE account_data SET revision=revision+1 WHERE user_key='alice'");
    return sample;
  }, stamp);
  assert.equal((await readMonitorTurnovers(db, "alice", stamp)).holdings[0].reading, undefined);
  await captureTurnover(db, "alice", key, signal, async () => sample, stamp);
  const partial = await readMonitorTurnovers(db, "alice", stamp);
  assert.equal(partial.covered, 0);
  assert.equal(partial.holdings[0].status, "partial");
  assert.equal(partial.holdings[0].reading.turnover.vwap, 10);
  assert.equal(partial.holdings[0].reading.turnover.turnoverPct, null);
  sql.exec("UPDATE account_data SET revision=revision+1 WHERE user_key='alice'");
  assert.equal((await readMonitorTurnovers(db, "alice", stamp)).holdings[0].reading, undefined);
  assert.deepEqual((await planMonitor(db, "alice", stamp)).turnovers, [key]);
  for (const hour of ["03:30:05", "04:00:00", "05:04:59"]) {
    const clock = turnoverClock(new Date(time(hour)));
    assert.equal(clock.expectedTime, "11:30");
    assert.equal(clock.validUntil, time("05:05:00"));
  }
  assert.equal(turnoverClock(new Date(time("07:30:00"))).expectedTime, "15:00");
});

test("research reader is scoped, does not mutate any table and rejects ambiguous or write credentials", async t => {
  const { db, sql } = fixture(t);
  sql.prepare("UPDATE account_data SET value=? WHERE user_key='bob'").run(JSON.stringify([{ ...position, code: "600519" }]));
  sql.exec("PRAGMA query_only=ON");
  const hash = value => createHash("sha256").update(value).digest("hex");
  const reader = "1".repeat(64), writer = "2".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_READER_SHA256: hash(reader), MONITOR_WRITER_SHA256: hash(writer) };
  const read = (query = "", token = reader, method = "GET", extra = {}) => monitorService(
    new Request("http://127.0.0.1/api/ai/research" + query,
      { method, headers: { Authorization: "Bearer " + token, ...extra } }), env);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network"); });
  assert.equal((await read("", writer)).status, 401);
  assert.equal((await read("", reader, "POST")).status, 405);
  assert.equal((await read("", reader, "GET", { Origin: "http://127.0.0.1" })).status, 401);
  assert.equal((await read("", reader, "GET", { Cookie: "session=cookie" })).status, 401);
  for (const params of ["user=bob", "section=risk&section=risk", "section=file", "date=2026-12-21",
    "section=risk&stock=600000", "stock=600000&date=2026-12-20", "stock=US:AAPL", "stock=600000&stock=600001",
    "stock=sh600000", "section=l1&version=/tmp/test", "stock=", "section="]) {
    assert.equal((await read("?" + params)).status, 400, params);
  }
  const response = await read();
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const result = await response.json();
  assert.equal(result.schema, "trendsight.research.v1");
  assert.deepEqual(result.unavailable, []);
  assert.equal(result.risk.holdings, 1);
  assert.equal(result.risk.windows[0].groups[0].included, 0);
  assert.equal(result.replay.window.total, 0);
  assert.equal(result.replay.coverage.current.completeOfEligible, null);
  assert.equal(result.versions.coverage.ratio, null);
  assert.equal(result.turnover.eligible, 1);
  assert.deepEqual(result.l1.holdings.map(s => s.code), ["600000"]);
  assert.doesNotMatch(JSON.stringify(result), /600519|example\.test|"cost":|"shares":100/);
  const subset = await (await read("?section=versions")).json();
  assert.deepEqual(Object.keys(subset).sort(), ["queriedAt", "schema", "unavailable", "versions"]);
  assert.equal(fetch.mock.calls.length, 0);
  const degraded = await (await read("?stock=600000&date=2026-12-21")).json();
  assert.deepEqual(degraded.unavailable, ["l1"]);
  assert.equal(degraded.l1.status, "unavailable");
  assert.ok(degraded.risk && degraded.replay && degraded.versions && degraded.turnover);
  assert.equal(sql.prepare("SELECT max(read_through) n FROM holding_signal_timelines").get().n, 0);
});

test("the turnover writer handles partial upstream evidence and the AI reader never triggers a refresh", async t => {
  const { db, sql } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(time("01:45:15")) });
  const reader = "b".repeat(64), writer = "a".repeat(64);
  const digest = secret => createHash("sha256").update(secret).digest("hex");
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_WRITER_SHA256: digest(writer), MONITOR_READER_SHA256: digest(reader) };
  const call = (path, token) => monitorService(new Request("http://127.0.0.1/api/" + path, {
    method: path.startsWith("ai/") ? "GET" : "POST", headers: { Authorization: "Bearer " + token },
  }), env);
  const tick = "monitor/tick?turnover=";
  const research = "ai/research?section=turnover";
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  assert.equal((await call(tick + key, reader)).status, 401);
  assert.equal((await call(research, writer)).status, 401);
  for (const code of ["US:AAPL", "399001", key + "&turnover=" + key]) {
    assert.equal((await call(tick + code, writer)).status, 400);
  }
  assert.equal(upstream.mock.callCount(), 0);
  assert.equal((await call(tick + key, writer)).status, 200);
  assert.equal(upstream.mock.callCount(), 2);
  const before = sql.prepare("SELECT total_changes() AS n").get().n;
  const output = (await (await call(research, reader)).json()).turnover;
  assert.equal(output.eligible, 1);
  assert.equal(output.covered, 0);
  assert.equal(output.expectedTime, "09:45");
  assert.equal(output.holdings[0].status, "unavailable");
  assert.match(output.holdings[0].error, /失败/);
  assert.equal(upstream.mock.callCount(), 2);
  assert.equal(sql.prepare("SELECT total_changes() AS n").get().n, before);
});

test("forward replay freezes first evaluation and accepts subsequent monitor evidence independently of browser and signal health", async t => {
  const { readMinuteReplayPage } = await import("../app/lib/holdingSignalStore.ts");
  const { signalRules } = await import("../app/lib/signalEvidence.ts");
  const { runVerifiedReplay } = await import("../app/lib/minuteConsistency.ts");
  const { db, sql } = fixture(t);
  const observedAt = time("01:33:10"), evaluatedAt = time("01:33:11"), availableAt = time("01:33:12");
  const versioned = { ...sample, observedAt, evaluatedAt, availableAt, ruleVersion: signalRules["1m"] };
  const load = (version = "") => readMinuteReplayPage(db, "alice", "", version);
  await deliverSignals(db, "alice", crypto.randomUUID(), [versioned], time("01:33:13"));
  const start = await load();
  assert.equal(start.records[0].record.firstConfirmedAt, observedAt);
  const at = Date.parse(time("01:33:20"));
  const captured = { stockKey:key, date, time:"09:33:20", status:"trading", source:"fixture",
    bid:10, ask:10.01, bidSize:400, askSize:500, receivedAt:at+1000, at,
    upper:11, lower:9, limitSource:"腾讯", limitAt:at+2000,
    split:1, cash:0, actionSource:"东方财富实施分配与新浪日K", actionAt:at+2500, knownAt:at+3000 };
  const receipt = time("01:33:23");
  // Untrusted browser fields cannot grant executable prices, even with all source labels.
  await deliverSignals(db, "alice", crypto.randomUUID(), [{ ...versioned, observedAt:receipt,
    availableAt:receipt, evaluatedAt:receipt, book:captured }], receipt);
  const browser = await load();
  assert.equal(browser.books[0].upper, undefined);
  assert.equal(runVerifiedReplay(browser, []).quoteSource, "none");
  const collect = async () => ({ observations: [], snapshot: { date, time:"09:33:20", fetchedAt:time("01:33:21"),
    quality:{ minuteSignal:false, continuous:false, book:"observed" }, evidence:{ book:captured } } });
  t.mock.timers.enable({ apis:["Date"], now: at+3200 });
  await capturePosition(db, "alice", key, new AbortController().signal, collect);
  const fresh = await load();
  assert.equal(fresh.books.length, 2);
  assert.deepEqual(await load(start.version), start);
  assert.deepEqual(await load(browser.version), browser);
  const result = runVerifiedReplay(fresh, []);
  assert.equal(result.quoteSource, "account");
  assert.equal(result.books.length, 1);
  assert.equal(result.events[0].evaluatedAt, evaluatedAt);
  assert.equal(result.events[0].ruleVersion, versioned.ruleVersion);
  assert.equal(result.forward.current.evaluated, 1);
  assert.equal(result.forward.current.complete, 1);
  assert.equal(result.rows[0].fill.price, 10.01);
  assert.equal(result.rows[0].fill.quote.receivedAt, at+3000);
  t.mock.timers.tick(2000);
  await capturePosition(db, "alice", key, new AbortController().signal, collect);
  assert.deepEqual(await load(), fresh);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM holding_signal_books WHERE user_key='bob'").get().n, 0);
  assert.equal(sql.prepare("SELECT read_through FROM holding_signal_timelines WHERE user_key='alice'").get().read_through, 0);
});

test("an already stored CN ranking exposes a version-pinned finalist refresh without fetching from brief", async t => {
  const { db, sql } = fixture(t);
  const version = crypto.randomUUID();
  const batch = { version, market: "CN", tradeDate: date, fetchedAt: time("06:45:00"), rows: [{ symbol: key, price: 10 }] };
  const payload = JSON.stringify({ batch, status: "ready" });
  sql.prepare("INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES (?,?,?,?,?)")
    .run("alice", "scan-CN", 0, time("06:55:02"), payload);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("unexpected fetch"); });
  const brief = async at => (await monitorBrief(db, "alice", new Date(at), null)).candidates.find(row => row.market === "CN");
  const cn = await brief(time("06:55:03"));
  assert.equal(cn.stale, true);
  assert.equal(cn.batch.refreshPath, "/api/ai/candidates?market=CN&cursor=" + version + ":0&refresh=1");
  assert.deepEqual(cn.batch.rows, batch.rows);
  assert.equal((await brief("2026-12-22T01:33:00Z")).batch.refreshPath, undefined);
  assert.equal(sql.prepare("SELECT payload FROM monitor_snapshots WHERE key='scan-CN'").get().payload, payload);
  assert.equal(calls, 0);
});

function scheduledClose(t) {
  const { db, sql } = fixture(t);
  const day = "2026-12-28";
  const stamp = day + "T07:05:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
  const prior = { date: "2026-12-25", open: 9, high: 10, low: 9, close: 10, volume: 4500 };
  const candle = { date: day, open: 10, high: 11, low: 10, close: 11, volume: 5000, amount: 53000 };
  const capture = async (status = "matched") => {
    const at = new Date().toISOString();
    const incoming = { ...candle, code: key, price: 11, change: 1, changePct: 10, previousClose: 10, source: "报价",
      time: "15:00:00", fetchedAt: at, crossCheck: { status, detail: status },
      minuteStatus: "error", minuteCandles: [], bids: [], asks: [] };
    const daily = { history: { code: key, priceBasis: "不复权", covered: true, dataAt: day,
      updatedAt: at, observedAt: day + " 15:02:00", source: "fixture",
      bars: new Map([[prior.date, prior], [day,candle]]) }, candles: [prior, candle], guides: [] };
    await capturePosition(db, "alice", key, new AbortController().signal, async (stock, _, watermark) =>
      evaluateHolding(stock, status ? incoming : null, status ? daily : null, new Date(), watermark));
  };
  const calendar = () => sql.prepare("SELECT revision,value FROM account_data WHERE user_key='alice' AND key=?")
    .get("ticklens.portfolio-earnings.v1");
  const writer = "a".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_WRITER_SHA256: createHash("sha256").update(writer).digest("hex") };
  const run = (query = "close=CN", token = writer) => monitorService(new Request("http://127.0.0.1/api/monitor/tick?" + query,
    { method: "POST", headers: { Authorization: "Bearer " + token } }), env);
  return { db, sql, calendar, run, capture, day, stamp };
}

test("independent close task uses the reviewed same-day pair, survives a failed capture, and archives by book version", async t => {
  const { db, sql, run, capture, calendar, day, stamp } = scheduledClose(t);
  assert.deepEqual((await planMonitor(db, "alice", new Date())).closes, ["CN"]);
  assert.equal((await run("close=CN&date=2026-12-27")).status, 400);
  assert.equal((await run("close=CN", "b".repeat(64))).status, 401);
  assert.equal((await (await run()).json()).status, "pending");
  await capture();
  t.mock.timers.tick(1_000);
  await capture(null);
  const response = await (await run()).json();
  assert.equal(response.status, "verified");
  const row = JSON.parse(calendar().value).days[0];
  assert.deepEqual([row.date, row.profit, row.holdingsRevision, row.closeVerified], [day, 100, 1, true]);
  assert.deepEqual(row.closeTimes, [Date.parse(stamp)]);
  assert.equal((await (await run()).json()).status, "unchanged");
  assert.equal(calendar().revision, 1);
  assert.equal((await monitorBrief(db, "bob", new Date(), null)).closeObservations.length, 0);
  sql.prepare("UPDATE account_data SET revision=2,value=? WHERE user_key='alice' AND key=?")
    .run(JSON.stringify([{ ...position, origin: "csv", shares: 800, updatedAt: stamp }]), holdingsStorageKey);
  await capture();
  assert.equal((await (await run()).json()).status, "holdings_changed");
  const brief = await monitorBrief(db, "alice", new Date(), null);
  assert.deepEqual(brief.closeObservations.map(r => [r.holdingsRevision, r.profit, r.verified]), [[2, null, 0], [1, 100, 1]]);
  assert.equal(JSON.parse(calendar().value).days[0].profit, null);
});

test("a new dispute revokes the regular close, recovery needs new evidence, and next day's balance cannot fill a gap", async t => {
  const { run, sql, capture, calendar } = scheduledClose(t);
  await capture();
  assert.equal((await (await run()).json()).status, "verified");
  t.mock.timers.tick(1_000);
  await capture("conflict");
  assert.equal((await (await run()).json()).status, "incomplete_quotes");
  const disputed = JSON.parse(calendar().value).days[0];
  assert.equal(disputed.priceIssue, true);
  assert.equal(disputed.profit, null);
  assert.equal(disputed.corrections[0].profit, 100);
  t.mock.timers.tick(1_000);
  await capture();
  assert.equal((await (await run()).json()).status, "verified");
  assert.equal(JSON.parse(calendar().value).days[0].closeVersion, 2);
  sql.prepare("DELETE FROM account_data WHERE key=?").run("ticklens.portfolio-earnings.v1");
  t.mock.timers.tick(24*60*60_000);
  assert.equal((await (await run()).json()).status, "pending");
  assert.equal(calendar(), undefined);
});

test("closing observations recheck holdings, quote clocks and calendar revisions in the committing D1 transaction", async t => {
  const { finalizeMonitorEarnings, closeDate } = await import("../app/lib/monitorEarnings.ts");
  assert.equal(closeDate("US", new Date("2026-12-24T17:59:59Z")), null);
  assert.equal(closeDate("US", new Date("2026-12-24T18:01:00Z")), "2026-12-24");
  assert.equal(closeDate("US", new Date("2026-12-25T21:01:00Z")), null);
  const { db, sql, capture, calendar } = scheduledClose(t);
  await capture();
  const original = db.batch;
  for (const race of [
    "UPDATE monitor_snapshots SET captured_at='2026-12-28T07:05:01.000Z' WHERE user_key='alice'",
    "INSERT INTO account_data VALUES('alice','ticklens.portfolio-earnings.v1',null,3,'browser','2026-12-28T07:05:01.000Z')",
    "UPDATE account_data SET revision=2 WHERE key='ticklens.holdings.v1'",
  ]) {
    t.mock.timers.tick(2_000);
    let calls = 0;
    db.batch = statements => {
      if (++calls === 2) sql.exec(race);
      return original(statements);
    };
    assert.equal((await finalizeMonitorEarnings(db, "alice", "CN", new Date())).status, "retry");
    assert.equal(sql.prepare("SELECT count(*) n FROM monitor_earnings").get().n, 0);
    assert.equal(calendar()?.value ?? null, null);
  }
});

test("browser-first close, revocation and book replacement preserve the observed revision without rewriting the calendar", async t => {
  const { db, sql, capture, run, calendar } = scheduledClose(t);
  await capture();
  assert.equal((await (await run()).json()).status, "verified");
  const confirmed = calendar();
  sql.exec("DELETE FROM monitor_earnings");
  assert.equal((await (await run()).json()).status, "unchanged");
  assert.deepEqual(calendar(), confirmed);
  const read = async () => (await monitorBrief(db, "alice", new Date(), null)).closeObservations;
  assert.equal((await read())[0].profit, 100);
  t.mock.timers.tick(2000);
  await capture("conflict");
  assert.equal((await (await run()).json()).status, "incomplete_quotes");
  const revoked = calendar();
  sql.prepare("UPDATE monitor_earnings SET payload=?,calendar_revision=1").run(JSON.stringify(JSON.parse(confirmed.value).days[0]));
  assert.equal((await (await run()).json()).status, "pending");
  assert.deepEqual(calendar(), revoked);
  assert.equal((await read())[0].profit, null);
  sql.exec("DELETE FROM monitor_earnings");
  sql.prepare("UPDATE account_data SET value=?,revision=revision+1 WHERE key=? AND user_key='alice'")
    .run(JSON.stringify([{...position, shares: 200, updatedAt: new Date().toISOString() }]), holdingsStorageKey);
  await run();
  assert.deepEqual((await read()).map(r=>r.holdingsRevision), [2,1]);
});

test("only an authorized recovery plan adds fresh positions to the recheck queue", async t => {
  const { db, sql } = fixture(t);
  const stamp = new Date().toISOString();
  sql.prepare("INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES (?,?,?,?,?)")
    .run("alice", key, 1, stamp, JSON.stringify({ quality: { dayProfit: "verified" } }));
  const token = "a".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_WRITER_SHA256: createHash("sha256").update(token).digest("hex") };
  const call = (query, credential = token) => monitorService(new Request("http://127.0.0.1/api/monitor/tick" + query,
    { method: "POST", headers: { Authorization: "Bearer " + credential } }), env);
  assert.deepEqual((await (await call("")).json()).due, []);
  assert.deepEqual((await (await call("?recover=1")).json()).due, [key]);
  assert.equal((await call("?recover=1", "b".repeat(64))).status, 401);
  assert.equal((await call("?recover=1&stock=" + key)).status, 400);
  assert.equal((await call("?recover=2")).status, 400);
});

test("explicit zero-volume tail slots stop at the regular close, and are never extrapolated from an early print", () => {
  const day = "2026-12-24";
  const primary = { date: day, code: "THIN", source: usMinuteSources.sina, fetchedAt: day + "T18:01:00Z", noTradeMinutes: [],
    candles: ["09:31", "09:32"].map(time => ({ time, close: 2, volume: 100 })) };
  const row = { first_min: [day, "09:30:00", "1.9", "2", 100],
    other_min: Array.from({ length: 390 }, (_, i) => [2, i === 0 || i === 5 ? 100 : 0]) };
  const read = () => explainSinaZeros(JSON.stringify({ minline_1: [row] }), "THIN", primary);
  const result = read();
  assert.equal(result.noTradeMinutes.length, 207);
  assert.equal(result.noTradeMinutes.at(-1), "13:00");
  assert.ok(!result.noTradeMinutes.includes("09:37"));
  assert.equal(result.candles.length, 2);
  primary.fetchedAt = day + "T15:03:00Z";
  assert.equal(read().noTradeMinutes.length, 0);
});

test("a new daily or quote outage gets one early retry during the lunch break even on HTTP success", async t => {
  const { db } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(time("04:01:00")) });
  const save = (dailyFetch, realtimeFetch) => capturePosition(db, "alice", key, new AbortController().signal, async stock => {
    const result = evaluateHolding(stock, null, null, new Date());
    Object.assign(result.snapshot.risk, { dailyFetch, realtimeFetch });
    return result;
  });
  const due = async () => (await planMonitor(db, "alice", new Date())).due;
  await save("error", "ready");
  t.mock.timers.tick(29_999);
  assert.deepEqual(await due(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(await due(), [key]);
  await save("error", "ready");
  t.mock.timers.tick(30_000);
  assert.deepEqual(await due(), [], "a persistent outage must return to the ordinary cadence");
  await save("error", "error");
  t.mock.timers.tick(30_000);
  assert.deepEqual(await due(), [key], "a different failed feed is independent");
  await save("ready", "ready");
  t.mock.timers.tick(30_000);
  assert.deepEqual(await due(), []);
  await save("error", "ready");
  t.mock.timers.tick(30_000);
  assert.deepEqual(await due(), [key], "success resets the retry");
});

test("capture receipts distinguish guarded writes from transport success and report missing feeds", async t => {
  const { db, sql } = fixture(t);
  const run = onCollect => capturePosition(db, "alice", key, new AbortController().signal, async stock => {
    onCollect?.();
    return evaluateHolding(stock, null, null, new Date(now));
  });
  assert.deepEqual(await run(), { stored: true, dailyMissing: true, quoteMissing: true, valuationBlocked: true });
  assert.deepEqual(await run(() => sql.exec("UPDATE account_data SET revision=revision+1")), { stored: false });
  assert.equal(sql.prepare("SELECT revision FROM monitor_snapshots WHERE key=?").get(key).revision, 1);
  assert.equal((await run()).stored, true);
});

test("concurrent snapshots cannot replace the winner in the same millisecond even without a book", async t => {
  const { db, sql } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const fake = tick => ({ observations: [], snapshot: { date, time: tick, fetchedAt: now, quality: { issues: [] }, evidence: {} } });
  const run = collect => capturePosition(db, "alice", key, new AbortController().signal, collect);
  await run(async () => fake("09:31:00"));
  const pause = Promise.withResolvers(), ready = Promise.withResolvers();
  const late = run(async () => { ready.resolve(); await pause.promise; return fake("09:32:00"); });
  await ready.promise;
  assert.equal((await run(async () => fake("09:33:00"))).stored, true);
  pause.resolve();
  assert.deepEqual(await late, { stored: false });
  assert.equal(JSON.parse(sql.prepare("SELECT payload FROM monitor_snapshots WHERE key=?").get(key).payload).time, "09:33:00");
});

test("a recent CN capture cannot make an old print fresh at 10:54 or during lunch", async t => {
  const { db } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(time("02:54:00")) });
  const read = async at => {
    const stamp = new Date();
    const q = { code: key, date, time: at, fetchedAt: stamp.toISOString(), marketStatus: "交易中", price: 11,
      previousClose: 10, volume: 500, open: 10, high: 11, low: 10, amount: 5500, change: 1, changePct: 10,
      source: "fixture", minuteStatus: "error", minuteCandles: [] };
    await capturePosition(db, "alice", key, new AbortController().signal, async stock => evaluateHolding(stock, q, null, stamp));
    return monitorBrief(db, "alice", stamp, null);
  };
  const old = await read("09:34:11");
  assert.equal(old.holdings[0].captureStale, false);
  assert.equal(old.holdings[0].regularStale, true);
  assert.equal(old.counts.valuations, 0);
  t.mock.timers.tick(66 * 60_000);
  assert.equal((await read("11:20:01")).counts.fresh, 0);
  assert.equal((await read("11:30:00")).counts.fresh, 1);
});

test("the actual notice query seeks the confirmation window without sorting account history", async t => {
  const { db, sql } = fixture(t);
  let plan;
  const traced = { ...db, prepare(query) {
    if (query.includes("FROM holding_signal_records r")) {
      plan = sql.prepare("EXPLAIN QUERY PLAN " + query).all({ "?1": "alice", "?2": time("01:32:12"), "?3": now });
    }
    return db.prepare(query);
  } };
  await planMonitor(traced, "alice", new Date(now));
  assert.ok(plan.some(row => /holding_signal_confirmation_idx.*first_confirmed_at/.test(row.detail)));
  assert.ok(!plan.some(row => /TEMP B-TREE FOR ORDER BY/.test(row.detail)));
});

test("a post-close CN quote missing its 15:00 proof gets one early retry and can recover", async t => {
  const { db, sql } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(time("07:31:10")) });
  const request = new Request("https://example.test", { headers: { "X-TrendSight-Snapshot": "shared" } });
  const prior = { date: "2026-12-18", open: 9, high: 10, low: 9, close: 10, volume: 4500 };
  const candle = { date, open: 10, high: 11, low: 10, close: 11, volume: 5000, amount: 53000 };
  let calls = 0, ready = false;
  const read = () => sharedQuote("CN", "close-minute-fixture", request, async () => {
    calls++;
    const at = new Date().toISOString();
    return { ...candle, code: key, time: "15:31:02", price: 11, previousClose: 10, source: "报价",
      change: 1, changePct: 10, fetchedAt: at, minuteFetchedAt: at, minuteStatus: ready ? "ready" : "empty",
      minuteCandles: ready ? [{ ...candle, time: "15:00" }] : [], bids: [], asks: [], crossCheck: { status: "matched" } };
  });
  const save = async () => {
    const quote = await read();
    const daily = { history: { code: key, priceBasis: "不复权", covered: true, dataAt: date,
      updatedAt: quote.fetchedAt, observedAt: date + " 15:30:00", source: "fixture",
      bars: new Map([[prior.date, prior], [date, candle]]) }, candles: [prior, candle], guides: [] };
    await capturePosition(db, "alice", key, request.signal, async (stock, _, watermark) =>
      evaluateHolding(stock, quote, daily, new Date(), watermark));
    return JSON.parse(sql.prepare("SELECT payload FROM monitor_snapshots WHERE user_key=? AND key=?").get("alice", key).payload);
  };
  const due = async () => (await planMonitor(db, "alice", new Date())).due;
  const missing = await save();
  assert.equal(missing.closeMinutePending, true);
  assert.equal(missing.earnings, undefined);
  assert.equal(missing.evidence.close.verified, false);
  t.mock.timers.tick(10_000);
  await read();
  assert.equal(calls, 1, "adjacent readers reuse the same response");
  t.mock.timers.tick(19_999);
  assert.deepEqual(await due(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(await due(), [key]);
  assert.equal((await save()).retryFeed, undefined);
  assert.equal(calls, 2, "early retry reached the provider");
  t.mock.timers.tick(30_000);
  assert.deepEqual(await due(), [], "persistent loss does not enter a retry loop");
  ready = true;
  const recovered = await save();
  assert.equal(recovered.closeMinutePending, undefined);
  assert.equal(recovered.earnings.verifiedCloseDate, date);
  assert.equal(recovered.profit, 100);
  t.mock.timers.tick(30_000);
  await read();
  assert.equal(calls, 3, "verified close retains ordinary cache duration");
  assert.deepEqual(await due(), []);
});

test("quality reads a complete market day, distinguishes arrival from notification and preserves account state", async t => {
  const { db, sql } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(now) });
  for (const user of ["alice", "bob"]) {
    await deliverSignals(db, user, crypto.randomUUID(), [sample], time("01:33:12"));
  }
  sql.exec(`INSERT INTO signal_notices(user_key,event_id,notified_at)
    SELECT user_key,timeline_key,'2026-12-21T01:33:15.000Z' FROM holding_signal_records WHERE user_key='bob'`);
  // One market day spans more than the 100 latest changes exposed in the brief.
  const copy = sql.prepare(`INSERT INTO holding_signal_records
    (user_key, stock_key, period, trade_date, bar_time, timeline_key, payload, changes, updated_at, revision, first_confirmed_at, last_reviewed_at)
    SELECT user_key, ?, period, trade_date, bar_time, ?, payload, json_set(changes,'$[0].backfill',?),
      updated_at, revision, first_confirmed_at, last_reviewed_at FROM holding_signal_records WHERE user_key='alice' AND stock_key='600000'`);
  for (let i = 1; i <= 105; i++) copy.run(String(600000 + i), "private-id-" + i, i === 1 ? "gap" : "initial");
  sql.exec(`INSERT INTO signal_notices VALUES ('alice','private-id-1','2026-12-21T01:34:01.000Z')`);
  await deliverSignals(db, "alice", crypto.randomUUID(), [{ ...sample, observedAt: time("01:33:42"), availableAt: time("01:33:43"),
    bars: [bar("09:31", null), bar("09:32", null)] }], time("01:33:44"));
  const state = () => sql.prepare("SELECT * FROM holding_signal_timelines WHERE user_key='alice'").get();
  const before = state();
  sql.exec("PRAGMA query_only=ON");
  const hash = value => createHash("sha256").update(value).digest("hex");
  const reader = "1".repeat(64), writer = "2".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_READER_SHA256: hash(reader), MONITOR_WRITER_SHA256: hash(writer) };
  const read = (params = "quality=1", token = reader, extra = {}) => monitorService(
    new Request("http://127.0.0.1/api/ai/brief?" + params, { headers: { Authorization: "Bearer " + token, ...extra } }), env);
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected network"); });
  for (const params of ["quality=0", "quality=1&quality=1", "quality=1&after=0", "quality=1&user=bob"]) {
    assert.equal((await read(params)).status, 400);
  }
  assert.equal((await read(undefined, writer)).status, 401);
  assert.equal((await read(undefined, reader, { Cookie: "test=1" })).status, 401);
  assert.equal((await read(undefined, reader, { Origin: "http://127.0.0.1" })).status, 401);
  const response = await read();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const result = await response.json();
  const [cn, us] = result.markets;
  assert.equal(result.monitor.state, "未记录心跳");
  assert.equal(cn.status, "未采集");
  assert.equal(cn.date, date);
  assert.equal(us.date, "2026-12-20");
  assert.equal(us.status, "休市");
  assert.equal(us.minutes, null);
  assert.deepEqual(cn.delivery, { records: 106, confirmed: 106, onTime: 1, late: 0, unknown: 0, gap: 1, initial: 104,
    retried: 0, withdrawn: 1, recovered: 0, noticeOnTime: 0, noticeLate: 1, noticeUnknown: 105 });
  assert.deepEqual(cn.minutes, { expected: 4, verified: 2, missing: 1, unknown: 1, withoutAudit: 0, lastVerifiedThrough: "09:32",
    gaps: [{ from: "09:33", through: "09:33", state: "missing", count: 1 },
      { from: "09:34", through: "09:34", state: "unknown", count: 1 }] });
  assert.doesNotMatch(JSON.stringify(result), /alice|bob|600000|private-id|fixture|"cost"|"shares"|"price"/);
  assert.deepEqual(state(), before);
  assert.equal(fetch.mock.calls.length, 0);
});

test("quality separates heartbeat, feed failure, missing audits, old books and US half days", async t => {
  const { db, sql } = fixture(t);
  const { readMonitorQuality } = await import("../app/lib/monitorQuality.ts");
  const inspect = stamp => readMonitorQuality(db, "alice", new Date(stamp));
  const captured = time("01:34:00");
  sql.prepare("INSERT INTO monitor_snapshots VALUES ('alice','heartbeat',0,?,'{}',NULL,NULL)").run(captured);
  const failure = { quality: { valuation: "unavailable", minuteSignal: false }, risk: { dailyFetch: "error", realtimeFetch: "error" } };
  sql.prepare(`INSERT INTO monitor_snapshots SELECT user_key,'600000',revision,?, ?, NULL,NULL
    FROM account_data WHERE user_key='alice' AND key=?`).run(captured, JSON.stringify(failure), holdingsStorageKey);
  const result = await inspect(now);
  assert.equal(result.monitor.state, "心跳正常");
  const [cn] = result.markets;
  assert.equal(cn.status, "采集失败");
  assert.equal(cn.capture.failed, 1);
  assert.equal(cn.capture.dailyMissing, 1);
  assert.equal(cn.capture.quoteMissing, 1);
  assert.equal(cn.capture.valuationBlocked, 1);
  assert.equal(cn.capture.lastEligibleAt, null);
  assert.equal(cn.minutes.withoutAudit, 1);
  assert.equal(cn.minutes.unknown, 4);
  assert.equal(cn.minutes.missing, 0);
  sql.prepare("UPDATE monitor_snapshots SET payload=? WHERE key='600000'").run(JSON.stringify({
    date, quality: { minuteSignal: true, valuation: "verified" }, risk: { dailyFetch: "ready", realtimeFetch: "ready" },
  }));
  const [recovered] = (await inspect(now)).markets;
  assert.equal(recovered.capture.lastEligibleAt, captured);
  assert.equal(recovered.status, "覆盖有缺口");
  sql.exec("UPDATE account_data SET revision=revision+1");
  assert.equal((await inspect(now)).markets[0].capture.notCollected, 1);
  const lunch = await inspect(time("04:00:00"));
  assert.equal(lunch.monitor.state, "心跳过期或异常");
  assert.equal(lunch.markets[0].minutes.expected, 120);
  sql.prepare("UPDATE account_data SET value=? WHERE user_key='alice'").run(JSON.stringify([{ ...position, market: "US", code: "AAPL" }]));
  const [empty, halfDay] = (await inspect("2026-12-24T18:05:00.000Z")).markets;
  assert.equal(empty.status, "无在持样本");
  assert.deepEqual(halfDay.sessions, ["09:30–13:00"]);
  assert.equal(halfDay.minutes.expected, 210);
  assert.equal(halfDay.minutes.unknown, 210);
  assert.equal(halfDay.delivery.records, 0);
  assert.equal((await inspect("2099-12-24T18:05:00.000Z")).markets[1].status, "日历未覆盖");
});

test("v2 brief pins all holdings, turnover and latest B/S independently of pagination, with no writes or fetches", async t => {
  const { db, sql } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const { signalRules } = await import("../app/lib/signalEvidence.ts");
  const reader = "a".repeat(64);
  const env = { MONITOR_ACCOUNT: "alice", DB: db, TRENDSIGHT_DEPLOYED_AT: time("00:00:00"),
    MONITOR_READER_SHA256: createHash("sha256").update(reader).digest("hex") };
  const request = (query = "", token = reader) => monitorService(new Request("http://127.0.0.1/api/ai/brief" + query,
    { headers: { Authorization: "Bearer " + token } }), env);
  const save = sql.prepare("INSERT OR REPLACE INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES('alice',?,1,?,?)");
  const stock = { ...position, code: "MUU", market: "US" };
  sql.prepare("UPDATE account_data SET value=? WHERE user_key='alice'").run(JSON.stringify([position, stock]));
  save.run(key, now, JSON.stringify({ date, time:"09:34:00", fetchedAt:now, price:11,
    quality:{ valuation:"verified", minuteSignal:true }, evidence:{} }));
  const record = async (stamp, signal) => {
    const at = time(stamp);
    await deliverSignals(db, "alice", crypto.randomUUID(), [{ ...sample, observedAt:at, availableAt:at,
      ruleVersion:signalRules["1m"], bars:[bar("09:33",signal)] }], at);
  };
  await record("01:33:11", buy);
  const calls = t.mock.method(globalThis, "fetch", () => { throw new Error("upstream"); });
  const changes = () => sql.prepare("SELECT total_changes() AS n").get().n;
  const before = changes();
  const first = await (await request()).json();
  assert.equal(first.schema, "trendsight.brief.v2");
  assert.equal(first.version, 2);
  assert.equal(first.holdings[0].marketEvidence.bs.minute.effective.side, "B");
  assert.equal(first.holdings[1].marketEvidence.latestTrade, null);
  assert.equal(first.holdings[0].positionSource.ledger,holdingsStorageKey);
  const id = "?snapshot_id=" + first.snapshot_id;
  t.mock.timers.tick(500);
  assert.deepEqual(await (await request(id)).json(), first);
  assert.deepEqual((await (await request(id+"&after=0")).json()).holdings,first.holdings);
  assert.equal((await request("?version=1","b".repeat(64))).status,401);
  const version = await (await request("?version=1")).json();
  assert.equal(version.release.schemas.brief, first.schema);
  assert.equal(version.release.deployedAt,env.TRENDSIGHT_DEPLOYED_AT);
  assert.equal((await request("?snapshot_id=bad")).status,400);
  assert.equal(changes(),before);
  await record("01:34:01",null);
  assert.equal((await request(id)).status,409);
  const second = await (await request()).json();
  const bs = second.holdings[0].marketEvidence.bs.minute;
  assert.equal(bs.latest.withdrawn,true);
  assert.equal(bs.effective,null);
  save.run("turnover-"+key,now,JSON.stringify({error:"missing"}));
  assert.equal((await request("?snapshot_id="+second.snapshot_id)).status,409);
  const latest = await (await request()).json();
  t.mock.timers.tick(60000);
  assert.equal((await (await request("?snapshot_id="+latest.snapshot_id)).json()).code,"snapshot_expired");
  assert.equal(calls.mock.callCount(),0);
});

test("stored US tape and exact venue clock are independent of the regular quote or an old snapshot", async t => {
  const { sessionEvidence } = await import("../app/lib/monitorTape.ts");
  const { db,sql } = fixture(t);
  const at = new Date("2026-12-31T09:10:05Z"), stamp = at.toISOString();
  const code = "MUU", tradedAt = "2026-12-31T09:09:50.000Z";
  sql.prepare("UPDATE account_data SET value=? WHERE user_key='alice'").run(JSON.stringify([{...position,code,market:"US"}]));
  const bars = [[10.81,10.86,10.7616,45058],[10.83,10.84,10.81,7875]].map(([open,high,low,volume],i) =>
    ({at:"2026-12-31T09:0"+i*5+":00.000Z",date:"2026-12-31",time:"04:0"+i*5,session:"pre",
      minutes:5,source:"Robinhood",open,high,low,close:10.83,volume}));
  const tape = sessionEvidence(code,at,{code,bars,asOf:stamp,issues:[]},[]);
  const ext = {date:"2026-12-31",time:"04:09:50",session:"盘前",price:10.83,source:"Robinhood",tradedAt,fetchedAt:stamp};
  const store = trade => sql.prepare("INSERT OR REPLACE INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES('alice','US:MUU',1,?,?)")
    .run(stamp,JSON.stringify({tape,usExtended:trade,quality:{},evidence:{}}));
  store(ext);
  const read = async time => (await monitorBrief(db,"alice",time,null)).holdings[0].marketEvidence;
  const evidence = await read(at);
  assert.equal(evidence.latestTrade.ageSeconds,15);
  assert.equal(evidence.latestTrade.session,"pre");
  assert.deepEqual(evidence.tape.bars.map(b=>b.volume),[45058,7875]);
  assert.equal((await read(new Date(+at+121000))).latestTrade.stale,true);
  assert.equal((await read(new Date("2026-12-31T14:31:00Z"))).tape.bars.length,0);
  store({...ext,tradedAt:undefined});
  assert.equal((await read(at)).latestTrade,null);
  assert.match((await read(at)).reasons.join(),/仅报价/);
});

test("twelve closed CN positions retain prices, daily bars and attribution across 7/10 successful refreshes", async t => {
  const { db, sql } = fixture(t);
  const day = "2026-12-31";
  t.mock.timers.enable({ apis:["Date"], now:Date.parse(day+"T09:08:00Z") });
  const stocks = Array.from({length:12}, (_,i) => ({...position,code:String(600000+i)}));
  sql.prepare("UPDATE account_data SET value=? WHERE user_key='alice'").run(JSON.stringify(stocks));
  const capture = async (stock, mode, price=11) => {
    const at = new Date().toISOString();
    const prior = { date:"2026-12-30",open:10,high:10,low:10,close:10,volume:2000 };
    const candle = { date:day,open:10,high:12,low:10,close:price,volume:5000,amount:53000 };
    const daily = { history:{code:stock.code,market:"CN",priceBasis:"不复权",covered:true,dataAt:day,updatedAt:at,
      observedAt:day+" 17:08:00",source:"fixture",bars:new Map([[prior.date,prior],[day,candle]])},candles:[prior,candle],guides:[] };
    const incoming = {...candle,code:stock.code,price,previousClose:10,change:price-10,changePct:(price-10)*10,
      volume: mode==="wrong-volume" ? 5001 : 5000, amount: mode==="wrong-amount" ? 53001 : 53000,
      source:"fixture", time:mode==="regress"?"15:34:58":"15:35:30", fetchedAt:mode==="regress"?day+"T09:07:58Z":at,
      crossCheck:{status:mode==="conflict"?"conflict":"matched",detail:mode},minuteStatus:"ready",
      minuteFetchedAt:at,minuteCandles:[{...candle,time:"15:00"}],bids:[],asks:[]};
    await capturePosition(db,"alice",stock.code,new AbortController().signal,async (p,_,watermark) =>
      evaluateHolding(p,mode==="timeout"?null:incoming,["timeout","no-daily"].includes(mode)?null:daily,new Date(),watermark));
  };
  const read = () => monitorBrief(db,"alice",new Date(),null);
  for (const stock of stocks) await capture(stock,"ok");
  const original = await read();
  assert.equal(original.counts.dayProfits,12);
  for (const succeeded of [7,10]) {
    t.mock.timers.tick(30000);
    for (const [i,stock] of stocks.entries()) await capture(stock,i<succeeded?"ok":["regress","timeout","no-daily"][i%3]);
    const batch = await read();
    assert.equal(batch.counts.valuations,12);
    assert.equal(batch.counts.dayProfits,12);
    assert.equal(batch.holdings.filter(r=>r.snapshot.latest.quality.dayProfit==="verified").length,succeeded);
    for (const {snapshot:s} of batch.holdings) {
      assert.deepEqual([s.profit,s.price,s.settlementStatus.version,s.settlementStatus.volumeFinal,s.settlementStatus.amountFinal],
        [100,11,1,true,true]);
      if (s.settlementStatus.retained) assert.equal(s.fetchedAt,original.asOf);
    }
  }
  t.mock.timers.tick(1000);
  for (const field of ["volume", "amount"]) {
    await capture(stocks[1],"wrong-"+field);
    t.mock.timers.tick(1000);
    await capture(stocks[1],"timeout");
    const {snapshot:s}=(await read()).holdings[1];
    assert.equal(s[field],null);
    assert.match(s.settlementStatus[field+"Issue"],/待复核/);
    assert.equal(s.settlementStatus[field+"Final"],false);
    assert.equal(s.settlementStatus.historicalClose[field+"Final"],true);
    assert.equal(s.settlementStatus[field==="volume"?"amountFinal":"volumeFinal"],true);
    assert.deepEqual([s.price,s.profit,s.quality.dailySignal],[11,100,false]);
    t.mock.timers.tick(1000);
    await capture(stocks[1],"ok");
    assert.equal((await read()).holdings[1].snapshot.settlementStatus[field+"Final"],true);
    t.mock.timers.tick(1000);
  }
  await capture(stocks[0],"conflict");
  await capture(stocks[0],"timeout");
  const disputed = (await read()).holdings[0].snapshot;
  assert.equal(disputed.price,null);
  assert.match(disputed.settlementStatus.review,/待复核/);
  assert.equal(disputed.settlementStatus.profit,100);
  t.mock.timers.tick(1000);
  await capture(stocks[0],"ok",12);
  const updated = (await read()).holdings[0].snapshot;
  assert.deepEqual([updated.price,updated.settlementStatus.version,updated.settlementStatus.previous.price],[12,2,11]);
  t.mock.timers.tick(31*60_000);
  const idle = await read();
  assert.equal(idle.counts.fresh,0);
  assert.equal(idle.counts.signalEligible,0);
  assert.deepEqual(idle.counts.settled,[{market:"CN",date:day,holdings:12,valuations:12,dailyFinal:12,dayProfits:12,review:0}]);
  t.mock.timers.tick(86400_000);
  const next = await read();
  assert.equal(next.counts.dayProfits,0);
  assert.equal(next.counts.settled[0].dayProfits,0);
  assert.equal(next.holdings[0].regularStale,true);
});
