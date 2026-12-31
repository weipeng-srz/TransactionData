import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as security from "../app/lib/security.ts";
import * as earnings from "../app/lib/portfolioEarnings.ts";
import * as formatting from "../app/features/portfolio/formatting.ts";
import * as navigation from "../app/lib/workspaceNavigation.ts";
import {
  earningsCalendar, earningsDayReturn, earningsMarketDate,
  parseEarningsHistory, recordPortfolioEarnings, summarizeEarnings,
} from "../app/lib/portfolioEarnings.ts";

const now = new Date("2026-10-09T07:00:00Z");
const empty = () => ({ version: 1, days: [] });
const holding = (overrides = {}) => ({ code: "000001", shares: 100, cost: 8, updatedAt: "2026-09-28T02:00:00Z", ...overrides });
const quote = (overrides = {}) => ({ status: "ready", partial: false, price: 12, previousClose: 10, date: "2026-10-09", time: "15:00:00", ...overrides });
const positions = () => ({ "000001": holding() });
const quotes = () => ({ "000001": quote() });

test("daily estimate uses yesterday's value, not cost profit or market value", () => {
  const history = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  assert.equal(history.days.length, 1);
  assert.equal(history.days[0].profit, 200);
  assert.equal(history.days[0].openingValue, 1000);
  assert.equal(earningsDayReturn(history.days[0]), 20);
  assert.equal(history.days[0].status, "estimated");
});

test("refreshes replace a day and idempotent observations preserve the same history object", () => {
  const first = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  assert.equal(recordPortfolioEarnings(first, positions(), quotes(), new Date("2026-10-09T07:02:00Z")), first);
  const second = recordPortfolioEarnings(first, positions(), { "000001": quote({ price: 13 }) }, now);
  assert.equal(second.days.length, 1);
  assert.equal(summarizeEarnings(second.days, "CNY", "2026-10").profit, 300);
});

test("missing days are not backfilled and monthly totals count only observed valid days", () => {
  const first = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  const second = recordPortfolioEarnings(first, positions(), { "000001": quote({ date: "2026-10-12", price: 11, previousClose: 12 }) }, new Date("2026-10-12T07:00:00Z"));
  const summary = summarizeEarnings(second.days, "CNY", "2026-10");
  assert.deepEqual(second.days.map((day) => day.date), ["2026-10-09", "2026-10-12"]);
  assert.deepEqual([summary.profit, summary.recordedDays, summary.winningDays, summary.losingDays, summary.flatDays], [100, 2, 1, 1, 0]);
  assert.equal(summarizeEarnings(second.days, "CNY", "2026-09").profit, null);
  assert.equal(summary.best.date, "2026-10-09");
  assert.equal(summary.worst.date, "2026-10-12");
});

test("a stale quote never records yesterday's return again on the next day", () => {
  const first = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  assert.equal(recordPortfolioEarnings(first, positions(), quotes(), new Date("2026-10-10T07:00:00Z")), first);
});

test("mixed quote dates and partial/failing quotes make an initial observation unavailable", () => {
  const holdings = { ...positions(), "600519": holding({ code: "600519" }) };
  for (const overrides of [{ date: "2026-10-08" }, { status: "error" }, { partial: true }, { price: null }, { previousClose: 0 }]) {
    const result = recordPortfolioEarnings(empty(), holdings, { ...quotes(), "600519": quote(overrides) }, now);
    assert.equal(result.days[0].profit, null);
    assert.equal(result.days[0].status, "incomplete_quotes");
    assert.equal(summarizeEarnings(result.days, "CNY").profit, null);
  }
});

test("a complete snapshot survives transient loading and failures with its observed timestamp", () => {
  const first = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  for (const overrides of [{ status: "loading" }, { status: "error" }, { partial: true }, { date: "2026-10-08" }]) {
    assert.equal(recordPortfolioEarnings(first, positions(), { "000001": quote(overrides) }, new Date("2026-10-09T08:00:00Z")), first);
  }
});

