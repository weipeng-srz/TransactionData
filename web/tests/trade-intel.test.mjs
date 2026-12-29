import assert from "node:assert/strict";
import test from "node:test";
import { appendTradeIntel, parseTradeIntel, previewTradeIntel, tradeIntelFileBytes } from "../app/lib/tradeIntel.ts";
import { createReviewEntry, emptyJournal, followUpReview, journalStats, parseJournal } from "../app/lib/tradingJournal.ts";

const sample = {
  market: "US", code: "xyz", date: "2026-10-12", id: "first", action: "计划卖出",
  reason: "假设需要核实", nextAction: "比对公告", reviewDate: "2026-10-13",
};
const parse = rows => parseTradeIntel(JSON.stringify(rows));

test("Trade Intel accepts a bounded UTF-8 observation list or JSONL and maps only research fields", () => {
  const raw = {
    ...sample, entryPrice: 100, exitPrice: 120, quantity: 12, fees: 1, operation: "sell", status: "complete",
    quoteTime: "2026-10-12 10:00:00", operationPrice: 200, followUps: [{ action: "done" }], lesson: "盈利",
  };
  const [entry] = parse({ version: 1, observations: [raw] });
  assert.equal(entry.kind, "observation");
  assert.equal(entry.status, "draft");
  assert.equal(entry.operation, "observe");
  assert.equal(entry.code, "XYZ");
  assert.equal(entry.thesis, sample.reason);
  assert.equal(entry.nextAction, sample.nextAction);
  assert.match(entry.setup, /计划卖出/);
  for (const name of ["entryPrice", "exitPrice", "operationPrice", "fees", "quantity"]) assert.equal(entry[name], null);
  assert.equal(entry.quoteTime, undefined);
  assert.equal(entry.followUps, undefined);
  assert.equal(entry.lesson, "");
  assert.equal(parseTradeIntel("\uFEFF" + JSON.stringify(raw) + "\n" + JSON.stringify(raw)).length, 2);
  const [timed] = parse({ market: "cn", symbol: "000001", observed_at: "2026-10-12T17:00:00Z", thesis: "待核对" });
  assert.equal(timed.date, "2026-10-13");
  assert.match(timed.setup, /17:00:00Z/);
  assert.equal(timed.reviewDate, "");
  assert.equal(timed.code, "000001");
});

test("invalid source data does not produce a partial or ambiguous import", () => {
  for (const patch of [
    { kind: "trade" }, { type: "fill" }, { date: "2026-02-29" }, { date: "" }, { reviewDate: "2026-10-10" },
    { market: "CN" }, { code: "600519" }, { ticker: "ABC" }, { reason: "" }, { reason: { text: "oops" } },
    { observedAt: "2026-10-12T10:00:00" }, { observedAt: "2026-10-12T18:00:00Z" }, { observedAt: "2026-02-29T08:00:00Z" },
    { id: "x".repeat(181) }, { reason: "长".repeat(20_001) },
  ]) assert.throws(() => parse([sample, { ...sample, ...patch }]), /第 2 条/);
  assert.throws(() => parse({ version: 2, observations: [sample] }), /版本/);
  assert.throws(() => parse(emptyJournal()), /市场/);
  assert.throws(() => parseTradeIntel(JSON.stringify(sample) + "\n{"), /第 2 条/);
  assert.throws(() => parse([]), /2,000/);
  assert.throws(() => parse(Array(2001).fill(sample)), /2,000/);
  assert.throws(() => parseTradeIntel("字".repeat(tradeIntelFileBytes / 3 + 1)), /2 MiB/);
});

test("duplicate observations are suppressed within files, across re-exports and after follow-ups", () => {
  const rows = parse([sample, sample, { ...sample, id: "other" }, { ...sample, id: 2, observedAt: "2026-10-12T04:30:00Z" }]);
  const base = emptyJournal();
  const preview = previewTradeIntel(rows, base, "alice");
  assert.deepEqual(preview.rows.map(item => item.status), ["new", "duplicate", "duplicate", "new"]);
  assert.throws(() => appendTradeIntel(preview, new Set([1]), base, "alice"), /仅能/);
  const saved = appendTradeIntel(preview, new Set([0]), base, "alice");
  assert.equal(base.entries.length, 0);
  assert.deepEqual(saved.entries, [rows[0]]);
  const reviewed = followUpReview(saved.entries[0], "done", "已查公告", "", { verdict: "confirmed", citations: [] });
  const after = parseJournal({ ...saved, entries: [reviewed] });
  assert.equal(reviewed.followUps[0].assessment.thesis, sample.reason);
  assert.equal(reviewed.followUps[0].assessment.nextAction, sample.nextAction);
  assert.equal(journalStats(after.entries).netPnl, null);
  const repeated = previewTradeIntel(parse([sample, { ...sample, id: undefined }, { ...sample, id: "third" }]), after, "alice");
  assert.deepEqual(repeated.rows.map(item => item.status), ["duplicate", "duplicate", "duplicate"]);
});

test("ID collisions block every conflicting occurrence without overwriting either source", () => {
  const rows = parse([sample, { ...sample, reason: "另一种解释" }, { ...sample, id: "next", code: "ABC" }]);
  const trade = { ...createReviewEntry("2026-10-12"), id: "trade-intel:next", title: "既有记录" };
  const base = { ...emptyJournal(), entries: [trade] };
  const preview = previewTradeIntel(rows, base, "alice");
  assert.deepEqual(preview.rows.map(item => item.status), ["conflict", "conflict", "conflict"]);
  assert.throws(() => appendTradeIntel(preview, new Set([0]), base, "alice"), /仅能/);
  assert.deepEqual(base.entries, [trade]);
});

test("confirmation is owner and base bound, idempotent after a lost acknowledgement and byte limited", () => {
  const base = emptyJournal();
  const preview = previewTradeIntel(parse(sample), base, "alice");
  const selected = new Set([0]);
  const latest = { ...base, entries: [createReviewEntry()] };
  assert.throws(() => appendTradeIntel(preview, selected, base, "bob"), /账户/);
  assert.throws(() => appendTradeIntel(preview, selected, latest, "alice"), /重新核对/);
  assert.throws(() => appendTradeIntel(preview, new Set(), base, "alice"), /仅能/);
  const merged = appendTradeIntel(preview, selected, base, "alice");
  assert.deepEqual(appendTradeIntel(preview, selected, merged, "alice"), merged);
  const full = { ...base, entries: Array.from({ length: 34 }, () => ({ ...createReviewEntry(), thesis: "量".repeat(20_000) })) };
  const extra = previewTradeIntel(parse({ ...sample, reason: "价".repeat(20_000) }), full, "alice");
  assert.throws(() => appendTradeIntel(extra, selected, full, "alice"), /2 MiB/);
});
