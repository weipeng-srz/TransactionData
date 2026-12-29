import assert from "node:assert/strict";
import test from "node:test";
import { parseCsvRecords } from "../app/lib/csv.ts";
import { compareHoldingRemoval, parseHoldingsCsv } from "../app/lib/holdings.ts";
import { calculatePortfolioTotals, convertPortfolioTotalsToCny, planHoldingImport } from "../app/lib/watchlist.ts";
import { buildPortfolioWorkbenchDigest } from "../app/lib/portfolioWorkbench.ts";
import { buildSessionProfits } from "../app/lib/quoteEvidence.ts";
import { matchesHoldingFilter, unavailableHoldingReason } from "../app/features/portfolio/holdingRowEvidence.ts";
import { signalArrival, selectTimelineCategory } from "../app/lib/holdingSignalTimeline.ts";
import { exportHoldingSignalCsv } from "../app/features/portfolio/holdingSignalCsv.ts";

const stamp = "2026-12-14T09:21:01.000Z";
const header = "code,name,shares,cost,market,currency";
const csv = parseHoldingsCsv([header, "600519,茅台,100,1500,CN,CNY", "000001,平安,200,12,CN,CNY", "AAPL,苹果,10,$280,US,USD"].join("\n"), stamp);
const holdings = csv.holdings;
const quotes = {
  "600519": { price: 1539.80, previousClose: 1542.28, date: "2026-12-14" },
  "000001": { price: 11.96, previousClose: 11.96, date: "2026-12-14" },
  "US:AAPL": { price: 338.65, previousClose: 341.43, date: "2026-12-11" },
};

test("IR01 keeps full cost and computes returns on priced holdings only, including within one currency", () => {
  const incomplete = calculatePortfolioTotals([], holdings, { ...quotes, "US:AAPL": { price: null } });
  const partial = convertPortfolioTotalsToCny(incomplete.byCurrency, 7.2);
  assert.deepEqual(incomplete.byCurrency.USD.missing, ["AAPL"]);
  assert.equal(partial.costValue, 172560);
  assert.equal(partial.marketValue, 156372);
  assert.equal(partial.profit, 3972);
  assert.equal(partial.profitPct, 3972 / 152400 * 100);
  const single = calculatePortfolioTotals([], holdings, { ...quotes, "600519": { price: 0 } }).byCurrency.CNY;
  assert.deepEqual([single.costValue, single.pricedCost, single.priced], [152400, 2400, 1]);
  const complete = calculatePortfolioTotals([], holdings, quotes);
  assert.equal(convertPortfolioTotalsToCny(complete.byCurrency, 7.2).marketValue, 180754.8);
  assert.deepEqual(complete.byCurrency.USD.missing, []);
});

test("IR05 rejects contradictory market, currency and cost symbols, retaining raw multiline physical rows", () => {
  const raw = [header, '1,"多行\n名称",12,10,CN,CNY', "AAPL,苹果,10,¥280,US,CNY", "AAPL,苹果,10,280,CN,USD",
    "AAPL,苹果,10,¥280,US,USD", "600519,茅台,10,$280,CN,CNY", "AAPL,苹果,10,$280,美股,美元"];
  const parsed = parseHoldingsCsv(raw.join("\r\n"), stamp, true);
  assert.deepEqual(Object.keys(parsed.holdings), ["000001", "US:AAPL"]);
  assert.equal(parsed.rejected.length, 4);
  parsed.rejected.forEach((reason, i) => {
    assert.ok(reason.startsWith(`第 ${i + 4} 行`));
    assert.ok(reason.endsWith(raw[i + 2]));
  });
  assert.throws(() => parseHoldingsCsv(header + "\nAAPL,苹果,10,$280,JP,USD", stamp), /市场 JP/);
});

test("IR06 the preview respects independent 50 and 200 caps and keeps updates when imports are full", () => {
  const full = Array.from({ length: 50 }, (_, i) => ({ code: String(650000 + i), name: "原自选", addedAt: stamp }));
  const plan = planHoldingImport(csv, {}, full);
  assert.equal(plan.available, 0);
  assert.equal(plan.watch.length, 0);
  assert.equal(plan.skipped.length, 3);
  assert.equal(plan.additions, 3);
  assert.equal(full.at(-1).code, "650049");
  const almostFull = planHoldingImport(csv, {}, full.slice(0, 49));
  assert.deepEqual(almostFull.watch.map(({ key }) => key), ["600519"]);
  const positions = Object.fromEntries(Array.from({ length: 199 }, (_, i) => [String(660000 + i), {}]));
  const capped = planHoldingImport(csv, { ...positions, "US:AAPL": holdings["US:AAPL"] }, []);
  assert.equal(capped.rejected.length, 2);
  assert.equal(capped.additions, 0);
  assert.equal(capped.rows[0].key, "US:AAPL");
});

test("IR07, IR08 exchange-day changes remain separate from the earnings calendar", () => {
  const dates = { CN: "2026-12-14", US: "2026-12-11" };
  const imported = buildSessionProfits(holdings, quotes, dates);
  assert.equal(imported.CN.profit, null, "the same-day CSV cannot prove overnight shares");
  assert.equal(imported.US.profit, null, "the CSV postdates the US quote");
  const overnight = Object.fromEntries(Object.entries(holdings).map(([key, stock]) =>
    [key, { ...stock, updatedAt: "2026-12-10T07:00:00.000Z" }]));
  const session = buildSessionProfits(overnight, quotes, dates);
  assert.equal(session.CN.profit.toFixed(2), "-248.00");
  assert.equal(session.US.profit.toFixed(2), "-27.80");
  assert.equal((session.CN.profit + session.US.profit * 7.2).toFixed(2), "-448.16");
  assert.notEqual(session.CN.date, session.US.date);
});

