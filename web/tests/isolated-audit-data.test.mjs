import assert from "node:assert/strict";
import test from "node:test";

import { holdingReturnPercent } from "../app/features/portfolio/formatting.ts";
import { backupFilename, journalBackup, journalSourceId } from "../app/lib/backupFiles.ts";
import { chartExportPlan, chartIndicatorColumns } from "../app/lib/chartExport.ts";
import { oscillatorReadings } from "../app/lib/chartPresentation.ts";
import { marketNumber } from "../app/lib/cnMarketValidation.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { buildFinancialAnalysis } from "../app/lib/financialAnalysis.ts";
import { numericFinancialRows, revenueDetails } from "../app/lib/financialComparison.ts";
import { emptyFinancialDataset } from "../app/lib/financials.ts";
import { defaultSelection, reconcileHoldings, reviewHoldingCsv } from "../app/lib/holdingReconciliation.ts";
import { recordTrade } from "../app/lib/holdingTrades.ts";
import { calculateHoldingMetrics, exportHoldingsCsv, parseHoldingInputs, parseHoldingsCsv } from "../app/lib/holdings.ts";
import { planJournalImport, previewWithdrawal, recordJournalImport, withdrawJournalImport } from "../app/lib/journalImport.ts";
import { calculateIndicators, analyzeKlineConclusion } from "../app/lib/market.ts";
import { parseNewsCsv } from "../app/lib/news.ts";
import { displayNewsCounts, displayNewsEvents } from "../app/lib/newsEvents.ts";
import { buildNextDayPrediction } from "../app/lib/nextDayPrediction.ts";
import { earningsDayReturn, earningsMarketDate, recordPortfolioEarnings, summarizeEarnings } from "../app/lib/portfolioEarnings.ts";
import { buildPortfolioInsights } from "../app/lib/portfolioPresentation.ts";
import { buildSessionProfits, sessionHoldingProfit } from "../app/lib/quoteEvidence.ts";
import { backtestGuideSignals, buildResearchReport, calculateRiskMetrics } from "../app/lib/research.ts";
import { buildStockScore } from "../app/lib/stockScore.ts";
import { publicStudyImage } from "../app/lib/studyImage.ts";
import { studyUrl } from "../app/lib/studyView.ts";
import { compareShareVolume, volumeAuditFields } from "../app/lib/volumeAudit.ts";
import {
  JOURNAL_STORAGE_KEY, createReviewEntry, emptyJournal, formatReviewMetric, journalStats, parseEditingReviewEntry,
  parseJournal, parseJournalBackup, reviewTradeIssues, tradeGroup, tradeMetrics, validateReviewEntry,
} from "../app/lib/tradingJournal.ts";

const stamp = "2026-12-31T07:35:00.000Z";
const ledger = (...entries) => ({ ...emptyJournal(), entries });

function trade(overrides = {}) {
  return {
    ...createReviewEntry("2026-12-28", { code: "600519", name: "贵州茅台", market: "CN" }),
    id: "fill", title: "复盘", thesis: "检查成交", lesson: "核对费用", nextAction: "核对结算单",
    status: "complete", operation: "buy", operationPrice: 1000, quantity: 1, fees: 0,
    entryDate: "2026-12-28", exitDate: "2026-12-29", entryPrice: 1000, exitPrice: 1100,
    ...overrides,
  };
}

test.beforeEach(t => { t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) }); });

test("04-06 · a valid one-share fill survives replay once unless the second ID is explicitly kept", () => {
  const fill = trade();
  assert.deepEqual(validateReviewEntry(fill), []);
  const base = ledger(fill);
  const twin = { ...fill, id: "second" };
  const imported = parseJournalBackup(ledger(twin), "audit").incoming;
  const same = planJournalImport(base, base);
  assert.deepEqual([same.addedEntries, same.duplicates, same.suspects.length], [0, 1, 0]);
  const preview = planJournalImport(base, imported);
  assert.deepEqual(preview.suspects.map(({ entry, match }) => [entry.id, match.id]), [["second", "fill"]]);
  const keep = planJournalImport(base, imported, new Set(["second"]));
  const inFile = planJournalImport(emptyJournal(), ledger(fill, twin));
  assert.equal(inFile.suspects[0].inFile, true);
  for (const [result, count] of [[same, 1], [preview, 1], [inFile, 1], [keep, 2]]) {
    const restored = parseJournal(JSON.stringify(result.state));
    const stats = journalStats(restored.entries, "CN");
    assert.deepEqual([stats.closedTrades, stats.wins, stats.netPnl], [count, count, count * 100]);
  }
  assert.deepEqual(base.entries, [fill]);
  assert.equal(planJournalImport(keep.state, imported).addedEntries, 0);
});

