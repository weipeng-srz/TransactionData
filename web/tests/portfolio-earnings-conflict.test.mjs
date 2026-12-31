import test from "node:test";
import assert from "node:assert/strict";
import { observePortfolioEarnings, parseEarningsHistory, recordPortfolioEarnings, summarizeEarnings } from "../app/lib/portfolioEarnings.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";

const code = "600000", date = "2026-12-25";
const bar = { date, open: 10, high: 11, low: 10, close: 11, volume: 10000 };
const stock = { code, shares: 100, cost: 10, updatedAt: "2026-12-23T03:00:00Z" };
const holdings = { [code]: stock };
const first = date + "T07:01:10Z", later = date + "T07:04:00Z", latest = date + "T07:05:00Z";
const weekend = "2026-12-26T01:00:00Z";
const empty = { version: 1, days: [] };
function quote(fetchedAt, status, overrides = {}) {
  const primary = { ...bar, code, price: 11, previousClose: 10, time: "15:00:00", provider: "新浪", fetchedAt };
  return { ...primary, status: "ready", source: "新浪", realtimeFetch: "ready", dailyFetch: "ready", candles: [bar],
    dailyHistory: { code, covered: true, dataAt: date, bars: new Map([[date, bar]]), observedAt: date + " 15:01:00",
      priceBasis: "不复权", updatedAt: first, source: "原始日 K" },
    crossCheck: status && { status, detail: "多源报价" + status, primary, secondary: { ...primary,
      provider: "腾讯", price: status === "conflict" ? 10.9 : 11 } }, ...overrides };
}
function save(history, raw, now, positions = holdings) {
  const asOf = new Date(now);
  return recordPortfolioEarnings(history, positions, reviewPortfolioPrices(raw, positions, asOf), asOf);
}
const reload = history => parseEarningsHistory(JSON.parse(JSON.stringify(history)));

test("a late tab cannot resurrect an earlier verified close after cross-check failure", () => {
  const clean = { [code]: quote(first, "matched") };
  const initial = save(empty, clean, first);
  assert.equal(initial.days[0].profit, 100);
  assert.equal(initial.days[0].closeVerified, true);
  const disputed = save(initial, { [code]: quote(later, "conflict") }, later);
  const saved = reload(disputed);
  assert.deepEqual(saved, disputed);
  assert.equal(saved.days[0].profit, null);
  assert.equal(saved.days[0].priceIssue, true);
  assert.deepEqual(saved.days[0].closeTimes, [Date.parse(later)]);
  assert.equal(saved.days[0].corrections[0].profit, 100);
  for (const retry of [clean, {}, { [code]: quote(latest) }, { [code]: quote(latest, "unavailable") },
    { [code]: quote(latest, "incomparable") }, { [code]: quote(first, "matched", { retainedClose: { at: latest } }) }]) {
    assert.equal(save(saved, retry, latest), saved);
  }
  const restored = save(saved, { [code]: quote(latest, "matched") }, latest);
  assert.equal(restored.days[0].profit, 100);
  assert.equal(restored.days[0].closeVerified, true);
  assert.equal(restored.days[0].closeVersion, 2);
  assert.equal(save(restored, { [code]: quote(later, "conflict") }, weekend), restored);
});

test("a weekend conflict withdraws only an existing same-position close, never inventing a new return", () => {
  const initial = save(empty, { [code]: quote(first) }, first);
  const raw = { [code]: quote(weekend, "conflict") };
  assert.equal(save(empty, raw, weekend), empty);
  assert.equal(save(initial, raw, weekend, { [code]: { ...stock, shares: 200 } }), initial);
  const asOf = new Date(weekend);
  const result = observePortfolioEarnings(initial, holdings, reviewPortfolioPrices(raw, holdings, asOf), asOf);
  assert.equal(result.current.CNY, undefined);
  assert.equal(result.history.days.length, 1);
  assert.equal(result.history.days[0].date, date);
  assert.equal(result.history.days[0].priceIssue, true);
  assert.equal(summarizeEarnings(result.history.days, "CNY").profit, null);
  assert.equal(save(result.history, { [code]: quote(first, "matched") }, weekend), result.history);
  const restored = save(result.history, { [code]: quote(weekend, "matched") }, weekend);
  assert.equal(restored.days[0].profit, 100);
  assert.equal(restored.days[0].closeVerified, true);
});