test("partial sell, changed cost, intraday acquisition and clear invalidate the whole day", () => {
  const first = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  for (const updated of [
    { "000001": holding({ shares: 50, updatedAt: "2026-10-09T06:00:00Z" }) },
    { "000001": holding({ cost: 9 }) },
    { ...positions(), "600519": holding({ code: "600519", updatedAt: "2026-10-09T06:00:00Z" }) },
    {},
  ]) {
    const result = recordPortfolioEarnings(first, updated, quotes(), now);
    assert.equal(result.days[0].status, "holdings_changed");
    assert.equal(result.days[0].profit, null);
    assert.equal(summarizeEarnings(result.days, "CNY").unavailableDays, 1);
    // Reverting the editor cannot pretend the day's unknown trading process never happened.
    assert.equal(recordPortfolioEarnings(result, positions(), quotes(), now).days[0].profit, null);
  }
  const firstAcquisition = recordPortfolioEarnings(empty(), { "000001": holding({ updatedAt: "2026-10-09T00:00:00Z" }) }, quotes(), now);
  assert.equal(firstAcquisition.days[0].status, "holdings_changed");
});

test("clearing positions preserves older records and does not invent a new zero-return day", () => {
  const first = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  assert.equal(recordPortfolioEarnings(first, {}, {}, new Date("2026-10-12T07:00:00Z")), first);
  assert.equal(summarizeEarnings(first.days, "CNY").profit, 200);
});

test("the next trading day resumes calculation after a previous-day holding change", () => {
  const changedPositions = { "000001": holding({ shares: 50, updatedAt: "2026-10-09T06:00:00Z" }) };
  const first = recordPortfolioEarnings(empty(), changedPositions, quotes(), now);
  const next = recordPortfolioEarnings(first, changedPositions, { "000001": quote({ date: "2026-10-12", price: 13, previousClose: 12 }) }, new Date("2026-10-12T07:00:00Z"));
  assert.equal(next.days[1].profit, 50);
  assert.equal(summarizeEarnings(next.days, "CNY").profit, 50);
});

test("CNY and USD use their own exchange date and never add currencies together", () => {
  const crossDate = new Date("2026-10-10T01:00:00Z");
  assert.equal(earningsMarketDate("CNY", crossDate), "2026-10-10");
  assert.equal(earningsMarketDate("USD", crossDate), "2026-10-09");
  const usPositions = { ...positions(), "US:AAPL": holding({ code: "AAPL", market: "US", currency: "USD", shares: 2 }) };
  const mixedQuotes = { ...quotes(), "US:AAPL": quote({ price: 210, previousClose: 200, time: "20:00:00", candles: [{ date: "2026-10-09" }] }) };
  const first = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  const next = recordPortfolioEarnings(first, usPositions, mixedQuotes, crossDate);
  assert.equal(summarizeEarnings(next.days, "CNY").profit, 200);
  assert.equal(summarizeEarnings(next.days, "USD").profit, 20);
  assert.equal(next.days.find((day) => day.currency === "USD").date, "2026-10-09");
});

test("US fetch-clock dates cannot create duplicated weekend, premarket or holiday returns", () => {
  const usPositions = { "US:AAPL": holding({ code: "AAPL", market: "US", currency: "USD" }) };
  const cases = [
    { now: "2026-10-10T16:00:00Z", date: "2026-10-10", time: "12:00:00", candles: [{ date: "2026-10-09" }], marketStatus: "休市" },
    { now: "2026-10-12T12:00:00Z", date: "2026-10-12", time: "08:00:00", candles: [{ date: "2026-10-09" }], marketStatus: "盘前" },
    { now: "2026-12-25T17:00:00Z", date: "2026-12-25", time: "12:00:00", candles: [{ date: "2026-12-24" }], marketStatus: "交易中" },
  ];
  for (const item of cases) {
    const result = recordPortfolioEarnings(empty(), usPositions, { "US:AAPL": quote(item) }, new Date(item.now));
    assert.equal(result.days.length, 0);
  }
});

