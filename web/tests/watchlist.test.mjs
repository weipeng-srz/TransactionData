import assert from "node:assert/strict";
import test from "node:test";

import {
  calculatePortfolioTotals,
  convertPortfolioTotalsToCny,
  parseWatchlist,
  prepareWatchlistAddition,
  readWatchlistForEdit,
  upsertWatchlistStock,
} from "../app/lib/watchlist.ts";

test("parseWatchlist keeps unique valid A-share entries", () => {
  const stocks = parseWatchlist([
    { code: "000001", name: "平安银行", addedAt: "2026-08-10T01:00:00.000Z" },
    { code: "000001", name: "重复项", addedAt: "2026-08-10T02:00:00.000Z" },
    { code: "invalid", name: "无效项", addedAt: "2026-08-10T03:00:00.000Z" },
  ]);
  assert.deepEqual(stocks, [
    { code: "000001", name: "平安银行", addedAt: "2026-08-10T01:00:00.000Z" },
  ]);
});

test("upsertWatchlistStock moves an existing stock to the top", () => {
  const current = parseWatchlist([
    { code: "000001", name: "平安银行", addedAt: "2026-08-10T01:00:00.000Z" },
    { code: "600519", name: "贵州茅台", addedAt: "2026-08-10T01:01:00.000Z" },
  ]);
  const next = upsertWatchlistStock(current, {
    code: "600519",
    name: "贵州茅台",
    addedAt: "2026-08-10T02:00:00.000Z",
  });
  assert.deepEqual(next.map((stock) => stock.code), ["600519", "000001"]);
});

test("banner and screener additions reject damaged or full lists without silently evicting a stock", () => {
  const stock = (index) => ({ code: String(index).padStart(6, "0"), name: "示例 " + index, addedAt: "2026-12-22T01:00:00Z" });
  const full = Array.from({ length: 50 }, (_, index) => stock(index + 1));
  const raw = JSON.stringify(full);
  assert.deepEqual(readWatchlistForEdit(null), []);
  for (const malformed of ["{", "null", "{}", JSON.stringify([...full, stock(51)]), JSON.stringify([stock(1), stock(1)]), '[{}]']) {
    assert.throws(() => prepareWatchlistAddition(malformed, stock(2)), /未写入/);
  }
  assert.throws(() => prepareWatchlistAddition(raw, stock(51)), /自选已满/);
  const existing = prepareWatchlistAddition(raw, stock(50));
  assert.equal(existing.existed, true);
  assert.deepEqual(existing.updated, [stock(50), ...full.slice(0, -1)]);
});

test("calculatePortfolioTotals aggregates holdings, return and daily profit", () => {
  const watchlist = parseWatchlist([
    { code: "000001", name: "平安银行", addedAt: "2026-08-10T01:00:00.000Z" },
    { code: "600519", name: "贵州茅台", addedAt: "2026-08-10T01:01:00.000Z" },
  ]);
  const holdings = {
    "000001": { code: "000001", shares: 1000, cost: 10, updatedAt: "2026-08-10T01:00:00.000Z" },
    "600519": { code: "600519", shares: 100, cost: 1400, updatedAt: "2026-08-10T01:00:00.000Z" },
  };
  const totals = calculatePortfolioTotals(watchlist, holdings, {
    "000001": { price: 11, change: 0.2, date: "2026-08-11" },
    "600519": { price: 1450, change: -5, date: "2026-08-11" },
  });
  assert.equal(totals.tracked, 2);
  assert.equal(totals.positioned, 2);
  assert.equal(totals.costValue, 150_000);
  assert.equal(totals.marketValue, 156_000);
  assert.equal(totals.profit, 6_000);
  assert.equal(totals.profitPct, 4);
  assert.equal(totals.dayProfit, -300);
});

test("converts A-share and US portfolio totals into one CNY summary", () => {
  const converted = convertPortfolioTotalsToCny({
    CNY: { costValue: 100_000, marketValue: 110_000, profit: 10_000, profitPct: 10, dayProfit: 500, dayDate: "2026-08-11" },
    USD: { costValue: 10_000, marketValue: 12_000, profit: 2_000, profitPct: 20, dayProfit: -100, dayDate: "2026-08-11" },
  }, 7.2);
  assert.deepEqual(converted, {
    costValue: 172_000,
    marketValue: 196_400,
    profit: 24_400,
    profitPct: 24_400 / 172_000 * 100,
    dayProfit: -220,
  });
  assert.equal(convertPortfolioTotalsToCny({
    CNY: { costValue: 0, marketValue: 0, profit: 0, profitPct: 0, dayProfit: 0 },
    USD: { costValue: 0, marketValue: 0, profit: 0, profitPct: 0, dayProfit: 0 },
  }, 0), null);
});

test("market values can be converted while cross-session daily P/L stays separate", () => {
  const totals = { costValue: 1000, profit: 100, marketValue: 1100, profitPct: 10, dayProfit: 100 };
  for (const dayDate of ["2026-12-21", ""]) {
    const converted = convertPortfolioTotalsToCny({ CNY: { ...totals, dayDate: "2026-12-22" }, USD: { ...totals, dayDate } }, 7.2);
    assert.equal(converted.marketValue, 9020);
    assert.equal(converted.dayProfit, null);
  }
});