test("04-06 / 09-09 · a changed execution stays distinct and no keep decision can overwrite an existing ID", () => {
  const base = ledger(trade());
  for (const delta of [
    { code: "000001", name: "平安银行" }, { direction: "short", operation: "sell" },
    { entryPrice: 999 }, { exitPrice: 1099 }, { fees: 0.0001 }, { quantity: 2 }, { exitDate: "2026-12-30" },
  ]) {
    const plan = planJournalImport(base, ledger(trade({ id: "other", ...delta })));
    assert.deepEqual([plan.addedEntries, plan.suspects.length], [1, 0], JSON.stringify(delta));
  }
  const incoming = ledger(trade({ fees: 50 }));
  const archive = { userId: "audit", entries: [
    { key: JOURNAL_STORAGE_KEY, value: JSON.stringify(incoming), revision: 2, mutationId: "confirmed" },
  ] };
  assert.throws(() => parseJournalBackup(archive, "different-account"), /账户/);
  const plan = planJournalImport(base, parseJournalBackup(archive, "audit").incoming, new Set(["fill"]));
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.state, base);
});

test("04-04 · unresolved security changes survive editor recovery but cannot become booked trades", () => {
  const pending = parseEditingReviewEntry(trade({ code: "000001", name: "平安银行", priorSecurity: "600519" }));
  assert.match(validateReviewEntry(pending).join(" "), /换股|确认/);
  assert.equal(tradeMetrics(pending).netPnl, null);
  assert.throws(() => parseJournalBackup(ledger(pending), "audit"));
});

test("04-05 / 09-03 · legacy fractional A shares remain readable and cannot inflate live performance", () => {
  for (const [quantity, exitPrice] of [[0.5, 1200], [0.1234, 1010]]) {
    const invalid = trade({ quantity, exitPrice });
    assert.match(validateReviewEntry(invalid).join(" "), /整数股/);
    assert.deepEqual(validateReviewEntry({ ...invalid, status: "draft" }), []);
    const old = parseJournalBackup(ledger(invalid), "audit").incoming;
    const again = ledger({ ...invalid, id: "duplicate" });
    const kept = planJournalImport(old, again, new Set(["duplicate"]));
    assert.deepEqual(kept.state.entries.map(row => row.quantity), [quantity, quantity]);
    assert.deepEqual(kept.state.entries.map(tradeGroup), ["pending", "pending"]);
    const stats = journalStats(kept.state.entries, "CN");
    assert.deepEqual([stats.closedTrades, stats.completed, stats.winRate, stats.netPnl], [0, 0, null, null]);
  }
  const adjustment = trade({ id: "adjusted", quantity: 0.5, tradeMode: "adjustment" });
  assert.match(validateReviewEntry(adjustment).join(" "), /原因|说明/);
  const records = parseJournal(ledger(trade(), { ...adjustment, adjustmentReason: "股数调整单" },
    trade({ id: "sim", tradeMode: "simulation", quantity: 0.5 }), trade({ id: "pending", fees: null })));
  assert.deepEqual(records.entries.map(tradeGroup), ["closed", "adjustment", "simulation", "fees"]);
  const stats = journalStats(records.entries);
  assert.deepEqual([stats.closedTrades, stats.wins, stats.netPnl], [1, 1, 100]);
});

test("04-07 / 09-02 · order, exchange closure and unknown calendars are checked independently", () => {
  const weekend = trade({ entryDate: "2026-12-26", exitDate: "2026-12-27" });
  const issues = reviewTradeIssues(weekend);
  for (const field of ["entryDate", "exitDate"]) assert.ok(issues.some(i => i.field === field && /休市/.test(i.message)));
  assert.ok(issues.some(i => i.field === "date" && /晚于平仓/.test(i.message)));
  assert.deepEqual(validateReviewEntry({ ...weekend, status: "draft" }), []);
  const restored = parseJournalBackup(ledger(weekend), "audit").incoming;
  assert.equal(journalStats(restored.entries).winRate, null);
  assert.match(validateReviewEntry(trade({ date: "2001-01-02" })).join(" "), /日历/);
  const earlier = trade({ date: "2026-12-23" });
  assert.match(validateReviewEntry(earlier).join(" "), /早于开仓.*5 天/);
  assert.equal(journalStats([earlier]).closedTrades, 0);
  for (const dateBasis of ["decision", "confirmed"]) {
    assert.deepEqual(validateReviewEntry({ ...earlier, dateBasis }), []);
    assert.equal(journalStats([{ ...earlier, dateBasis }]).closedTrades, 1);
  }
});

