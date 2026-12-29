import assert from "node:assert/strict";
import test from "node:test";
import { confirmationDelivery, minuteTiming, summarizeConfirmationTimings } from "../app/lib/holdingSignalLatency.ts";
import { minuteForwardStats } from "../app/lib/minuteForwardStats.ts";
import { createStockQueue } from "../scripts/monitor-stock-queue.mjs";

const trigger = Date.parse("2026-12-29T14:24:00+08:00");
const iso = ms => new Date(trigger + ms).toISOString();
const forming = { at: iso(-10_000), from: "", to: "B3 形成中", captureVersion: "forward-v1" };
const first = { at: iso(30_000), from: forming.to, to: "B4 已确认",
  evaluatedAt: iso(50_000), availableAt: iso(60_000), receivedAt: iso(120_000) };

test("minute tracing keeps first confirmation, receipt, delayed system notice and later rescore separate", () => {
  const entry = { stockKey: "600000", notifiedAt: iso(122_300), record: {
    date: "2026-12-29", period: "1m", time: "14:24", confirmationSource: "recorded", firstConfirmedAt: first.at,
    changes: [forming, first, { ...first, from: first.to, to: "B5 已确认", at: iso(200_000), receivedAt: iso(205_000) }],
  } };
  const { timing } = confirmationDelivery(entry);
  assert.equal(timing.status, "on-time");
  assert.equal(timing.firstSeenAt, forming.at);
  assert.equal(timing.firstSeenToConfirmationMs, 40_000);
  assert.equal(timing.confirmationToCalculationMs, 20_000);
  assert.equal(timing.calculationToQueueMs, 10_000);
  assert.equal(timing.queueToReceiptMs, 60_000);
  assert.equal(timing.receiptToNoticeMs, 2300);
  assert.equal(timing.noticeLate, true);
  assert.equal(confirmationDelivery({ ...entry, notifiedAt: undefined }).timing.receiptToNoticeMs, null);
  assert.equal(confirmationDelivery({ ...entry, notifiedAt: iso(90_000) }).timing.noticeLate, null);
  entry.record.confirmationSource = "derived";
  assert.equal(confirmationDelivery(entry).timing.status, "unknown");
  assert.equal(confirmationDelivery(entry).timing.evaluatedAt, null);
});

test("first 120-second overrun is bucketed once, with missing clocks, retries and backfills explicit", () => {
  const queued = { ...first, availableAt: iso(130_000), receivedAt: iso(140_000) };
  const calculated = { ...queued, evaluatedAt: iso(125_000) };
  const confirmed = { ...calculated, at: iso(120_001) };
  const items = [
    minuteTiming(trigger, { ...confirmed, from: "" }, confirmed),
    minuteTiming(trigger, forming, confirmed),
    minuteTiming(trigger, forming, calculated),
    minuteTiming(trigger, forming, queued),
    minuteTiming(trigger, forming, { ...queued, evaluatedAt: null }),
    minuteTiming(trigger, forming, { ...first, receivedAt: iso(120_001), retried: true }),
    minuteTiming(trigger, forming, { ...first, availableAt: null }),
    minuteTiming(trigger, forming, { ...first, receivedAt: iso(59_000) }),
    minuteTiming(trigger, { ...forming, backfill: "initial" }, confirmed),
    minuteTiming(trigger, { ...forming, backfill: "gap" }, first),
    minuteTiming(trigger, forming, first),
  ];
  const summary = summarizeConfirmationTimings(items);
  assert.deepEqual(summary.counts, { "on-time": 1, late: 6, unknown: 2, initial: 1, gap: 1 });
  assert.deepEqual(summary.lateStage, { firstSeen: 1, confirmation: 1, calculation: 1, enqueue: 1, receipt: 1, unsplit: 1 });
  assert.equal(summary.retried, 1);
  assert.equal(summary.triggerToReceiptMs.missing, 2);
});

test("forward latency rolls up within each window without moving the trading deadline or reporting personal rows", () => {
  const late = { ...first, receivedAt: iso(120_001) };
  const records = [forming, { ...forming, captureVersion: undefined }, { ...forming, backfill: "gap" }].map((initial, index) => ({
    timelineKey: String(index), stockKey: "600000", record: { date: "2026-12-29", period: "1m", time: "14:24",
      confirmationSource: "recorded", firstConfirmedAt: first.at, changes: [initial, late] },
  }));
  const summary = minuteForwardStats({ records }, [], { rows: [], blocked: new Set() }, []);
  assert.equal(summary.current.late, 1);
  assert.equal(summary.current.eligible, 0);
  assert.equal(summary.backfilled, 1);
  assert.equal(summary.latency.current.lateStage.receipt, 1);
  assert.equal(summary.latency.legacy.lateStage.receipt, 1);
  assert.doesNotMatch(JSON.stringify(summary), /stockKey|600000|2026-12-29T06:24:00/);
});

test("six stock slots refill immediately and a stale in-flight plan cannot resubmit completed stocks", async () => {
  const calls = [];
  const pending = new Map();
  const queue = createStockQueue(stock => {
    calls.push(stock);
    const task = Promise.withResolvers();
    pending.set(stock, task);
    return task.promise;
  });
  const due = ["A", "B", "C", "D", "E", "F", "G", "H", "H"];
  await queue.plan(async () => ({ due }));
  assert.deepEqual(calls, due.slice(0, 6));
  const planner = Promise.withResolvers();
  const reading = queue.plan(() => planner.promise);
  pending.get("B").resolve();
  await Promise.resolve();
  assert.equal(calls.at(-1), "G");
  pending.get("G").resolve();
  await Promise.resolve();
  assert.equal(calls.at(-1), "H");
  planner.resolve({ due });
  await reading;
  for (const task of pending.values()) task.resolve();
  await queue.drain();
  assert.deepEqual(calls, due.slice(0, 8));
});
