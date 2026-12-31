import assert from "node:assert/strict";
import test from "node:test";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { buildSessionProfits, sessionHoldingProfit } from "../app/lib/quoteEvidence.ts";
import { parseEarningsHistory, recordPortfolioEarnings, summarizeEarnings } from "../app/lib/portfolioEarnings.ts";
import { calculatePortfolioTotals, convertPortfolioTotalsToCny } from "../app/lib/watchlist.ts";
import { buildPortfolioWorkbenchDigest } from "../app/lib/portfolioWorkbench.ts";

const date = "2026-12-22";
const now = new Date(date + "T21:05:00Z");
const key = "US:AXTC";
const empty = { version: 1, days: [] };
const holding = code => ({ code, market: "US", currency: "USD", cost: 2.8, shares: 100, updatedAt: "2026-12-11T21:15:00Z" });
const owner = { [key]: holding("AXTC") };
const bar = { date, open: 2.4, high: 2.5, low: 2.2, close: 2.335, volume: 5_000 };
const prior = { ...bar, date: "2026-12-21", close: 2.5 };
const history = { dataAt: date, covered: true, priceBasis: "不复权", observedAt: date + " 16:03:00",
  bars: new Map([[prior.date, prior], [date, bar]]) };
const snapshot = {
  ...bar, price: bar.close, previousClose: prior.close, change: -0.165, changePct: -6.6,
  time: "16:00:00", source: "fixture", status: "ready", fetchedAt: now.toISOString(), quoteKind: "delayed",
  dailyFetch: "ready", dailyHistory: history, candles: [prior, bar], realtimeFetch: "ready",
  minuteFetch: { status: "error" }, partial: true,
};
const incomplete = { ...snapshot, time: "15:58:00", dailyFetch: "error", dailyHistory: undefined, candles: [] };
const session = (quotes, holdings = owner) => buildSessionProfits(holdings, quotes, { CN: "", US: date }).US;

test("19 complete returns and a 15:58 AXTC quote give 20 market values, 19 returns and one separate provisional amount", () => {
  const holdings = { ...owner };
  const input = { [key]: incomplete };
  for (const code of "ABCDEFGHIJKLMNOPQRS") {
    holdings["US:" + code] = holding(code);
    input["US:" + code] = snapshot;
  }
  const rows = reviewPortfolioPrices(input, holdings, now);
  const totals = calculatePortfolioTotals([], holdings, rows).byCurrency;
  assert.equal(totals.USD.priced, 20);
  assert.equal(totals.USD.marketValue, 4670);
  assert.equal(totals.USD.dayProfit, null);
  assert.equal(convertPortfolioTotalsToCny(totals, 7.2).dayProfit, null);
  const bucket = session(rows, holdings);
  assert.equal(bucket.priced, 19);
  assert.equal(bucket.positioned, 20);
  assert.equal(bucket.profit.toFixed(2), "-313.50");
  assert.equal(bucket.provisional.length, 1);
  assert.equal(bucket.provisional[0].code, "AXTC");
  assert.equal(bucket.provisional[0].profit.toFixed(2), "-16.50");
  assert.match(bucket.provisional[0].reason, /日 K 拉取失败/);
  assert.equal(incomplete.profitPending, undefined);
  const digest = buildPortfolioWorkbenchDigest([holding("AXTC")], owner, rows);
  assert.equal(digest.holdings[0].dayChangePct, null);
  assert.equal(digest.holdings[0].marketValue, 233.5);
  const recorded = recordPortfolioEarnings(empty, holdings, rows, now);
  const day = recorded.days[0];
  assert.deepEqual([day.status, day.priced, day.provisional, day.profit], ["incomplete_quotes", 19, 1, null]);
  assert.equal(summarizeEarnings(recorded.days, "USD").recordedDays, 0);
  assert.deepEqual(parseEarningsHistory(JSON.parse(JSON.stringify(recorded))), recorded);
  assert.deepEqual(parseEarningsHistory({ version: 1, days: [{ ...day, provisional: 2 }] }), empty);
});