test("only the disputed holding needs a new cross-check and other constituents keep their clocks", () => {
  const other = "600001";
  const positions = { [other]: { ...stock, code: other }, ...holdings };
  const second = quote(first, undefined, { code: other, dailyHistory: { ...quote(first).dailyHistory, code: other } });
  const clean = { [code]: quote(first), [other]: second };
  const start = save(empty, clean, first, positions);
  assert.equal(start.days[0].profit, 200);
  const disputed = save(start, { [code]: quote(later, "conflict") }, later, positions);
  assert.deepEqual(disputed.days[0].closeTimes, [Date.parse(later), Date.parse(first)]);
  const restored = save(reload(disputed), { ...clean, [code]: quote(latest, "matched") }, latest, positions);
  assert.equal(restored.days[0].profit, 200);
  assert.equal(restored.days[0].closeVerified, true);
});

test("intraday disputes survive a reload before the first close and clear on a later trade", () => {
  const intraday = { status: "ready", date, time: "09:30:15", fetchedAt: date + "T01:30:16Z",
    previousClose: 10, price: 11, crossCheck: { status: "conflict" } };
  const now = new Date(date + "T01:31:00Z");
  const disputed = recordPortfolioEarnings(empty, holdings, { [code]: intraday }, now);
  assert.equal(disputed.days[0].profit, null);
  assert.deepEqual(reload(disputed), disputed);
  const single = { ...intraday, crossCheck: undefined, fetchedAt: date + "T01:30:20Z" };
  assert.equal(recordPortfolioEarnings(disputed, holdings, { [code]: single }, now), disputed);
  const next = recordPortfolioEarnings(disputed, holdings, { [code]: { ...single, time: "09:30:18" } }, now);
  assert.equal(next.days[0].profit, 100);
  assert.equal(next.days[0].disputedClocks, undefined);
});

test("US half-day disputes still block a single-source close during the following holiday", () => {
  const date = "2026-12-24", key = "US:AAPL";
  const positions = { [key]: { ...stock, code: "AAPL", currency: "USD", market: "US" } };
  const dailyBar = { ...bar, date };
  const close = { ...dailyBar, code: "AAPL", time: "13:00:00", quoteKind: "delayed", source: "新浪",
    previousClose: 10, price: 11, fetchedAt: date + "T18:02:00Z", status: "ready", candles: [dailyBar],
    realtimeFetch: "ready", dailyFetch: "ready", dailyHistory: { code: "AAPL", covered: true, dataAt: date,
      priceBasis: "不复权", observedAt: date + " 13:01:00", source: "日 K", bars: new Map([[date, dailyBar]]) } };
  const initial = save(empty, { [key]: close }, close.fetchedAt, positions);
  assert.equal(initial.days[0].closeVerified, true);
  const holiday = "2026-12-25T13:00:00Z";
  const fresh = { ...close, fetchedAt: holiday };
  const rejected = reload(save(initial, { [key]: { ...fresh, crossCheck: { status: "conflict" } } }, holiday, positions));
  assert.equal(rejected.days[0].profit, null);
  assert.equal(rejected.days[0].date, date);
  assert.equal(rejected.days[0].currency, "USD");
  assert.equal(save(rejected, { [key]: fresh }, holiday, positions), rejected);
  const restored = save(rejected, { [key]: { ...fresh, crossCheck: { status: "matched" } } }, holiday, positions);
  assert.equal(restored.days[0].profit, 100);
  assert.equal(restored.days[0].date, date);
});

test("an older tab for one holding does not suppress a fresh dispute for another", () => {
  const other = "600001";
  const positions = { ...holdings, [other]: { ...stock, code: other } };
  const second = { code: other, dailyHistory: { ...quote(first).dailyHistory, code: other } };
  const clean = { [code]: quote(later, "matched"), [other]: quote(first, "matched", second) };
  const saved = save(empty, clean, later, positions);
  const result = save(saved, { [code]: quote(first, "conflict"), [other]: quote(latest, "conflict", second) }, latest, positions);
  assert.equal(result.days[0].profit, null);
  assert.deepEqual(result.days[0].disputedClocks, ["", "15:00:00"]);
  assert.deepEqual(result.days[0].closeTimes, [Date.parse(later), Date.parse(latest)]);
  assert.equal(save(result, clean, latest, positions).days[0].profit, null);
});

function correctedDaily(fetchedAt, close, updatedAt = fetchedAt) {
  const revised = { ...bar, close };
  return quote(fetchedAt, undefined, { candles: [revised], dailyHistory: {
    ...quote(fetchedAt).dailyHistory, updatedAt, observedAt: date + " 15:02:00", bars: new Map([[date, revised]]),
  } });
}

