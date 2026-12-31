import test from "node:test";
import assert from "node:assert/strict";
import { actionReturn, reviewPrice } from "../app/lib/corporateActions.ts";
import { adjustUSDailyRows, parseUSActions } from "../app/lib/usCorporateActions.ts";
import { fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";
import { aggregateCandles, parseMarketCsv } from "../app/lib/market.ts";
import { buildHoldingDailyLevels, readHoldingDailyHistory } from "../app/lib/holdingDailyLevels.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { buildSessionProfits, sessionHoldingProfit } from "../app/lib/quoteEvidence.ts";
import { recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";
import { calculatePortfolioTotals } from "../app/lib/watchlist.ts";
import { evaluateHolding, parseMonitorDaily } from "../app/lib/monitorMarket.ts";

const date = "2026-12-21";
const now = new Date(date + "T21:05:00Z");
const key = "US:LNOK";
const holdings = { [key]: { code: "LNOK", market: "US", currency: "USD", shares: 10, cost: 9, updatedAt: "2026-12-10T20:00:00Z" } };
const rawQuote = { price: 5.39, previousClose: 9.24, change: -3.85, changePct: -41.67, status: "ready",
  date, time: "16:00:00", open: 5.63, high: 5.75, low: 5.22, volume: 260000, quoteKind: "delayed", fetchedAt: now.toISOString() };
const bars = [
  { d: "2026-12-18", o: 8.43, h: 9.24, l: 8.43, c: 9.24, v: 30000 },
  { d: date, o: 5.63, h: 5.75, l: 5.22, c: 5.39, v: 260000 },
];
const factors = (code, data) => "var " + code + "_qfq= " + JSON.stringify({ total: data.length, data }) + "\n/* trailing signature */";
const base = { d: "1970-01-01", f: 1, c: 0 };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + " vs " + b);
async function historyFor(t, code, rows, events) {
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getDailyK")) return new Response(JSON.stringify(rows));
    if (String(url).endsWith("_qfq.js") && events) return new Response(factors(code, events));
    return new Response("upstream down", { status: 503 });
  });
  const csv = (await fetchUSMarketCsv({ code, days: 20 })).replace(/采集时间=[^,\n]+/, "采集时间=2026-12-21 16:03:00");
  const data = parseMarketCsv(csv);
  return { data, history: readHoldingDailyHistory(data, code, "US", "fixture", now.toISOString(), csv) };
}

test("Cboe correction repairs a missing LNOK distribution, retains raw OHLC and avoids a false low", async t => {
  const { data, history } = await historyFor(t, "LNOK", bars, [base]);
  assert.equal(history.actions[0].source, "Cboe BZX");
  assert.equal(history.bars.get("2026-12-18").close, 9.24);
  const candles = aggregateCandles(data.rows, "LNOK", "1d");
  close(candles[0].close, 5.46281538);
  const reviewed = reviewPortfolioPrices({ [key]: { ...rawQuote, dailyHistory: history } }, holdings);
  const row = reviewed[key];
  close(row.priceReview.result.rawPct, -100 * 3.85 / 9.24);
  close(row.priceReview.result.adjustedPct, candles[1].changePct);
  close(row.changePct, (5.39 + 3.77718462 - 9.24) / 9.24 * 100);
  assert.equal(row.changePct.toFixed(2), "-0.79");
  const levels = buildHoldingDailyLevels(history, row, "US", now);
  assert.equal(levels.priceIssue, "");
  assert.equal(levels.closed, true);
  assert.equal(levels.previousLow.crossing, null);
  close(levels.previousLow.price, 8.43 * 5.46281538 / 9.24);
  const session = buildSessionProfits(holdings, reviewed, { CN: "", US: date });
  const earnings = recordPortfolioEarnings({ version: 1, days: [] }, holdings, reviewed, now);
  const totals = calculatePortfolioTotals([], holdings, reviewed).byCurrency.USD;
  close(session.US.profit, -0.7281538);
  close(earnings.days[0].profit, session.US.profit);
  close(earnings.days[0].openingValue, 92.4);
  close(totals.dayProfit, session.US.profit);
  close(totals.profit, 10 * (5.39 - 9)); // cost P/L stays separate
  assert.equal(rawQuote.change, -3.85);
});

