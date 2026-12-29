import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readMonitorVersions } from "../app/lib/monitorVersions.ts";
import { signalRules } from "../app/lib/signalEvidence.ts";
import { screenerModelVersion } from "../app/lib/screenerData.ts";
import { stockScoreModelVersion } from "../app/lib/stockScore.ts";

test("research summary is read-only and counts only the account's initial rule, including missing evidence", async t => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec("CREATE TABLE holding_signal_records (user_key, stock_key, period, changes, trade_date, updated_at)");
  const insert = sql.prepare("INSERT INTO holding_signal_records VALUES (?, ?, ?, ?, ?, ?)");
  const now = new Date("2026-12-29T04:02:00.000Z");
  const first = { from: "", ruleVersion: signalRules["1m"] };
  const old = { from: "", ruleVersion: "older" };
  const at = day => day + "T02:00:00.000Z";
  for (const [date, changes] of [
    ["2026-12-25", [first, old]], ["2026-12-28", [first]], ["2026-12-29", [old, first]],
    ["2026-12-29", [{ from: "已确认", ruleVersion: "truncated" }]], ["2026-12-29", []],
    ["2026-12-29", [{ from: "", ruleVersion: "unknown" }, first]],
  ]) insert.run("a", "600000", "1m", JSON.stringify(changes), date, at(date));
  insert.run("a", "US:AAPL", "1d", JSON.stringify([old]), "2026-12-28", at("2026-12-29"));
  insert.run("b", "600001", "1m", '[{"from":"","ruleVersion":"private"}]', "2026-12-29", at("2026-12-29"));
  sql.exec("PRAGMA query_only=ON");
  const db = { prepare: text => ({ bind: user => ({ all: () => ({ results: sql.prepare(text).all(user) }) }) }) };
  const result = await readMonitorVersions(db, "a", now);
  assert.deepEqual(result.current, { holdingSignals: signalRules, screener: screenerModelVersion, stockScore: stockScoreModelVersion });
  assert.deepEqual(result.coverage, { total: 7, covered: 4, missing: 3, ratio: 4 / 7 });
  assert.equal(result.asOf, now.toISOString());
  assert.equal(result.local, null);
  assert.equal(result.groups.length, 4);
  assert.deepEqual(result.groups.find(row => row.matchesCurrent), {
    market: "CN", period: "1m", ruleVersion: first.ruleVersion, records: 2, firstDate: "2026-12-25",
    lastDate: "2026-12-28", lastChangeAt: at("2026-12-28"), matchesCurrent: true,
  });
  assert.equal(result.groups.find(row => row.market === "US").matchesCurrent, false);
  assert.equal(result.groups.find(row => row.ruleVersion === null).matchesCurrent, null);
  assert.doesNotMatch(JSON.stringify(result), /private|truncated|AAPL|600000/);
  assert.deepEqual((await readMonitorVersions(db, "empty", now)).coverage,
    { total: 0, covered: 0, missing: 0, ratio: null });
  const unavailable = { prepare: () => ({ bind: () => ({ all: () => ({}) }) }) };
  await assert.rejects(readMonitorVersions(unavailable, "a", now), /未取得/);
});
