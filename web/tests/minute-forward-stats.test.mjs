import assert from "node:assert/strict";
import test from "node:test";
import { compareMinuteEvents } from "../app/lib/minuteConsistency.ts";
import { minuteForwardStats } from "../app/lib/minuteForwardStats.ts";
import { accountReplayBooks, replayEvents } from "../app/lib/minuteReplay.ts";

const date = "2026-12-21";
const key = "600410";
const local = time => new Date(date + "T" + time + "+08:00").toISOString();
const at = local("10:00:01");
const limits = { upper: 11, lower: 9, limitAt: Date.parse(at), limitSource: "腾讯" };
const actions = { split: 1, cash: 0, actionAt: Date.parse(at), actionSource: "东方财富实施分配与新浪日K" };
const first = { from: "", to: "B4 已确认", price: 10, at, availableAt: at, receivedAt: at,
  ruleVersion: "test-v1", captureVersion: "forward-v1", revision: 1 };
function entry(id, changes = [first], overrides = {}) {
  const last = changes.at(-1);
  return { timelineKey: id, stockKey: key, record: { date, time: "10:00", period: "1m",
    confirmationSource: "recorded", firstConfirmedAt: at, state: "confirmed", changes, ...overrides },
    stored: { revision: last.revision, state: "confirmed", observedAt: last.at, side: "B", score: 4, price: 10 } };
}
function book(time, receipt = time, extra = {}) {
  return { date, time, stockKey: key, at: Date.parse(local(time)), receivedAt: Date.parse(local(receipt)),
    bid: 10, ask: 10.01, bidSize: 500, askSize: 500, status: "trading", source: "test", ...extra };
}
function stats(records, books = [], verified = []) {
  const { events } = replayEvents(records.filter(row => !row.record.changes[0]?.backfill));
  return minuteForwardStats({ records, books }, events, compareMinuteEvents(records, events), verified);
}

test("forward sample membership is fixed at the first change, excluding backfills and later upgrades", () => {
  const legacy = { ...first, captureVersion: undefined, to: "B4 形成中" };
  const after = { ...first, from: legacy.to, revision: 2 };
  const records = [entry("new"), entry("legacy", [legacy, after]), entry("truncated", [after]),
    ...["initial", "gap"].map(backfill => entry(backfill, [{ ...first, backfill }]))];
  const result = stats(records);
  assert.equal(result.current.total, 1);
  assert.equal(result.current.eligible, 1);
  assert.equal(result.legacy.total, 2);
  assert.equal(result.legacy.unknown, 1);
  assert.equal(result.backfilled, 2);
  assert.equal(result.asOf, at);
  assert.equal(stats([]).asOf, null);
});

test("missing clocks, derived confirmations, unknown versions and late receipts remain separate gaps", () => {
  const { current } = stats([
    entry("clock", [{ ...first, availableAt: null }]),
    entry("derived", [first], { confirmationSource: "derived" }),
    entry("unknown", [{ ...first, ruleVersion: "unknown" }]),
    entry("late", [{ ...first, receivedAt: local("10:02:00.001") }]),
    entry("on-time", [{ ...first, receivedAt: local("10:02:00") }]),
  ]);
  assert.equal(current.confirmed, 5);
  assert.equal(current.recorded, 4);
  assert.equal(current.versioned, 4);
  assert.equal(current.delivered, 3);
  assert.equal(current.late, 1);
  assert.equal(current.eligible, 1);
  assert.equal(current.book, 0);
});

test("only timely same-day post-delivery account books count and partial terms never combine", () => {
  const terms = { ...limits, ...actions };
  const record = entry("first", [{ ...first, receivedAt: local("10:00:05") }]);
  const rejected = [book("10:00:05", "10:00:06", terms), book("10:00:07", "10:00:17.001", terms),
    book("10:01:59", "10:02:05.001", terms), book("10:00:08", "10:00:09", { ...terms, stockKey: "000001" })];
  const external = book("10:00:30", "10:00:30", terms);
  const partial = [book("10:00:20", "10:00:30", limits), book("10:02:04", "10:02:05", actions)];
  const unverified = stats([record], [...rejected, ...partial], [...rejected, external]).current;
  assert.equal(unverified.book, 1);
  assert.equal(unverified.limits, 1);
  assert.equal(unverified.actions, 1);
  assert.equal(unverified.complete, 0);
  const valid = book("10:01:55", "10:02:05", terms);
  const result = stats([record], [valid, valid, ...partial], [valid, valid]);
  assert.equal(result.current.book, 1);
  assert.equal(result.current.cnEligible, 1);
  assert.equal(result.current.complete, 1);
  assert.equal(result.asOf, local("10:02:05"));
  assert.equal(stats([record], rejected, rejected).current.book, 0);
});

test("evidence availability, not an earlier price receipt, controls two-minute coverage", () => {
  for (const time of ["10:02:01", "10:02:01.001"]) {
    const knownAt = Date.parse(local(time));
    const observed = book("10:01:55", "10:01:56", { ...limits, ...actions, actionAt: knownAt, knownAt });
    const { books, verified } = accountReplayBooks([observed, observed]);
    assert.equal(verified.length, 1);
    assert.equal(verified[0].receivedAt, knownAt);
    const result = stats([entry("first")], books, verified);
    assert.equal(result.asOf, local(time));
    assert.equal(result.current.book, 1);
    assert.equal(result.current.limits, 1);
    assert.equal(result.current.actions, time === "10:02:01" ? 1 : 0);
    assert.equal(result.current.complete, time === "10:02:01" ? 1 : 0);
  }
});

test("a conflicting independent result blocks evidence completeness for the affected security", () => {
  const conflict = entry("conflict");
  conflict.stored.score = 5;
  const valid = book("10:00:20", "10:00:21", { upper: 11, lower: 9, split: 1, cash: 0 });
  const { current } = stats([entry("ok"), conflict], [valid], [valid]);
  assert.equal(current.confirmed, 2);
  assert.equal(current.matched, 1);
  assert.equal(current.different, 1);
  assert.equal(current.eligible, 0);
  assert.equal(current.complete, 0);
});
