import assert from "node:assert/strict";
import test from "node:test";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { buildSignalObservation } from "../app/lib/holdingSignalTimeline.ts";
import { evaluateHolding } from "../app/lib/monitorMarket.ts";
import { recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";
import { createRealtimeFeed } from "../app/lib/realtimeFeed.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";
import { classifySession, validSessionBar } from "../app/lib/usSessionClock.ts";
import { parseUSQuoteResponse } from "../app/lib/usStockRealtime.ts";
import { calculatePortfolioTotals } from "../app/lib/watchlist.ts";

const now = new Date("2026-12-22T22:15:05Z");
const code = "AAPL", key = "US:AAPL", date = "2026-12-22";
const holding = { code, market: "US", currency: "USD", cost: 8, shares: 5, updatedAt: "2026-12-18T18:00:00Z" };
const holdings = { [key]: holding };
const empty = { version: 1, days: [] };

function displayCandle(at, price, observed = now) {
  const slot = classifySession(new Date(at), 1, observed);
  const bar = { ...slot, at, minutes: 1, source: "display", volume: 70,
    open: price, high: price, low: price, close: price };
  assert.ok(validSessionBar(bar, observed, code));
  return bar;
}

function sessionQuote(clock, observed = now, extendedClock = "", extendedPrice = 0) {
  const fields = Array(31).fill("0");
  Object.assign(fields, { 0: "Test", 1: "10", 4: "1", 5: "9", 6: "11", 7: "8", 10: "39000",
    21: String(extendedPrice), 24: extendedClock, 25: clock, 26: "9", 27: "70" });
  return parseUSQuoteResponse('var hq_str_gb_aapl="' + fields.join(",") + '";', code, observed);
}

const regularDaily = [
  { date: "2026-12-21", open: 9, high: 10, low: 8, close: 9, volume: 30000, factor: 1 },
  { date, open: 9, high: 11, low: 8, close: 10, volume: 39000, factor: 1 },
];
const daily = { candles: regularDaily, guides: [], history: {
  code, market: "US", source: "regular", priceBasis: "不复权", dataAt: date, covered: true,
  observedAt: date + " 16:25:00", updatedAt: date + "T21:25:00.000Z",
  bars: new Map(regularDaily.map(bar => [bar.date, bar])),
} };
const regularMinutes = Array.from({ length: 390 }, (_, index) => {
  const minute = 571 + index;
  const time = [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, "0")).join(":");
  return { time, open: 9, high: 11, low: 8, close: 10, volume: 100, amount: 1000 };
});

test("a valid four-session response cannot serve as a regular quote or a B/S observation", async () => {
  const bars = ["01:10", "11:10", "14:35", "21:00"].map((time, i) => displayCandle(date + "T" + time + ":00Z", 20 + i));
  assert.deepEqual(bars.map(bar => bar.session), ["overnight", "pre", "regular", "post"]);
  const data = { code, asOf: now.toISOString(), bars, issues: [] };
  const feed = createRealtimeFeed(async () => Response.json(data));
  await assert.rejects(feed.request(holding, new AbortController().signal));
  const series = inspectMinuteSignals({ ...sessionQuote("Dec 22 04:00PM EST"),
    minuteCandles: bars, minuteStatus: "ready", minuteSource: bars[0].source }, "US");
  assert.equal(series.count, 0);
  assert.equal(buildSignalObservation(key, "1m", series), undefined);
  assert.equal(recordPortfolioEarnings(empty, holdings, { [key]: data }, now).days.length, 0);
});

test("postmarket bars beginning at the bell cannot replace the missing regular closing minute", async () => {
  for (const [at, clock, count] of [
    ["2026-12-22T21:00:00Z", "Dec 22 04:00PM EST", 390],
    ["2026-12-24T18:00:00Z", "Dec 24 01:00PM EST", 210],
  ]) {
    const observed = new Date(Date.parse(at) + 120_000);
    const quote = sessionQuote(clock, observed);
    const post = displayCandle(at, quote.price, observed);
    assert.equal(post.session, "post");
    const minutes = regularMinutes.slice(0, count);
    assert.equal(post.time, minutes.at(-1).time);
    const input = { ...quote, minuteSource: usMinuteSources.sina, minuteStatus: "ready", minuteCandles: minutes };
    assert.equal(inspectMinuteSignals(input, "US").closed, true);
    // Even when an upstream adapter adds turnover, a start-labelled display
    // candle must never qualify as the identically labelled minute end.
    for (const replacement of [post, { ...post, amount: post.volume * post.close }]) {
      const missing = inspectMinuteSignals({ ...input, minuteCandles: [...minutes.slice(0, -1), replacement] }, "US");
      assert.equal(missing.closed, false);
      assert.equal(missing.count, count - 1);
      assert.equal(buildSignalObservation(key, "1m", missing), undefined);
    }
    // The shared feed also serves portfolio, minute coverage and close review.
    const payload = { ...input, minuteCandles: [...minutes.slice(0, -1), { ...post, amount: 700 }] };
    const feed = createRealtimeFeed(async () => Response.json(payload));
    const shared = await feed.request(holding, new AbortController().signal);
    assert.equal(shared.price, quote.price);
    assert.equal(shared.minuteCandles.length, count - 1);
    assert.deepEqual(shared.minuteCandles.at(-1), minutes.at(-2));
  }
});

