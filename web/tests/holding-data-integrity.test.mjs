import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateHoldingMetrics, exportHoldingsCsv, normalizeHolding, parseHoldings, parseHoldingsCsv, readPositionBook,
} from "../app/lib/holdings.ts";
import { buildPortfolioStocks, calculatePortfolioTotals, parseWatchlist, readWatchlistForEdit } from "../app/lib/watchlist.ts";
import { monitorState, nextMonitor, readMonitors } from "../app/lib/priceMonitor.ts";
import { holdingBasisDate, recordTrade } from "../app/lib/holdingTrades.ts";
import { parseEarningsHistory, recordPortfolioEarnings, summarizeEarnings } from "../app/lib/portfolioEarnings.ts";
import { sessionHoldingProfit } from "../app/lib/quoteEvidence.ts";

const date = "2026-12-24";
const now = new Date(date + "T06:56:10Z");
const updatedAt = "2026-12-21T05:04:10Z";
const position = { code: "000001", name: "账户名", shares: 100, cost: 8, updatedAt };
const watch = { code: position.code, name: "自选名", addedAt: updatedAt };
const quote = {
  date, time: "14:56:00", fetchedAt: now.toISOString(), price: 10, previousClose: 8, status: "ready",
  dailyFetch: "ready", realtimeFetch: "ready", dailyHistory: { dataAt: date },
  minuteSignals: { date, count: 236, lastTime: "14:56" }, minuteFetch: { status: "ready" },
};

test("legacy records keep their market defaults while contradictory records cannot be rewritten", () => {
  assert.deepEqual(normalizeHolding({ ...position, shares: "100", cost: "8.00" }), position);
  assert.deepEqual(parseWatchlist([watch]), [watch]);
  const us = { ...position, code: "MU", market: "US" };
  assert.deepEqual(normalizeHolding(us), { ...us, currency: "USD" });
  for (const patch of [
    { market: "CN", currency: "USD" }, { code: "MU", market: "US", currency: "CNY" },
    { currency: "EUR" }, { market: "HK" }, { code: ["600111"] },
  ]) {
    assert.equal(normalizeHolding({ ...position, ...patch }), null);
    assert.deepEqual(parseWatchlist([{ ...watch, ...patch }]), []);
    assert.throws(() => readPositionBook(JSON.stringify([{ ...position, ...patch }])), /无效/);
    assert.throws(() => readWatchlistForEdit(JSON.stringify([{ ...watch, ...patch }])), /未写入/);
  }
  for (const patch of [{ shares: true }, { shares: [20] }, { cost: true }, { cost: ["100"] }]) {
    assert.equal(normalizeHolding({ ...position, ...patch }), null);
  }
});

test("archived positions never consume an active slot, including in an interleaved legacy book", () => {
  const archive = { closedAt: updatedAt, position };
  const active = Array.from({ length: 200 }, (_, i) => ({ ...position, code: String(600000 + i) }));
  const book = [archive, ...active];
  assert.equal(readPositionBook(JSON.stringify(book)).active.length, 200);
  assert.deepEqual(Object.values(parseHoldings(book)), active);
  assert.equal(parseHoldings([{ ...archive, ...position }])[position.code], undefined);
  assert.equal(Object.keys(parseHoldings([...book, { ...position, code: "600200" }])).length, 200);
});

test("a holdings round trip keeps its own name, and ambiguous balance or currency columns block preview", () => {
  assert.equal(buildPortfolioStocks([watch], { [position.code]: position })[0].name, position.name);
  assert.equal(watch.name, "自选名");
  assert.deepEqual(parseWatchlist([{ ...watch, addedAt: "2026-02-31T02:00:00Z" }]), []);
  for (const cost of [8, 0.0000000123444, 2.1563123546156797]) {
    const holdings = { [position.code]: { ...position, cost } };
    assert.deepEqual(parseHoldingsCsv(exportHoldingsCsv(holdings, [watch]), updatedAt).holdings, holdings);
  }
  for (const header of ["code,name,shares,cost,平均成本价", "code,name,shares,cost,SHARES", "code,name,shares,cost,币种,currency"]) {
    assert.throws(() => parseHoldingsCsv(header + "\n000001,甲,10,5,99", updatedAt, true), /表头.*重复/);
  }
});

test("zero, missing or overflowing valuations cannot appear as a loss or an infinite profit", () => {
  for (const invalid of [null, 0, -1, Infinity, Number.MAX_VALUE]) {
    assert.equal(calculateHoldingMetrics(100, 8, invalid), null);
  }
  assert.equal(calculateHoldingMetrics(100, 8, 8).profit, 0);
});

