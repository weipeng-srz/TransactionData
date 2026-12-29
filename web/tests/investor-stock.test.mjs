import assert from "node:assert/strict";
import test from "node:test";
import { preparePredictionInput } from "../app/lib/nextDayPrediction.ts";
import { isCurrentRiskQuote, newsAgeDays, nextTradingDate } from "../app/lib/researchWindows.ts";
import { buildHoldingRiskPlan } from "../app/lib/holdingRisk.ts";
import { dailySignalBars } from "../app/lib/dailyFinality.ts";
import { guideSample, locateStudyRange, readStudyPrediction, sampleChange, studyUrl } from "../app/lib/studyView.ts";
import { alignedPeriods, numericFinancialRows } from "../app/lib/financialComparison.ts";
import { stockCandidates, lookupStockCandidates } from "../app/lib/stockLookup.ts";

const bar = (date, close = 10) => ({ date, key: date, close, open: 10, high: 11, low: 9, volume: 100, amount: 1000 });
const snapshot = (date, time) => ({
  ...bar(date), time, price: 10, previousClose: 9, marketStatus: "交易中", bids: [], asks: [], minuteCandles: [],
});

test("IR03 · Friday close, US premarket, market holidays, DST and incomplete calendar", () => {
  const bars = [bar("2026-12-10"), bar("2026-12-11")];
  const realtimeSnapshot = { ...snapshot("2026-12-11", "16:00:00"), marketStatus: "盘前" };
  const report = (mode) => preparePredictionInput(bars, { mode, market: "US", realtimeSnapshot });
  assert.equal(report("today").targetLabel, "回看 2026-12-11");
  assert.equal(report("today").candles.at(-1).date, "2026-12-10");
  assert.equal(report("tomorrow").targetDate, "2026-12-14");
  assert.match(report("tomorrow").asOfTime, /16:00 美东/);
  assert.equal(nextTradingDate("US", "2026-03-06"), "2026-03-09");
  assert.equal(nextTradingDate("US", "2026-10-30"), "2026-11-02");
  assert.equal(nextTradingDate("US", "2026-12-24"), "2026-12-28");
  assert.equal(nextTradingDate("CN", "2026-09-30"), "2026-10-08");
  assert.equal(nextTradingDate("CN", "2031-01-02"), null);
});

test("IR03 · a provider live flag cannot turn a holiday or a half-day after-hours quote into a session", () => {
  const prior = [bar("2026-11-25")];
  for (const [day, time] of [["2026-11-26", "10:30"], ["2026-11-27", "13:01"], ["2026-11-28", "11:00"]]) {
    const report = preparePredictionInput(prior, { market: "US", realtimeSnapshot: snapshot(day, time) });
    assert.equal(report.usesCurrentSession, false);
  }
  const mid = preparePredictionInput(prior, { market: "US", realtimeSnapshot: snapshot("2026-11-27", "11:15") });
  assert.equal(mid.sessionProgress, 0.5);
  assert.equal(mid.targetDate, "2026-11-30");
  assert.match(preparePredictionInput([...prior, bar("2026-11-27")], { market: "US" }).asOfTime, /^13:00/);
});

test("IR04 · the same dated close is required by both holding risk and prediction", () => {
  const now = new Date("2026-12-14T07:36:00Z");
  const date = "2026-12-14";
  for (const [time, price, asOf] of [["15:00:00", 10, date], ["15:34:00", 10, "2026-12-11"], ["15:00:00", 11, "2026-12-11"]]) {
    const candles = dailySignalBars([bar("2026-12-11"), bar(date)], "CN", { date, time, price }, now);
    const plan = buildHoldingRiskPlan({ holding: { code: "600519", cost: 10, shares: 100 }, code: "600519", market: "CN", candles, now });
    assert.equal(plan.asOf, asOf);
    assert.equal(preparePredictionInput(candles, { market: "CN" }).candles.at(-1).date, asOf);
  }
});

test("IR14 · risk distance requires a current, timestamped price", () => {
  const now = new Date("2026-12-14T15:31:00Z");
  const live = { ...snapshot("2026-12-14", "10:30:00"), fetchedAt: now.toISOString() };
  assert.equal(isCurrentRiskQuote(live, "US", now), true);
  for (const change of [{ date: "2026-12-11" }, { time: "10:00" }, { price: 0 }, { quoteRefreshFailed: true }, { fetchedAt: "" }]) {
    assert.equal(isCurrentRiskQuote({ ...live, ...change }, "US", now), false);
  }
});

test("IR15 · sample differences use only formal signals and preserve direction", () => {
  const bars = [bar("2026-12-09"), bar("2026-12-10"), { ...bar("2026-12-11"), provisional: true }];
  const a = guideSample(bars, [{ type: "buy" }, { type: "buy", confidence: "watch" }, { type: "sell" }]);
  assert.deepEqual(a, ["2026-12-09 B"]);
  assert.deepEqual(sampleChange(a, ["2026-12-09 S"]), { added: ["2026-12-09 S"], removed: a });
});

