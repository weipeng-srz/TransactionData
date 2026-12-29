import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readMonitorReplay } from "../app/lib/monitorReplay.ts";
import { signalEventId } from "../app/lib/signalEvidence.ts";

const date = "2026-12-21";
const at = date + "T02:00:01.000Z";
const now = new Date(date + "T03:00:00.000Z");
const initial = { from: "", to: "B4 已确认", price: 10, at, availableAt: at, receivedAt: at,
  ruleVersion: "private-rule", captureVersion: "forward-v1", revision: 1 };
const payload = { state: "confirmed", side: "B", score: 4, price: 10 };

function setup(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const dir = new URL("../drizzle/", import.meta.url);
  for (const name of readdirSync(dir).filter(s => s.endsWith(".sql")).sort()) {
    sql.exec(readFileSync(new URL(name, dir), "utf8"));
  }
  for (const user of ["alice", "bob"]) {
    sql.prepare("INSERT INTO users(id,email,display_name,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run(user, user + "@example.test", user, "-", at, at);
    sql.prepare("INSERT INTO holding_signal_timelines(user_key,started_at,revision) VALUES (?,?,1)").run(user, date + "T01:00:00Z");
  }
  const insert = sql.prepare(`INSERT INTO holding_signal_records
    (user_key, stock_key, period, trade_date, bar_time, timeline_key, payload, changes, updated_at, revision, first_confirmed_at)
    VALUES (?, ?, '1m', ?, '10:00', ?, ?, ?, ?, 1, ?)`);
  function record(code, changes = [initial], current = payload, user = "alice") {
    insert.run(user, code, date, signalEventId(code, "1m", date, "10:00"), JSON.stringify(current), JSON.stringify(changes), at, at);
  }
  function book(stockKey, user = "alice") {
    const stamp = Date.parse(date + "T02:00:20Z");
    const row = { stockKey, date, at: stamp, time: "10:00:20", receivedAt: stamp + 1_000,
      bid: 10, ask: 10.01, bidSize: 500, askSize: 500, status: "trading", source: "private-provider",
      upper: 11, lower: 9, split: 1, cash: 0, limitAt: stamp, actionAt: stamp + 2_000, knownAt: stamp + 2_000,
      limitSource: "腾讯", actionSource: "东方财富实施分配与新浪日K" };
    sql.prepare("INSERT INTO holding_signal_books(user_key,stock_key,trade_date,slot,revision,payload) VALUES (?,?,?,?,1,?)")
      .run(user, stockKey, date, -Math.floor(stamp / 30_000), JSON.stringify(row));
  }
  const db = {
    reads: 0,
    prepare(text) {
      sql.exec("PRAGMA query_only = ON");
      assert.match(text, /^(SELECT|WITH) /);
      db.reads++;
      return { bind(...args) {
        const query = sql.prepare(text);
        const params = text.includes("?1") ? [Object.fromEntries(args.map((arg, i) => ["?" + (i + 1), arg]))] : args;
        return { first: () => query.get(...params) ?? null, all: () => ({ results: query.all(...params) }) };
      } };
    },
    async batch(queries) { return queries.map(q => q.all()); },
  };
  return { db, record, book };
}

test("AI replay reports missing coverage without inferring observations or fills", async t => {
  const { db, record } = setup(t);
  record("600000", [initial], payload, "bob");
  const report = await readMonitorReplay(db, "alice", now);
  assert.equal(report.asOf, null);
  assert.equal(report.queriedAt, now.toISOString());
  assert.equal(report.window.total, 0);
  assert.equal(report.window.coverage, null);
  assert.equal(report.window.fromDate, null);
  assert.equal(report.coverage.current.completeOfEligible, null);
  assert.equal(report.quoteSource, "none");
  assert.equal(report.simulation, null);
});

test("AI replay keeps independent forward, legacy, conflict and backfill counts, without raw data", async t => {
  const { db, record, book } = setup(t);
  record("600001");
  record("600002", [{ ...initial, captureVersion: undefined, ruleVersion: undefined }]);
  record("600003", [{ ...initial, backfill: "gap" }]);
  record("600004", [initial], { ...payload, score: 5 });
  record("600005");
  record("600005", [initial], payload, "bob");
  book("600001");
  book("600005", "bob");
  const report = await readMonitorReplay(db, "alice", now);
  assert.equal(report.window.loaded, 5);
  assert.equal(report.window.coverage, 1);
  assert.equal(report.window.truncated, false);
  assert.equal(report.window.toDate, date);
  assert.equal(report.asOf, date + "T02:00:22.000Z");
  assert.deepEqual(report.audit, { matched: 2, different: 1, skipped: 1, unknown: 1, duplicates: 0, blockedSecurities: 1 });
  assert.equal(report.forward.current.total, 3);
  assert.equal(report.forward.current.complete, 1);
  assert.equal(report.forward.legacy.total, 1);
  assert.equal(report.forward.backfilled, 1);
  assert.equal(report.coverage.current.completeOfConfirmed, 1 / 3);
  assert.equal(report.coverage.current.completeOfEligible, 0.5);
  assert.equal(report.coverage.legacy.unknownOfTotal, 1);
  assert.equal(report.coverage.legacy.completeOfEligible, null);
  assert.equal(report.quoteSource, "account");
  assert.equal(report.simulation.buys, 1);
  assert.equal(report.simulation.openPositions, 1);
  assert.doesNotMatch(JSON.stringify(report), /alice|bob|600001|private-|stockKey|changes|timelineKey|receivedAt/);
});

test("AI replay explicitly truncates a long history and never simulates with a missing prefix", async t => {
  const { db, record, book } = setup(t);
  for (let i = 600000; i < 600751; i++) record(String(i));
  book("600750");
  const report = await readMonitorReplay(db, "alice", now);
  assert.ok(db.reads <= 20);
  assert.equal(report.window.pages, 5);
  assert.equal(report.window.total, 751);
  assert.equal(report.window.loaded, 750);
  assert.equal(report.window.coverage, 750 / 751);
  assert.equal(report.window.stopReason, "pages");
  assert.equal(report.window.truncated, true);
  assert.equal(report.forward.current.complete, 1);
  assert.equal(report.quoteSource, "account");
  assert.equal(report.simulation, null);
});

test("AI replay refuses to merge a reset timeline into the first page", async t => {
  const { db, record } = setup(t);
  for (let i = 600000; i < 600151; i++) record(String(i));
  const prepare = db.prepare;
  let seen = 0;
  db.prepare = text => {
    if (text.includes("FROM holding_signal_timelines") && ++seen === 2) return { bind: () => ({ first: () => null }) };
    return prepare(text);
  };
  await assert.rejects(readMonitorReplay(db, "alice", now), /快照已变化/);
  assert.equal(seen, 2);
});

test("dense revision history stops on a page boundary before the five-page limit", async t => {
  const { db, record } = setup(t);
  const repeated = Array(27).fill(initial);
  for (let i = 600000; i < 600151; i++) record(String(i), repeated);
  const report = await readMonitorReplay(db, "alice", now);
  assert.equal(report.window.stopReason, "changes");
  assert.equal(report.window.loaded, 150);
  assert.equal(report.window.total, 151);
  assert.equal(report.window.pages, 1);
  assert.equal(report.audit.duplicates, 26 * 150);
  assert.equal(report.forward.current.total, 150);
  assert.equal(report.simulation, null);
});