test("true zero returns remain known records and count as flat days", () => {
  const history = recordPortfolioEarnings(empty(), positions(), { "000001": quote({ price: 10 }) }, now);
  assert.equal(history.days[0].profit, 0);
  assert.equal(summarizeEarnings(history.days, "CNY").flatDays, 1);
  assert.equal(summarizeEarnings(history.days, "CNY").profit, 0);
});

test("persisted history roundtrips, rejects malformed/unknown records and deduplicates dates", () => {
  const history = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  assert.deepEqual(parseEarningsHistory(JSON.parse(JSON.stringify(history))), history);
  const good = history.days[0];
  const malformed = [
    { ...good, date: "2026-02-31" }, { ...good, profit: "200" },
    { ...good, openingValue: 0 }, { ...good, currency: "EUR" }, { ...good, signature: 42 },
    { ...good, positions: 0 }, { ...good, priced: -1 }, { ...good, observedAt: "bad date" },
  ];
  assert.deepEqual(parseEarningsHistory({ version: 1, days: malformed }).days, []);
  assert.equal(parseEarningsHistory({ version: 1, days: [good, good] }).days.length, 1);
  assert.deepEqual(parseEarningsHistory({ version: 9, days: [good] }).days, []);
  assert.deepEqual(parseEarningsHistory(null).days, []);
});

test("calendar aligns Monday first and includes leap days without inventing data", () => {
  const calendar = earningsCalendar("2024-02");
  assert.deepEqual(calendar.slice(0, 3), [null, null, null]);
  assert.deepEqual(calendar.at(-1), { day: 29, date: "2024-02-29" });
  assert.deepEqual(earningsCalendar("2026-13"), []);
});

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../app/components/PortfolioEarnings.tsx", import.meta.url), "utf8");
const modules = { "../lib/security": security, "../lib/portfolioEarnings": earnings, "./PortfolioEarnings.module.css": {},
  "../features/portfolio/formatting": formatting, "../lib/workspaceNavigation": navigation };
const sandbox = { exports: {}, require: name => modules[name] ?? require(name) };
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText, sandbox);
const render = (holdings, recorder) => renderToStaticMarkup(React.createElement(sandbox.exports.default, { holdings, recorder }));

test("the 13/13 close snapshot and 11/13 current coverage have separate labels, timestamps and revisions", () => {
  const date = "2026-12-25";
  const at = new Date(date + "T07:12:30Z");
  const codes = Array.from({ length: 13 }, (_, i) => String(600000 + i));
  const positions = Object.fromEntries(codes.map(code => [code, holding({ code })]));
  const closed = Object.fromEntries(codes.map(code => [code, quote({ date, verifiedCloseDate: date })]));
  const saved = recordPortfolioEarnings(empty(), positions, closed, at, 42);
  const now = new Date(date + "T09:04:00Z");
  const incoming = { ...closed, 600000: quote({ date, dailyFetch: "error" }), 600001: quote({ date, status: "error" }),
    600002: { ...closed[600002], retainedClose: { at: at.toISOString(), reason: "refresh failed" } } };
  const round = earnings.observePortfolioEarnings(saved, positions, incoming, now, 43);
  assert.equal(round.history, saved);
  assert.equal(round.current.CNY.priced, 11);
  assert.equal(round.current.CNY.retainedCloses, 1);
  assert.equal(round.current.CNY.provisional, 1);
  const html = render(positions, { now, ...round, holdingsRevision: 43 });
  assert.match(html, /本轮计入 11\/13/);
  assert.match(html, /含 1 只沿用同日核验收盘/);
  assert.match(html, /当前持仓版本 43/);
  assert.match(html, /15:12:30 北京 快照 · 持仓版本 42 · 快照覆盖 13\/13/);
  assert.match(html, /25 留/);
  assert.doesNotMatch(html, /25 ✓/);
  const restored = earnings.observePortfolioEarnings(saved, positions, closed, now, 43);
  assert.equal(restored.history, saved, "a version-only change must not re-date the snapshot");
  assert.match(render(positions, { now, ...restored, holdingsRevision: 43 }), /25 ✓/);
});