test("08-01 / 08-05 · the New York trading day and signed sub-cent returns survive journal round trips", t => {
  t.mock.timers.setTime(Date.parse("2026-12-31T03:00:00+08:00"));
  const date = earningsMarketDate("USD");
  assert.deepEqual([date, earningsMarketDate("CNY")], ["2026-12-30", "2026-12-31"]);
  const buy = trade({ market: "US", code: "AAPL", name: "Apple", date, entryDate: date, exitDate: date,
    quantity: 1.5, operationPrice: 100.12345, entryPrice: 100.12345, exitPrice: 100.12445 });
  assert.deepEqual(validateReviewEntry(buy), []);
  assert.match(validateReviewEntry({ ...buy, exitDate: "2026-12-31" }).join(" "), /美东/);
  const sale = { ...buy, id: "loss", entryPrice: buy.exitPrice, exitPrice: buy.entryPrice, operationPrice: buy.exitPrice };
  const flat = { ...buy, id: "flat", fees: 0.0015 };
  const file = JSON.parse(JSON.stringify(ledger(buy, sale, flat)));
  const restored = parseJournalBackup(file, "audit").incoming.entries;
  for (const [i, row] of restored.entries()) {
    assert.deepEqual([row.date, row.entryDate, row.exitDate], [date, date, date]);
    const { netPnl, returnPct } = tradeMetrics(row);
    assert.equal(netPnl, [0.0015, -0.0015, 0][i]);
    assert.equal(Number(formatReviewMetric(netPnl, 2, true)), netPnl);
    assert.equal(Math.sign(Number(formatReviewMetric(returnPct, 2, true))), Math.sign(netPnl));
  }
  const stats = journalStats(restored, "US");
  assert.deepEqual([stats.closedTrades, stats.wins, stats.netPnl], [3, 1, 0]);
  assert.equal(journalStats([...restored, trade()]).netPnl, null);
});

test("04-08 · a withdrawal after reload removes only the added fill and rechecks recent edits", async () => {
  const base = ledger(trade());
  const twin = trade({ id: "second" });
  const merge = planJournalImport(base, ledger(twin), new Set(["second"]));
  const saved = parseJournal(JSON.stringify(await recordJournalImport(base, merge.state, "test.json")));
  const [batch] = saved.importBatches;
  assert.equal(batch.name, "test.json");
  const preview = await previewWithdrawal(saved, batch.id);
  assert.deepEqual(preview.rows.map(row => row.edited), [false]);
  const withdrawn = parseJournal(withdrawJournalImport(saved, preview, new Set()));
  assert.deepEqual(withdrawn.entries, base.entries);
  assert.equal(journalStats(withdrawn.entries).netPnl, 100);
  const edited = { ...saved, entries: [...base.entries, { ...twin, fees: 9 }] };
  assert.throws(() => withdrawJournalImport(edited, preview, new Set()));
  const next = await previewWithdrawal(edited, batch.id);
  assert.equal(next.rows[0].edited, true);
  assert.throws(() => withdrawJournalImport(edited, next, new Set()));
  assert.deepEqual(withdrawJournalImport(edited, next, new Set([next.rows[0].key])).entries, base.entries);
});

test("08-08 / 09-09 · portable backups retain provenance without carrying prior withdrawal permissions", async () => {
  const owner = "synthetic-account";
  const saved = await recordJournalImport(emptyJournal(), ledger(trade()), "private-filename.json");
  const file = await journalBackup(saved, owner);
  assert.doesNotMatch(JSON.stringify(file), /synthetic-account|private-filename/);
  const { incoming, metadata } = parseJournalBackup(file, owner);
  assert.equal(metadata.countsMatch, true);
  assert.equal(metadata.exportedAt, stamp);
  assert.equal(metadata.sourceId, await journalSourceId(owner, stamp));
  assert.notEqual(metadata.sourceId, await journalSourceId("other", stamp));
  assert.equal(incoming.importBatches, undefined);
  assert.equal(parseJournalBackup(ledger(trade()), owner).metadata, undefined);
  assert.equal(parseJournalBackup({ ...file, entries: [] }, owner).metadata.countsMatch, false);
  assert.match(backupFilename("复盘"), /复盘.*2026-12-31.*15-35-00.*UTC\+08/);
});

const readBalances = (...lines) => parseHoldingsCsv(["代码,名称,持股数量,平均成本价", ...lines].join("\n"), stamp, true);
const names = { "000001": "平安银行", "600519": "贵州茅台", "US:AAPL": "Apple" };
const selectAll = csv => reconcileHoldings(csv, {}, [], { ...defaultSelection, alsoWatch: true }).changes;