test("a retried close requires an independent daily bar and regular close, while failed minutes alone do not block returns", () => {
  const pending = reviewPortfolioPrices({ [key]: incomplete }, owner, now);
  const first = recordPortfolioEarnings(empty, owner, pending, now);
  assert.equal(session(pending).profit, null);
  assert.equal(first.days[0].priced, 0);
  for (const patch of [
    { dailyFetch: "error", partial: false }, { dailyFetch: "delayed" }, { dailyFetch: "loading" },
    { dailyHistoryRetained: true }, { dailyHistory: undefined }, { time: "15:58:00" },
    { quoteKind: "daily-close" }, { quoteKind: "daily-bar" },
    { dailyHistory: { ...history, observedAt: date + " 15:58:00" } },
  ]) {
    const rows = reviewPortfolioPrices({ [key]: { ...snapshot, ...patch } }, owner, now);
    assert.equal(rows[key].price, 2.335);
    assert.equal(session(rows).priced, 0);
    assert.equal(session(rows).provisional?.length, 1);
    assert.equal(recordPortfolioEarnings(first, owner, rows, now).days[0].profit, null);
  }
  const closed = reviewPortfolioPrices({ [key]: snapshot }, owner, now);
  assert.equal(session(closed).priced, 1);
  assert.equal(session(closed).provisional, undefined);
  const second = recordPortfolioEarnings(first, owner, closed, now);
  assert.equal(second.days[0].status, "estimated");
  assert.equal(second.days[0].profit.toFixed(2), "-16.50");
  assert.equal(second.days[0].provisional, undefined);
  assert.equal(recordPortfolioEarnings(second, owner, pending, new Date(date + "T21:08:00Z")), second);
});

test("the raw daily-fetch failure flag also prevents complete coverage before the review projection", () => {
  const quotes = { [key]: { ...snapshot, dailyFetch: "error", partial: false } };
  assert.equal(session(quotes).priced, 0);
  assert.equal(calculatePortfolioTotals([], owner, quotes).byCurrency.USD.dayProfit, null);
  assert.equal(recordPortfolioEarnings(empty, owner, quotes, now).days[0].provisional, 1);
});

test("a live intraday estimate needs recent daily evidence and must not turn into a close by aging", () => {
  const live = new Date(date + "T20:59:00Z");
  const raw = { ...snapshot, time: "15:58:00", fetchedAt: live.toISOString(),
    dailyHistory: { ...history, observedAt: date + " 15:55:00", dataAt: prior.date, bars: new Map([[prior.date, prior]]) } };
  const quotes = { [key]: raw };
  assert.equal(session(reviewPortfolioPrices(quotes, owner, live)).priced, 1);
  for (const asOf of [now, new Date("2026-12-23T13:00:00Z"), new Date("2026-12-23T15:00:00Z")]) {
    assert.equal(session(reviewPortfolioPrices(quotes, owner, asOf)).priced, 0);
  }
});

test("unsettled prior references block total returns while unknown share units also block market value", () => {
  const verified = reviewPortfolioPrices({ [key]: snapshot }, owner, now);
  const first = recordPortfolioEarnings(empty, owner, verified, now);
  const mismatch = { ...snapshot, previousClose: 2.65 };
  const reviewed = reviewPortfolioPrices({ [key]: mismatch }, owner, now);
  const row = reviewed[key];
  assert.equal(row.priceReview.valuationBlocked, false);
  assert.match(row.priceReview.issue, /报价基准/);
  assert.equal(row.price, 2.335);
  assert.equal(row.changePct, null);
  assert.equal(sessionHoldingProfit(owner[key], row), null);
  assert.equal(session(reviewed).provisional, undefined);
  const totals = calculatePortfolioTotals([], owner, reviewed).byCurrency.USD;
  assert.deepEqual([totals.priced, totals.marketValue, totals.profit, totals.dayProfit], [1, 233.5, -46.5, null]);
  assert.equal(recordPortfolioEarnings(first, owner, reviewed, now).days[0].profit, null);
  const unknown = reviewPortfolioPrices({ [key]: { ...snapshot, dailyHistory: { ...history, unverifiedDates: [date] } } }, owner, now)[key];
  assert.equal(unknown.priceReview.valuationBlocked, true);
  assert.equal(unknown.priceReview.price, 2.335);
  assert.equal(unknown.price, null);
});