test("backfilled event and already adjusted reference do not double count cash", async t => {
  const { history } = await historyFor(t, "LNOK", bars, [{ d: date, f: 1, c: 0 }, { ...base, c: -3.77718462 }]);
  assert.equal(history.actions.length, 1);
  for (const previousClose of [9.24, 5.46281538, 5.46]) {
    const row = reviewPortfolioPrices({ [key]: { ...rawQuote, previousClose, dailyHistory: history } }, holdings)[key];
    assert.equal(row.previousClose, 9.24);
    close(sessionHoldingProfit(holdings[key], row), -0.7281538);
  }
  for (const quote of [{ ...rawQuote, previousClose: 6, dailyHistory: history }, rawQuote]) {
    const row = reviewPortfolioPrices({ [key]: quote }, holdings)[key];
    assert.equal(sessionHoldingProfit(holdings[key], row), null);
    assert.equal(row.changePct, null);
  }
  assert.equal(sessionHoldingProfit(holdings[key], { ...rawQuote, quoteRefreshFailed: true }), null);
});

test("cash, splits, reverse splits, and future events stay in their own units and periods", () => {
  const events = parseUSActions(factors("XYZ", [
    { d: "2026-09-08", f: 1, c: 0 }, { d: "2026-05-06", f: 10, c: 0 },
    { d: "2026-04-06", f: 5, c: 0 }, { ...base, f: 5, c: -2.5 },
  ]), "XYZ");
  assert.deepEqual(events.map(e => [e.ratio, e.cash]), [[.1, 0], [2, 0], [1, .5]]);
  const rows = [{ date: "2026-04-03", close: 10 }, { date: "2026-04-06", close: 9.5 },
    { date: "2026-05-06", close: 4.75 }, { date: "2026-09-08", close: 47.5 }];
  for (let i = 1; i <= 4; i++) {
    const prefix = rows.slice(0, i);
    const scales = adjustUSDailyRows(prefix, "XYZ", events);
    for (const bar of prefix) close(bar.close / scales.get(bar.date).factor, prefix.at(-1).close);
  }
  close(actionReturn(49, 5, events[0]).totalPct, -2);
  assert.equal(actionReturn(50, 5, { cash: 6, ratio: 1 }), null);
  assert.throws(() => parseUSActions(factors("XYZ", [base]), "XXX"));
  assert.throws(() => parseUSActions(factors("XYZ", [{ ...base, f: 0 }]), "XYZ"));
});

test("unreconciled split never mutates holdings or generates a valuation", () => {
  const history = { priceBasis: "不复权", bars: new Map([["2026-12-18", { close: 10 }]]),
    actions: [{ date, ratio: 2, cash: 0, source: "新浪美股复权" }] };
  const owner = { ...holdings[key], code: "TEST" };
  const quote = { ...rawQuote, price: 5, previousClose: 10, dailyHistory: history };
  const out = reviewPortfolioPrices({ "US:TEST": quote }, { "US:TEST": owner })["US:TEST"];
  assert.equal(out.priceReview.result.totalPct, 0);
  assert.equal(out.price, null);
  assert.equal(sessionHoldingProfit(owner, out), null);
  assert.equal(owner.shares, 10);
  const after = reviewPrice("TEST", "US", { ...quote, date: "2026-12-22", previousClose: 5 }, history, owner);
  assert.ok(after.splitPending);
});

test("unexplained overnight gap blocks daily conclusions and separates unavailable from zero", async t => {
  const { data, history } = await historyFor(t, "XYZ", bars, null);
  assert.match(data.priceBasis, /待核验/);
  assert.deepEqual(history.unverifiedDates, [date]);
  const row = reviewPortfolioPrices({ "US:XYZ": { ...rawQuote, dailyHistory: history, dailySignals: { count: 4 } } }, {})["US:XYZ"];
  assert.equal(row.dailySignals, undefined);
  assert.equal(buildHoldingDailyLevels(history, row, "US", now).comparisonQuote, null);
  assert.equal(sessionHoldingProfit({ shares: 10 }, row), null);
  assert.equal(sessionHoldingProfit({ shares: 10 }, { ...rawQuote, price: 9.24 }), 0);
});