test("04-01 · swapped names must not leak into either balances or watchlist while a valid US row can proceed", () => {
  const source = readBalances("000001,贵州茅台,100,10", "600519,平安银行,200,1568", "AAPL,Apple,2,100.12345");
  const { checks, csv } = reviewHoldingCsv(source, names);
  for (const code of ["600519", "000001"]) {
    assert.deepEqual([checks[code].status, checks[code].reference, checks[code].blocked], ["conflict", names[code], true]);
  }
  const pending = selectAll(csv);
  assert.deepEqual(Object.keys(pending.updates), ["US:AAPL"]);
  assert.deepEqual(pending.watch.map(row => row.code), ["AAPL"]);
  const { csv: resolved } = reviewHoldingCsv(source, names, { "000001": { name: "correct" }, "600519": { name: "keep" } });
  const { updates } = selectAll(resolved);
  assert.equal(updates["000001"].name, names["000001"]);
  assert.equal(updates["600519"].name, source.holdings["600519"].name);
  assert.equal(reviewHoldingCsv(source, { "000001": null }).checks["000001"].status, "unverified");
});

test("04-02 · duplicate security rows in either order are inert until an explicit physical line is selected", () => {
  const rows = ["600519,贵州茅台,100,1000", "600519,贵州茅台,200,1600"];
  for (const order of [rows, rows.toReversed()]) {
    const source = readBalances(...order, "000001,平安银行,100,10");
    assert.deepEqual(source.conflicts["600519"].map(({ line, holding }) => [line, holding.shares, holding.cost]),
      order.map((row, index) => [index + 2, ...row.split(",").slice(2).map(Number)]));
    const unresolved = reviewHoldingCsv(source, names, { "600519": { line: 4 } });
    assert.deepEqual(Object.keys(selectAll(unresolved.csv).updates), ["000001"]);
    assert.equal(unresolved.checks["600519"].blocked, true);
    const selected = reviewHoldingCsv(source, names, { "600519": { line: order.indexOf(rows[1]) + 2 } });
    const position = selectAll(selected.csv).updates["600519"];
    assert.deepEqual([position.shares, position.cost], [200, 1600]);
  }
});

test("04-03 / 08-02 / 08-03 · cash input rules agree and the market-data parser keeps its own contract", () => {
  const template = exportHoldingsCsv({}, []);
  assert.match(template, /市场,币种/);
  const valid = parseHoldingsCsv(template + "000001,平安银行,100,100,CN,CNY\nAAPL,Apple,2,100.12345,US,USD", stamp);
  assert.equal(valid.holdings["000001"].cost, parseHoldingInputs("100", "100").cost);
  assert.equal(valid.holdings["US:AAPL"].cost, 100.12345);
  assert.equal(marketNumber("1e2"), 100);
  assert.match(parseHoldingInputs("100", "1e2").costError, /1e2.*100/);
  const invalid = parseHoldingsCsv(template + [
    "600519,贵州茅台,100,1567.9999,CN,CNY", "AAPL,Apple,1.5,100.12345,US,USD",
    "000001,平安银行,100,1e2,CN,CNY", "MSFT,Microsoft,2,300,US,CNY",
  ].join("\n"), stamp, true);
  assert.deepEqual(Object.keys(invalid.holdings), ["600519"]);
  assert.match(invalid.rejected[0], /第 3 行 AAPL.*1\.5.*整数股/);
  assert.match(invalid.rejected[1], /第 4 行 000001.*1e2.*100/);
  assert.match(invalid.rejected[2], /第 5 行 MSFT.*CNY.*USD/);
  assert.equal(calculateHoldingMetrics(1.5, 100, 120), null);
});

const close = { status: "ready", price: 1568, previousClose: 1568, change: 0, changePct: 0, high: 1570, low: 1559,
  date: "2026-12-31", time: "15:34:58", source: "sample", fetchedAt: stamp, verifiedCloseDate: "2026-12-31" };

test("10-02 · an unchanged retained quote keeps its timestamp and contributes no new verification", () => {
  const list = [{ code: "600519", name: "贵州茅台", addedAt: stamp }];
  const snapshot = { "600519": close };
  const stale = buildPortfolioInsights(list, {}, snapshot, { "600519": { ...close, quoteRefreshFailed: true } });
  assert.deepEqual([stale.ready, stale.validation.verified, stale.retained], [0, 0, 1]);
  assert.deepEqual([stale.strongestMove.retained, stale.strongestMove.quoteTime], [true, "15:34:58"]);
  const fresh = buildPortfolioInsights(list, {}, snapshot);
  assert.deepEqual([fresh.ready, fresh.validation.verified, fresh.retained], [1, 1, 0]);
  assert.equal(fresh.strongestMove.retained, false);
});