test("a corporate-action flag predating the holding does not disqualify an independently verified return", () => {
  const quoted = { ...snapshot, dailyHistory: { ...history, unverifiedDates: ["2026-11-09"] } };
  const reviewed = reviewPortfolioPrices({ [key]: quoted }, owner, now);
  assert.equal(session(reviewed).priced, 1);
  assert.equal(recordPortfolioEarnings(empty, owner, reviewed, now).days[0].priced, 1);
  const uncertain = { ...snapshot, dailyHistory: { ...history, unverifiedDates: ["2026-12-18"] } };
  const held = reviewPortfolioPrices({ [key]: uncertain }, owner, now);
  assert.equal(session(held).priced, 0);
  assert.equal(recordPortfolioEarnings(empty, owner, held, now).days[0].priced, 0);
});

test("post-close CN and early-close US require a new regular close and daily history, even when minute data is absent", () => {
  for (const [market, code, tradingDate, closingTime, asOf] of [
    ["CN", "000001", "2026-12-22", "15:00:00", "2026-12-22T07:05:00Z"],
    ["US", "AXTC", "2026-12-24", "13:00:00", "2026-12-24T18:05:00Z"],
  ]) {
    const id = market === "CN" ? code : "US:" + code;
    const holdings = { [id]: { ...holding(code), market, currency: market === "CN" ? "CNY" : "USD" } };
    const dailyHistory = { ...history, dataAt: tradingDate, observedAt: tradingDate + " " + closingTime, bars: new Map([[tradingDate, { ...bar, date: tradingDate }]]) };
    const quote = { ...snapshot, dailyHistory, date: tradingDate, time: closingTime, fetchedAt: asOf };
    const result = patch => reviewPortfolioPrices({ [id]: { ...quote, ...patch } }, holdings, new Date(asOf));
    assert.equal(result({})[id].profitPending, undefined);
    assert.equal(recordPortfolioEarnings(empty, holdings, result({}), new Date(asOf)).days[0].status, "estimated");
    const stale = result({ time: market === "US" ? "12:58:00" : "14:58:00" });
    assert.match(stale[id].profitPending, /收盘/);
    assert.equal(recordPortfolioEarnings(empty, holdings, stale, new Date(asOf)).days[0].profit, null);
  }
});

test("a retained intraday bar from the previous day or future observations cannot certify current returns", () => {
  const live = new Date(date + "T17:00:00Z");
  const dailyHistory = { ...history, dataAt: prior.date, observedAt: prior.date + " 16:02:00", bars: new Map([[prior.date, prior]]) };
  const raw = { ...snapshot, time: "11:58:00", fetchedAt: live.toISOString(), dailyHistory };
  for (const patch of [
    { dailyHistory: { ...dailyHistory, observedAt: prior.date + " 15:58:00" } },
    { dailyHistory: { ...dailyHistory, observedAt: date + " 13:00:00" } },
    { fetchedAt: date + "T17:01:00Z" },
    { time: "12:10:00" },
  ]) {
    const rows = reviewPortfolioPrices({ [key]: { ...raw, ...patch } }, owner, live);
    assert.equal(session(rows).priced, 0);
    assert.equal(session(rows).provisional.length, 1);
  }
});