test("a complete five-minute display bar cannot fill a same-price regular minute at either closing bell", () => {
  for (const [at, clock, count] of [
    ["2026-12-22T21:00:00Z", "Dec 22 04:00PM EST", 390],
    ["2026-12-24T18:00:00Z", "Dec 24 01:00PM EST", 210],
  ]) {
    const observed = new Date(Date.parse(at) + 300_000);
    const quote = sessionQuote(clock, observed);
    const display = { ...displayCandle(at, quote.price, observed), minutes: 5, amount: 70 * quote.price };
    assert.ok(validSessionBar(display, observed, code));
    assert.equal(display.time, regularMinutes[count - 1].time);
    const series = inspectMinuteSignals({ ...quote, minuteSource: usMinuteSources.sina, minuteStatus: "ready",
      minuteCandles: [...regularMinutes.slice(0, count - 1), display] }, "US");
    assert.equal(series.count, count - 1);
    assert.equal(series.closed, false);
    assert.equal(buildSignalObservation(key, "1m", series), undefined);
  }
});

test("extreme extended prices leave regular marks, close earnings and signal bars unchanged", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.valueOf() });
  const base = sessionQuote("Dec 22 04:00PM EST");
  const input = { ...base, minuteSource: usMinuteSources.sina, minuteStatus: "ready", minuteCandles: regularMinutes };
  const control = evaluateHolding(holding, input, daily, now);
  assert.equal(control.snapshot.price, 10);
  assert.equal(control.snapshot.profit, 5);
  assert.ok(control.snapshot.quality.minuteSignal);
  assert.ok(control.snapshot.quality.dailySignal);
  for (const [stamp, price] of [["Dec 21 09:10PM EST", 100], ["Dec 22 08:00AM EST", 0.5], ["Dec 22 05:00PM EST", 50]]) {
    const live = { ...input, ...sessionQuote("Dec 22 04:00PM EST", now, stamp, price), minuteCandles: regularMinutes };
    assert.equal(live.usExtended.price, price);
    const { snapshot, observations } = evaluateHolding(holding, live, daily, now);
    assert.deepEqual(observations, control.observations);
    assert.deepEqual(snapshot.risk, control.snapshot.risk);
    assert.deepEqual(snapshot.earnings, control.snapshot.earnings);
    assert.equal(snapshot.price, 10);
    const [day] = recordPortfolioEarnings(empty, holdings, { [key]: snapshot.earnings }, now).days;
    assert.equal(day.closeVerified, true);
    assert.equal(day.profit, 5);
    assert.equal(day.openingValue, 45);
  }
});

test("mislabelled out-of-session quotes retain raw evidence without pricing the account", () => {
  for (const [stamp, observed] of [
    ["Dec 21 09:00PM EST", now], ["Dec 22 08:00AM EST", now], ["Dec 22 05:00PM EST", now],
    ["Dec 24 01:01PM EST", new Date("2026-12-24T18:05:00Z")],
  ]) {
    const quote = sessionQuote(stamp, observed);
    const { snapshot, observations } = evaluateHolding(holding, quote, null, observed);
    assert.equal(snapshot.rawPrice, 10);
    assert.equal(snapshot.price, null, stamp);
    assert.equal(snapshot.quality.valuation, "unavailable");
    assert.equal(snapshot.profit, null);
    assert.equal(snapshot.estimatedProfit, null);
    assert.deepEqual(observations, []);
    const rows = reviewPortfolioPrices({ [key]: { ...quote, status: "ready", dailyFetch: "error" } }, holdings, observed);
    assert.equal(calculatePortfolioTotals([], holdings, rows).byCurrency.USD.priced, 0);
    assert.equal(recordPortfolioEarnings(empty, holdings, rows, observed).days.length, 0);
  }
});