test("02-03 / 02-04 / 02-05 · a one-yuan trade gain, loss or flat return agrees across book, summary and calendar", () => {
  const now = new Date(stamp), date = close.date;
  for (const [cost, profit] of [[1567.9999, 1], [1568.0001, -1], [1568, 0]]) {
    const trade = recordTrade(null, { mode: "open", date }, 10_000, cost, "CN", now);
    const position = { ...trade, code: "600519", updatedAt: stamp };
    const book = { "600519": position }, quotes = { "600519": close };
    const metrics = calculateHoldingMetrics(position.shares, cost, close.price);
    assert.equal(metrics.profit, profit);
    assert.equal(holdingReturnPercent(metrics.profitPct), profit === 0 ? "0.00%" : profit > 0 ? "涨幅不足 0.01%" : "跌幅不足 0.01%");
    assert.equal(Math.sign(parseFloat(holdingReturnPercent(metrics.profitPct, true))), profit);
    assert.equal(sessionHoldingProfit(position, close), profit);
    const summary = buildSessionProfits(book, quotes, { CN: date, US: "2026-12-30" }).CN;
    assert.deepEqual([summary.profit, summary.tradeProfit, summary.byTrade], [profit, profit, 1]);
    const { days } = recordPortfolioEarnings({ version: 1, days: [] }, book, quotes, now, 1);
    assert.equal(days[0].attribution.bought, 10_000);
    assert.equal(earningsDayReturn(days[0]), metrics.profitPct);
    const full = summarizeEarnings(days, "CNY");
    assert.equal(full.closeProfit, profit);
    assert.deepEqual([full.winningDays, full.losingDays, full.flatDays], [+(profit > 0), +(profit < 0), +(profit === 0)]);
    const november = summarizeEarnings(days, "CNY", "2026-11");
    assert.deepEqual([november.closeDays, november.closeProfit], [0, null]);
  }
});

test("02-03 / 02-04 · two offsetting purchases count once as a traded position and leave no negative zero", () => {
  const now = new Date(stamp), date = close.date;
  const first = { ...recordTrade(null, { mode: "open", date }, 100, 10.1, "CN", now), code: "000001", updatedAt: stamp };
  const second = { ...first, ...recordTrade(first, { mode: "add", date }, 100, 10.3, "CN", now) };
  const book = { "000001": second }, quotes = { "000001": { ...close, price: 10.2, previousClose: 10.2, high: 10.3, low: 10.1 } };
  const summary = buildSessionProfits(book, quotes, { CN: date, US: "" }).CN;
  const [day] = recordPortfolioEarnings({ version: 1, days: [] }, book, quotes, now, 1).days;
  assert.deepEqual([summary.byTrade, day.attribution.fills], [1, 2]);
  assert.deepEqual([summary.profit, summary.tradeProfit, day.attribution.tradeProfit], [0, 0, 0]);
});

function analyze(rows, indicators = []) {
  const payload = data => ({ success: true, result: { data } });
  return buildFinancialAnalysis({ income: payload(rows), indicators: payload(indicators), cashflow: payload([]), balance: payload([]) });
}

test("D01 · statement revenue lines and fallbacks remain independently traceable in every period", () => {
  const total = 172_054_171_890.91, operating = 168_838_102_514.79;
  const REPORT_DATE = "2025-12-31";
  for (const [gross, net, key] of [[total, operating, "totalRevenue"], [total, null, "totalRevenue"],
    [null, operating, "operatingRevenue"], [null, null, null]]) {
    const [annual] = analyze([{ REPORT_DATE, TOTAL_OPERATE_INCOME: gross, OPERATE_INCOME: net }]).periods;
    assert.deepEqual([annual.cumulative.totalRevenue, annual.cumulative.operatingRevenue], [gross, net]);
    assert.equal(annual.revenueBasis.cumulative.key, key);
    assert.equal(annual.cumulative.revenue, gross ?? net);
    assert.equal(annual.single.revenue, null);
  }
  const [headline] = analyze([{ REPORT_DATE }], [{ REPORT_DATE, TOTALOPERATEREVE: total }]).periods;
  assert.equal(headline.revenueBasis.cumulative.totalField, "TOTALOPERATEREVE");
  assert.equal(headline.cumulative.operatingRevenue, null);
  const [mixed] = analyze([
    { REPORT_DATE: "2026-03-31", OPERATE_INCOME: 10 }, { REPORT_DATE: "2026-06-30", TOTAL_OPERATE_INCOME: 42 },
  ]).periods;
  assert.equal(mixed.single.revenue, null);
  assert.equal(mixed.cumulativeQoQ.revenue, null);
});

