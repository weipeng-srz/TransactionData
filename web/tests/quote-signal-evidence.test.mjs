import assert from "node:assert/strict";
import test from "node:test";
import { buildQuoteCoverage, buildSessionProfits, preferIncomingQuote } from "../app/lib/quoteEvidence.ts";
import { inspectMinuteSignals, selectSignalEvents } from "../app/lib/signalEvidence.ts";

const date = "2026-12-04";
const bars = Array.from({ length: 39 }, (_, index) => ({
  time: `14:${21 + index}`, open: 10 + index * .05, high: 10.05 + index * .05, low: 9.99 + index * .05,
  close: 10.04 + index * .05, volume: 100, amount: 1000,
}));
const snapshot = (close, { time = "15:00:00", fetchedAt = date + "T07:00:04Z", price = close } = {}) => ({
  date, time, fetchedAt, price, source: "测试分钟源",
  minuteCandles: [...bars, { time: "15:00", open: 11.9, high: Math.max(12.3, close), low: Math.min(11.9, close), close, volume: 200, amount: 2100 }],
});

test("15:00 remains provisional until both sources agree after close; records revisions with the signal bar price", () => {
  const forming = inspectMinuteSignals(snapshot(12, { time: "14:59:59", fetchedAt: date + "T06:59:59Z" }), "CN");
  assert.equal(forming.records[0].state, "forming");
  assert.equal(forming.records[0].score, 4);
  const lagged = inspectMinuteSignals(snapshot(12, { price: 13 }), "CN", forming);
  assert.equal(lagged.records[0].state, "forming");
  assert.equal(lagged.records[0].price, 12);
  const close = inspectMinuteSignals(snapshot(13), "CN", lagged);
  assert.equal(close.records[0].price, 13);
  assert.equal(close.records[0].state, "confirmed");
  assert.equal(close.records[0].score, 3);
  assert.deepEqual(close.records[0].changes.map(({ from, to }) => [from, to]), [["S4 形成中", "S3 已确认"]]);
  assert.equal(selectSignalEvents(close)[0].atClose, true);
});

test("a provisional point can be withdrawn without erasing the observed evidence", () => {
  const partial = structuredClone(snapshot(11.3));
  partial.minuteCandles.pop();
  partial.minuteCandles.at(-1).close = 11.3;
  partial.time = "14:59:00";
  const first = inspectMinuteSignals(partial, "CN");
  assert.equal(first.records[0].state, "forming");
  const final = inspectMinuteSignals(snapshot(13), "CN", first);
  const withdrawn = final.records.find((item) => item.time === "14:59");
  assert.equal(withdrawn.state, "withdrawn");
  assert.match(withdrawn.changes[0].to, /已撤销/);
  assert.equal(inspectMinuteSignals({ ...snapshot(13), minuteCandles: [] }, "US").count, 0);
});

test("cross-market returns use each market's reported date and exclude missing or older rows", () => {
  const cn = { code: "000001", shares: 100 };
  const us = { code: "SOXL", shares: 10, market: "US" };
  const old = { code: "AAPL", shares: 2, market: "US" };
  const missing = { code: "600519", shares: 3 };
  const holdings = { "000001": cn, "US:SOXL": us, "US:AAPL": old, "600519": missing };
  const quote = (price, previousClose, td, time) => ({ price, previousClose, date: td, time, source: "fixture", fetchedAt: date + "T07:01:00Z" });
  const quotes = {
    "000001": quote(10, 12, date, "15:00:00"),
    "US:SOXL": quote(11, 10, "2026-12-03", "16:00:00"),
    "US:AAPL": quote(100, 90, "2026-12-02", "16:00:00"),
  };
  const coverage = buildQuoteCoverage([cn, us, old, missing], quotes, new Date(date + "T07:01:00Z"));
  assert.deepEqual(coverage.rows.map((row) => row.kind), ["close", "previous", "stale", "pending"]);
  const sessions = buildSessionProfits(holdings, quotes, coverage.dates);
  assert.deepEqual(sessions.CN, { date, positioned: 2, priced: 1, profit: -200 });
  assert.deepEqual(sessions.US, { date: "2026-12-03", positioned: 2, priced: 1, profit: 10 });
  assert.equal(preferIncomingQuote(quotes["US:SOXL"], { ...quotes["US:SOXL"], date: "", time: "" }), false);
});