test("an ex-date preceding its first daily bar rebases prior lows, even from an older cache", async t => {
  const asOf = new Date(date + "T15:00:05Z");
  t.mock.timers.enable({ apis: ["Date"], now: asOf.valueOf() });
  const { history } = await historyFor(t, "LNOK", bars.slice(0, 1), [base]);
  assert.equal(history.actions[0].date, date);
  assert.equal(history.bars.has(date), false);
  for (const actions of [history.actions, []]) {
    const cached = { ...history, actions, observedAt: date + " 10:00:01" };
    const row = reviewPortfolioPrices({ [key]: { ...rawQuote, time: "10:00:00", fetchedAt: asOf.toISOString(),
      dailyHistory: cached, score: { total: 89 } } }, holdings)[key];
    const levels = buildHoldingDailyLevels(cached, row, "US", asOf);
    close(levels.previousLow.price, 8.43 * 5.46281538 / 9.24);
    assert.equal(levels.previousLow.crossing, null);
    assert.equal(levels.priceIssue, "");
    assert.equal(row.score, null);
    assert.equal(levels.closed, false);
    assert.equal(row.changePct.toFixed(2), "-0.79");
  }
});

test("a pending split is retained before the daily bar, but a future split cannot enter the quote", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(date + "T15:00:05Z").valueOf() });
  const { history } = await historyFor(t, "XYZ", bars.slice(0, 1), [
    { d: "2026-12-22", f: 1, c: 0 }, { d: date, f: 0.5, c: 0 }, { ...base, f: 0.25 },
  ]);
  assert.deepEqual(history.actions.map(a => [a.date, a.ratio]), [[date, 2]]);
  const quote = { ...rawQuote, price: 4.62, dailyHistory: history };
  const row = reviewPortfolioPrices({ "US:XYZ": quote }, { "US:XYZ": { ...holdings[key], code: "XYZ" } })["US:XYZ"];
  assert.equal(row.price, null);
  assert.equal(row.priceReview.result.totalPct, 0);
});

test("unknown share basis is excluded from valuation and late conflicting evidence invalidates today's estimate", () => {
  const symbol = "US:XYZ";
  const owner = { [symbol]: { ...holdings[key], code: "XYZ" } };
  const initial = { ...rawQuote, price: 8.1, partial: true, dailyFetch: "ready", realtimeFetch: "ready",
    candles: [{ date }], minuteFetch: { status: "error" } };
  const before = recordPortfolioEarnings({ version: 1, days: [] }, owner, { [symbol]: initial }, now);
  close(before.days[0].profit, -11.4);
  for (const event of [{ actions: [{ date, cash: 0, ratio: 1.2 }] }, { unverifiedDates: [date] }]) {
    const dailyHistory = { ...event, priceBasis: "不复权", bars: new Map([["2026-12-18", { close: 9.24 }]]) };
    const reviewed = reviewPortfolioPrices({ [symbol]: { ...initial, dailyHistory } }, owner);
    const totals = calculatePortfolioTotals([], owner, reviewed).byCurrency.USD;
    assert.equal(totals.priced, 0);
    assert.deepEqual(totals.missing, ["XYZ"]);
    const after = recordPortfolioEarnings(before, owner, reviewed, now);
    assert.equal(after.days[0].status, "incomplete_quotes");
    assert.equal(after.days[0].profit, null);
  }
});

test("the fallback price and its prior must both be raw, independently of the chart factor", async () => {
  const { rawDailyQuote } = await import("../app/lib/corporateActions.ts");
  const daily = { date, close: 10, open: 9, high: 11, low: 8, factor: 1.25 };
  const history = { bars: new Map([["2026-12-18", { ...daily, date: "2026-12-18" }], [date, daily]]), priceBasis: "不复权" };
  const quote = rawDailyQuote(history, date, "2026-12-18");
  assert.equal(quote.price, 10);
  assert.equal(quote.open, 9);
  assert.equal(quote.change, 0);
  assert.equal(rawDailyQuote({ ...history, priceBasis: "待核验" }, date).price, null);
  assert.equal(rawDailyQuote(history, "2026-12-22", date).price, null);
});