test("D01 · exported financial rows expose amounts, period, provider fields and acquisition without rounding", () => {
  const [annual] = analyze([{ REPORT_DATE: "2025-12-31", NOTICE_DATE: "2026-04-17",
    TOTAL_OPERATE_INCOME: 172_054_171_890.91, OPERATE_INCOME: 168_838_102_514.79 }]).periods;
  assert.equal(revenueDetails(annual, "cumulative", "CNY").label, "营业总收入");
  const [header, ...rows] = numericFinancialRows([annual], "cumulative", "CNY", [
    { label: "营业总收入", key: "totalRevenue", format: "amount", source: "flow" },
    { label: "营业收入", key: "operatingRevenue", format: "amount", source: "flow" },
  ], { source: "sample", fetchedAt: stamp });
  const fields = rows.map(row => Object.fromEntries(header.map((column, i) => [column, row[i]])));
  assert.deepEqual(fields.map(row => [row.收入原字段, row.数值]), [
    ["TOTAL_OPERATE_INCOME", "172054171890.91"], ["OPERATE_INCOME", "168838102514.79"],
  ]);
  for (const row of fields) {
    assert.deepEqual([row.币种, row.单位, row.报告期末日, row.披露日, row.数据来源, row["采集时间 UTC"]],
      ["CNY", "CNY", "2025-12-31", "2026-04-17", "sample", stamp]);
  }
});

test("02-09 · profit differences use raw amounts for the selected quarter, cumulative period and TTM", () => {
  const rows = [
    ["2025-09-30", 60_000_000_000, 59_700_000_000],
    ["2025-12-31", 82_320_067_101.68, 81_820_067_101.68],
    ["2026-03-31", 19_000_000_000, 18_900_000_000],
    ["2026-06-30", 38_000_000_000, 37_800_000_000],
    ["2026-09-30", 57_950_000_000, 57_660_071_400],
  ].map(([REPORT_DATE, PARENT_NETPROFIT, DEDUCT_PARENT_NETPROFIT]) => ({ REPORT_DATE, PARENT_NETPROFIT, DEDUCT_PARENT_NETPROFIT }));
  const [period] = analyze(rows).periods;
  for (const [mode, expected] of [["single", "8992.86"], ["cumulative", "28992.86"], ["ttm", "48992.86"]]) {
    const { parentNetProfit, deductNetProfit, nonRecurringProfit } = period[mode];
    assert.equal(((parentNetProfit - deductNetProfit) / 10_000).toFixed(2), expected);
    assert.equal((nonRecurringProfit / 10_000).toFixed(2), expected);
  }
  const [gap] = analyze(rows.filter(row => row.REPORT_DATE !== "2026-03-31")).periods;
  assert.equal(gap.ttm.nonRecurringProfit, null);
});

function marketHistory(last = 1568, market = "CN") {
  // 20 warm-up sessions, 126 training pairs and one current session.
  const dates = [...previousEquitySessions(market, "2026-12-31", 146).reverse(), "2026-12-31"];
  let previous = 1500;
  return dates.map((date, index) => {
    const open = previous;
    const close = index === dates.length - 1 ? last
      : index >= dates.length - 3 ? 1568
      : index % 4 === 0 ? open
      : 1500 + (index * 24 + Math.floor(index * index / 3)) % 60;
    const volume = 2_000_000 + index % 9 * 100_000;
    previous = close;
    return {
      key: date, date, label: date, time: "", open, close, high: Math.max(open, close) + 1,
      low: Math.min(open, close) - 1, volume, vwap: (open + close) / 2, turnoverPct: 1,
      amount: close * volume, adjustedAmount: close * volume, change: close - open, changePct: (close / open - 1) * 100,
    };
  });
}

test("09-01 · price ties keep the model feature and identify the latest tied close", () => {
  const candles = marketHistory();
  candles.at(-1).high += 35;
  const equal = buildNextDayPrediction(candles);
  assert.equal(equal.technicalState.newHigh20, true);
  assert.match(equal.bullishFactors.join(" "), /持平前高.*2026-12-30/);
  assert.doesNotMatch(equal.signal.state, /新高/);
  const higher = buildNextDayPrediction(marketHistory(1568.01));
  assert.equal(higher.technicalState.newHigh20, true);
  assert.match(higher.bullishFactors.join(" "), /创近 20 日新高/);
  assert.equal(buildNextDayPrediction(marketHistory(1567.99)).technicalState.newHigh20, false);
});

