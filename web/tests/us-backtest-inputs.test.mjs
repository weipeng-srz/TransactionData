import assert from "node:assert/strict";
import test from "node:test";
import { adjustUSDailyRows, fetchUSActions, usCashHoldingReturn } from "../app/lib/usCorporateActions.ts";
import { usAmountOutOfRange, usBacktestAmount } from "../app/lib/usDailyAmount.ts";
import { fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";
import { aggregateCandles, parseMarketCsv } from "../app/lib/market.ts";
import { readHoldingDailyHistory } from "../app/lib/holdingDailyLevels.ts";
import { reviewPrice } from "../app/lib/corporateActions.ts";

const before = "2026-06-26", after = "2026-06-29";
const now = "2026-06-29T21:00:00Z";
const raw = (date, open, close = open) => ({
  date, open, close, high: Math.max(open, close), low: Math.min(open, close), volume: 100, amount: close * 100,
});
const action = (date, ratio, cash = 0) => ({ date, ratio, cash, source: "新浪美股复权" });
const factors = (code, data) => "var " + code + "_qfq=" + JSON.stringify({ total: data.length, data });
const neutral = { d: "1900-01-01", f: 1, c: 0 };
function serve(t, rows) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const state = {};
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getDailyK")) return Response.json(rows.map(row => ({
      d: row.date, o: row.open, c: row.close, h: row.high, l: row.low, v: row.volume, a: row.amount,
    })));
    if (String(url).endsWith("_qfq.js") && state.file) return new Response(state.file);
    return new Response("", { status: 503 });
  });
  return state;
}

test("post-action gaps use the cash and share-adjusted reference, with an inclusive 30% boundary", () => {
  const events = [action(after, 2, 2)];
  const check = open => adjustUSDailyRows([raw(before, 102), raw(after, open)], "XYZ", events);
  assert.equal(check(50).get(before).factor, 102 / 50);
  for (const open of [35, 65, 70]) {
    assert.equal(check(open).get(after).uncertain, true);
    assert.match(check(open).get(after).reason, /权益调整后开盘跳空/);
  }
  for (const open of [35.01, 50, 64.99]) assert.equal(check(open).get(after).uncertain, false);
  assert.equal(adjustUSDailyRows([raw(before, 100), raw(after, 200)], "XYZ", [action(after, .5)]).get(after).uncertain, false);
});

test("HON keeps raw prices but blocks a split with an unpriced spin-off, including in legacy CSVs and batch scans", async t => {
  const rows = [raw(before, 229.53, 232.21), raw(after, 240.65, 227.8)];
  const state = serve(t, rows);
  state.file = factors("HON", [{ ...neutral, d: after }, { ...neutral, d: "1970-01-01", f: 2 }]);
  const csv = await fetchUSMarketCsv({ code: "HON" });
  const data = parseMarketCsv(csv);
  assert.match(data.adjustmentEvidence, /文件有事件.*-48.18%.*HONA/);
  assert.match(csv, /权益待核原因=.*-48.18%/);
  const history = readHoldingDailyHistory(data, "HON", "US", "public", now, csv);
  assert.equal(history.bars.get(before).close, 232.21);
  assert.equal(history.bars.get(after).open, 240.65);
  assert.deepEqual(history.unverifiedDates, [after]);
  assert.equal(history.actions[0].ratio, .5);
  const cache = csv.replace("权益待核验=1,", "").replace("价格口径=新浪美股日K · 权益待核验", "价格口径=新浪美股日K · 前复权");
  for (const cached of [cache, cache.replaceAll("HON", "XYZ")]) {
    assert.match(parseMarketCsv(cached).priceBasis, /待核验/);
  }
  for (const events of [null, [], [action(after, .5)]]) {
    assert.equal(adjustUSDailyRows(rows, "HON", events).get(after).uncertain, true);
    assert.equal(usCashHoldingReturn(rows, "HON", events), null);
  }
  assert.equal(adjustUSDailyRows(rows, "XYZ", null).get(after).uncertain, false);
});

