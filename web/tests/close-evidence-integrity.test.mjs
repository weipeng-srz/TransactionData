import assert from "node:assert/strict";
import test from "node:test";
import { updatePortfolioFeeds } from "../app/features/portfolio/portfolioClose.ts";
import { describePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { reviewDailyClose, reviewedDailyBars } from "../app/lib/dailyCloseReview.ts";
import { readHoldingDailyHistory } from "../app/lib/holdingDailyLevels.ts";
import { parseMarketCsv } from "../app/lib/market.ts";
import { buildSessionProfits } from "../app/lib/quoteEvidence.ts";

const date = "2026-12-25";
const code = "600001";
const closed = new Date(date + "T07:05:00Z");
const reopened = new Date("2026-12-28T01:32:00Z");
const bar = { date, open: 20, high: 22, low: 19, close: 21, volume: 10_000 };
const history = { code, dataAt: date, covered: true, priceBasis: "不复权", source: "独立日 K",
  observedAt: date + " 15:01:00", bars: new Map([[date, bar]]) };
const quote = { ...bar, code, time: "15:00:00", source: "常规报价", fetchedAt: date + "T07:02:00Z",
  price: 21, previousClose: 20, dailyHistory: history, status: "ready", dailyFetch: "ready", realtimeFetch: "ready" };
const holdings = { [code]: { code, shares: 100, cost: 18, market: "CN", updatedAt: "2026-12-01T08:00:00Z" } };
const view = (patch, now = closed) => reviewPortfolioPrices({ [code]: { ...quote, ...patch } }, holdings, now)[code];

test("a failed refresh or the opening bell cannot rehabilitate a disputed CN close", () => {
  for (const now of [closed, reopened]) {
    for (const quoteRefreshFailed of [false, true]) {
      const patch = { price: 20.5, quoteRefreshFailed };
      const row = view(patch, now);
      assert.equal(row.price, null);
      assert.match(row.priceReview.issue, /收盘价冲突/);
      assert.equal(describePortfolioFeeds(row, "CN", now).quote.label, "收盘价冲突");
      const review = reviewDailyClose(history, { ...quote, ...patch }, "CN", now);
      assert.equal(reviewedDailyBars([bar], history, "CN", review)[0].provisional, true);
    }
  }
  assert.equal(view({ price: 20.5, time: "15:01:00" }).price, 20.5, "an unverified extended quote is not a correction");
  assert.equal(view({ quoteRefreshFailed: true }).verifiedCloseDate, undefined);
  assert.equal(view({}).verifiedCloseDate, date);
  const next = view({ date: "2026-12-28", time: "09:32:00", price: 21.1,
    previousClose: 21, fetchedAt: reopened.toISOString() }, reopened);
  assert.equal(next.price, 21.1);
});

test("equal OHLC is insufficient to verify another stock, a different row date or uncovered history", () => {
  for (const other of [{ code: "600002" }, { covered: false }, { bars: new Map([[date, { ...bar, date: "2026-12-24" }]]) }]) {
    assert.equal(reviewDailyClose({ ...history, ...other }, quote, "CN", closed).verified, false);
  }
  for (const patch of [{ code: "600002" }, { dailyHistory: { ...history, code: "600002" } }]) {
    const row = view(patch);
    assert.equal(row.verifiedCloseDate, undefined);
    assert.equal(row.price, null);
    assert.equal(buildSessionProfits(holdings, { [code]: row }, { CN: date, US: "" }).CN.priced, 0);
  }
});

test("a same-timestamp correction of a non-price OHLC field invalidates the retained close proof", () => {
  const initial = updatePortfolioFeeds({}, () => ({ [code]: quote }), closed);
  const patch = (rows, diff) => updatePortfolioFeeds(rows, current => ({ [code]: { ...current[code], ...diff } }), closed);
  const pending = patch(initial, { dailyFetch: "loading" });
  assert.ok(pending[code].retainedClose);
  for (const change of [{ high: 22.2 }, { low: 18.9 }, { open: 19.5 }, { previousClose: 19.9 }]) {
    const corrected = patch(pending, change);
    assert.equal(corrected[code].closeProof, undefined);
    assert.equal(reviewPortfolioPrices(corrected, holdings, closed)[code].verifiedCloseDate, undefined);
  }
});

test("a disputed US previous close cannot become tomorrow's return basis", () => {
  const id = "US:TEST";
  const previous = "2026-12-24";
  const now = new Date("2026-12-28T15:00:00Z");
  const holdings = { [id]: { code: "TEST", market: "US", shares: 100, cost: 21, updatedAt: "2026-12-21T19:00:00Z" } };
  const dailyHistory = { ...history, code: "TEST", dataAt: previous, observedAt: previous + " 13:20:00",
    bars: new Map([[previous, { ...bar, date: previous }]]),
    officialCloses: [{ code: "TEST", date: previous, venue: "NYSE", price: 20.5, publishedAt: previous + "T18:05:00Z" }] };
  const row = { ...quote, code: "TEST", dailyHistory, date: "2026-12-28", time: "10:00:00",
    fetchedAt: now.toISOString(), price: 21.25, previousClose: 21, quoteKind: "delayed" };
  const projected = reviewPortfolioPrices({ [id]: row }, holdings, now);
  assert.equal(projected[id].price, 21.25);
  assert.match(projected[id].priceReview.issue, /前收/);
  assert.equal(buildSessionProfits(holdings, projected, { US: row.date, CN: "" }).US.priced, 0);
});

test("later independent notices use their own collection time and cannot re-date a pre-close daily bar", () => {
  const day = "2026-12-24";
  const code = "TEST";
  const record = { code, date: day, venue: "NYSE", price: 21, reference: "synthetic test",
    publishedAt: day + "T18:00:02Z" };
  const csvField = '"' + ("官方收盘记录=" + JSON.stringify([record])).replaceAll('"', '""') + '"';
  const read = (daily, evidence) => {
    const csv = [
      ["#META", "价格口径=新浪美股日K", "成交数据级别=日K聚合", "采集时间=" + day + " " + daily, csvField,
        ...(evidence ? ["收盘证据采集时间=" + day + " " + evidence] : [])].join(","),
      "交易日期,成交时间,数据序号,股票代码,成交价格(元),成交量(股)",
      ...["09:30:00", "10:30:00", "12:00:00", "13:00:00"].map((time, i) =>
        [day, time, i + 1, code, [20, 22, 19, 21][i], 2500].join(",")),
    ].join("\n");
    return readHoldingDailyHistory(parseMarketCsv(csv), code, "US", "fixture", day + "T18:00:05Z", csv);
  };
  const daily = read("12:59:59", "13:00:03");
  assert.equal(daily.observedAt, day + " 12:59:59");
  assert.deepEqual(daily.officialCloses, [record]);
  assert.equal(reviewDailyClose(daily, { ...quote, code, date: day, time: "13:00:00",
    fetchedAt: day + "T18:00:04Z" }, "US", new Date(day + "T18:00:05Z")).verified, false);
  assert.deepEqual(read("13:00:03").officialCloses, [record]);
  for (const evidence of [undefined, "13:00:01", "13:01:00", "13:00:99", "invalid"]) {
    assert.deepEqual(read("12:59:59", evidence).officialCloses, []);
  }
});

test("CN day synthesis rejects off-session, impossible and non-traded prints without losing the morning at lunch", async () => {
  const { mergeClosedCnRealtimeDay } = await import("../app/lib/closedMarketDay.ts");
  const { mergeCnRealtimeDailyCandle } = await import("../app/lib/realtimeDailyCandle.ts");
  const data = { codes: [code], rows: [], dataLevel: "日K聚合", dailyContexts: {} };
  const live = { ...quote, amount: 210_000 };
  const intraday = (change, now = closed) => mergeCnRealtimeDailyCandle([], data, { ...live, ...change }, now).included;
  const final = (change, now = closed) => mergeClosedCnRealtimeDay(data, { ...live, ...change }, now) !== data;
  const weekend = "2026-12-26";
  for (const accepts of [intraday, final]) {
    assert.equal(accepts({}), true);
    assert.equal(accepts({ date: weekend, fetchedAt: weekend + "T07:02:00Z" }, new Date(weekend + "T07:05:00Z")), false);
    for (const item of [{ time: "15:00:00-extra" }, { time: "14:59:68" }, { time: "12:20:00" }, { volume: 0 },
      { fetchedAt: date + "T07:06:00Z" }, { fetchedAt: date + "T06:59:59Z" }, { price: 22.1 }, { low: 20.1 }]) {
      assert.equal(accepts(item), false, JSON.stringify(item));
    }
  }
  assert.equal(intraday({ time: "11:30:00", fetchedAt: date + "T03:30:00Z" }, new Date(date + "T04:10:00Z")), true);
  assert.equal(final({ time: "15:01:00" }), false);
  assert.equal(final({ time: "15:01:00", minuteStatus: "ready", minuteFetchedAt: date + "T07:01:30Z",
    minuteCandles: [{ time: "15:00", close: 21, volume: 100 }] }), true);
});

test("CN lunch can use an observed morning print but cannot count a lunch print or a zero-volume quote as a session return", () => {
  const prior = "2026-12-24";
  const dailyHistory = { ...history, dataAt: prior, observedAt: prior + " 15:01:00",
    bars: new Map([[prior, { ...bar, date: prior, close: 20 }]]) };
  const noon = new Date(date + "T04:25:00Z");
  const mark = { dailyHistory, time: "11:30:00", fetchedAt: noon.toISOString() };
  assert.equal(view(mark, noon).profitPending, undefined);
  for (const patch of [{ time: "12:01:00" }, { time: "09:12:00" }, { volume: 0 }]) {
    const row = view({ ...mark, ...patch }, noon);
    assert.ok(row.profitPending);
    assert.equal(buildSessionProfits(holdings, { [code]: row }, { CN: date, US: "" }).CN.priced, 0);
  }
});

test("a bad clock cannot move all positions to the next trading day or trigger intraday levels", async () => {
  const { buildQuoteCoverage, describeQuote } = await import("../app/lib/quoteEvidence.ts");
  const { buildHoldingDailyLevels } = await import("../app/lib/holdingDailyLevels.ts");
  const stocks = [{ code }, { code: "600002" }];
  for (const patch of [{ date: "2026-12-28", fetchedAt: reopened.toISOString() }, { time: "15:12:00" },
    { time: "14:59:72" }, { date: "2026-11-31" }, { fetchedAt: date + "T07:05:01Z" }]) {
    const other = { ...quote, code: "600002", ...patch };
    const coverage = buildQuoteCoverage(stocks, { [code]: quote, "600002": other }, closed);
    assert.equal(coverage.dates.CN, date);
    assert.equal(coverage.rows[0].kind, "close");
    assert.equal(describeQuote(other, "CN", "", closed).kind, "unverified");
  }
  const now = new Date("2026-12-28T04:15:00Z");
  const daily = { ...history, bars: new Map([[date, { ...bar, factor: 1 }]]),
    liveContext: { date: "2026-12-28", factor: 1, listedAShares: 1_000_000 } };
  const current = { ...quote, previousClose: 21, date: "2026-12-28", time: "11:30:00", fetchedAt: now.toISOString() };
  const levels = change => buildHoldingDailyLevels(daily, { ...current, ...change }, "CN", now);
  assert.equal(levels({}).comparisonQuote.price, 21);
  for (const change of [{ time: "12:05:00" }, { code: "600002" }, { fetchedAt: "2026-12-28T04:16:00Z" }]) {
    assert.equal(levels(change).comparisonQuote, null);
  }
});

test("invalid calendar dates or timestamps cannot certify a cached daily history", async () => {
  const { csvObservedAt } = await import("../app/lib/holdingDailyLevels.ts");
  const read = (stamp, market) => csvObservedAt("#META,采集时间=" + stamp, market);
  assert.equal(read("2026-12-24 13:00:00", "US"), "2026-12-24 13:00:00");
  assert.equal(read("2026-12-25T07:00:00.000Z", "CN"), "2026-12-25 15:00:00");
  for (const stamp of ["2026-02-29 13:03:04", "2026-12-24 12:61:45", "2026-12-24 24:00:00"]) {
    assert.equal(read(stamp, "US"), "");
    assert.equal(read(stamp.replace(" ", "T") + "Z", "CN"), "");
  }
});

test("quote ordering compares actual instants, not timestamp string precision or UTC offsets", async () => {
  const { preferIncomingQuote } = await import("../app/lib/quoteEvidence.ts");
  const { applyPortfolioSnapshot } = await import("../app/features/portfolio/quoteSnapshot.ts");
  const original = { ...quote, minuteStatus: "empty", minuteCandles: [] };
  const newer = { ...original, time: "15:00", price: 21.1, fetchedAt: date + "T07:02:00.500Z" };
  const earlier = { ...original, fetchedAt: date + "T15:02:00.100+08:00" };
  assert.equal(preferIncomingQuote(original, newer), true);
  assert.equal(preferIncomingQuote(newer, earlier), false);
  const updated = applyPortfolioSnapshot(original, newer, "CN");
  assert.equal(updated.price, newer.price);
  assert.equal(applyPortfolioSnapshot(updated, earlier, "CN").price, newer.price);
  assert.equal(applyPortfolioSnapshot(updated, { ...newer, code: "600002",
    fetchedAt: date + "T07:02:01Z" }, "CN"), updated);
});

test("a close observation cannot be verified before its exact receipt instant", () => {
  const late = { ...quote, fetchedAt: date + "T07:05:00.250Z" };
  assert.equal(reviewDailyClose(history, late, "CN", closed).verified, false);
  assert.equal(reviewDailyClose(history, late, "CN", new Date(late.fetchedAt)).verified, true);
  const tail = { ...quote, time: "15:01:00", minuteStatus: "ready", minuteFetchedAt: late.fetchedAt,
    minuteCandles: [{ time: "15:00", close: quote.price, volume: 40 }] };
  assert.equal(reviewDailyClose(history, tail, "CN", closed).verified, false);
  assert.equal(reviewDailyClose(history, tail, "CN", new Date(late.fetchedAt)).verified, true);
});

test("a corrected regular print cannot leave a stale confirmed minute in the portfolio", async () => {
  const { applyPortfolioSnapshot, currentMinuteSignals } = await import("../app/features/portfolio/quoteSnapshot.ts");
  const bar = { time: "15:00", open: 21, high: 21, low: 20, close: 21, volume: 10, amount: 210 };
  const snapshot = { ...quote, minuteStatus: "ready", minuteFetchedAt: quote.fetchedAt,
    minuteSource: "测试分钟", minuteCandles: [bar] };
  const first = applyPortfolioSnapshot({}, snapshot, "CN");
  assert.equal(currentMinuteSignals(first).closed, true);
  const corrected = applyPortfolioSnapshot(first, { ...snapshot, price: 20.5 }, "CN");
  assert.equal(corrected.price, 20.5);
  assert.notEqual(currentMinuteSignals(corrected)?.closed, true);
  const yesterday = { ...snapshot, date: "2026-12-24", fetchedAt: date + "T07:03:00Z" };
  assert.equal(applyPortfolioSnapshot(first, yesterday, "CN"), first);
});

test("an explicit zero-trade daily row contradicts a traded quote", () => {
  const daily = { ...history, bars: new Map([[date, { ...bar, volume: 0 }]]) };
  assert.equal(reviewDailyClose(daily, quote, "CN", closed).verified, false);
  assert.equal(view({ dailyHistory: daily }).verifiedCloseDate, undefined);
});

const usDate = "2026-12-24";
const priorDate = "2026-12-23";
const usClose = new Date(usDate + "T18:27:00Z");
const symbol = "TEST";
const key = "US:" + symbol;
const usOwner = { [key]: { code: symbol, market: "US", currency: "USD", shares: 10_000,
  cost: 0.04, updatedAt: "2026-12-21T18:00:00Z" } };
const usBar = (date, price, closeDigits = 4) => ({ date, open: price, high: price, low: price, close: price,
  volume: 10_000, rawPriceDigits: { close: closeDigits } });
const usRow = (price, previousClose, priorRaw = previousClose, digits = 4) => ({
  ...quote, ...usBar(usDate, price), code: symbol, price, previousClose, quoteKind: "delayed",
  time: "13:00:00", fetchedAt: usClose.toISOString(),
  dailyHistory: { ...history, market: "US", code: symbol, dataAt: usDate, observedAt: usDate + " 13:25:00",
    bars: new Map([[priorDate, usBar(priorDate, priorRaw, digits)], [usDate, usBar(usDate, price)]]) },
});
const usView = (row, now = usClose, owner = usOwner) => reviewPortfolioPrices({ [key]: row }, owner, now)[key];
const usReturns = (row) => buildSessionProfits(usOwner, { [key]: row }, { US: row.date, CN: "" }).US;

test("US returns and levels honor the precision of the prior raw bar and exchange close", async () => {
  const { buildHoldingDailyLevels } = await import("../app/lib/holdingDailyLevels.ts");
  const wrong = usRow(0.0499, 0.0499, 0.0400);
  assert.equal(usView(wrong).verifiedCloseDate, undefined);
  assert.equal(usReturns(usView(wrong)).priced, 0);
  assert.equal(buildHoldingDailyLevels(wrong.dailyHistory, wrong, "US", usClose).comparisonQuote, null);
  const correct = usRow(0.0499, 0.0400);
  assert.ok(Math.abs(usReturns(usView(correct)).profit - 99) < 1e-8);
  const coarse = usRow(0.4778, 0.4778, 0.48, 2);
  assert.equal(usView(coarse).verifiedCloseDate, usDate);
  coarse.dailyHistory.officialCloses = [{ date: priorDate, code: symbol, price: 0.4778, publishedAt: priorDate + "T21:05:00Z" }];
  const mismatch = { ...coarse, previousClose: 0.4849 };
  assert.equal(usReturns(usView(mismatch)).priced, 0);
  assert.equal(buildHoldingDailyLevels(coarse.dailyHistory, mismatch, "US", usClose).comparisonQuote, null);
  const dividend = usRow(0.4678, 0.4778, 0.48, 2);
  dividend.dailyHistory.officialCloses = coarse.dailyHistory.officialCloses;
  dividend.dailyHistory.actions = [{ date: usDate, cash: 0.01, ratio: 1, source: "新浪美股复权" }];
  for (const previousClose of [0.4778, 0.4678]) {
    const view = usView({ ...dividend, previousClose });
    assert.equal(view.previousClose, 0.4778);
    assert.equal(usReturns(view).profit, 0);
  }
});

test("a fallback day cannot invent a previous close across a missing exchange session", async () => {
  const { rawDailyQuote } = await import("../app/lib/corporateActions.ts");
  const row = usRow(21, 20);
  const earlier = "2026-12-22";
  row.dailyHistory.bars.delete(priorDate);
  row.dailyHistory.bars.set(earlier, usBar(earlier, 19));
  const fallback = rawDailyQuote(row.dailyHistory, usDate, earlier);
  assert.equal(fallback.price, 21);
  assert.equal(fallback.previousClose, null);
  assert.equal(fallback.changePct, null);
  assert.equal(usView(row).verifiedCloseDate, undefined);
});

test("a public close disagreement stays quarantined after the next open unless the exchange resolves it", async () => {
  const { buildHoldingDailyLevels } = await import("../app/lib/holdingDailyLevels.ts");
  const { publicUSClose } = await import("../app/lib/usCloseEvidence.ts");
  const row = usRow(38.77, 40.05);
  Object.assign(row, { open: 39.45, high: 40.6, low: 37.94 });
  const bar = { ...row.dailyHistory.bars.get(usDate), open: row.open, high: row.high, low: row.low, close: 38.84 };
  const daily = row.dailyHistory;
  daily.bars.set(usDate, bar);
  daily.publicClose = publicUSClose(JSON.stringify({ code: symbol, ...bar, price: row.price, provider: "Yahoo Finance",
    fetchedAt: usDate + "T18:25:00.000Z", time: "13:00:00" }), symbol, daily.observedAt);
  assert.ok(daily.publicClose);
  assert.equal(reviewDailyClose(daily, row, "US", usClose).evidence.valuationOnly, true);
  const regular = reviewDailyClose(daily, { ...row, price: 38.84 }, "US", usClose);
  assert.equal(regular.verified, true);
  assert.equal(reviewedDailyBars([bar], daily, "US", regular)[0].provisional, undefined);
  const now = new Date("2026-12-28T15:00:00Z");
  const next = { ...row, date: "2026-12-28", time: "10:00:00", fetchedAt: now.toISOString(), price: 39, previousClose: 38.84 };
  const provisional = () => reviewedDailyBars([bar], daily, "US", reviewDailyClose(daily, next, "US", now))[0].provisional;
  assert.equal(provisional(), true);
  assert.equal(usReturns(usView(next, now)).priced, 0);
  assert.equal(buildHoldingDailyLevels(daily, next, "US", now).previousLow, null);
  daily.officialCloses = [{ code: symbol, date: usDate, price: 38.84, publishedAt: usDate + "T18:15:00Z" }];
  assert.equal(provisional(), undefined);
  assert.equal(usReturns(usView(next, now)).priced, 1);
});

test("a corrected last regular print revokes its proof on both regular and half days", () => {
  for (const [date, time, hour] of [[usDate, "12:59:00", "18"], [priorDate, "15:59:00", "21"]]) {
    const initial = new Date(date + "T" + hour + ":28:00Z");
    const corrected = new Date(date + "T" + hour + ":30:00Z");
    const bar = { ...usBar(date, 2.42), open: 2.7, high: 2.7, low: 2.4 };
    const dailyHistory = { ...history, code: symbol, dataAt: date, bars: new Map([[date, bar]]),
      observedAt: date + (date === usDate ? " 13:25:00" : " 16:25:00"),
      officialCloses: [{ code: symbol, date, price: 2.42, publishedAt: date + "T" + hour + ":05:00Z" }] };
    const row = { ...usRow(2.42, 2.5), ...bar, time, dailyHistory, fetchedAt: initial.toISOString() };
    const source = updatePortfolioFeeds({}, () => ({ [key]: row }), initial);
    assert.ok(source[key].closeProof);
    const revise = change => updatePortfolioFeeds(source, rows => ({
      [key]: { ...rows[key], ...change, fetchedAt: corrected.toISOString() },
    }), corrected)[key];
    assert.ok(revise({ quoteRefreshFailed: true }).retainedClose);
    const revision = revise({ price: 2.46 });
    assert.equal(revision.retainedClose, undefined);
    assert.equal(usView(revision, corrected).price, null);
  }
});

test("known splits survive provider outages, subsequent trades and quotes missing their date", () => {
  const row = usRow(0.032, 0.04);
  const split = { date: usDate, ratio: 1.25, cash: 0, source: "新浪美股复权" };
  row.dailyHistory.actions = [split];
  const initial = updatePortfolioFeeds({}, () => ({ [key]: row }), usClose);
  const raw = { ...row.dailyHistory, actions: [], adjustmentUnavailable: true };
  const refresh = (rows, dailyHistory) => updatePortfolioFeeds(rows, current => ({
    [key]: { ...current[key], dailyHistory },
  }), usClose);
  const outage = refresh(initial, raw);
  const repeated = refresh(outage, { ...raw });
  for (const rows of [initial, outage, repeated]) {
    const blocked = usView(rows[key]);
    assert.equal(blocked.price, null);
    assert.equal(blocked.verifiedCloseDate, undefined);
    assert.equal(usReturns(blocked).priced, 0);
  }
  const updated = { ...usOwner[key], updatedAt: usClose.toISOString() };
  assert.equal(usView(row, usClose, { [key]: updated }).price, 0.032);
  assert.equal(usView({ ...row, date: "" }).price, null);
  for (const fill of [{ date: priorDate }, { date: usDate, priorBalanceDate: priorDate }]) {
    const owner = { [key]: { ...updated, trades: [fill] } };
    assert.equal(usView(row, usClose, owner).price, null);
  }
  const recovered = refresh(repeated, { ...row.dailyHistory });
  assert.equal(usView(recovered[key]).priceReview.splitPending, true);
  assert.equal(raw.actions.length, 0);
});

test("a closed weekend and stale trading prints cannot advance verified returns", async () => {
  const { buildQuoteCoverage, describeQuote } = await import("../app/lib/quoteEvidence.ts");
  const bad = { ...quote, date: "2026-12-26", code: "600002", fetchedAt: "2026-12-26T07:02:00Z" };
  assert.equal(describeQuote(bad, "CN", "", reopened).kind, "unverified");
  assert.equal(buildQuoteCoverage([{ code }, { code: bad.code }], { [code]: quote, [bad.code]: bad }, reopened).dates.CN, date);
  const now = new Date(date + "T06:00:10Z");
  const prior = "2026-12-24";
  const dailyHistory = { ...history, dataAt: prior, observedAt: prior + " 15:01:00",
    bars: new Map([[prior, { ...bar, date: prior, close: 20 }]]) };
  const current = time => view({ dailyHistory, time, fetchedAt: now.toISOString() }, now);
  assert.ok(current("13:56:00").profitPending);
  assert.equal(current("13:58:00").profitPending, undefined);
});

test("daily fallbacks or stale US quotes cannot publish fresh minute observations", async () => {
  const { currentMinuteSignals } = await import("../app/features/portfolio/quoteSnapshot.ts");
  const now = usDate + "T15:15:12Z";
  const row = { ...usRow(21, 20), time: "10:15:00", fetchedAt: now, minuteFetch: { status: "ready", updatedAt: now },
    minuteSignals: { date: usDate, count: 45, lastTime: "10:15", observedAt: now, closed: false } };
  assert.equal(currentMinuteSignals(row), row.minuteSignals);
  for (const patch of [{ time: "", quoteKind: "daily-bar" }, { time: "", quoteKind: "daily-close" },
    { time: "09:32:00" }, { minuteSignals: { ...row.minuteSignals, minuteIssue: "gap" } }]) {
    assert.equal(currentMinuteSignals({ ...row, ...patch }), undefined);
  }
});

test("an incomplete or closed intermediate daily session stays provisional", () => {
  const intermediate = ["2026-12-20", "2026-12-23", "2026-12-24"].map(date => ({ ...bar, date }));
  const daily = { ...history, bars: new Map([intermediate[0], intermediate[2], bar].map(item => [item.date, item])) };
  const review = reviewDailyClose(daily, quote, "CN", closed);
  assert.deepEqual(reviewedDailyBars([...intermediate, bar], daily, "CN", review).map(item => !!item.provisional),
    [true, true, false, false]);
});

test("CN yesterday's whole-cent conflict and a previously stale morning price do not enter returns", () => {
  const prev = "2026-12-24";
  const dailyHistory = { ...history, bars: new Map([[prev, { ...bar, date: prev, close: 20 }], [date, bar]]) };
  assert.equal(view({ dailyHistory }).verifiedCloseDate, date);
  assert.equal(view({ dailyHistory, previousClose: 20.01 }).verifiedCloseDate, undefined);
  dailyHistory.observedAt = date + " 11:30:00";
  for (const stamp of ["04:15", "05:01"]) {
    const now = new Date(date + "T" + stamp + ":00Z");
    assert.ok(view({ dailyHistory, fetchedAt: now.toISOString(), time: "09:31:00" }, now).profitPending);
    assert.equal(view({ dailyHistory, fetchedAt: now.toISOString(), time: "11:30:00" }, now).profitPending, undefined);
  }
});

test("a temporary dividend source outage retains cash but cannot certify an unadjusted model or key levels", async () => {
  const { buildHoldingDailyLevels } = await import("../app/lib/holdingDailyLevels.ts");
  const row = usRow(80, 100);
  row.dailyHistory.actions = [{ date: usDate, cash: 20, ratio: 1, source: "新浪美股复权" }];
  const initial = updatePortfolioFeeds({}, () => ({ [key]: row }), usClose);
  const outage = updatePortfolioFeeds(initial, () => ({ [key]: { ...row, score: { score: 91 },
    dailyHistory: { ...row.dailyHistory, adjustmentUnavailable: true, actions: [] } } }), usClose);
  const reviewed = usView(outage[key]);
  assert.equal(usReturns(reviewed).profit, 0);
  assert.equal(reviewed.score, null);
  assert.equal(buildHoldingDailyLevels(reviewed.dailyHistory, reviewed, "US", usClose).previousLow, null);
});
