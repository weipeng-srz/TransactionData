import assert from "node:assert/strict";
import test from "node:test";
import * as engine from "../app/lib/research.ts";
import {
  basketPath, compareWeights, pairExits, runAllocation, summarizeAllocation, summarizePairs,
} from "../scripts/bs-allocation.mjs";

const dates = Array.from({ length: 22 }, (_, i) => "2026-01-" + String(i + 2).padStart(2, "0"));
const near = (actual, expected) => assert(Math.abs(actual - expected) < 1e-7, actual + " != " + expected);

function stock(symbol, n = 21, sector = symbol, market = "US") {
  const candles = dates.slice(0, n).map(date => ({
    date, open: 100, high: 100, low: 100, close: 100, volume: 1_000_000, amount: 100_000_000,
  }));
  return { symbol, sector, market, start: 0, candles,
    raw: candles.map(c => ({ ...c })), amounts: candles.map(c => c.amount) };
}

function pair(s, idx = 0, sells = [], score = 3) {
  const guides = s.candles.map((_, i) => sells.includes(i) ? { type: "sell" } : null);
  return pairExits(s, { idx, date: dates[idx], score, version: "test" }, guides, engine);
}

function simulate(shares, pairs, rule = "h10", capped = true) {
  const stocks = new Map(shares.map(s => [s.symbol, s]));
  const basket = basketPath(dates.slice(0, shares[0].candles.length), stocks);
  return runAllocation({ stocks, pairs, rule, capped, engine, basket });
}

test("S uses the first post-entry alert, counts the exit gap and omits later intraday lows", () => {
  const s = stock("A");
  Object.assign(s.candles[2], { open: 96, low: 50 });
  s.candles[20].close = 120;
  const p = pair(s, 0, [0, 1, 5]);
  assert.equal(p.s10.date, dates[2]);
  assert.equal(p.s10.execution, "open");
  assert.equal(p.s10.intraday, 1);
  assert.equal(p.s10.nights, 1);
  near(p.s10.mae, -4);
  near(p.h10.mae, -50);
  near(p.s10.missedTo20, 24);
  near(p.s10.net, -4 - p.cost);
});

test("blocked S exit rolls to a later open and retains the intervening low", () => {
  const s = stock("sh600000", 8, "bank", "CN");
  Object.assign(s.candles[2], { open: 90, low: 88, close: 92 });
  s.candles[3].open = 95;
  const p = pair(s, 0, [1]);
  assert.equal(p.s10.status, "delayed");
  assert.equal(p.s10.date, dates[3]);
  near(p.s10.mae, -12);
  assert.equal(p.h10.status, "pending");
  const rows = summarizePairs([p, pair(s, 7)]);
  const early = rows.find(r => r.rule === "s10");
  assert.equal(early.noNext, 1);
  assert.equal(early.finished, 1);
  assert.equal(early.pairedNet, null);
  assert.equal(rows.find(r => r.rule === "h10").pending, 1);
});

test("first fill, disjoint entries, sector, symbol and date weighting have distinct denominators", () => {
  const entry = (symbol, date, net, exit) => ({
    symbol, score: 3, sector: symbol === "C" ? "Y" : "X", date: dates[date], entry: dates[date + 1],
    h10: { date: dates[exit], net, status: exit ? "done" : "pending" },
  });
  const rows = [entry("A", 0, 0, 3), entry("A", 1, 10, 4), entry("A", 3, -1, 5),
    entry("B", 0, 1, 2), entry("C", 0, 5, 3), entry("D", 0), entry("D", 1, 6, 3)];
  const result = Object.fromEntries(compareWeights(rows.reverse()).map(r => [r.method, r]));
  assert.equal(result.event.finished, 6);
  assert.equal(result.firstPerSymbol.entered, 4);
  assert.equal(result.firstPerSymbol.finished, 3);
  assert.equal(result.nonOverlap.finished, 4);
  near(result.nonOverlap.net, 1.25);
  near(result.date.net, (2 + 8 - 1) / 3);
  near(result.sector.net, (16 / 5 + 5) / 2);
  near(result.symbol.net, (3 + 1 + 5 + 6) / 4);
  assert.equal(result.event.excess, null);
});

