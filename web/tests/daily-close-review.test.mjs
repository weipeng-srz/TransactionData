import assert from "node:assert/strict";
import test from "node:test";
import { dailyRefreshDue, refreshStockDailyHistory, reviewDailyClose, reviewedDailyBars } from "../app/lib/dailyCloseReview.ts";
import { getHoldingDailySession, verifyHoldingDailyClose } from "../app/lib/holdingDailyLevels.ts";
import { describePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { inspectDailySignals } from "../app/lib/signalEvidence.ts";

function data(date, time, observedAt, fetchedAt) {
  const bar = { date, open: 80, high: 85, low: 75, close: 84, volume: 10000 };
  const history = {
    dataAt: date, bars: new Map([[date, bar]]), priceBasis: "不复权",
    observedAt, covered: true, updatedAt: fetchedAt, source: "daily",
  };
  const quote = {
    ...bar, time, price: bar.close, previousClose: 78, source: "quote",
    fetchedAt, status: "ready", dailyFetch: "ready", realtimeFetch: "ready",
  };
  return { bar, history, quote };
}

for (const [market, date, closeTime, closeAt] of [
  ["CN", "2026-12-22", "15:00:00", "2026-12-22T07:00:00Z"],
  ["US", "2026-07-02", "16:00:00", "2026-07-02T20:00:00Z"],
  ["US", "2026-12-22", "16:00:00", "2026-12-22T21:00:00Z"],
  ["US", "2026-12-24", "13:00:00", "2026-12-24T18:00:00Z"],
]) {
  test(`${market} ${date} checks independent regular close on the first crossing, retries and stops`, () => {
    const close = Date.parse(closeAt);
    const now = new Date(close + 60_000);
    const { bar, history, quote } = data(date, closeTime, date + " " + closeTime, new Date(close + 2000).toISOString());
    const before = new Date(close - 500);
    const prior = reviewDailyClose(history, quote, market, before);
    assert.equal(prior.verified, false);
    assert.equal(prior.postClose, false);
    assert.equal(dailyRefreshDue(market, close - 20_000, "", before), false);
    assert.equal(dailyRefreshDue(market, close - 20_000, "", new Date(close + 500)), true);
    assert.equal(dailyRefreshDue(market, close + 2_000, "", now), false);
    assert.equal(dailyRefreshDue(market, close, "", now), true);
    assert.equal(dailyRefreshDue(market, close, date, now), false);
    assert.equal(dailyRefreshDue(market, close + 15 * 60_000, "", new Date(close + 16 * 60_000)), false);
    const review = reviewDailyClose(history, quote, market, now);
    assert.equal(review.verified, true);
    assert.equal(describePortfolioFeeds({ ...quote, dailyHistory: history }, market, now).daily.state, "close");
    const adjusted = [{ ...bar, close: 42 }];
    assert.equal(reviewedDailyBars(adjusted, history, market, review), adjusted, "use raw OHLC evidence, never compare adjusted close to raw quote");
    for (const change of [{ time: "12:59:00" }, { time: "16:01:00" }, { quoteRefreshFailed: true },
      { quoteKind: "daily-close" }, { high: 86 }, { volume: 0 }, { fetchedAt: new Date(close + 62_000).toISOString() }]) {
      const pending = reviewDailyClose(history, { ...quote, ...change }, market, now);
      assert.equal(pending.verified, false);
      assert.equal(reviewedDailyBars([bar], history, market, pending).at(-1).provisional, true);
    }
    for (const change of [{ dataAt: "2026-01-02" }, { observedAt: date + " 16:20:00" }, { observedAt: date + " 12:45:00" }]) {
      assert.equal(reviewDailyClose({ ...history, ...change }, quote, market, now).verified, false);
    }
  });
}

test("overnight, holiday and pre-open all refer to the previous regular close, while risk levels keep today's target", () => {
  const date = "2026-12-24";
  const { history, quote, bar } = data(date, "13:00:00", date + " 13:00:20", date + "T18:02:00Z");
  for (const now of [new Date("2026-12-25T17:30:00Z"), new Date("2026-12-27T22:30:00Z"), new Date("2026-12-28T13:10:00Z")]) {
    assert.equal(verifyHoldingDailyClose(history, quote, "US", now), true);
    assert.equal(dailyRefreshDue("US", Date.parse(quote.fetchedAt), "", now), false);
    const stale = { ...history, observedAt: date + " 12:30:00" };
    const review = reviewDailyClose(stale, quote, "US", now);
    assert.equal(review.verified, false);
    const bars = reviewedDailyBars([bar], stale, "US", review);
    const signal = inspectDailySignals(bars, [{ type: "buy", score: 4 }], "US", quote, "test", undefined, now, review.verified);
    assert.equal(signal.records[0].state, "forming");
    assert.equal(signal.closed, false);
  }
  assert.equal(getHoldingDailySession("US", new Date("2026-12-28T13:00:00Z")).date, "2026-12-28");
  const opened = new Date("2026-12-28T14:30:01Z");
  const current = reviewDailyClose(history, quote, "US", opened);
  assert.equal(current.date, "2026-12-28");
  assert.equal(current.verified, false);
  assert.equal(reviewedDailyBars([bar], history, "US", current)[0].provisional, undefined);
  assert.equal(dailyRefreshDue("US", opened.getTime(), "", new Date("2032-01-01T21:30:00Z")), false);
});

test("stock-specific close retry uses the original day CSV, rejects stale/mismatched reads and respects cancellation", async () => {
  const date = "2026-12-22";
  const { history, quote } = data(date, "15:00:00", date + " 14:59:10", date + "T07:02:00Z");
  const csv = [
    "#META,价格口径=前复权,成交数据级别=HTTPS日K聚合行情,采集时间=2026-12-22T07:01:00Z",
    "#DAY,交易日期=2026-12-22,前复权因子=2",
    "交易日期,成交时间,数据序号,股票代码,原始成交价格(元),前复权成交价格(元),成交量(股),数据级别",
    ...["09:30:00", "10:30:00", "14:00:00", "15:00:00"].map((time, index) => {
      const value = [80, 85, 75, 84][index];
      return [date, time, index + 1, "600410", value, value / 2, 2500, "HTTPS日K聚合行情"].join(",");
    }),
  ].join("\n");
  const controller = new AbortController();
  const request = (body) => refreshStockDailyHistory("600410", "CN", history, controller.signal, async (endpoint, options) => {
    assert.equal(endpoint, "/api/local-stock-data");
    assert.equal(options.cache, "no-store");
    assert.deepEqual(JSON.parse(options.body), { code: "600410", days: 1250, kind: "stock" });
    return new Response(body);
  });
  const now = new Date("2026-12-22T07:02:30Z");
  assert.equal(verifyHoldingDailyClose(history, quote, "CN", now), false);
  const fresh = await request(csv);
  assert.equal(verifyHoldingDailyClose(fresh.history, quote, "CN", now), true);
  assert.equal(fresh.dataset.rows.at(-1).price, 42);
  await assert.rejects(request(csv.replaceAll("600410", "600411")), /证券不匹配/);
  await assert.rejects(request(csv.replace("07:01:00", "06:57:00")), /复核未取得/);
  await assert.rejects(request(csv.slice(0, csv.lastIndexOf("\n"))), /复核未取得/);
  controller.abort();
  await assert.rejects(request(csv), { name: "AbortError" });
});

test("a later CN quote needs a fresh 15:00 trade bar as well as matching independent daily OHLC", async () => {
  const { applyPortfolioSnapshot } = await import("../app/features/portfolio/quoteSnapshot.ts");
  const date = "2026-12-22";
  const asOf = new Date(date+"T07:35:00Z");
  const { history, quote } = data(date, "15:34:01", date+" 15:34:03", date+"T07:34:02Z");
  const last = { time: "15:00", open: 83, close: 84, high: 84, low: 83, volume: 219, amount: 18000 };
  const live = { ...quote, minuteCandles: [last], minuteStatus: "ready", minuteFetchedAt: date+"T07:34:04Z" };
  assert.equal(reviewDailyClose(history, quote, "CN", asOf).verified, false);
  const verified = reviewDailyClose(history, live, "CN", asOf);
  assert.equal(verified.verified, true);
  assert.match(verified.reason, /15:00 分钟/);
  const held = applyPortfolioSnapshot({}, live, "CN");
  assert.equal(verifyHoldingDailyClose(history, held, "CN", asOf), true);
  for (const patch of [{ high: 86 }, { minuteStatus: "error" }, { minuteCandles: [] }, { minuteFetchedAt: undefined },
    { minuteFetchedAt: date+"T06:59:59Z" }, { minuteFetchedAt: date+"T07:36:00Z" }, { time: "14:59:59" },
    ...[{ volume: 0 }, { time: "14:59" }, { close: 84.01 }].map(change => ({ minuteCandles: [{ ...last, ...change }] }))]) {
    assert.equal(verifyHoldingDailyClose(history, { ...live, ...patch }, "CN", asOf), false);
  }
  const next = applyPortfolioSnapshot(held, { ...quote, fetchedAt: date+"T07:34:05Z", minuteCandles: [], minuteStatus: "error" }, "CN");
  assert.equal(verifyHoldingDailyClose(history, next, "CN", asOf), false);
  const us = { ...live, time: "16:02:00", fetchedAt: date+"T21:05:00Z", minuteFetchedAt: date+"T21:05:01Z",
    minuteCandles: [{ ...last, time: "16:00" }] };
  assert.equal(verifyHoldingDailyClose({ ...history, observedAt: date+" 16:03:00" }, us, "US", new Date(date+"T21:06:00Z")), false);
});
