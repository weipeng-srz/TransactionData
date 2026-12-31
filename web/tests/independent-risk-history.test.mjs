import test from "node:test";
import assert from "node:assert/strict";
import { axtcArchive } from "../app/features/portfolio/axtcArchive.ts";
import { buildPortfolioRisk } from "../app/features/portfolio/portfolioRisk.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { monitorRiskEvidence, readMonitorRisk } from "../app/lib/monitorRisk.ts";
import { sessionHoldingProfit } from "../app/lib/quoteEvidence.ts";

const key = "US:AXTC", date = "2026-12-30";
const now = new Date("2026-12-31T06:45:00Z"), fetchedAt = "2026-12-31T06:44:59.000Z";
const stock = { code: "AXTC", market: "US", currency: "USD", shares: 100, cost: 5, updatedAt: "2026-12-20T15:00:00Z" };
const holdings = { [key]: stock };
function fixture() {
  const bars = new Map(axtcArchive.map(([day, open, high, low, close, volume, digits]) => [day, {
    date: day, open, high, low, close, volume, factor: 1,
    rawPriceDigits: { open: digits, high: digits, low: digits, close: digits },
  }]));
  const code = stock.code;
  const dailyHistory = { code, market: "US", priceBasis: "不复权", covered: true, dataAt: date, bars,
    unverifiedDates: ["2026-07-13", "2026-07-30", "2026-07-31"],
    observedAt: "2026-12-31 01:44:59", updatedAt: fetchedAt,
    supplementaryClose: { code, date, open: 2.07, high: 2.13, low: 1.95, price: 2.03, volume: 5794,
      updatedAt: date + " 16:00:01", observedAt: "2026-12-31 01:44:59", fetchedAt, provider: "腾讯不复权日K与收盘报价" } };
  return { code, price: 2.03, previousClose: 2.097, open: 2.0701, high: 2.13, low: 1.95, volume: 5794,
    date, time: "15:59:00", fetchedAt, dailyHistory, status: "ready", quoteKind: "delayed",
    source: "新浪美股常规时段延时报价（美东时间）", dailyFetch: "ready", realtimeFetch: "ready" };
}
function risk(raw, days = 120, at = now) {
  const view = reviewPortfolioPrices({ [key]: raw }, holdings, at);
  return buildPortfolioRisk(holdings, view, { [key]: raw }, days, at)[0];
}

test("independent AXTC returns match all three offline calculations and leave account bars untouched", async () => {
  const raw = fixture(), before = structuredClone(raw);
  const view = reviewPortfolioPrices({ [key]: raw }, holdings, now)[key];
  assert.equal(sessionHoldingProfit(stock, view), null);
  assert.equal(view.verifiedCloseDate, undefined);
  const payload = JSON.stringify({ ...view, risk: monitorRiskEvidence(view), evidence: {}, quality: { valuation: "verified" } });
  const db = { prepare: () => ({ bind() {} }), batch: async () => [
    { results: [{ value: JSON.stringify([stock]), revision: 1 }] },
    { results: [{ key, captured_at: now.toISOString(), payload }] },
  ] };
  const result = await readMonitorRisk(db, "test", now, new AbortController().signal);
  for (const [days, expected] of [[20, 0.13618391746092792], [60, 0.1773187332192879], [120, 0.18865110225833565]]) {
    const group = risk(raw, days);
    assert.equal(group.rows.length, 1, JSON.stringify(group.excluded));
    assert.equal(group.rows[0].proof.kind, "independent-history");
    assert.equal(group.rows[0].proof.count, days + 1);
    assert.ok(Math.abs(group.dailyVolatility - expected) < 1e-12);
    const saved = [result.shortWindow, ...result.windows].find(x => x.days === days).groups[0];
    assert.deepEqual(saved.rows[0].proof, group.rows[0].proof);
    assert.equal(saved.dailyVolatility, group.dailyVolatility);
  }
  assert.deepEqual(raw, before);
  assert.equal(raw.dailyHistory.bars.get("2026-07-30").volume, 2122);
  assert.equal(raw.dailyHistory.bars.get("2026-10-21").close, 11.74);
});

test("independent prices cannot clear new contradictions, earlier observations or unknown events", () => {
  for (const mutate of [
    q => { q.dailyHistory.bars.get("2026-07-30").volume = 2329; },
    q => { q.dailyHistory.bars.get("2026-10-21").close = 11.22; },
    q => { q.dailyHistory.bars.get("2026-07-29").rawPriceDigits.high = 2; },
    q => { q.dailyHistory.bars.get("2026-07-13").factor = 1.01; },
    q => { q.dailyHistory.bars.delete("2026-09-18"); },
    q => { q.dailyHistory.officialCloses = [{ code: "AXTC", date: "2026-10-21", price: 11.74 }]; },
    q => { q.dailyHistory.unverifiedDates.push("2026-07-14"); },
    q => { q.dailyHistory.actions = [{ date: "2026-07-31", ratio: 1, cash: 0.1 }]; },
    q => { q.dailyHistory.adjustmentUnavailable = true; },
    q => { q.dailyHistory.observedAt = "2026-12-31 01:38:17"; },
    q => { q.dailyHistory.updatedAt = "2026-12-31T06:45:01Z"; },
    q => { q.dailyHistoryRetained = true; },
    q => { q.dailyHistory.code = "OTHER"; },
    q => { q.fetchedAt = "2026-12-31T06:38:17Z"; },
  ]) {
    const raw = fixture();
    mutate(raw);
    assert.equal(risk(raw).rows.length, 0, String(mutate));
  }
  const early = fixture();
  early.fetchedAt = early.dailyHistory.updatedAt = early.dailyHistory.supplementaryClose.fetchedAt = "2026-12-31T06:38:17.000Z";
  early.dailyHistory.observedAt = early.dailyHistory.supplementaryClose.observedAt = "2026-12-31 01:38:17";
  assert.equal(risk(early, 120, new Date(early.fetchedAt)).rows.length, 0);
});
