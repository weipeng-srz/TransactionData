import assert from "node:assert/strict";
import test from "node:test";
import { compareMinuteEvents, runVerifiedReplay } from "../app/lib/minuteConsistency.ts";
import { minuteReplayExample } from "../app/lib/minuteReplayExample.ts";
import { minuteEpoch, confirmationDelivery } from "../app/lib/holdingSignalLatency.ts";
import { minuteSignalSamples } from "../app/lib/minuteSignalPerformance.ts";
import { parseReplayQuotes, replayDefaults, replayEvents, replayHeader } from "../app/lib/minuteReplay.ts";

const date = "2026-12-21";
const local = time => new Date(date + "T" + time + "+08:00").toISOString();
const change = (time, revision, from, to, extras = {}) => ({
  at: local(time), availableAt: local(time), receivedAt: local(time),
  ruleVersion: "rule-1", revision, from, to, price: 10, ...extras,
});
const initial = change("10:01:00", 7, "", "B4 已确认", { receivedAt: local("10:01:01") });
const edited = change("10:01:15", 9, initial.to, "B5 已确认", { price: 11 });
const reversal = change("10:01:30", 10, edited.to, "S3 已确认", { price: 12 });
const withdrawal = change("10:01:45", 11, reversal.to, "S3 已撤销");
const record = (changes = [initial], stockKey = "600001", time = "10:00") => {
  const last = changes.at(-1);
  const state = last.to.endsWith("已撤销") ? "withdrawn" : "confirmed";
  return {
    stockKey, timelineKey: [date, time, stockKey].join("|"),
    record: { date, time, period: "1m", firstConfirmedAt: initial.at, confirmationSource: "recorded", changes, state },
    stored: { state, side: last.to[0], score: +last.to[1], price: last.price, observedAt: last.at,
      revision: last.revision, invalidatedTime: last.invalidatedTime },
  };
};
const quote = (key, time) => [key, date, time, time, 10, 500, 10.01, 500, "交易", 11, 9, 1, 0, "", ""].join(",");
const play = (records, ...quotes) => runVerifiedReplay(
  { records, version: "unit", total: records.length, next: null },
  quotes.length ? parseReplayQuotes([replayHeader, ...quotes].join("\n")) : [], replayDefaults,
);

test("each newly received revision yields the same events as the corresponding history prefix", () => {
  const changes = [initial, edited, reversal, withdrawal];
  const full = play([record(changes)]);
  assert.deepEqual(full.events.map(e => [e.kind, e.side, e.score, e.trigger]), [
    ["confirm", "B", 4, 10], ["withdraw", "B", 4, 10], ["confirm", "S", 3, 12], ["withdraw", "S", 3, 12],
  ]);
  for (let i = 1; i <= changes.length; i++) {
    const r = play([record(changes.slice(0, i))]);
    assert.equal(r.audit.counts.matched, 1);
    assert.equal(r.audit.rows[0].incremental, [1, 1, 3, 4][i - 1]);
    assert.deepEqual(r.events, full.events.filter(e => e.at <= Date.parse(changes[i - 1].receivedAt)));
    assert.equal(r.audit.rows[0].at, Date.parse(initial.receivedAt));
  }
});

test("the independent terminal record and the incremental event projection both catch discrepancies", () => {
  const entry = record([initial, edited]);
  const { events } = replayEvents([entry]);
  for (const invalid of [[], [...events, events[0]], ...[{ at: events[0].at - 1 }, { side: "S" }, { score: 5 },
    { trigger: 11 }, { exclusion: "错误" }, { transitionId: "替换" }].map(diff => [{ ...events[0], ...diff }])]) {
    const result = compareMinuteEvents([entry], invalid);
    assert.equal(result.counts.different, 1);
    assert.ok(result.blocked.has(entry.stockKey));
  }
  for (const field of [{ score: 4 }, { side: "S" }, { state: "withdrawn" }, { price: 10 }, { observedAt: initial.at },
    { revision: 8 }, { invalidatedTime: "10:05" }]) {
    const result = play([{ ...entry, stored: { ...entry.stored, ...field } }, record([initial], "600002")],
      quote("600001", "10:01:02"), quote("600002", "10:01:02"));
    assert.equal(result.audit.counts.different, 1);
    assert.equal(result.audit.counts.matched, 1);
    assert.deepEqual([...result.positions.keys()], ["600002"]);
    assert.match(result.events[0].exclusion, /一致性差异/);
  }
});

test("duplicate deliveries are idempotent per bar, conflicting or reversed revisions halt that security", () => {
  const repeat = Object.fromEntries(Object.entries(initial).reverse());
  const retried = record([initial, edited]);
  retried.record.changes.push(repeat); // Transport duplicate never rewrote the D1 state.
  const result = play([retried, record([initial], "600002")],
    quote("600001", "10:01:02"), quote("600002", "10:01:02"));
  assert.equal(result.events.length, 2);
  assert.equal(result.positions.size, 2);
  assert.equal(result.audit.duplicates, 1);
  assert.equal(result.audit.counts.matched, 2);
  for (const bad of [{ ...initial, price: 15 }, { ...edited, revision: 2 }, { ...edited, revision: null }]) {
    const invalid = play([record([initial, bad])], quote("600001", "10:01:02"));
    assert.equal(invalid.audit.counts.different, 1);
    assert.equal(invalid.events.length, 0);
    assert.equal(invalid.positions.size, 0);
  }
});