test("IR16/17 · public links only carry specified fields and calendar keys survive a rolling history", () => {
  const privateState = { title: "private title", account: "private", shares: 100, cost: 130, journal: "private" };
  const link = new URL(studyUrl({
    ...privateState, market: "US", code: "AAPL", timeframe: "1d", range: { from: 5, to: 6 },
    firstKey: "2026-12-10", lastKey: "2026-12-11", lowerIndicator: "VOL", overlays: [], preset: "price",
    benchmark: "SPY", overlay: "QQQ", rule: "v3", fee: 0, mode: "pro", tab: "models",
  }, "https://example.test/?entry=private#notes"));
  assert.equal(link.hash, "");
  for (const key of [...Object.keys(privateState), "entry"]) assert.equal(link.searchParams.has(key), false);
  for (const [field, value] of Object.entries({ stock: "US:AAPL", benchmark: "SPY", overlay: "QQQ", rule: "v3", fee: "0", ov: "" })) {
    assert.equal(link.searchParams.get(field), value);
  }
  const bars = [bar("2026-12-10"), bar("2026-12-11")];
  assert.deepEqual(locateStudyRange(bars, link.searchParams.get("first"), link.searchParams.get("last")), { from: 0, to: 1 });
  assert.equal(locateStudyRange(bars, "2026-11-01", "2026-12-11"), null);
});

test("study links distinguish prediction slices and ignore private news and account state", () => {
  const review = { mode: "today", target: "2026-12-29", asOf: "2026-12-28", cutoff: "close", window: 60, neighbors: 5 };
  const forecast = { ...review, mode: "tomorrow", target: "2026-12-30", asOf: "2026-12-29", cutoff: "partial-10:25:08" };
  const view = {
    code: "600519", market: "CN", timeframe: "1d", range: { from: 0, to: 90 }, overlays: [],
    tab: "models", title: "private", newsQuery: "private", newsFilter: "negative", watchlist: ["private"],
  };
  const link = overrides => new URL(studyUrl({ ...view, ...overrides }, "https://example.test/?account=private#notes"));
  const publicReview = link({ prediction: { ...review, note: "private" } });
  const publicForecast = link({ prediction: forecast });
  assert.notEqual(publicReview.href, publicForecast.href);
  assert.doesNotMatch(publicReview.href, /private|negative|watchlist|newsQuery/);
  assert.deepEqual(readStudyPrediction(publicReview.searchParams), review);
  assert.deepEqual(readStudyPrediction(publicForecast.searchParams), forecast);
  assert.equal(readStudyPrediction(link({}).searchParams), undefined);
  const news = link({ tab: "news", prediction: review });
  assert.doesNotMatch(news.href, /private|negative|watchlist|prediction=/);
  assert.equal(readStudyPrediction(news.searchParams), undefined);

  for (const [key, value] of [["prediction", "other"], ["target", "2026-02-30"], ["asOf", ""],
    ["window", "61"], ["neighbors", "4"], ["cutoff", "live-33:25"]]) {
    const malformed = new URLSearchParams(publicReview.searchParams);
    malformed.set(key, value);
    assert.equal(readStudyPrediction(malformed), "invalid", key);
    malformed.delete(key);
    assert.equal(readStudyPrediction(malformed), "invalid", key);
  }
  const malformedSaved = link({ prediction: { ...review, cutoff: "private" } });
  assert.doesNotMatch(malformedSaved.href, /private/);
  assert.equal(readStudyPrediction(malformedSaved.searchParams), "invalid");
});

test("IR20 · exclude stale, malformed, future and undated items, including leap-day errors", () => {
  assert.equal(newsAgeDays("2026-11-30 21:12:00", "2026-12-14"), 14);
  for (const invalid of ["2026-11-29", "2026-12-15", "", "不可用", undefined]) {
    assert.equal(newsAgeDays(invalid, "2026-12-14"), null);
  }
  assert.equal(newsAgeDays("2026-02-29", "2026-03-01"), null);
});

test("IR23/47 · USD amount stays numeric, absent values stay blank and peer dates are exact", () => {
  const period = (reportDate, fiscalYear) => ({ reportDate, fiscalYear, quarter: 4, single: { revenue: 39330000000 }, balance: { cash: 0 } });
  const a = period("2026-09-26", 2026);
  const b = period("2026-09-30", 2027);
  const common = period("2025-12-31", 2025);
  assert.equal(alignedPeriods([a], [b], false).gap, 4);
  assert.equal(alignedPeriods([a], [b], true).gap, null);
  assert.equal(alignedPeriods([a, common], [b, common], true).left, common);
  const rows = numericFinancialRows([a], "single", "USD", [
    { source: "flow", key: "revenue", format: "amount" }, { source: "balance", key: "cash", format: "amount" },
    { source: "flow", key: "deductNetProfit", format: "amount" },
  ]);
  assert.deepEqual(rows.slice(1).map((row) => row[1]), ["39330000000", "0", ""]);
  assert.equal(rows[1][4], a.reportDate);
  assert.equal(rows[1][6], "2026");
});

test("IR35 · CN suggestions combine two sources and deduplicate by code without mixing non-stocks", async (context) => {
  const bank = { Code: "000001", Name: "平安银行", Classify: "AStock", QuoteID: "0.000001" };
  const payload = { QuotationCodeTable: { Data: [bank, bank, { ...bank, Code: "000003", Classify: "Fund" }] } };
  assert.equal(stockCandidates(payload, "平安").length, 1);
  context.mock.method(globalThis, "fetch", async (url) => String(url).includes("sinajs")
    ? new Response('var trendsight="Bank,11,000001,sz000001,Bank;Company,11,601318,sh601318,Company;Other,11,123456,bj123456,Other;";')
    : Response.json(payload));
  assert.deepEqual((await lookupStockCandidates("平安")).map((item) => item.code), ["000001", "601318"]);
});
