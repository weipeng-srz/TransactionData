import assert from "node:assert/strict";
import test from "node:test";
import { buildPortfolioRisk, buildRiskCoverage } from "../app/features/portfolio/portfolioRisk.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { evaluateHolding } from "../app/lib/monitorMarket.ts";
import { readMonitorRisk } from "../app/lib/monitorRisk.ts";

const day = "2026-12-30";
const closed = new Date(day + "T22:00:00Z");
const holdings = Object.fromEntries(["ANT", "ANTO"].map(code => ["US:" + code, {
  code, market: "US", shares: 100, cost: 42, updatedAt: "2026-12-23T15:00:00Z",
}]));

// All prices are synthetic. Two unequal trading histories end with the same
// 20 alternating +1%/-1% returns and the same current market value.
function feed(code, count) {
  const dates = [...previousEquitySessions("US", day, count - 1).reverse(), day];
  const bars = new Map();
  let price = 100;
  for (let i = dates.length - 1; i >= 0; --i) {
    const date = dates[i];
    bars.set(date, { date, open: price, high: price, low: price, close: price, volume: 500, factor: 1 });
    price /= 1 + ((dates.length - i) % 2 ? -0.01 : 0.01);
  }
  const fetchedAt = day + "T21:00:30Z";
  return {
    ...bars.get(day), code, time: "16:00:00", source: "常规报价", status: "ready", price: 100,
    previousClose: bars.get(dates.at(-2)).close, fetchedAt, realtimeFetch: "ready", dailyFetch: "ready",
    minuteStatus: "empty", minuteCandles: [],
    dailyHistory: { code, market: "US", dataAt: day, bars: new Map([...bars].reverse()), covered: true,
      priceBasis: "不复权", source: "日线", observedAt: day + " 16:00:20", updatedAt: fetchedAt },
  };
}

function shortRisk(a, b, now = closed) {
  const feeds = { "US:ANT": a, "US:ANTO": b };
  const reviewed = reviewPortfolioPrices(feeds, holdings, now);
  return buildPortfolioRisk(holdings, reviewed, feeds, 20, now)[0];
}

test("20 complete daily returns use exactly 21 common closes without changing the 60-day warning", () => {
  const ant = feed("ANT", 28), anto = feed("ANTO", 21);
  const group = shortRisk(ant, anto);
  assert.deepEqual([group.scope, group.coverage, group.days, group.first, group.last],
    ["full", 1, 20, "2026-12-01", day]);
  assert.ok(Math.abs(group.dailyVolatility - 0.01 * Math.sqrt(20 / 19)) < 1e-10);
  assert.deepEqual(group.rows.map(row => [row.weight, row.deviations.length]), [[0.5, 20], [0.5, 20]]);
  const feeds = { "US:ANT": ant, "US:ANTO": anto };
  const [coverage] = buildRiskCoverage(holdings, reviewPortfolioPrices(feeds, holdings, closed), feeds, closed);
  assert.equal(coverage.count, 0);
  assert.match(coverage.excluded.find(row => row.code === "ANTO").reason, /21\/61/);
});

test("20-day risk preserves gaps, disputed closes and missing valuations", () => {
  for (const [damage, reason] of [
    [q => q.dailyHistory.bars.delete("2026-12-01"), /20\/21/],
    [q => q.dailyHistory.bars.delete("2026-12-08"), /2026-12-08.*缺/],
    [q => { q.dailyHistory.bars.get("2026-12-24").volume = 0; }, /2026-12-24.*成交量/],
    [q => { q.dailyHistory.unverifiedDates = ["2026-12-07"]; }, /2026-12-07.*复权/],
    [q => { q.dailyHistory.officialCloses = [{ code: q.code, date: "2026-12-14", price: 42 }]; }, /收盘价冲突/],
    [q => { q.crossCheck = { status: "conflict" }; }, /多源行情冲突/],
  ]) {
    const anto = feed("ANTO", 26);
    damage(anto);
    const group = shortRisk(feed("ANT", 28), anto);
    assert.deepEqual([group.scope, group.dailyVolatility, group.rows.length], ["partial", null, 1]);
    assert.ok(group.sampleDailyVolatility > 0);
    assert.match(group.excluded[0].reason, reason);
    const missingPrice = anto.crossCheck?.status === "conflict";
    assert.equal(group.unpriced, missingPrice ? 1 : 0);
    assert.equal(group.coverage, missingPrice ? 1 : 0.5);
  }
});

test("an unfinished intraday bar cannot supply the 21st close", () => {
  const at = new Date(day + "T15:00:00Z");
  const ant = feed("ANT", 22), anto = feed("ANTO", 21);
  for (const q of [ant, anto]) {
    q.time = "10:00:00";
    q.fetchedAt = at.toISOString();
    q.dailyHistory.updatedAt = q.fetchedAt;
    q.dailyHistory.observedAt = day + " 09:59:00";
  }
  const group = shortRisk(ant, anto, at);
  assert.deepEqual([group.first, group.last, group.days], ["2026-11-30", "2026-12-29", 20]);
  assert.deepEqual(group.rows.map(row => row.code), ["ANT"]);
  assert.match(group.excluded[0].reason, /20\/21/);
  assert.equal(group.dailyVolatility, null);
});

test("the monitor reports the separate short window from the same capture without promoting either longer window", async () => {
  const captures = Object.entries(holdings).map(([key, stock]) => {
    const { dailyHistory: history, ...quote } = feed(stock.code, stock.code === "ANT" ? 28 : 26);
    const daily = { history, candles: [...history.bars.values()], guides: [] };
    const { snapshot } = evaluateHolding(stock, quote, daily, closed);
    return { key, revision: 4, captured_at: closed.toISOString(), payload: JSON.stringify(snapshot) };
  });
  const db = {
    prepare(statement) {
      assert.match(statement, /^SELECT /);
      return { bind: () => statement };
    },
    async batch() {
      return [{ results: [{ revision: 4, value: JSON.stringify(Object.values(holdings)) }] }, { results: captures }];
    },
  };
  const report = await readMonitorRisk(db, "test", closed, new AbortController().signal);
  assert.deepEqual(report.windows.map(w => w.days), [60, 120]);
  for (const { days, groups: [us] } of report.windows) {
    assert.deepEqual([us.included, us.priced, us.total, us.scope, us.dailyVolatility], [0, 2, 2, "none", null]);
    assert.ok(us.excluded.every(row => row.reason.includes("/" + (days + 1))));
  }
  assert.ok(report.shortWindow, "Missing supplemental 20-day risk report");
  const { days, groups: [us] } = report.shortWindow;
  assert.deepEqual([days, us.included, us.total, us.scope, us.coverage], [20, 2, 2, "full", 1]);
  assert.ok(us.dailyVolatility > 0);
  assert.deepEqual(us.rows.map(row => row.code).sort(), ["ANT", "ANTO"]);
  assert.doesNotMatch(JSON.stringify(report.shortWindow), /"shares"|"cost"|"deviations"|"bars"|"trades"|"profit"/);
});
