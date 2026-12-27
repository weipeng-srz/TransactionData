import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readScan, writeScan } from "../app/lib/scanPersistence.ts";
import { archiveUSMinutes } from "../app/lib/usMinuteArchive.ts";
import { describeUSMinuteCoverage, minuteRefreshIssue, usMinuteGaps } from "../app/lib/minuteQuality.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";
import { combineUSMinutes } from "../app/lib/usMinuteMarket.ts";

function database(t) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../drizzle/0007_market_evidence.sql", import.meta.url), "utf8"));
  t.after(() => sqlite.close());
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      const bind = (...args) => ({
        first: () => statement.get(...args),
        all: () => ({ results: statement.all(...args) }),
        run: () => statement.run(...args),
      });
      return { bind, ...bind() };
    },
    batch: async statements => statements.map(q => q.run()),
  };
}

test("同日归档按实际缺失区间补缺，跨日、回退、异价、明确零成交均不可覆盖", async t => {
  const db = database(t);
  const quote = { code: "AXTC", date: "2026-12-24", time: "13:00:00", fetchedAt: "2026-12-24T18:10:00.000Z" };
  const candle = time => ({ time, open: 10, high: 11, low: 9, close: 10, volume: 100, amount: 1000 });
  const initial = { date: quote.date, source: usMinuteSources.sina, fetchedAt: "2026-12-24T18:00:00.000Z",
    candles: ["09:31", "09:32", "09:33"].map(candle), noTradeMinutes: ["09:34"] };
  assert.equal(await archiveUSMinutes(db, quote, { ...initial, code: "OTHER" }), undefined);
  assert.equal(await archiveUSMinutes(db, quote, initial), initial);
  const fresh = { ...initial, fetchedAt: quote.fetchedAt, candles: ["09:31", "13:00"].map(candle), noTradeMinutes: ["09:33"] };
  const union = await archiveUSMinutes(db, quote, fresh);
  assert.deepEqual(union.candles.map(c => c.time), ["09:31", "09:32", "13:00"]);
  assert.deepEqual(union.noTradeMinutes, ["09:33", "09:34"]);
  const snapshot = combineUSMinutes(quote, union);
  assert.equal(minuteRefreshIssue(snapshot, "US"), "gap");
  assert.match(describeUSMinuteCoverage(snapshot), /共 210 分钟.*未知缺失 205 分钟.*09:35–12:59/);
  const conflict = await archiveUSMinutes(db, quote, { ...fresh, candles: [{ ...candle("09:31"), close: 10.4 }] });
  assert.equal(conflict.candles.length, 1);
  assert.match(conflict.minuteBackupNote, /冲突/);
  const old = { ...fresh, fetchedAt: "2026-12-24T17:00:00.000Z" };
  assert.equal(await archiveUSMinutes(db, quote, old), old);
  assert.equal(await archiveUSMinutes(db, { ...quote, code: "LNOK" }), undefined);
  assert.equal(await archiveUSMinutes(db, { ...quote, date: "2026-12-28" }), undefined);
  assert.deepEqual(usMinuteGaps("2026-12-25", "13:00", new Set()), []);
  for (const n of [9, 25, 150, 146, 165, 208]) {
    const covered = new Set(Array.from({ length: n }, (_, i) => new Date((571 + i) * 60000).toISOString().slice(11, 16)));
    assert.deepEqual(usMinuteGaps(quote.date, "13:00", covered).map(g => g.count), [210 - n]);
  }
});

test("断点和完成批次在跨实例读取时保持原截止时间、会话与内容", async t => {
  const db = database(t);
  const key = "session-A/CN/model/token/symbols";
  const value = { quotes: Array.from({ length: 3191 }, (_, i) => ({ i, name: "示例" })), completed: 169 };
  const expires = Date.now() + 5000;
  assert.equal(await writeScan(key, value, expires, new AbortController().signal, db), true);
  assert.deepEqual(await readScan(key, db), value);
  assert.equal(await readScan("session-B/CN/model/token/symbols", db), undefined);
  assert.equal(await writeScan(key, {}, expires, AbortSignal.abort(), db), false);
  db.prepare("UPDATE scan_snapshots SET expires=0").run();
  assert.equal(await readScan(key, db), undefined);
  assert.equal(await writeScan(key, {}, 0, new AbortController().signal, db), false);
});