const exDate = "2026-12-29", priorDate = "2026-12-28", payment = "2027-01-06";
const soxl = { code: "SOXL", market: "US", currency: "USD", shares: 10, cost: 35, updatedAt: "2026-12-23T20:00:00Z" };
const day = (d, price) => ({ d, o: price, h: price, l: price, c: price, v: 10000 });

function regularQuote(date, price, previousClose, at) {
  return { ...rawQuote, code: "SOXL", date, price, previousClose, open: price, high: price, low: price,
    volume: 10000, change: price - previousClose, changePct: (price / previousClose - 1) * 100,
    source: "常规报价", fetchedAt: at.toISOString(), minuteStatus: "empty", minuteCandles: [] };
}

async function distributionCsv(t, at, rows) {
  t.mock.timers.enable({ apis: ["Date"], now: at.getTime() });
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getDailyK")) return new Response(JSON.stringify(rows));
    if (String(url).endsWith("_qfq.js")) return new Response(factors("SOXL", [base]));
    return new Response("unavailable", { status: 503 });
  });
  return fetchUSMarketCsv({ code: "SOXL", days: 20 });
}

test("Direxion notices take precedence once per symbol and date and preserve cumulative adjustment ratios", () => {
  const rows = [{ date: "2026-12-09", close: 13.64 }, { date: "2026-12-10", close: 13.14 },
    { date: priorDate, close: 12.95 }, { date: exDate, close: 12.82 }];
  for (const [code, cash] of [["SOXL", 0.15176], ["MUU", 0.13033], ["ANTO", 0.05265]]) {
    const adjusted = adjustUSDailyRows(rows, code, [{ date: exDate, cash: 0.15, ratio: 1, source: "新浪美股复权" }]);
    const event = adjusted.get(exDate).action;
    assert.deepEqual(event, { date: exDate, cash, ratio: 1, source: "Direxion", scheduledPayDate: payment });
    const factor = 12.95 / (12.95 - cash);
    close(adjusted.get(priorDate).factor, factor);
    close(adjusted.get(rows[0].date).factor, code === "MUU" ? factor * 13.64 / (13.64 - 0.49981) : factor);
    assert.equal(adjustUSDailyRows(rows.slice(0, -1), code, []).get(priorDate).factor, 1);
  }
});

test("SOXL premarket shows today's ex-reference without crediting yesterday's regular return", async t => {
  const at = new Date("2026-12-29T09:16:00Z");
  const daily = parseMonitorDaily(await distributionCsv(t, at, [day("2026-12-24", 38.77), day(priorDate, 39.64)]), soxl, at);
  const quote = regularQuote(priorDate, 39.64, 38.77, at);
  const { snapshot } = evaluateHolding(soxl, quote, daily, at);
  close(snapshot.profit, 8.7);
  const event = snapshot.evidence.distribution;
  assert.equal(snapshot.date, priorDate);
  assert.equal(event.exDate, exDate);
  assert.equal(event.rawPreviousClose, 39.64);
  close(event.exReference, 39.48824);
  assert.equal(event.theoreticalGrossCash, null);
  assert.equal(event.actualCashReceived, null);
  assert.equal(event.includedInDayProfit, false);
  const disputed = evaluateHolding(soxl, { ...quote, price: 39.63 }, daily, at);
  assert.equal(disputed.snapshot.evidence.distribution.exReference, null);
});