test("price monitoring ignores missing, impossible or stale minute evidence without writing events", () => {
  const rule = { role: "watch", above: 9, history: [] };
  for (const lastTime of ["14:56", "14:57"]) {
    assert.match(monitorState(rule, false, "CN", {
      ...quote, minuteSignals: { ...quote.minuteSignals, lastTime },
    }, now), /达到/);
  }
  for (const patch of [
    ...["", "bad", "14:99", "15:00"].map(lastTime => ({ minuteSignals: { ...quote.minuteSignals, lastTime } })),
    { minuteFetchedAt: "2026-12-23T06:56:00Z" }, { minuteFetchedAt: date + "T06:56:15Z" },
    { minuteFetchedAt: "invalid" },
  ]) {
    assert.equal(nextMonitor(rule, false, "CN", { ...quote, ...patch }, now), rule);
  }
});

test("later incremental fills cannot turn an unexplained balance into overnight shares", () => {
  const record = (row, history = { version: 1, days: [] }) =>
    recordPortfolioEarnings(history, { [row.code]: row }, { [row.code]: quote }, now);
  const initial = record(position);
  const balance = { ...position, shares: 200, updatedAt: now.toISOString() };
  const added = { ...balance, ...recordTrade(balance, { mode: "buy", date }, 5, 10, "CN", now) };
  const pending = record(balance, initial);
  assert.equal(pending.days[0].status, "holdings_changed");
  for (const prior of [pending, initial]) {
    const result = record(added, prior);
    assert.equal(result.days[0].status, "holdings_changed");
    assert.equal(result.days[0].profit, null);
    const reloaded = parseEarningsHistory(JSON.parse(JSON.stringify(result)));
    assert.equal(record(added, reloaded).days[0].profit, null);
  }
  const opened = { ...balance, ...recordTrade(balance, { mode: "open", date }, 200, 9, "CN", now) };
  assert.equal(record(opened, pending).days[0].profit, 200, "a fully documented opening can resolve the uncertainty");
  const legitimate = { ...position, ...recordTrade(position, { mode: "buy", date }, 5, 10, "CN", now), updatedAt: now.toISOString() };
  assert.equal(record(legitimate, initial).days[0].profit, 200);
  const reduced = { ...legitimate, ...recordTrade(legitimate, { mode: "sell", date }, 3, 11, "CN", now) };
  assert.equal(record(reduced, record(legitimate, initial)).days[0].profit, 203);
});

test("unverified first balances affect that session only, across reload, sale, later fills and totals", () => {
  const balance = { ...position, updatedAt: now.toISOString() };
  const sold = { ...balance, ...recordTrade(balance, { mode: "sell", date }, 10, 11, "CN", now) };
  const next = { ...sold, ...recordTrade(sold, { mode: "buy", date }, 5, 9, "CN", now) };
  const saved = readPositionBook(JSON.stringify([next])).active[0];
  assert.deepEqual(saved, next);
  assert.equal(saved.trades[0].openingUnverified, true);
  assert.equal(saved.trades[1].openingUnverified, undefined);
  assert.equal(sessionHoldingProfit(saved, quote), null);
  const totals = calculatePortfolioTotals([], { [saved.code]: saved }, { [saved.code]: { ...quote, change: 2 } });
  assert.equal(totals.dayProfit, null);
  assert.equal(totals.marketValue, 950);
  assert.equal(sessionHoldingProfit(saved, { ...quote, date: "2026-12-25" }), 190);
  const forged = { ...saved, trades: saved.trades.map(fill => ({ ...fill, openingUnverified: true })) };
  assert.equal(normalizeHolding(forged), null);
  const opened = { ...balance, ...recordTrade(balance, { mode: "open", date }, 100, 8, "CN", now) };
  const added = { ...opened, ...recordTrade(opened, { mode: "buy", date }, 10, 9, "CN", now) };
  assert.equal(sessionHoldingProfit(added, quote), 210);
  assert.equal(added.trades.some(fill => fill.openingUnverified), false);
});

test("the exchange date determines an overnight balance and US minute bars must have ended", () => {
  const morning = new Date("2026-12-24T15:10:10Z");
  const us = { ...position, code: "MU", market: "US", currency: "USD", updatedAt: "2026-12-24T01:00:00Z" };
  const buy = recordTrade(us, { mode: "buy", date }, 5, 11, "US", morning);
  assert.equal(buy.trades[0].openingUnverified, undefined, "01:00 UTC was still the prior New York evening");
  const ready = { ...quote, time: "10:10:00", fetchedAt: morning.toISOString(),
    minuteSignals: { date, count: 40, lastTime: "10:10", minuteFetchedAt: morning.toISOString() } };
  const rule = { role: "position", above: 9 };
  assert.match(monitorState(rule, true, "US", ready, morning), /达到/);
  for (const patch of [{ lastTime: "10:11" }, { minuteFetchedAt: "2026-12-24T15:06:00Z" }]) {
    assert.match(monitorState(rule, true, "US", {
      ...ready, minuteSignals: { ...ready.minuteSignals, ...patch },
    }, morning), /暂停/);
  }
});

