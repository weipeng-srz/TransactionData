import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  quarterWindows, trainingCutoff, createFolds, recordEvent, foldSummary, extensionAudit, verifyRegistration, writeOnce,
} from "../scripts/bs-walk-forward.mjs";

const asOf = "2026-12-30";
const windows = quarterWindows(2026, 2026);
const base = { date: "2026-01-03", side: "B", net: 2, excess: 1, low: -5, status: "done", exit: "2026-02-01" };

test("calendar quarters are inclusive and leave 20 actual stock bars after an eligible exit", () => {
  const quarters = quarterWindows(2027, 2028);
  assert.equal(quarters.length, 8);
  assert.deepEqual(quarters[3], { quarter: "2027Q4", start: "2027-10-01", end: "2027-12-31" });
  assert.equal(quarters[4].start, "2028-01-01");
  const bars = Array.from({ length: 22 }, (_, i) => "2026-03-" + String(i + 1).padStart(2, "0"));
  assert.equal(trainingCutoff([...bars, "2026-04-03"], "2026-04-01"), "2026-03-03");
  bars.splice(10, 1);
  assert.equal(trainingCutoff(bars, "2026-04-01"), "2026-03-02");
  assert.equal(trainingCutoff(bars.slice(0, 19), "2026-04-01"), null);
});

test("actual delayed exits control training, boundary day and unsettled signals remain excluded", () => {
  const folds = createFolds(windows);
  const cutoffs = [null, "2026-03-03", "2026-06-03", "2026-09-03"];
  for (const edit of [{ exit: "2026-03-02" }, { exit: "2026-03-03", net: 90 },
    { exit: "2026-04-01", net: -90, status: "delayed" }, { exit: "", status: "pending", net: "" }]) {
    recordEvent(folds, cutoffs, { ...base, ...edit }, asOf);
  }
  const q1 = foldSummary(folds[0], asOf);
  assert.equal(q1.completed, 3);
  assert.equal(q1.delayed, 1);
  assert.equal(q1.exitedLater, 1);
  assert.equal(q1.withinQuarterMean, 46);
  assert.equal(q1.pending, 1);
  const q2 = foldSummary(folds[1], asOf);
  assert.equal(q2.train, 1);
  assert.equal(q2.trainMean, 2);
  assert.equal(q2.embargoed, 1);
  assert.equal(q2.overlap, 1);
  assert.equal(q2.priorUnfilled, 1);
  assert.equal(q2.mean, null);
  assert.equal(q2.completionPct, null);
  assert.equal(foldSummary(folds[2], asOf).train, 3);
});

test("use distinct daily and paired denominators and keep unfilled observations", () => {
  const folds = createFolds(windows.slice(0, 1));
  for (const edit of [{}, { net: 6, excess: "", low: -4 }, { date: "2026-01-04", net: -10, excess: -3 },
    { status: "blocked", exit: "" }, { status: "no_next", exit: "" }]) {
    recordEvent(folds, [null], { ...base, ...edit }, asOf);
  }
  const q = foldSummary(folds[0], asOf, 1);
  assert.equal(q.signals, 5);
  assert.equal(q.completed, 3);
  assert.equal(q.dates, 2);
  assert.equal(q.mean, -2 / 3);
  assert.equal(q.dateMean, -3);
  assert.equal(q.paired, 2);
  assert.equal(q.unpaired, 1);
  assert(q.flags.includes("missing_benchmark"));
  assert.equal(q.excess, -1);
  assert.equal(q.dateExcess, -1);
  assert.equal(q.touchPct, 200 / 3);
  assert.equal(q.completionPct, 60);
  assert.equal(q.blocked, 1);
  assert.equal(q.noNext, 1);
  assert(q.flags.includes("incomplete_universe"));
  assert(q.flags.includes("under_8_signal_dates"));
});

test("S uses stock price moves, never short net. Missing labels do not become zero", () => {
  const folds = createFolds(windows);
  recordEvent(folds, [], { ...base, side: "S", move: -2.4 }, asOf);
  const q = foldSummary(folds[0], asOf, 0, "S");
  assert.equal(q.mean, -2.4);
  assert.equal(q.excess, null);
  assert.equal(q.unpaired, null);
  assert.equal(q.dateExcess, null);
  assert.equal(foldSummary(folds[1], asOf).train, 0);
  const empty = foldSummary(folds[3], asOf);
  assert.equal(empty.touchPct, null);
  assert(empty.flags.includes("partial_quarter"));
  assert(empty.flags.includes("no_exits"));
  for (const edit of [{ exit: "2026-12-31" }, { status: "pending" }, { status: "unknown" },
    { net: "" }, { low: null }, { date: "2026-02-30" }]) {
    assert.throws(() => recordEvent(folds, [], { ...base, ...edit }, asOf));
  }
});

test("extension evidence is dated, separately tagged and cannot infer turnover from short histories", () => {
  const change = { symbol: "ABC", nextSymbol: "DEF", kinds: ["symbol_change"],
    known: "2026-03-20", effective: "2026-04-01", sources: ["https://example.org/a"], prior20: [],
    firstObserved: { date: "2026-04-02" } };
  assert.deepEqual(extensionAudit([change], "2026-03-31", 80_000), []);
  assert.deepEqual(extensionAudit([{ ...change, known: "2026-05-01" }], "2026-04-15", 80_000), []);
  const [missing] = extensionAudit([change], asOf, 80_000);
  assert.equal(missing.participationPct, null);
  assert.equal(missing.needsReview, true);
  const prior20 = Array.from({ length: 20 }, (_, i) =>
    ({ date: "2026-03-" + (i + 10), close: 50, volume: 100_000 }));
  const [ok] = extensionAudit([{ ...change, kinds: ["st", "resumption"], prior20,
    firstObserved: { date: change.effective } }], asOf, 80_000);
  assert.equal(ok.needsReview, false);
  assert.equal(ok.participationPct, 1.6);
  assert.equal(ok.abovePointOnePct, true);
  assert.throws(() => extensionAudit([{ ...change, prior20: [...prior20, { date: change.effective }] }], asOf, 80_000));
  assert.throws(() => extensionAudit([{ ...change, nextSymbol: "" }], asOf, 80_000));
});

test("reuse requires the same rules and an actual freeze before the first evaluation quarter", () => {
  const plan = { protocol: { asOf }, dates: quarterWindows(2027, 2027), versions: ["stable"] };
  const previous = { plan: structuredClone(plan), registeredAt: "2026-12-31T10:10:00.000Z" };
  assert.doesNotThrow(() => verifyRegistration(plan, previous, "2027-04-01"));
  assert.throws(() => verifyRegistration(plan, null, "2027-04-01"), /首季/);
  assert.throws(() => verifyRegistration(plan, { ...previous, registeredAt: "2027-01-01T00:00:00Z" }, "2027-04-01"), /首季/);
  assert.throws(() => verifyRegistration({ ...plan, versions: ["v2"] }, previous, "2027-04-01"), /冻结规则/);
});

test("existing freeze cannot be overwritten or partially updated", t => {
  const dir = mkdtempSync(join(tmpdir(), "bs-forward-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeOnce(dir, { "freeze.json": { id: 1 } });
  assert.throws(() => writeOnce(dir, { "audit.json": {}, "freeze.json": { id: 2 } }), /拒绝覆盖/);
  assert.equal(JSON.parse(readFileSync(join(dir, "freeze.json"))).id, 1);
  assert.throws(() => readFileSync(join(dir, "audit.json")), { code: "ENOENT" });
});
