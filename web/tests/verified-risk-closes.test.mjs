import assert from "node:assert/strict";
import test from "node:test";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { buildPortfolioRisk } from "../app/features/portfolio/portfolioRisk.ts";
import { verifiedRiskCloses } from "../app/features/portfolio/verifiedRiskCloses.ts";
import { monitorRiskEvidence, readMonitorRisk } from "../app/lib/monitorRisk.ts";
import { archivedUSGapEvidence } from "../app/lib/usGapArchive.ts";
import { confirmsUSGap } from "../app/lib/usDailySupplement.ts";
import { adjustUSDailyRows } from "../app/lib/usCorporateActions.ts";
import { buildSessionProfits, sessionHoldingProfit } from "../app/lib/quoteEvidence.ts";
import { portfolioReturnViews, reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { evaluateHolding } from "../app/lib/monitorMarket.ts";
import { recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";

const now = new Date("2026-12-31T06:05:00Z"), fetchedAt = "2026-12-31T06:04:59Z";
const day = "2026-12-30", prior = "2026-12-29";
const dates = [...previousEquitySessions("US", day, 60).reverse(), day];
const stock = code => ({ market: "US", currency: "USD", code, shares: 1, cost: 3, updatedAt: "2026-12-18T17:00:00Z" });
const issue = "原始前收与报价基准不一致";
const bar = (date, open, high, low, close, volume) => ({ date, open, high, low, close, volume,
  factor: 1, rawPriceDigits: { open: 2, high: 2, low: 2, close: 2 } });

// Actual adjacent published observations; artificial earlier prices and positions.
function quote(code) {
  const [a, b, previousClose] = {
    SKHU: [bar(prior, 7.18, 7.28, 6.64, 6.75, 1317459), bar(day, 6.91, 6.98, 6.50, 6.58, 823874), 6.745],
    AXTC: [bar(prior, 2.08, 2.28, 2.08, 2.10, 3957), bar(day, 2.07, 2.13, 1.95, 2.03, 5794), 2.097],
    LNOK: [bar(prior, 5.22, 5.26, 5.16, 5.20, 37954), bar(day, 5.28, 5.31, 5.18, 5.25, 13687), 5.20],
  }[code];
  const bars = new Map(dates.map(d => [d, bar(d, 5, 5, 5, 5, 500)]));
  bars.set(prior, a); bars.set(day, b);
  const late = code === "LNOK", times = { LNOK: "14:55:00", SKHU: "16:00:00", AXTC: "15:59:00" };
  const primary = { code, date: day, time: "14:55:00", fetchedAt: day + "T20:03:26Z", price: 5.1813 };
  const detail = "常规价冲突";
  return { code, date: day, time: times[code], price: late ? null : b.close, previousClose, fetchedAt,
    source: "常规延时", quoteKind: "delayed", dailyFetch: "ready", realtimeFetch: "ready",
    open: late ? 5.275 : b.open, high: b.high, low: late ? 5.1813 : b.low, volume: b.volume,
    crossCheck: late ? { status: "conflict", primary, secondary: { ...primary, time: "14:55:58", price: 5.18 }, detail } : undefined,
    priceReview: { price: late ? 5.2513 : b.close, splitPending: false, valuationBlocked: late, issue: late ? detail : issue },
    dailyHistory: { bars, priceBasis: "不复权", code, market: "US", dataAt: day, source: "日线", covered: true,
      observedAt: "2026-12-31 01:04:58", updatedAt: fetchedAt,
      supplementaryClose: { ...b, code, price: b.close, volume: late ? 13720 : b.volume, updatedAt: day + " 16:00:01",
        observedAt: "2026-12-31 01:04:59", fetchedAt, provider: "腾讯不复权日K与收盘报价" } } };
}

function group(q) {
  const key = "US:" + q.code;
  return buildPortfolioRisk({ [key]: stock(q.code) }, { [key]: q }, { [key]: q }, 60, now)[0];
}

function accountCase(code, edit = () => {}) {
  const key = "US:" + code;
  const holding = { ...stock(code), shares: 100 };
  const { dailyHistory: history, ...input } = quote(code);
  delete input.priceReview;
  input.minuteStatus = "empty";
  input.minuteCandles = [];
  edit(input, history, holding);
  const daily = { history, candles: [...history.bars.values()], guides: [] };
  const book = { [key]: holding };
  const feeds = { [key]: { ...input, status: "ready", dailyHistory: history, candles: daily.candles } };
  const reviewed = reviewPortfolioPrices(feeds, book, now);
  const { earnings } = portfolioReturnViews(reviewed, feeds);
  const session = buildSessionProfits(book, earnings, { US: day, CN: "" }).US;
  const { observations, snapshot } = evaluateHolding(holding, input, daily, now);
  const at = new Date(day + "T21:30:00Z");
  const first = recordPortfolioEarnings({ version: 1, days: [] }, book,
    { [key]: { ...feeds[key], fetchedAt: at.toISOString(), priceReview: { issue } } }, at, 1);
  const calendar = recordPortfolioEarnings(first, book, earnings, now, 1);
  return { session, observations, snapshot, view: reviewed[key], raw: feeds[key], calendar: calendar.days[0] };
}

test("only a verified current close plus an exact independently confirmed previous price can settle these returns", () => {
  for (const [code, expected] of [["SKHU", "-16.50"], ["AXTC", "-6.70"]]) {
    const { session, observations, snapshot, view, raw, calendar } = accountCase(code);
    assert.equal(session.profit.toFixed(2), expected);
    assert.equal(session.priced, 1);
    assert.equal(session.profit, snapshot.profit);
    assert.equal(session.profit, calendar.profit);
    assert.equal(calendar.closeVerified, true);
    assert.match(calendar.quoteSources[0].name, /独立前收/);
    assert.equal(snapshot.evidence.dayProfit.date, prior);
    assert.equal(snapshot.evidence.dayProfit.price, raw.previousClose);
    assert.equal(snapshot.earnings.verifiedCloseDate, day);
    assert.equal(snapshot.time, raw.time);
    assert.equal(snapshot.earnings.time, raw.time);
    assert.equal(view.priceReview.issue, issue);
    assert.equal(view.verifiedCloseDate, undefined);
    assert.equal(view.dailyHistory, raw.dailyHistory);
    assert.notEqual(view.dailyHistory.bars.get(prior).close, raw.previousClose);
    assert.deepEqual(observations, []);
    for (const edit of [
      q => { q.previousClose += 0.0001; },
      q => { q.time = "15:58:00"; },
      q => { q.crossCheck = { status: "conflict", detail: "当前冲突" }; },
      q => { q.crossCheck = { status: "matched", settlement: { ohlc: "conflict" } }; },
      q => { q.fetchedAt = "2026-12-31T05:47:59Z"; },
      (_, h) => { h.updatedAt = "2026-12-31T06:05:01Z"; },
      (_, h) => { h.bars.get(prior).volume++; },
      (_, h) => { h.bars.get(day).factor = 2; },
      (_, h) => { h.unverifiedDates = [day]; },
      (_, h) => { h.actions = [{ date: day, ratio: 1, cash: 0.05, source: "fixture" }]; },
      (_, h) => { h.actions = [{ date: prior, ratio: 2, cash: 0, source: "fixture" }]; },
      (_, h, position) => { position.updatedAt = day + "T18:00:00Z"; },
      (_, h, position) => { position.trades = [{ date: "2026-12-31", side: "buy", shares: 1, before: 99, price: 1, priorCost: 3 }]; },
    ]) {
      const changed = accountCase(code, edit);
      assert.equal(changed.view.returnQuote, undefined, code + " " + edit);
      assert.equal(changed.snapshot.evidence.dayProfit, undefined, code + " " + edit);
      assert.equal(changed.session.priced, 0, code + " " + edit);
    }
  }
});

test("the independently checked previous close applies to overnight shares, not to shares acquired today", () => {
  const result = accountCase("SKHU", (_, h, position) => {
    position.trades = [{ date: day, side: "buy", shares: 40, price: 6.40, before: 60, priorCost: 3 }];
    position.updatedAt = day + "T19:00:00Z";
  });
  assert.equal(result.session.profit.toFixed(2), "-2.70");
  assert.equal(result.snapshot.profit, result.session.profit);
  assert.equal(result.calendar.profit, result.session.profit);
  assert.equal(result.calendar.attribution.bought, 40);
  assert.equal(result.calendar.openingValue.toFixed(2), "660.70");
});

test("risk-only precision uses a specific bar, keeps the source intact and cannot release account profit", () => {
  for (const code of ["SKHU", "AXTC", "LNOK"]) {
    const q = quote(code), before = structuredClone(q);
    const g = group(q);
    assert.equal(g.scope, "full", JSON.stringify(g.excluded));
    const exact = code === "LNOK" ? 5.2513 : q.previousClose;
    assert.equal(g.rows[0].proof.price, exact);
    const returns = [...q.dailyHistory.bars.values()].map(b => b.date === g.rows[0].proof.date ? exact : b.close);
    const delta = returns.slice(1).map((v, i) => v / returns[i] - 1);
    const mean = delta.reduce((sum, x) => sum + x, 0) / 60;
    assert.ok(Math.abs(g.dailyVolatility - Math.sqrt(delta.reduce((sum, x) => sum + (x - mean) ** 2, 0) / 59)) < 1e-12);
    assert.deepEqual(q, before);
    assert.equal(sessionHoldingProfit(stock(code), q), null);
    assert.equal(verifiedRiskCloses(stock(code), q, new Date("2026-12-31T05:47:59Z")), undefined);
    for (const change of [
      v => { v.previousClose += 0.001; }, v => { v.priceReview.splitPending = true; },
      v => { v.dailyHistory.dataAt = prior; }, v => { v.dailyHistoryRetained = true; },
      v => { v.dailyHistory.adjustmentUnavailable = true; }, v => { v.quoteRefreshFailed = true; },
      v => { v.dailyHistory.bars.get(g.rows[0].proof.date).volume--; },
      v => { v.dailyHistory.bars.get(g.rows[0].proof.date).high += 0.01; },
      v => { v.dailyHistory.bars.get(g.rows[0].proof.date).rawPriceDigits.close = 3; },
      v => { v.dailyHistory.officialCloses = [{ code, date: g.rows[0].proof.date, price: 7 }]; },
      v => { v.dailyHistory.code = "WRONG"; }, v => { v.dailyHistory.market = "CN"; },
      v => { v.dailyHistory.unverifiedDates = [prior]; }, v => { v.fetchedAt = "2026-12-31T06:06:00Z"; },
    ]) {
      const edited = structuredClone(q);
      change(edited);
      assert.equal(group(edited).dailyVolatility, null, code + " " + change);
    }
  }
});

test("a separate closing mark never displaces post-close conflict, stale proof or failed cross-check", () => {
  for (const change of [
    v => { v.crossCheck.primary.fetchedAt = day + "T21:00:00Z"; },
    v => { v.crossCheck.secondary.time = "16:00:00"; },
    v => { v.crossCheck.secondary.code = "NO"; },
    v => { v.priceReview.issue += " 股数有误"; },
    v => { v.priceReview.price = 5.25; },
    v => { v.dailyHistory.supplementaryClose.volume++; },
    v => { v.dailyHistory.supplementaryClose.fetchedAt = day + "T21:16:00Z"; },
    v => { v.dailyHistory.supplementaryClose = undefined; },
  ]) {
    const v = quote("LNOK");
    change(v);
    assert.equal(group(v).priced, 0, String(change));
  }
});

test("monitor and page use the same independent mark but retain the raw quote timestamp", async () => {
  const q = quote("LNOK"), code = "LNOK";
  const payload = { ...q, risk: monitorRiskEvidence(q), evidence: { crossCheck: q.crossCheck }, quality: { valuation: "unavailable" } };
  const db = { prepare: () => ({ bind() {} }), batch: async () => [
    { results: [{ revision: 1, value: JSON.stringify([stock(code)]) }] },
    { results: [{ key: "US:LNOK", captured_at: fetchedAt, payload: JSON.stringify(payload) }] },
  ] };
  const { windows, shortWindow } = await readMonitorRisk(db, "test", now, new AbortController().signal);
  const row = windows[0].groups[0].rows[0];
  assert.deepEqual(row.proof, group(q).rows[0].proof);
  assert.equal(row.quoteAt, day + " 14:55:00");
  assert.equal(row.proof.marketTime, "16:00:00");
  assert.equal(shortWindow.groups[0].included, 1);
  assert.equal(windows[1].groups[0].dailyVolatility, null);
});

test("archived November checks reject missing actions, mismatched volume, other market, changed adjustment and July", () => {
  for (const [code, factor] of [["SKHU", 7.88 / (7.88 - 0.114311)], ["AXTC", 1]]) {
    const id = "107." + code;
    const ev = archivedUSGapEvidence(id, now);
    assert.equal(archivedUSGapEvidence("105." + code, now), undefined);
    assert.equal(archivedUSGapEvidence(id, new Date(Date.parse(ev.archivedAt) - 1)), undefined);
    const bars = [...ev.raw.values()];
    assert.deepEqual(bars.map(b => b.date), ["2026-11-20", "2026-11-23"]);
    assert.ok(confirmsUSGap(ev, ...bars, factor));
    assert.equal(confirmsUSGap(ev, ...bars, factor + 0.01), false);
    assert.equal(adjustUSDailyRows(bars, code, null, ev).get(bars[1].date).uncertain, true);
    const changed = structuredClone(ev.raw);
    changed.get(bars[0].date).volume++;
    assert.equal(archivedUSGapEvidence(id, now, changed), undefined);
    ev.adjusted.get(bars[1].date).low += 0.01;
    assert.equal(confirmsUSGap(ev, ...bars, factor), false);
  }
});

test("a newly opened tab and a monitor that saw the earlier conflict agree without clearing pending earnings", () => {
  const fresh = { ...quote("LNOK"), price: 5.2513, priceReview: undefined, crossCheck: undefined,
    profitPending: "收盘报价与日 K 待核验" };
  assert.deepEqual(group(fresh), group(quote("LNOK")));
  assert.equal(fresh.profitPending, "收盘报价与日 K 待核验");
  const { US } = buildSessionProfits({ "US:LNOK": stock("LNOK") }, { "US:LNOK": fresh }, { US: day, CN: "" });
  assert.equal(US.profit, null);
  assert.equal(US.priced, 0);
  assert.equal(US.provisional[0].reason, fresh.profitPending);
  assert.equal(group({ ...fresh, time: "16:30:00" }).scope, "none");
  assert.equal(group({ ...fresh, profitPending: "报价交易日或收盘证据待核验" }).scope, "none");
});
