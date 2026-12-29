import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readMonitorReplay } from "../app/lib/monitorReplay.ts";
import { readMonitorResearch, researchQuery } from "../app/lib/monitorResearch.ts";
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
  function record(code, changes = [initial], current = payload, user = "alice", tradeDate = date) {
    insert.run(user, code, tradeDate, signalEventId(code, "1m", tradeDate, "10:00"), JSON.stringify(current), JSON.stringify(changes), at, at);
  }
  function book(stockKey, user = "alice", slot = 0) {
    const stamp = Date.parse(date + "T02:00:20Z") + slot * 30_000;
    const time = new Date(stamp + 8 * 3_600_000).toISOString().slice(11, 19);
    const row = { stockKey, date, at: stamp, time, receivedAt: stamp + 1_000,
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
  return { db, record, book, sql };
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

test("4,654 rows resume after the 450-row book budget on one frozen, account-bound revision", async t => {
  const { db, record, book, sql } = setup(t);
  for (let i = 0; i < 4654; i++) {
    const code = String(600000 + i);
    record(code);
    if (i >= 4654 - 450) for (let j = 0; j < 10; j++) book(code, "alice", j);
  }
  const head = await readMonitorReplay(db, "alice", now);
  assert.equal(head.window.total, 4654);
  assert.equal(head.window.loaded, 450);
  assert.equal(head.window.stopReason, "books");
  assert.equal(head.window.coverage, 450 / 4654);
  const cursor = head.window.next;
  assert.ok(cursor);
  for (const query of [{ date }, { stock: "600001" }, { ruleVersion: "private-rule" }]) {
    await assert.rejects(readMonitorReplay(db, "alice", now, { ...query, cursor }), /游标/);
  }
  await assert.rejects(readMonitorReplay(db, "bob", now, { cursor }), /游标/);
  await assert.rejects(readMonitorReplay(db, "alice", now, { cursor: cursor.replace(":450:", ":451:") }), /游标/);
  sql.exec("PRAGMA query_only = OFF; UPDATE holding_signal_timelines SET revision=2 WHERE user_key='alice'");
  record("699999", [{ ...initial, revision: 2 }]);
  sql.exec("UPDATE holding_signal_records SET revision=2 WHERE stock_key='699999'");
  let read = 0, part = head;
  for (;;) {
    assert.equal(part.version, head.version);
    assert.equal(part.window.offset, read);
    assert.equal(part.window.total, 4654);
    assert.equal(part.window.truncated, true);
    assert.equal(part.simulation, null);
    read += part.window.loaded;
    assert.equal(part.window.through, read);
    if (!part.window.next) break;
    part = await readMonitorReplay(db, "alice", now, { cursor: part.window.next });
  }
  assert.equal(read, 4654);
  assert.equal((await readMonitorReplay(db, "alice", now)).window.total, 4655);
});

test("reader scopes the count and rows by market date, identity and initial rule without simulating filtered data", async t => {
  const { db, record, book } = setup(t);
  record("600001");
  book("600001");
  record("600001", [initial], payload, "alice", "2026-12-18");
  record("US:SOXL");
  record("600002", [{ ...initial, from: "B4 形成中" }]);
  record("600003", [{ ...initial, ruleVersion: undefined }, initial]);
  record("600004", [{ ...initial, ruleVersion: "minute-bs/2026-12-25.1" }]);
  record("600005", [initial], payload, "bob");
  const parse = s => researchQuery(new URLSearchParams("section=replay&" + s));
  for (const param of ["date=2026-12-20", "date=2026-02-30", "stock=SOXL", "stock=us:SOXL", "stock=US:SOXL&stock=600001",
    "ruleVersion=", "ruleVersion=a&ruleVersion=b", "cursor=invalid", "user=bob"]) assert.equal(parse(param), null, param);
  const load = async params => (await readMonitorResearch(db, "alice", now, new AbortController().signal, parse(params))).replay;
  const one = await load("date=" + date + "&stock=600001&ruleVersion=private-rule");
  assert.equal(one.window.total, 1);
  assert.equal(one.window.filtered, true);
  assert.equal(one.window.truncated, false);
  assert.equal(one.quoteSource, "account");
  assert.equal(one.simulation, null);
  assert.equal((await load("date=" + date)).window.total, 5);
  assert.equal((await load("stock=600001")).window.total, 2);
  assert.equal((await load("stock=US:SOXL&date=" + date)).window.total, 1);
  assert.equal((await load("ruleVersion=private-rule")).window.total, 3);
  assert.equal((await load("ruleVersion=unknown")).window.total, 2);
  assert.equal((await load("ruleVersion=minute-bs%2F2026-12-25.1")).window.total, 1);
  assert.equal((await load("stock=US:SOXL&ruleVersion=unknown")).window.total, 0);
});

test("CLI --all resumes private summaries, rechecks the head and discards damaged or different scopes", async t => {
  const { db, record } = setup(t);
  for (let i = 600000; i < 601501; i++) record(String(i));
  const home = mkdtempSync(join(tmpdir(), "replay-reader-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const token = "a".repeat(64);
  writeFileSync(join(home, "reader"), token, { mode: 0o600 });
  let requests = 0;
  const server = createServer(async (req, res) => {
    const query = researchQuery(new URL(req.url, "http://127.0.0.1").searchParams);
    if (!query || req.headers.authorization !== "Bearer " + token || req.method !== "GET") return res.writeHead(400).end();
    if (++requests === 3) return res.writeHead(503).end();
    res.end(JSON.stringify(await readMonitorResearch(db, "alice", now, new AbortController().signal, query)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../scripts/monitor.mjs", import.meta.url)),
      "--research", "--section=replay", "--date=" + date, "--all", ...args],
    { env: { ...process.env, MONITOR_HOME: home, MONITOR_PORT: String(server.address().port) }, timeout: 15000 })).stdout).replay;
  await assert.rejects(cli(), /HTTP 503/);
  const cache = join(home, "replay-windows.json");
  assert.equal(statSync(cache).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(cache, "utf8"), /alice|private-rule|timelineKey|stockKey|Bearer/);
  const result = await cli();
  assert.equal(requests, 5);
  assert.equal(result.reused, 1);
  assert.equal(result.window.loaded, 1501);
  assert.equal(result.window.coverage, 1);
  assert.equal(result.simulation, null);
  assert.equal(result.windows.length, 3);
  assert.equal((await cli()).reused, 2);
  assert.equal(requests, 6);
  assert.equal((await cli("--rule-version=private-rule")).reused, 0);
  assert.equal(requests, 9);
  writeFileSync(cache, "{}");
  assert.equal((await cli("--rule-version=private-rule")).reused, 0);
  assert.equal(requests, 12);
});
