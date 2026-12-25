import test from "node:test";
import assert from "node:assert/strict";
import { selectCloseProof } from "../app/lib/closeContinuity.ts";
import { updatePortfolioFeeds } from "../app/features/portfolio/portfolioClose.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { summarizePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { currentMinuteSignals } from "../app/features/portfolio/quoteSnapshot.ts";
import { buildSessionProfits } from "../app/lib/quoteEvidence.ts";
import { recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";

const code = "002156";
const date = "2026-12-25";
const at = new Date(date + "T07:04:00.000Z");
const later = new Date(date + "T08:03:00.000Z");
const bar = { open: 20, high: 22, low: 19, close: 21, date, volume: 30000 };
const history = { dataAt: date, covered: true, bars: new Map([[date, bar]]), observedAt: date + " 15:02:00",
  updatedAt: date + "T07:02:00Z", source: "fixture", priceBasis: "不复权" };
const snapshot = {
  ...bar, price: 21, code, time: "15:01:00", source: "quote", status: "ready", previousClose: 20, change: 1, changePct: 5,
  fetchedAt: date + "T07:01:20Z", dailyHistory: history, candles: [bar], minuteFetchedAt: date + "T07:01:21Z",
  realtimeFetch: "ready", dailyFetch: "ready", minuteStatus: "ready", minuteCandles: [{ time: "15:00", close: 21, volume: 10 }],
  minuteFetch: { status: "ready" }, minuteSignals: { date, count: 240, lastTime: "15:00", closed: true }, dailySignals: { closed: true },
};
const holding = { code, name: "fixture", market: "CN", shares: 200, cost: 20, updatedAt: "2026-12-01T03:00:00Z" };
const holdings = { [code]: holding };
const start = () => updatePortfolioFeeds({}, () => ({ [code]: snapshot }), at);
const patch = (raw, change) => updatePortfolioFeeds(raw, rows => ({ [code]: { ...rows[code], ...change } }), later);
const summary = raw => summarizePortfolioFeeds([holding], raw, later);
const view = raw => reviewPortfolioPrices(raw, holdings, later);
const session = rows => buildSessionProfits(holdings, rows, { CN: date, US: "" }).CN;

test("an already attested pair survives failed polls, in-flight retries and a later CN quote without its own tail", () => {
  let raw = start();
  assert.equal(raw[code].closeProof.at, at.toISOString());
  for (const change of [
    { quoteRefreshFailed: true, realtimeFetch: "error" },
    { realtimeFetch: "loading", dailyFetch: "loading", status: "loading" },
    { dailyFetch: "error", realtimeFetch: "error" },
    { dailyFetch: "delayed", dailyHistoryRetained: true },
    { dailyFetch: "ready", dailyHistoryRetained: false, realtimeFetch: "ready", quoteRefreshFailed: false,
      time: "16:00:00", fetchedAt: date + "T08:00:15Z", minuteStatus: "error", minuteCandles: [], price: 21.1 },
  ]) {
    raw = patch(raw, change);
    const row = view(raw)[code];
    assert.equal(row.retainedClose.at, at.toISOString());
    assert.equal(row.verifiedCloseDate, date);
    assert.equal(row.price, 21);
    assert.equal(row.fetchedAt, snapshot.fetchedAt);
    assert.equal(row.dailySignals, undefined);
    assert.equal(currentMinuteSignals(row), undefined);
    assert.equal(session(view(raw)).profit, 200);
    const saved = recordPortfolioEarnings({ version: 1, days: [] }, holdings, view(raw), later);
    assert.equal(saved.days[0].retainedCloses, 1);
    assert.equal(saved.days[0].profit, 200);
    const info = summary(raw);
    assert.deepEqual([info.verified, info.retained], [1, 1]);
    if (change.dailyFetch === "error") assert.deepEqual([info.daily, info.direct, info.dailyFailed], [0, 0, 1]);
    assert.match(info.items[0].feeds.daily.finality, /沿用 .* 15:04:00/);
  }
  assert.equal(raw[code].price, 21.1);
  assert.deepEqual(raw[code].minuteCandles, []);
  const fresh = patch(raw, { ...snapshot, time: "16:01:00", fetchedAt: date + "T08:01:01Z" });
  assert.equal(view(fresh)[code].retainedClose, undefined);
  assert.equal(summary(fresh).retained, 0);
  assert.equal(session(view(fresh)).profit, 200);
});

test("a credible same-day OHLC or regular quote correction revokes the proof until a new pair agrees", () => {
  const correction = { ...history, bars: new Map([[date, { ...bar, close: 20.5 }]]), observedAt: date + " 16:00:00" };
  const changedDaily = patch(start(), { dailyHistory: correction });
  const changedQuote = patch(start(), { price: 20.5, time: "16:01:00", fetchedAt: date + "T08:01:01Z",
    minuteCandles: [{ time: "15:00", close: 20.5, volume: 400 }] });
  for (const raw of [changedDaily, changedQuote]) {
    assert.equal(raw[code].closeProof, undefined);
    assert.equal(summary(raw).verified, 0);
    assert.equal(session(view(raw)).priced, 0);
    assert.match(view(raw)[code].priceReview.issue, /收盘价冲突.*报价.*原始日 K/);
    const complete = recordPortfolioEarnings({ version: 1, days: [] }, holdings, view(start()), at);
    const disputed = recordPortfolioEarnings(complete, holdings, view(raw), later);
    assert.equal(disputed.days[0].priceIssue, true);
    assert.equal(disputed.days[0].profit, null);
    assert.equal(patch(raw, { quoteRefreshFailed: true })[code].closeProof, undefined);
  }
  assert.equal(session(view(patch(changedQuote, { dailyHistory: correction }))).profit, 100);
});

test("fresh proof is not inferred from a retained history, a failed first response or another session or stock", () => {
  for (const change of [{ dailyHistoryRetained: true }, { dailyFetch: "error" }, { quoteRefreshFailed: true },
    { minuteCandles: [] }, { code: "000001" }, { fetchedAt: "2026-12-25T08:00:00Z" }]) {
    const rows = updatePortfolioFeeds({}, () => ({ [code]: { ...snapshot, ...change } }), at);
    assert.equal(rows[code].closeProof, undefined);
  }
  const failed = patch(start(), { quoteRefreshFailed: true, realtimeFetch: "error" });
  const next = new Date("2026-12-28T01:30:00Z");
  assert.equal(reviewPortfolioPrices(failed, holdings, next)[code].verifiedCloseDate, undefined);
  assert.equal(selectCloseProof(failed[code].closeProof, code, "CN", history, snapshot, false, next), undefined);
  assert.equal(selectCloseProof(failed[code].closeProof, "000001", "CN", history, null, false, later), undefined);
  assert.equal(selectCloseProof(failed[code].closeProof, code, "US", history, null, false, later), undefined);
});

test("a verified valuation-only conflict stays isolated for returns after a network outage", () => {
  const code = "SOXL", date = "2026-12-24", key = "US:" + code;
  const us = { ...bar, date, open: 39.45, high: 40.60, low: 37.94, close: 38.84 };
  const dailyHistory = { ...history, code, dataAt: date, bars: new Map([[date, us]]), observedAt: date + " 13:20:00",
    publicClose: { ...us, code, price: 38.77, provider: "Yahoo Finance", time: "13:00:00", observedAt: date + " 13:20:00" } };
  const quote = { ...snapshot, ...us, code, price: 38.77, time: "13:00:00", quoteKind: "delayed",
    minuteStatus: "empty", previousClose: 40, fetchedAt: date + "T18:20:00Z", dailyHistory };
  const first = updatePortfolioFeeds({}, () => ({ [key]: quote }), at);
  const failed = updatePortfolioFeeds(first, rows => ({ [key]: { ...rows[key], quoteRefreshFailed: true, realtimeFetch: "error" } }), later);
  const result = reviewPortfolioPrices(failed, {}, later)[key];
  assert.equal(result.price, 38.77);
  assert.match(result.priceReview.issue, /仅按常规报价估值/);
  assert.equal(result.verifiedCloseDate, undefined);
  assert.equal(result.retainedClose.at, at.toISOString());
});