test("prior-close budgets are permutation invariant and failed opens do not free same-day slots", () => {
  const shares = [..."ABCDEF"].map((letter, i) => stock(letter, 3, i < 2 ? "same" : letter, "CN"));
  shares[0].candles[1].open = 110;
  const pairs = shares.map(s => pair(s));
  const capped = simulate(shares, pairs);
  assert.deepEqual(capped, simulate(shares, pairs.toReversed()));
  assert.deepEqual(capped.orders.map(o => o.status), ["blocked", "daySector", "filled", "filled", "filled", "day"]);
  assert.equal(summarizeAllocation(capped).pending, 3);
  assert.equal(summarizeAllocation(simulate(shares, pairs, "h10", false)).pending, 5);
});

test("sector cap uses marked holdings and repeat signals cannot pyramid", () => {
  const shares = [..."ABCD"].map(letter => stock(letter, 5, "same"));
  shares[0].candles[3].close = 120;
  const result = simulate(shares, [...shares.map((s, i) => pair(s, i)), pair(shares[0], 3)]);
  assert.equal(result.orders.at(-2).status, "overlap");
  assert.equal(result.orders.at(-1).status, "sector");
  assert.equal(summarizeAllocation(result).pending, 3);
});

test("capacity uses signal turnover, raw lots set notional and STAR requires at least 200 shares", () => {
  const shares = ["sh600000", "sh688001"].map(s => stock(s, 2, s, "CN"));
  for (const s of shares) {
    s.amounts[0] = 12_000_000;
    s.raw[1].open = 70;
    s.candles[1].close = 105;
  }
  const result = simulate(shares, shares.map(s => pair(s)));
  assert.equal(result.orders[0].budget, 12_000);
  assert.equal(result.orders[0].shares, 100);
  assert.equal(result.orders[1].status, "lot");
  near(result.daily[1].held, 7_350);
  near(result.daily[1].reserved, result.daily[1].fees);
  near(result.daily[1].nav, 1_600_350 - result.daily[1].fees);
});

test("matched basket uses prior close for gaps, post-open exposure intraday and half fees per fill", () => {
  const s = stock("A", 3);
  s.candles[1].close = 110;
  s.candles[2].open = 121;
  s.candles[2].close = 50;
  const result = simulate([s], [pair(s, 0, [1])], "s10");
  const [order] = result.orders;
  const [, day, end] = result.daily;
  near(day.intraday, order.paid / (1_600_000 - day.fees));
  near(end.overnight, day.held / day.nav);
  near(end.intraday, 0);
  near(end.matched, (1 + day.intraday * 0.1) * (1 + end.overnight * 0.1));
  near(day.fees, end.fees);
  near(end.cash, 1_600_000 + order.paid * 0.21 - 2 * order.entryFee);
  assert.equal(end.reserved, 0);
  const summary = summarizeAllocation(result, dates[2]);
  assert.equal(summary.carryIn, 1);
  assert.equal(summary.pending, 0);
  near(summary.net, 100 * (end.nav / day.nav - 1));
});

test("extending the history cannot change earlier daily marks or sizing, including a pending exit", () => {
  const short = stock("A", 4), long = stock("A", 8);
  long.candles[5].close = 5;
  const prefix = simulate([short], [pair(short)], "h5");
  const full = simulate([long], [pair(long)], "h5");
  assert.deepEqual(prefix.daily, full.daily.slice(0, 4));
  assert.equal(prefix.orders[0].paid, full.orders[0].paid);
  assert(summarizeAllocation(full).maxDD < -4);
  const missing = stock("X", 4);
  missing.raw.splice(2, 1);
  assert.throws(() => simulate([missing], []), /aligned marks/);
});