test("same-value receipts guard both feed clocks without replacing the amount, version or observation time", () => {
  const initial = save(empty, { [code]: quote(first, "matched") }, first);
  const checked = save(initial, { [code]: quote(latest, "matched") }, latest);
  assert.deepEqual(checked.days[0], { ...initial.days[0], recheck: {
    observedAt: new Date(latest).toISOString(), closeTimes: [Date.parse(latest)],
  } });
  const next = reload(save(checked, { [code]: correctedDaily(latest, 11) }, latest));
  const proof = { observedAt: new Date(latest).toISOString(), closeTimes: [Date.parse(latest)], dailyTimes: [Date.parse(latest)] };
  assert.deepEqual(next.days[0], { ...initial.days[0], recheck: proof });
  for (const row of [quote(later, "conflict"), correctedDaily(latest, 10.9, later),
    correctedDaily(later, 10.9, latest), correctedDaily(latest, 11), quote(first, "matched")]) {
    assert.equal(save(next, { [code]: row }, weekend), next);
  }
  const withdrawn = save(next, { [code]: quote(weekend, "conflict") }, weekend);
  assert.equal(withdrawn.days[0].profit, null);
  assert.equal(withdrawn.days[0].recheck, undefined);
  assert.deepEqual(withdrawn.days[0].dailyTimes, proof.dailyTimes);
  assert.deepEqual(withdrawn.days[0].corrections, [{ version: 1, profit: 100, observedAt: initial.days[0].observedAt }]);
  assert.deepEqual(reload(withdrawn), withdrawn);
});

test("the same close cannot advance receipts with a retained quote or a different book revision", () => {
  const record = (history, at, revision, patch) => recordPortfolioEarnings(history, holdings,
    reviewPortfolioPrices({ [code]: quote(at, "matched", patch) }, holdings, new Date(at)), new Date(at), revision);
  const initial = record(empty, first, 8);
  assert.equal(record(initial, latest, 9), initial);
  assert.equal(record(initial, latest, 8, { retainedClose: { at: first } }), initial);
  const fresh = record(initial, latest, 8);
  assert.equal(fresh.days[0].holdingsRevision, 8);
  assert.equal(fresh.days[0].closeVersion, 1);
  assert.equal(fresh.days[0].observedAt, initial.days[0].observedAt);
  assert.equal(record(fresh, latest, 8), fresh);
});

test("first raw-close conflict on Friday, Saturday or Monday before open removes the same 100 CNY", () => {
  const start = save(empty, { [code]: quote(first) }, first);
  for (const at of [later, weekend, "2026-12-28T01:00:00Z"]) {
    const raw = { [code]: correctedDaily(at, 10.90) };
    const asOf = new Date(at);
    const reviewed = reviewPortfolioPrices(raw, holdings, asOf);
    assert.match(reviewed[code].priceReview.issue, /收盘价冲突/);
    const result = observePortfolioEarnings(start, holdings, reviewed, asOf);
    const history = reload(result.history);
    assert.deepEqual(history, result.history);
    assert.equal(history.days.length, 1);
    const [row] = history.days;
    assert.equal(row.date, date);
    assert.equal(row.priceIssue, true);
    assert.match(row.priceIssueReason, /600000.*新浪.*11 元.*原始日 K.*10\.9 元/);
    assert.equal(row.closeVerified, undefined);
    assert.equal(row.profit, null);
    assert.equal(row.openingValue, null);
    assert.deepEqual(row.corrections, [{ version: 1, profit: 100, observedAt: new Date(first).toISOString() }]);
    assert.equal(summarizeEarnings(history.days, "CNY", "2026-12").profit, null);
    assert.equal(save(history, raw, at), history, "repeated evidence does not generate another correction");
    if (at !== later) {
      assert.equal(result.current.CNY, undefined);
      assert.equal(save(empty, raw, at), empty);
      assert.equal(save(start, raw, at, { [code]: { ...stock, cost: 10.1 } }), start);
      assert.equal(save(start, { [code]: quote(at, undefined, { dailyFetch: "error", dailyHistory: undefined }) }, at), start);
    }
  }
});

test("a later daily correction survives old quotes and old bars independently, until a fresh pair agrees", () => {
  const start = save(empty, { [code]: quote(first) }, first);
  const disputed = reload(save(start, { [code]: correctedDaily(first, 10.9, weekend) }, weekend));
  assert.equal(disputed.days[0].profit, null);
  assert.deepEqual(disputed.days[0].closeTimes, [Date.parse(first)]);
  assert.deepEqual(disputed.days[0].dailyTimes, [Date.parse(weekend)]);
  const after = "2026-12-26T02:00:00Z";
  for (const stale of [quote(first), quote(after), correctedDaily(first, 11, weekend),
    { ...correctedDaily(after, 11), retainedClose: { at: after } }]) {
    assert.equal(save(disputed, { [code]: stale }, after), disputed);
  }
  const restored = save(disputed, { [code]: correctedDaily(first, 11, after) }, after);
  assert.equal(restored.days[0].profit, 100);
  assert.equal(restored.days[0].closeVerified, true);
  assert.equal(restored.days[0].closeVersion, 2);
  assert.equal(restored.days[0].reviewIssues, undefined);
  assert.equal(restored.days[0].priceIssueReason, undefined);
  assert.equal(save(restored, { [code]: correctedDaily(after, 10.9, weekend) }, after), restored);
  assert.deepEqual(reload(restored), restored);
});