test("冷实例从 D1 找回同轮报价，重新加载不延长 TTL，跨账户和过期访问被拒", async t => {
  const db = database(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T02:00:00.000Z") });
  const { openQuoteScan } = await import("../app/lib/screenerCheckpoint.ts");
  const request = (token, owner = "fixture-A") => new Request("https://market.example/api/screener",
    { headers: { Cookie: "ts_session=" + owner, "X-TrendSight-Round": token } });
  const req = request("new");
  const scan = await openQuoteScan("CN", req, req.signal, db);
  scan.save(1, 1, 1, { count: 1, quotes: [{ code: "600018" }] });
  scan.saveContext({ frozen: true }, "versioned");
  const point = await scan.persist();
  assert.equal(point.volatile, undefined);
  const { openQuoteScan: restore } = await import("../app/lib/screenerCheckpoint.ts?d1-cold");
  t.mock.timers.tick(305000);
  const recovered = await restore("CN", request(point.token), req.signal, db);
  assert.equal(recovered.read(1).quotes[0].code, "600018");
  assert.equal(recovered.describe().expiresAt, point.expiresAt);
  assert.ok(Date.now() > Date.parse(point.freshUntil));
  await assert.rejects(restore("CN", request(point.token, "fixture-B"), req.signal, db), /过期/);
  t.mock.timers.tick(Date.parse(point.expiresAt) - Date.now());
  await assert.rejects(restore("CN", request(point.token), req.signal, db), /过期/);
});

test("过热、过期、条件满足和失效分别给出与证据相符的结论", async () => {
  const { candidateDecision, candidateStage } = await import("../app/lib/screenerAssessment.ts");
  const now = new Date("2026-12-24T15:15:00Z");
  const stock = { symbol: "ONDS", market: "US", price: 10, amountValue: 1000000, volumeRatio: 2, risk: 45, confidence: 80,
    plan: { stopPrice: 8, breakoutPrice: 9.5, watchHigh: 9, rewardRisk: 2 },
    audit: { lastBarDate: "2026-12-24" }, phaseAnalysis: { mainUptrend: { overheat: true } },
    quoteEvidence: { tradeDate: "2026-12-24", capturedAt: now.toISOString(), session: "常规盘", time: "10:15:00", finality: "已核验" } };
  assert.match(candidateDecision(stock, false, now), /^等待.*过热.*不宜追涨/);
  stock.phaseAnalysis.mainUptrend.overheat = false;
  assert.match(candidateDecision(stock, false, now), /^触发/);
  assert.equal(candidateStage(stock, now), "突破触发");
  assert.match(candidateDecision(stock, true, now), /^观察/);
  assert.match(candidateDecision(stock, false, new Date(+now + 310000)), /^观察/);
  assert.match(candidateDecision({ ...stock, price: 7 }, false, now), /^失效/);
});

test("0007 can be applied twice without changing existing minute, quote or scan evidence", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const migration = readFileSync(new URL("../drizzle/0007_market_evidence.sql", import.meta.url), "utf8");
  db.exec("CREATE TABLE holding_signal_timelines(user_key TEXT PRIMARY KEY); INSERT INTO holding_signal_timelines VALUES ('fixture')");
  db.exec(migration);
  db.exec(`INSERT INTO market_minute_sessions VALUES ('US:A','2026-12-24','fixture','t','{}');
    INSERT INTO holding_signal_books VALUES ('fixture','600018','2026-12-25',1,7,'{}');
    INSERT INTO scan_snapshots VALUES ('fixture',123,'{}');`);
  const contents = () => ["market_minute_sessions", "holding_signal_books", "scan_snapshots"]
    .map(table => db.prepare("SELECT * FROM " + table).all());
  const before = contents();
  db.exec(migration);
  assert.deepEqual(contents(), before);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