test("snapshot integrity and real-time order eligibility remain separate when evidence is incomplete", () => {
  const legacy = record();
  delete legacy.stored;
  const estimated = play([record([{ ...initial, availableAt: null }])], quote("600001", "10:01:02"));
  assert.equal(estimated.audit.counts.unknown, 1);
  assert.equal(estimated.positions.size, 0);
  assert.equal(play([legacy]).audit.counts.unknown, 1);
  const gap = play([record([initial, { ...withdrawal, from: "S4 已确认" }])], quote("600001", "10:01:46"));
  assert.equal(gap.audit.counts.unknown, 1);
  assert.equal(gap.positions.size, 0);
  const late = play([record([{ ...initial, receivedAt: local("10:02:00.001") }])], quote("600001", "10:02:01"));
  assert.equal(late.audit.counts.matched, 1);
  assert.match(late.audit.rows[0].reason, /迟到/);
  assert.equal(late.positions.size, 0);
  const backfill = play([record([{ ...initial, backfill: "gap" }])]);
  assert.equal(backfill.audit.counts.skipped, 1);
  assert.equal(backfill.events.length, 0);
  const early = play([record([{ ...initial, barEndAt: local("09:59:00") }])]);
  assert.equal(early.audit.counts.different, 1);
});

test("same receipt millisecond across separate bars preserves both sides and suppresses both orders", () => {
  const buy = record();
  const sell = record([{ ...initial, to: "S4 已确认" }], "600001", "10:01");
  for (const records of [[buy, sell], [sell, buy]]) {
    const result = play(records, quote("600001", "10:01:02"));
    assert.equal(result.audit.counts.matched, 2);
    assert.equal(result.opposite, 2);
    assert.equal(result.positions.size, 0);
  }
});

test("timeline and replay agree on US DST, receipt and exact two-minute boundary", () => {
  for (const [day, hour] of [["2026-12-21", "14"], ["2026-06-22", "13"]]) {
    const at = day + "T" + hour + ":32:00.000Z";
    const receivedAt = day + "T" + hour + ":33:00.000Z";
    const row = record([{ ...initial, at, availableAt: at, receivedAt }], "US:ABC", "09:31");
    Object.assign(row.record, { date: day, firstConfirmedAt: at });
    assert.equal(minuteEpoch(row), Date.parse(receivedAt) - 120000);
    assert.equal(confirmationDelivery(row).arrivalMs, 120000);
    const replay = play([row]);
    assert.equal(replay.audit.counts.matched, 1);
    assert.equal(replay.events[0].exclusion, undefined);
    assert.equal(replay.events[0].at, Date.parse(receivedAt));
  }
});

test("standalone sample has a reproducible contradiction, retransmission, late arrival and pre-fill cancellation", () => {
  const r = minuteReplayExample();
  assert.deepEqual(r.audit.counts, { matched: 5, different: 1, unknown: 1, skipped: 0 });
  assert.equal(r.audit.duplicates, 1);
  assert.equal(r.opposite, 2);
  assert.deepEqual([...r.positions.keys()], ["600410"]);
  assert.ok(r.rows.some(row => row.notes.includes("成交前撤回")));
  assert.equal(minuteReplayExample({ ...replayDefaults, shares: 600 }).positions.size, 0);
});

test("a first confirmation already invalidated at arrival cannot disqualify another bar on the same stock", () => {
  const older = record();
  const stale = change("10:26:00", 20, "", "B4 已确认", { invalidatedTime: "10:25" });
  const revised = change("10:27:00", 21, stale.to, "S3 已确认");
  const late = record([stale, revised], older.stockKey, "10:12");
  late.record.firstConfirmedAt = stale.at;
  const books = Array.from({ length: 6 }, (_, i) => quote(older.stockKey, "10:0" + (1 + i) + ":02"));
  const original = play([older], ...books);
  const combined = play([late, older], ...books);
  const samples = result => minuteSignalSamples(result.events, result.quotes, 5).samples.filter(s => s.outcome);
  assert.equal(samples(original).length, 1);
  assert.deepEqual(samples(combined), samples(original));
  assert.deepEqual(combined.events, original.events);
  assert.equal(combined.positions.size, 1);
  assert.equal(combined.audit.blocked.size, 0);
  const audit = play([late]).audit.rows[0];
  assert.equal(audit.status, "unknown");
  assert.match(audit.reason, /首次确认.*失效/);
  assert.equal(audit.at, undefined);
  assert.equal(audit.replayed, 0);
  assert.equal(play([{ ...late, stored: { ...late.stored, score: 5 } }]).audit.counts.different, 1);
  assert.equal(play([{ ...late, record: { ...late.record, firstConfirmedAt: revised.at } }]).audit.counts.different, 1);
  assert.equal(compareMinuteEvents([late], [{ ...original.events[0], timelineKey: late.timelineKey }]).counts.different, 1);
});

test("a new complete monitor book cannot turn a legacy path into a fill or hide that path", () => {
  const legacy = record();
  const books = Array.from({ length: 6 }, (_, i) => {
    const time = "10:0" + (i + 1) + ":02";
    const at = Date.parse(local(time));
    return { date, time, stockKey: legacy.stockKey, at, receivedAt: at, source: "fixture",
      bid: 10, ask: 10.01, bidSize: 400, askSize: 500, status: "trading", upper: 11, lower: 9, limitAt: at,
      limitSource: "腾讯", split: 1, cash: 0, actionSource: "东方财富实施分配与新浪日K", actionAt: at, knownAt: at + 500 };
  });
  const result = runVerifiedReplay({ records: [legacy], books }, [], replayDefaults);
  assert.equal(result.quoteSource, "account");
  assert.equal(result.rows[0].fill, undefined);
  assert.match(result.rows[0].notes[0], /新增/);
  assert.ok(minuteSignalSamples(result.events, result.books, 5).samples[0].outcome);
});