test("09-04 / 09-05 · recompute returns, weights and the raw Wilson interval from 15 actual neighbors", () => {
  const candles = marketHistory();
  const options = { market: "CN", neighbors: 15, window: 126, benchmarkCandles: candles };
  const { similarDays, weights, modelValidation } = buildNextDayPrediction(candles, options);
  const rows = similarDays.items;
  assert.equal(rows.length, 15);
  assert.ok(rows.some(row => row.nextCloseReturn === 0));
  let sum = 0, positive = 0, wins = 0;
  for (const row of rows) {
    const index = candles.findIndex(bar => bar.date === row.date);
    const next = candles[index + 1].close / candles[index].close - 1;
    assert.equal(row.nextCloseReturn, next);
    assert.ok(row.weight > 0);
    sum += row.weight;
    if (next > 0) {
      positive += row.weight;
      wins++;
    }
  }
  assert.equal(similarDays.upCount, wins);
  assert.equal(similarDays.rawUpRate, wins / rows.length);
  assert.ok(Math.abs(similarDays.upRate - positive / sum) < 1e-12);
  assert.notEqual(similarDays.rawUpRate, similarDays.upRate);
  // The two Wilson endpoints solve the score equation at z = ±1.96.
  const [lo, hi] = similarDays.rawUpRateInterval95;
  assert.ok(lo < similarDays.rawUpRate && hi > similarDays.rawUpRate);
  for (const p of [lo, hi]) {
    const z = (wins - rows.length * p) / Math.sqrt(rows.length * p * (1 - p));
    assert.ok(Math.abs(Math.abs(z) - 1.96) < 1e-10);
  }
  assert.equal(modelValidation.validationSamples, 51);
  assert.ok(modelValidation.accuracy < modelValidation.baselineAccuracy);
  assert.deepEqual([weights.ml, weights.panel], [0, 0.75]);
  const today = buildNextDayPrediction(candles, { ...options, mode: "today" });
  const altered = buildNextDayPrediction(marketHistory(1599), { ...options, mode: "today" });
  assert.deepEqual(today.similarDays, altered.similarDays);
});

test("10-03 / 10-05 · loss of financial coverage on a fixed slice leaves price factors intact", () => {
  const candles = marketHistory();
  const indicators = calculateIndicators(candles);
  const market = { candles, indicators, currentPrice: 1568, newsItems: [], intent: null,
    backtest: backtestGuideSignals(candles, indicators), risk: calculateRiskMetrics(candles),
    dataQuality: { duplicateRate: 0, warnings: [] } };
  const financials = emptyFinancialDataset();
  financials.analysis = analyze(["03-31", "06-30", "09-30", "12-31"].map((md, idx) => ({
    REPORT_DATE: "2025-" + md, TOTAL_OPERATE_INCOME: 1000 * (idx + 1), PARENT_NETPROFIT: 120 * (idx + 1),
  })));
  const prior = buildStockScore({ ...market, financials });
  const reduced = buildStockScore({ ...market, financials: emptyFinancialDataset() });
  assert.ok(prior.coverage > reduced.coverage);
  assert.equal(reduced.dimensions.find(item => item.key === "profitability").coverage, 0);
  const prices = report => report.dimensions.filter(item => ["trend", "momentum", "risk"].includes(item.key));
  assert.deepEqual(prices(reduced), prices(prior));
  assert.equal(buildNextDayPrediction([], { market: "US" }), null);
});

test("09-06 / 09-07 / 09-08 · a clipped export retains pre-window candles for MA, BOLL, RSI and KDJ", () => {
  const candles = marketHistory();
  const window = { from: 100, to: 119 };
  const plan = chartExportPlan(candles, window, false);
  assert.deepEqual([plan.indices.length, plan.first, plan.last], [20, candles[100].key, candles[119].key]);
  assert.equal(chartExportPlan(candles, null, false).indices.length, candles.length);
  const indicators = calculateIndicators(candles);
  const columns = chartIndicatorColumns(indicators, { ma5: true, boll: true }, "RSI");
  const first = Object.fromEntries(columns.map(col => [col.name, col.value(plan.indices[0])]));
  const meanClose = count => candles.slice(101 - count, 101).reduce((sum, row) => sum + row.close, 0) / count;
  assert.equal(Number(first.MA5), meanClose(5));
  assert.equal(Number(first["BOLL 中轨"]), meanClose(20));
  assert.equal(first["RSI(14)"], indicators.rsi[100].toFixed(3));
  const kdj = chartIndicatorColumns(indicators, {}, "KDJ");
  assert.deepEqual(kdj.map(col => col.value(7)), ["", "", ""]);
  assert.deepEqual(kdj.map(col => col.value(100)), oscillatorReadings(indicators, "KDJ", 100).map(row => row.value.toFixed(3)));
  candles[119].provisional = true;
  assert.equal(chartExportPlan(candles, window, false).indices.length, 19);
  assert.equal(chartExportPlan(candles, window, true).indices.length, 20);
});