test("explicit price conflicts invalidate the amount while provisional rows only retain a previous complete observation", () => {
  const initial = recordPortfolioEarnings(empty(), positions(), quotes(), now);
  const held = earnings.observePortfolioEarnings(initial, positions(), {}, now, 19);
  assert.match(render(positions(), { now, ...held, holdingsRevision: 19 }), /持仓版本 未记录/);
  const conflict = { "000001": quote({ priceReview: { issue: "conflict" } }) };
  const result = earnings.observePortfolioEarnings(initial, positions(), conflict, now, 19);
  assert.equal(result.history.days[0].profit, null);
  assert.equal(result.history.days[0].priceIssue, true);
  assert.match(render(positions(), { now, ...result, holdingsRevision: 19 }), /收益已失效/);
  const reloaded = parseEarningsHistory(JSON.parse(JSON.stringify(result.history)));
  assert.deepEqual(reloaded, result.history);
  assert.equal(recordPortfolioEarnings(reloaded, positions(), {}, now).days[0].priceIssue, true);
  assert.equal(recordPortfolioEarnings(reloaded, positions(), quotes(), now).days[0].priceIssue, undefined);
  const cached = recordPortfolioEarnings(empty(), positions(), {
    "000001": quote({ verifiedCloseDate: "2026-10-09", retainedClose: { at: now.toISOString(), reason: "retry" } }),
  }, now, 19);
  assert.equal(cached.days[0].retainedCloses, 1);
  assert.deepEqual(parseEarningsHistory(cached), cached);
  for (const patch of [{ holdingsRevision: -1 }, { priceIssue: true }, { retainedCloses: 2 }]) {
    assert.deepEqual(parseEarningsHistory({ version: 1, days: [{ ...cached.days[0], ...patch }] }), empty());
  }
});

test("a New York snapshot keeps its local date and an unexplained exit cannot appear as a verified gain", () => {
  const now = new Date("2026-10-10T01:00:00Z");
  const positions = { "US:AAPL": holding({ code: "AAPL", market: "US", currency: "USD" }) };
  const quoted = { "US:AAPL": quote({ time: "16:00:00", quoteKind: "delayed", verifiedCloseDate: "2026-10-09" }) };
  const closed = earnings.observePortfolioEarnings(empty(), positions, quoted, now, 23);
  const html = render(positions, { now, ...closed, holdingsRevision: 23 });
  assert.match(html, /2026-10-09 本轮计入 1\/1/);
  assert.match(html, /21:00:00 美东 快照/);
  const cleared = earnings.observePortfolioEarnings(closed.history, {}, {}, now, 24);
  const pending = render({}, { now, ...cleared, holdingsRevision: 24 });
  assert.match(pending, /缺少卖出流水/);
  assert.match(pending, /当日不计入合计/);
  assert.doesNotMatch(pending, /9 ✓|沿用今日完整快照/);
});

test("market dates keep New York summer and winter midnight independent of Shanghai", () => {
  for (const [when, ny, shanghai] of [
    ["2026-03-08T04:59:59Z", "2026-03-07", "2026-03-08"],
    ["2026-03-09T04:00:00Z", "2026-03-09", "2026-03-09"],
    ["2026-07-01T03:59:59Z", "2026-06-30", "2026-07-01"],
    ["2026-07-01T16:00:00Z", "2026-07-01", "2026-07-02"],
    ["2026-11-02T04:59:59Z", "2026-11-01", "2026-11-02"],
    ["2026-11-02T05:00:00Z", "2026-11-02", "2026-11-02"],
    ["2026-12-31T16:00:00Z", "2026-12-31", "2027-01-01"],
  ]) {
    assert.equal(earningsMarketDate("USD", new Date(when)), ny);
    assert.equal(earningsMarketDate("CNY", new Date(when)), shanghai);
  }
});