test("a premarket timestamp in the US regular quote field never qualifies after the opening bell", async () => {
  const { parseUSQuoteResponse } = await import("../app/lib/usStockRealtime.ts");
  const dailyHistory = { ...history, dataAt: prior.date, observedAt: prior.date + " 16:02:00", bars: new Map([[prior.date, prior]]) };
  const fields = Array(31).fill("0");
  Object.assign(fields, { 0: "AXTC", 1: "2.335", 10: "5000", 26: "2.5" });
  for (const [stamp, utc, expected] of [["Dec 22 8:58 AM EST", "16:01", 0], ["Dec 22 9:30 AM EST", "14:31", 1],
    ["Dec 22 9:30 AM EST", "16:01", 0], ["Dec 22 11:00 AM EST", "16:01", 1]]) {
    const received = new Date(date + "T" + utc + ":00Z");
    fields[25] = stamp;
    const parsed = parseUSQuoteResponse('var hq_str_gb_axtc="' + fields.join(",") + '";', "AXTC", received);
    assert.equal(parsed.marketStatus, "交易中");
    assert.equal(parsed.date, date);
    const rows = reviewPortfolioPrices({ [key]: { ...snapshot, ...parsed, dailyHistory, candles: [prior] } }, owner, received);
    assert.equal(session(rows).priced, expected, stamp);
    const totals = calculatePortfolioTotals([], owner, rows).byCurrency.USD;
    assert.equal(totals.marketValue, stamp.includes("8:58") ? 0 : 233.5);
    assert.equal(totals.dayProfit?.toFixed(2) ?? null, expected ? "-16.50" : null);
    const earnings = recordPortfolioEarnings(empty, owner, rows, received).days;
    if (stamp.includes("8:58")) {
      assert.equal(earnings.length, 0);
      assert.equal(parsed.time, "08:58:00");
      assert.match(rows[key].profitPending, /常规/);
    } else if (!expected) {
      assert.match(rows[key].profitPending, /延迟/);
      assert.equal(earnings[0].provisional, 1);
      assert.equal(earnings[0].profit, null);
    } else assert.equal(earnings.length, 1);
  }
});

test("US postmarket times are excluded using the actual close on regular and shortened sessions", () => {
  for (const [tradingDate, time, received] of [
    ["2026-12-22", "16:01:00", "2026-12-22T21:02:00Z"],
    ["2026-12-24", "13:01:00", "2026-12-24T18:02:00Z"],
  ]) {
    const dailyHistory = { ...history, dataAt: tradingDate, observedAt: tradingDate + " " + time, bars: new Map([[tradingDate, { ...bar, date: tradingDate }]]) };
    const quote = { ...snapshot, dailyHistory, date: tradingDate, time, fetchedAt: received };
    const rows = reviewPortfolioPrices({ [key]: quote }, owner, new Date(received));
    assert.match(rows[key].profitPending, /常规/);
    assert.equal(buildSessionProfits(owner, rows, { CN: "", US: tradingDate }).US.priced, 0);
    assert.equal(calculatePortfolioTotals([], owner, rows).byCurrency.USD.dayProfit, null);
    assert.equal(recordPortfolioEarnings(empty, owner, rows, new Date(received)).days.length, 0);
  }
});

test("a documented first purchase earns 20 before fees, with a separate verified closing observation", async () => {
  const { recordTrade } = await import("../app/lib/holdingTrades.ts");
  const code = "600018";
  const date = "2026-12-25";
  const clock = new Date(date + "T07:05:00Z");
  const owner = { [code]: { code, ...recordTrade(null, { mode: "open", date }, 500, 6.19, "CN", clock), updatedAt: date + "T02:00:00Z" } };
  const bar = { date, open: 6.18, high: 6.25, low: 6.17, close: 6.23, volume: 10000, factor: 1 };
  const prior = { ...bar, date: "2026-12-24", close: 6.2 };
  const raw = { ...bar, code, status: "ready", price: 6.23, previousClose: 6.2, time: "15:00:00",
    source: "fixture", dailyFetch: "ready", realtimeFetch: "ready", fetchedAt: clock.toISOString(), candles: [prior, bar],
    dailyHistory: { code, dataAt: date, covered: true, priceBasis: "不复权", observedAt: date + " 15:02:00",
      bars: new Map([[prior.date, prior], [date, bar]]) } };
  const pending = reviewPortfolioPrices({ [code]: { ...raw, dailyFetch: "error" } }, owner, clock);
  assert.equal(sessionHoldingProfit(owner[code], pending[code]), 20);
  const before = recordPortfolioEarnings(empty, owner, pending, clock);
  assert.equal(before.days[0].profit, null);
  const final = recordPortfolioEarnings(before, owner, reviewPortfolioPrices({ [code]: raw }, owner, clock), clock);
  assert.equal(final.days[0].profit, 20);
  assert.equal(final.days[0].openingValue, 3095);
  assert.equal(parseEarningsHistory(final).days[0].closeVerified, true);
});