test("missing and invalid action files pause adjusted research without fabricating a split or invalidating raw valuation", async t => {
  const code = "SPY";
  const state = serve(t, [raw(before, 100), raw(after, 99)]);
  for (const [file, expected] of [[null, "文件未取得"], [factors("OTHER", [neutral]), "文件异常或冲突"],
    [factors(code, []), "文件异常或冲突"], [factors(code, [neutral]), "文件无事件"]]) {
    state.file = file;
    const csv = await fetchUSMarketCsv({ code });
    const data = parseMarketCsv(csv);
    const missing = expected !== "文件无事件";
    assert.ok(data.adjustmentEvidence.includes(expected));
    assert.match(data.adjustmentEvidence, /新浪美股复权.*日线 2026-06-26 至 2026-06-29/);
    assert.equal(data.priceBasis.includes("待核验"), missing);
    assert.deepEqual(await fetchUSActions(code), missing ? null : []);
    const history = readHoldingDailyHistory(data, code, "US", "public", now, csv);
    assert.equal(history.adjustmentUnavailable, missing);
    assert.equal(history.priceBasis, "不复权");
    assert.deepEqual(history.unverifiedDates, []);
    const holding = { code, shares: 50, updatedAt: before + "T19:00:00Z" };
    const review = reviewPrice(code, "US", { date: after, price: 99, previousClose: 100 }, history, holding);
    assert.equal(review?.valuationBlocked ?? false, false);
    if (missing) assert.match(parseMarketCsv(csv.replace(" · 权益待核验", "")).priceBasis, /待核验/);
  }
});

test("cash stays outside the stock position and uses pre-action shares, with no opening-day or future entitlement", () => {
  const rows = [raw("2026-06-23", 100), raw("2026-06-24", 49, 50), raw("2026-06-25", 98, 110)];
  const events = [action(before, 3), action(rows[2].date, .5, 1), action(rows[1].date, 2, 2), action(rows[0].date, 2, 3)];
  const result = usCashHoldingReturn(rows, "XYZ", events);
  assert.deepEqual([result.shares, result.cash, result.value], [1, 4, 114]);
  assert.ok(Math.abs(result.totalPct - 14) < 1e-10);
  assert.equal(usCashHoldingReturn(rows, "XYZ", null), null);
  assert.equal(usCashHoldingReturn([{ ...rows[0], volume: 0 }, ...rows.slice(1)], "XYZ", events), null);
  assert.equal(usCashHoldingReturn(rows.slice().reverse(), "XYZ", events), null);
  assert.equal(usCashHoldingReturn([rows[0], rows[2]], "XYZ", events), null);
  assert.equal(usCashHoldingReturn(rows, "XYZ", [...events, action(rows[1].date, 2, 7)]), null);
});

test("the 0.1% amount check excludes estimates, keeps raw USD and only reprices backtest liquidity", async t => {
  const row = raw(before, 100);
  for (const amount of [9990, 10000, 10010]) assert.equal(usAmountOutOfRange({ ...row, amount }), false);
  for (const amount of [9989.99, 10010.01]) assert.equal(usAmountOutOfRange({ ...row, amount }), true);
  assert.equal(usAmountOutOfRange({ ...row, amount: 10200, amountEstimated: true }), false);
  const state = serve(t, [{ ...row, amount: 10200 }, { ...raw(after, 50), amount: null }]);
  state.file = factors("XYZ", [{ ...neutral, d: after }, { ...neutral, d: "1970-01-01", f: .5 }]);
  const csv = await fetchUSMarketCsv({ code: "XYZ" });
  const data = parseMarketCsv(csv);
  assert.match(data.amountBasis, /1 日均价越界/);
  assert.equal(data.dailyContexts[before].amountOutOfRange, true);
  const [first, last] = aggregateCandles(data.rows, "XYZ", "1d");
  assert.deepEqual([first.close, first.rawClose, first.amount, first.vwap], [50, 100, 10200, 51]);
  assert.equal(usBacktestAmount(first), 10000);
  assert.equal(first.amount, 10200);
  assert.equal(usBacktestAmount({ ...first, rawClose: undefined }), 0);
  assert.equal(last.amountEstimated, true);
  assert.equal(last.amountOutOfRange, undefined);
  assert.equal(usBacktestAmount(last), 5000);
});