test("binary rounding cannot turn a flat result into a winning day, but a real sub-cent gain survives", () => {
  const opened = { ...position, ...recordTrade(null, { mode: "open", date }, 1, 10.1, "CN", now), updatedAt: now.toISOString() };
  const added = { ...opened, ...recordTrade(opened, { mode: "buy", date }, 1, 10.2, "CN", now) };
  const observed = price => recordPortfolioEarnings({ version: 1, days: [] }, { [added.code]: added },
    { [added.code]: { ...quote, price } }, now);
  const flat = summarizeEarnings(observed(10.15).days, "CNY");
  assert.deepEqual([flat.profit, flat.flatDays, flat.winningDays], [0, 1, 0]);
  assert.equal(calculateHoldingMetrics(added.shares, added.cost, 10.15).profit, 0);
  assert.equal(sessionHoldingProfit(added, { ...quote, price: 10.15 }), 0);
  assert.equal(summarizeEarnings(observed(10.1501).days, "CNY").winningDays, 1);
  assert.equal(summarizeEarnings(observed(10.1499).days, "CNY").losingDays, 1);
  const two = recordPortfolioEarnings({ version: 1, days: [] }, {
    [position.code]: position, "600000": { ...position, code: "600000" },
  }, {
    [position.code]: { ...quote, previousClose: 10.1, price: 10.2 },
    "600000": { ...quote, previousClose: 8.3, price: 8.2 },
  }, now);
  assert.equal(two.days[0].profit, 0);
});

test("malformed CSV quotes cannot conceal a missing stock even in partial-import mode", () => {
  for (const row of [
    '000001,甲,100,8,"备注\n000002,乙,20,10,备注',
    '000001,甲,1"00",8,备注',
    '000001,甲,"10"0,8,备注',
  ]) assert.throws(() => parseHoldingsCsv("code,name,shares,cost,备注\n" + row, updatedAt, true), /引号/);
  const escaped = parseHoldingsCsv('\uFEFF"code","name",shares,cost\r\n000001,"甲""乙\n丙","1,000",8\r\n', updatedAt);
  assert.equal(escaped.holdings["000001"].name, '甲"乙\n丙');
  assert.equal(escaped.holdings["000001"].shares, 1000);
});

test("exchange-qualified mainland codes preserve venue, conflict checks and exact share counts", () => {
  const file = [
    "code,name,shares,cost", "sh600000,甲,100,8", "SZ000001,乙,100,9", "510300.SH,沪,100,10", "159915.SZ,深,100,11",
    "sh000001,错市场,20,10", "BJ920001,不支持,10,3", "sz600001,错市场,10,5", "000002,小数,100.000000000000000001,8",
  ].join("\n");
  const csv = parseHoldingsCsv(file, updatedAt, true);
  assert.deepEqual(csv.stocks.map(stock => stock.code), ["600000", "000001", "510300", "159915"]);
  assert.ok(csv.stocks.every(stock => !stock.market || stock.market === "CN"));
  assert.equal(csv.rejected.length, 4);
  for (const code of ["920001", "830799", "430047", "399001"]) {
    const legacy = { [code]: { ...position, code } };
    assert.deepEqual(parseHoldingsCsv(exportHoldingsCsv(legacy, []), updatedAt).holdings, legacy);
  }
  assert.throws(() => parseHoldingsCsv("code,name,shares,cost,market\nsh600000,错误,100,2,US"), /市场/);
});

test("malformed legacy map keys, metadata or archives may not silently disappear on the next edit", () => {
  assert.deepEqual(readPositionBook(JSON.stringify({ "000001": position })).active, [position]);
  for (const book of [
    { "000002": position }, [{ ...position, updatedAt: "2026-02-31T02:00:00Z" }], [{ ...position, name: 123 }],
    [{ ...position, origin: "unknown" }], [{ ...position, recordRevision: -1 }],
    [{ closedAt: now.toISOString(), position, code: "000002", shares: 200, updatedAt: "invalid" }],
    [{ closedAt: "2026-12-20T08:00:00Z", position }], [{ closedAt: "2026-12-23T08:00:00Z", position: { ...position, closedAt: updatedAt } }],
  ]) assert.throws(() => readPositionBook(JSON.stringify(book)), /无效/);
});