test("SOXL ex-date cash belongs only to overnight shares, using either raw or already adjusted quote basis", async t => {
  const at = new Date(exDate + "T21:05:00Z");
  const csv = await distributionCsv(t, at, [day(priorDate, 39.64), day(exDate, 39.49)]);
  const daily = parseMonitorDaily(csv, soxl, at);
  close(daily.candles[0].close, 39.48824);
  assert.equal(daily.history.actions[0].scheduledPayDate, payment);
  const stock = { ...soxl, shares: 15, trades: [{ date: exDate, before: 10, side: "buy", shares: 5, price: 39.5, priorCost: 35 }] };
  for (const previous of [39.64, 39.48824, 39.49]) {
    const quote = regularQuote(exDate, 39.49, previous, at);
    const { snapshot } = evaluateHolding(stock, quote, daily, at);
    const event = snapshot.evidence.distribution;
    assert.equal(snapshot.previousClose, 39.64);
    assert.equal(event.eligibleOvernightShares, 10);
    assert.equal(event.includedInDayProfit, true);
    close(event.theoreticalGrossCash, 1.5176);
    assert.equal(event.actualCashReceived, null);
    close(snapshot.profit, 10 * (39.49 + 0.15176 - 39.64) + 5 * (39.49 - 39.5));
  }
  const quote = regularQuote(exDate, 39.49, 39.49, at);
  const sale = { ...soxl, shares: 5, trades: [{ ...stock.trades[0], side: "sell" }] };
  const sold = evaluateHolding(sale, quote, daily, at).snapshot;
  assert.equal(sold.evidence.distribution.eligibleOvernightShares, 10);
  close(sold.profit, 10 * (39.49 + 0.15176 - 39.64) + 5 * (39.5 - 39.49));
  const opened = { ...soxl, shares: 5, trades: [{ ...stock.trades[0], before: 0, priorCost: 0 }] };
  const first = evaluateHolding(opened, quote, daily, at).snapshot;
  assert.equal(first.evidence.distribution.theoreticalGrossCash, 0);
  close(first.profit, 5 * (39.49 - 39.5));
  // A legacy cache may have the right raw price but the wrong chart basis.
  for (const badCsv of [csv.replace(/前复权因子=1\.\d+/, "前复权因子=1"),
    csv.replaceAll("39.48824000", "39.64000000"), csv.replace("旧股派现=0.15176", "旧股派现=0.15")]) {
    const stale = parseMonitorDaily(badCsv, soxl, at);
    assert.match(parseMarketCsv(badCsv).priceBasis, /待核验/);
    assert.deepEqual(stale.history.unverifiedDates, [exDate]);
    stale.guides[1] = { type: "sell", score: 90, reasons: ["unadjusted"] };
    const blocked = evaluateHolding(stock, regularQuote(exDate, 39.49, 39.64, at), stale, at);
    assert.deepEqual(blocked.observations, []);
    assert.equal(blocked.snapshot.profit, null);
    assert.equal(blocked.snapshot.evidence.distribution.includedInDayProfit, false);
  }
});

test("issuer pay date is not a second return and does not verify a broker credit", async t => {
  const at = new Date(payment + "T21:05:00Z");
  const csv = await distributionCsv(t, at, [day(priorDate, 39.64), day(exDate, 39.49), day("2027-01-05", 40), day(payment, 40)]);
  const { snapshot } = evaluateHolding(soxl, regularQuote(payment, 40, 40, at), parseMonitorDaily(csv, soxl, at), at);
  assert.equal(snapshot.profit, 0);
  const event = snapshot.evidence.distribution;
  assert.equal(event.scheduledPayDate, payment);
  assert.equal(event.actualCashReceived, null);
  assert.equal(event.includedInDayProfit, false);
});

test("same-day buys and sales retain the verified overnight dividend exactly once through a failed poll", async t => {
  const { settleCapture, projectSettlement } = await import("../app/lib/monitorClose.ts");
  const at = new Date(exDate + "T21:05:00Z");
  const daily = parseMonitorDaily(await distributionCsv(t, at, [day(priorDate, 39.64), day(exDate, 39.49)]), soxl, at);
  for (const side of ["buy", "sell"]) {
    const stock = { ...soxl, shares: side === "buy" ? 15 : 5,
      trades: [{ date: exDate, before: 10, side, shares: 5, price: 39.5, priorCost: 35 }] };
    const initial = evaluateHolding(stock, regularQuote(exDate,39.49,39.64,at), daily,at).snapshot;
    const settlement = settleCapture(initial, undefined, "US", at, false);
    const later = new Date(+at + 60000);
    const timeout = evaluateHolding(stock, null, null, later).snapshot;
    const retained = projectSettlement({ ...timeout, settlement: settleCapture(timeout,settlement,"US",later,false) }, "US", later);
    assert.equal(retained.settlementStatus.retained,true);
    close(retained.evidence.distribution.theoreticalGrossCash,1.5176);
    close(retained.profit,10*(39.49+0.15176-39.64)+(side==="buy"?-0.05:0.05));
    assert.equal(retained.quality.minuteSignal,false);
    assert.equal(retained.quality.dailySignal,false);
  }
});