test("D02 · independent share counts expose a signed discrepancy without inferring source coverage", () => {
  const fields = volumeAuditFields("AAPL", "1d", "fixture");
  assert.deepEqual(fields.slice(0, 3), ["AAPL", "fixture", "股"]);
  assert.match(fields[3], /未知/);
  assert.match(fields[4], /未知/);
  assert.deepEqual(compareShareVolume(21_421_910, "22,683,910"), { shares: 22_683_910, difference: -1_262_000 });
  for (const invalid of ["", "1e6", "1,20", "1.5", "100 手"]) assert.equal(compareShareVolume(21_421_910, invalid), null);
});

test("03-06 · price direction can be hidden independently from company news without changing model inputs", () => {
  const { items } = parseNewsCsv([
    "股票代码,发布时间,情绪倾向,新闻标题,情绪得分,原文链接",
    "600519,2026-12-29 10:04:20,正面,贵州茅台盘中上涨2%,0.5,https://example.com/up",
    "600519,2026-12-30 11:05:20,负面,贵州茅台股价下跌1%,-0.5,https://example.com/down",
    "600519,2026-12-31 09:10:25,正面,贵州茅台公告利润上涨,0.5,https://example.com/earnings",
  ].join("\n"));
  const original = structuredClone(items);
  assert.deepEqual(displayNewsCounts(items), { 正面: 1, 中性: 0, 负面: 0, 行情报道: 2 });
  assert.deepEqual(displayNewsEvents(items, "全部", true).map(row => row.item.url), ["https://example.com/earnings"]);
  assert.deepEqual(items, original);
});

test("08-07 / 08-09 · each report excerpt carries its own time offset and an unduplicated technical conclusion", () => {
  for (const [market, code, time, expected] of [
    ["CN", "600519", "2026-12-30 16:04:20", "2026-12-30 16:04:20 +08:00"],
    ["US", "AAPL", "2026-12-30 20:05:20", "2026-12-30 20:05:20 -05:00"],
    ["US", "AAPL", "2026-07-01T00:05:20Z", "2026-06-30 20:05:20 -04:00"],
    ["US", "AAPL", "2026-11-01T01:15:00-05:00", "2026-11-01 01:15:00 -05:00"],
    ["US", "AAPL", "2026-11-01T01:15:00-04:00", "2026-11-01 01:15:00 -04:00"],
  ]) {
    const candles = marketHistory(1568, market);
    const indicators = calculateIndicators(candles);
    const conclusion = analyzeKlineConclusion(candles, indicators, candles.length - 1);
    const backtest = backtestGuideSignals(candles, indicators);
    const newsDataset = parseNewsCsv([
      "股票代码,发布时间,情绪倾向,新闻标题,情绪得分,原文链接",
      `${code},${time},中性,季度报告,0,https://example.com/quarter`,
    ].join("\n"));
    const report = buildResearchReport({ code, market, name: code, generatedAt: stamp, timeframe: "1d",
      candles, conclusion, backtest, financialDataset: emptyFinancialDataset(), newsDataset });
    const line = report.split("\n").find(item => item.includes("https://example.com/quarter"));
    assert.ok(line?.includes(expected), line);
    const section = report.split("## K线研判")[1].split("##")[0];
    assert.equal(section.split(conclusion.label).length - 1, 1);
    for (const point of conclusion.points) assert.ok(section.includes(point));
  }
});

test("07-06 / 07-07 · public snapshots retain the observed slice while excluding account fields and annotations", () => {
  const view = { market: "CN", code: "600519", timeframe: "1d", savedAt: stamp, range: { from: 1, to: 2 },
    preset: "holding", overlays: ["ma5"], title: "PRIVATE_title", userId: "PRIVATE_id", cost: 987.654321 };
  const candles = marketHistory().slice(-3).map(row => ({ ...row, note: "PRIVATE_chart" }));
  const history = { ...view, source: "sample", observedAt: "2026-12-31 15:34:58" };
  const request = { view, candles, history, ready: true, cached: true, priceBasis: "前复权" };
  const image = publicStudyImage(request);
  const link = studyUrl(view, "https://example.com/?token=PRIVATE_key");
  assert.doesNotMatch(JSON.stringify([image, link]), /PRIVATE|987\.654321/);
  assert.equal(new URL(link).searchParams.get("stock"), "600519");
  assert.deepEqual([image.source, image.observedAt, image.basis], ["sample", history.observedAt, "前复权"]);
  assert.match(image.warnings, /暂评/);
  candles.at(-1).close = 2000;
  assert.deepEqual(image.prices, [1568, 1568]);
  assert.deepEqual(publicStudyImage({ ...request, history: { ...history, code: "000001" } }).prices, []);
  assert.deepEqual(publicStudyImage({ ...request, pending: true }).prices, []);
});