test("a trade, including a backfill, does not re-date the original share basis", () => {
  for (const mode of ["buy", "sell"]) {
    const traded = { ...position, ...recordTrade(position, { mode, date }, 10, 9, "CN", now), updatedAt: now.toISOString() };
    assert.equal(holdingBasisDate(traded, "CN"), "2026-12-21");
    assert.deepEqual(readPositionBook(JSON.stringify([traded])).active[0], traded);
    const unresolved = { ...quote, dailyHistory: { ...quote.dailyHistory, unverifiedDates: ["2026-12-22"] } };
    const day = recordPortfolioEarnings({ version: 1, days: [] }, { [traded.code]: traded }, { [traded.code]: unresolved }, now).days[0];
    assert.equal(day.profit, null);
  }
  const opened = { ...position, ...recordTrade(null, { mode: "open", date: "2026-12-23" }, 100, 9, "CN", now), updatedAt: now.toISOString() };
  assert.equal(holdingBasisDate(opened, "CN"), "2026-12-23");
  const days = recordPortfolioEarnings({ version: 1, days: [] }, { [opened.code]: opened }, { [opened.code]: quote }, now).days;
  assert.deepEqual(days.map(day => [day.date, day.profit]), [[date, 200]]);
});

test("backdating an increment cannot establish an earlier balance through the day of the unexplained edit", () => {
  const balance = { ...position, shares: 200, updatedAt: now.toISOString() };
  const added = { ...balance, ...recordTrade(balance, { mode: "buy", date: "2026-12-23" }, 5, 10, "CN", now) };
  const next = { ...added, ...recordTrade(added, { mode: "buy", date }, 1, 10, "CN", now) };
  for (const holding of [added, next]) {
    const history = recordPortfolioEarnings({ version: 1, days: [] }, { [holding.code]: holding }, { [holding.code]: quote }, now);
    assert.equal(history.days[0].status, "holdings_changed");
    assert.equal(sessionHoldingProfit(holding, quote), null);
    assert.equal(sessionHoldingProfit(holding, { ...quote, date: "2026-12-25" }), 2 * holding.shares);
  }
});

test("the first observation after an undocumented close cannot certify only the remaining holdings", () => {
  const closedAt = date + "T03:01:00Z";
  const exited = { ...position, code: "600000" };
  const close = { ...quote, verifiedCloseDate: date };
  const day = (holding, archives) => recordPortfolioEarnings({ version: 1, days: [] }, { [holding.code]: holding },
    { [holding.code]: close }, now, 12, archives).days[0];
  for (const item of [
    day(position, [{ closedAt, position: exited }]),
    day({ ...position, priorClosedAt: closedAt }, []),
  ]) {
    assert.equal(item.unrecordedExit, true);
    assert.equal(item.closeVerified, undefined);
    assert.equal(item.profit, null);
  }
  assert.equal(day(position, [{ closedAt: "2026-12-23T03:01:00Z", position: exited }]).profit, 200);
  assert.equal(day(position, [{ closedAt, position: { ...exited, market: "US", currency: "USD", code: "MU" } }]).profit, 200);
});

test("same-stamp monitor corrections replace stale states while malformed history blocks automatic writes", () => {
  const rule = { role: "position", above: 10, below: 9, history: [] };
  const first = nextMonitor(rule, true, "CN", quote, now);
  const later = new Date(+now + 5000);
  const changed = { ...quote, price: 8.5, fetchedAt: later.toISOString() };
  const second = nextMonitor(first, true, "CN", changed, later);
  assert.equal(second.history.length, 1);
  assert.equal(second.history[0].state, "达到减仓观察价");
  assert.equal(nextMonitor(second, true, "CN", changed, later), second);
  assert.equal(nextMonitor(second, true, "CN", quote, later), second);
  const stored = { "position:US:ABC": second };
  assert.deepEqual(readMonitors(JSON.stringify(stored)), stored);
  assert.equal(readMonitors(JSON.stringify({ "watch:000001": second })), null);
  for (const patch of [{ stamp: "zzz" }, { price: -1 }, { at: "bad" }]) {
    assert.equal(readMonitors(JSON.stringify({
      "position:000001": { ...second, history: [{ ...second.history[0], ...patch }] },
    })), null);
  }
});

test("multiple purchases at the exact average price do not create a fractional win or loss", () => {
  for (const [shares, prices, price] of [[100, [8.04, 8.04, 8.04, 8.08], 8.05], [50000, [8.02, 8.04], 8.03]]) {
    let row;
    for (const fill of prices) {
      row = { ...position, ...recordTrade(row, { mode: row ? "buy" : "open", date }, shares, fill, "CN", now), updatedAt: now.toISOString() };
    }
    assert.equal(sessionHoldingProfit(row, { ...quote, price }), 0);
    assert.equal(calculateHoldingMetrics(row.shares, row.cost, price).profit, 0);
  }
});