test("IR09, IR13 concentration takes precedence over weak confidence and requires a complete denominator", (context) => {
  context.mock.method(Date, "now", () => Date.parse(stamp));
  const ready = Object.fromEntries(Object.entries(quotes).map(([key, quote]) => [key, {
    ...quote, status: "ready", time: "15:00:00", newsItems: [], newsStatus: "ready",
    prediction: { signal: { decisionConfidence: 63 }, decisionSupport: { action: "持有观察" } },
  }]));
  const summary = buildPortfolioWorkbenchDigest(csv.stocks, holdings, ready, 7.2);
  const main = summary.holdings.find(({ code }) => code === "600519");
  assert.equal(main.action.action, "集中度复核");
  assert.match(main.action.secondaryReasons.join(), /63\/100 低于 65\/100/);
  const apple = summary.holdings.find(({ code }) => code === "AAPL");
  assert.equal(apple.weightPct, 100);
  assert.equal(apple.portfolioWeightPct.toFixed(2), (3386.5 * 7.2 / 180754.8 * 100).toFixed(2));
  const missing = buildPortfolioWorkbenchDigest(csv.stocks, holdings, { ...ready, "000001": undefined }, 7.2);
  assert.ok(missing.holdings.every(({ portfolioWeightPct }) => portfolioWeightPct === null));
  assert.equal(missing.holdings.find(({ code }) => code === "600519").weightPct, null);
  assert.ok(buildPortfolioWorkbenchDigest(csv.stocks, holdings, ready, 0).holdings.every((item) => item.portfolioWeightPct === null));
});

test("IR10 an unverified price is distinguishable from an out-of-band observation", () => {
  const rows = [-1.2, 2.1, null].map((distancePct) => ({
    levels: { session: { date: "2026-12-14" }, high20: { distancePct }, priceIssue: "复权口径待核实" },
    feeds: { quote: { tradeDate: "2026-12-14" } },
  }));
  assert.deepEqual(rows.map((row) => matchesHoldingFilter(row, "high20")), [true, false, false]);
  assert.deepEqual(rows.map((row) => unavailableHoldingReason(row, "high20")), ["", "", "复权口径待核实"]);
});

test("IR11, IR12 first observation differs from latest change, and filtered CSV retains scope and coverage", () => {
  const signal = {
    stockKey: "600519", revision: 6, source: "样本", atClose: false, sameDirection: false, reversal: "S→B",
    record: { date: "2026-12-14", time: "14:42", period: "1m", side: "B", score: 7, state: "confirmed", reasons: [],
      changes: [{ from: "", at: stamp }], observedAt: "2026-12-14T10:00:00.000Z" },
  };
  const records = [signal,
    { ...signal, reversal: "", atClose: true, record: { ...signal.record, time: "15:00", changes: [{ from: "", at: "2026-12-14T07:00:10.000Z" }] } },
    { ...signal, reversal: "", record: { ...signal.record, state: "withdrawn", changes: [] } }];
  assert.deepEqual(signalArrival(signal), { firstSeen: stamp, historical: true });
  assert.deepEqual(signalArrival(records[2]), { firstSeen: "", historical: null });
  const result = selectTimelineCategory(records, "reversal");
  assert.deepEqual(result.counts, { new: 1, recovery: 0, invalid: 0, reversal: 1, close: 1, withdrawn: 1 });
  assert.deepEqual(result.historical, [signal]);
  const page = { records, readThrough: 5, version: "6:5", tradeDates: { CN: "2026-12-14", US: "2026-12-11" },
    coverage: [{ stockKey: "600519", date: "2026-12-14", period: "1m", spans: [{ state: "missing" }] }] };
  const filters = { scope: "today", market: "CN", stockKey: "600519", side: "B", period: "1m", state: "confirmed", view: "unread" };
  const rows = parseCsvRecords(exportHoldingSignalCsv(page, filters, "reversal", new Date(stamp)));
  assert.deepEqual(rows[1], ["市场", "CN", "证券", "600519", "方向", "B", "周期", "1m", "状态", "已确认"]);
  assert.equal(rows[2][1], "是");
  assert.equal(rows[2][5], "反转");
  assert.equal(rows[3][1], stamp);
  assert.equal(rows[3][3], "1");
  assert.ok(rows.at(-1).includes("该时段未采集"));
});

test("IR30 undo never overwrites newer positions, and discloses unrelated edits first", () => {
  const { "US:AAPL": apple, ...rest } = holdings;
  const replaced = compareHoldingRemoval(apple, rest, { ...rest, "US:AAPL": { ...apple, shares: 28 } });
  assert.ok(replaced.blocked);
  assert.match(replaced.message, /28 股.*10 股/);
  const changed = compareHoldingRemoval(apple, rest, { ...rest, "000001": { ...rest["000001"], shares: 300 } });
  assert.equal(changed.blocked, false);
  assert.match(changed.message, /200 股 × 12 CNY → 300 股 × 12 CNY/);
  assert.equal(compareHoldingRemoval(apple, rest, rest).message, "");
});