test("a mixed-date portfolio withdraws Friday's conflict and keeps Monday's observation independent", () => {
  const other = "600001";
  const positions = { ...holdings, [other]: { ...stock, code: other } };
  const second = { code: other, dailyHistory: { ...quote(first).dailyHistory, code: other } };
  const start = save(empty, { [code]: quote(first), [other]: quote(first, undefined, second) }, first, positions);
  const monday = "2026-12-28T01:31:00Z";
  const asOf = new Date(monday);
  const raw = { [code]: correctedDaily(monday, 10.90), [other]: quote(monday, undefined, {
    ...second, date: "2026-12-28", time: "09:30:59", previousClose: 11, price: 11.5,
  }) };
  const result = observePortfolioEarnings(start, positions, reviewPortfolioPrices(raw, positions, asOf), asOf);
  const [friday, today] = result.history.days;
  assert.equal(friday.date, date);
  assert.equal(friday.corrections[0].profit, 200);
  assert.equal(friday.profit, null);
  assert.deepEqual(friday.closeTimes, [Date.parse(monday), Date.parse(first)]);
  assert.equal(today.date, "2026-12-28");
  assert.equal(today.priced, 1);
  assert.equal(today.priceIssue, undefined);
  assert.equal(result.current.CNY, today);
  assert.deepEqual(reload(result.history), result.history);
});

test("a US early-close dispute first seen on the holiday withdraws returns even with independent valuation evidence", () => {
  const day = "2026-12-24", key = "US:AAPL";
  const positions = { [key]: { ...stock, code: "AAPL", currency: "USD", market: "US" } };
  const session = { ...bar, date: day };
  const received = day + "T18:10:00Z";
  const row = { ...session, code: "AAPL", time: "13:00:00", quoteKind: "delayed", source: "新浪",
    previousClose: 10, price: 11, fetchedAt: received, status: "ready", candles: [session],
    realtimeFetch: "ready", dailyFetch: "ready", dailyHistory: { code: "AAPL", covered: true, dataAt: day,
      priceBasis: "不复权", observedAt: day + " 13:01:00", source: "日 K", updatedAt: received, bars: new Map([[day, session]]) } };
  const initial = save(empty, { [key]: row }, received, positions);
  assert.equal(initial.days[0].closeVerified, true);
  const holiday = new Date("2026-12-25T13:00:00Z");
  const late = { ...row, dailyHistory: { ...row.dailyHistory, updatedAt: holiday.toISOString(),
    bars: new Map([[day, { ...session, close: 10.9 }]]), publicClose: { ...session, code: "AAPL",
      price: 11, time: "13:00:00", observedAt: day + " 13:10:00", provider: "Yahoo Finance" } } };
  const view = reviewPortfolioPrices({ [key]: late }, positions, holiday);
  assert.equal(view[key].price, 11);
  assert.ok(view[key].priceReview.issue);
  const result = observePortfolioEarnings(initial, positions, view, holiday);
  assert.equal(result.current.USD, undefined);
  assert.equal(result.history.days.length, 1);
  assert.equal(result.history.days[0].date, day);
  assert.equal(result.history.days[0].corrections[0].profit, 100);
  assert.equal(summarizeEarnings(result.history.days, "USD").profit, null);
});

test("a late price dispute over a prior intraday estimate cannot be reversed with an earlier close from a slow tab", () => {
  const beforeClose = { status: "ready", date, time: "14:55:00", previousClose: 10, price: 10.5 };
  const saved = recordPortfolioEarnings(empty, holdings, { [code]: beforeClose }, new Date(date + "T06:55:02Z"));
  assert.equal(saved.days[0].profit, 50);
  const disputed = reload(save(saved, { [code]: correctedDaily(weekend, 10.9) }, weekend));
  assert.equal(disputed.days[0].profit, null);
  assert.equal(disputed.days[0].closeVersion, undefined);
  assert.deepEqual(disputed.days[0].reviewIssues, [0]);
  assert.equal(save(disputed, { [code]: quote(first) }, weekend), disputed);
  const after = "2026-12-26T02:00:00Z";
  const restored = save(disputed, { [code]: correctedDaily(after, 11) }, after);
  assert.equal(restored.days[0].profit, 100);
  assert.equal(restored.days[0].closeVersion, 1);
});
