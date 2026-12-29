import assert from "node:assert/strict";
import test from "node:test";
import { updatePortfolioFeeds } from "../app/features/portfolio/portfolioClose.ts";
import { describePortfolioFeeds, portfolioFeedAvailability } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { applyPortfolioSnapshot, currentMinuteSignals } from "../app/features/portfolio/quoteSnapshot.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { checkCandidate } from "../app/lib/candidateQuote.ts";
import { reviewDailyClose, reviewedDailyBars } from "../app/lib/dailyCloseReview.ts";
import { verifyHoldingDailyClose } from "../app/lib/holdingDailyLevels.ts";
import { evaluateHolding } from "../app/lib/monitorMarket.ts";
import { recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";
import { buildSessionProfits, preferIncomingQuote, sessionHoldingProfit, wasQuoteObserved } from "../app/lib/quoteEvidence.ts";
import { createRealtimeFeed } from "../app/lib/realtimeFeed.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";

const date = "2026-12-22";
const bar = { date, open: 10, high: 11, low: 10, close: 11, volume: 5000, amount: 53000 };
const conflict = "多源报价冲突 · 最新价 11 与 10.5 不一致";

function checked(quote, status) {
  const primary = { ...quote, provider: "新浪" };
  const secondary = { ...primary, provider: "腾讯", price: status === "conflict" ? 10.5 : quote.price };
  return { ...quote, crossCheck: { primary, secondary, status, detail: status === "conflict" ? conflict : status } };
}

for (const market of ["CN", "US"]) {
  const us = market === "US";
  const code = us ? "AAPL" : "600000";
  const key = us ? "US:" + code : code;
  const stock = { code, market, name: code, shares: 100, cost: 10, currency: us ? "USD" : "CNY", updatedAt: "2026-12-01T03:00:00Z" };
  const holdings = { [key]: stock };
  const quote = { ...bar, code, date, source: "新浪", marketStatus: "交易中", quoteKind: us ? "delayed" : undefined,
    time: "09:34:10", fetchedAt: date + (us ? "T14:34:12.000Z" : "T01:34:12.000Z"), previousClose: 10, price: 11, change: 1, changePct: 10,
    bids: [{ level: 1, price: 10.99, volume: 100 }], asks: [{ level: 1, price: 11, volume: 200 }],
    minuteStatus: "ready", minuteSource: us ? usMinuteSources.sina : "新浪",
    minuteCandles: ["09:31", "09:32", "09:33", "09:34"].map(time => ({ ...bar, time, volume: 100, amount: 1100 })) };
  const disputed = checked(quote, "conflict");
  const matched = checked(quote, "matched");
  const now = new Date(quote.fetchedAt);

  test(market + " shared feed retains a disputed print through same-clock single-source retries", async () => {
    let payload = quote;
    let view;
    const feed = createRealtimeFeed(async () => Response.json(payload));
    const request = () => feed.request(stock, new AbortController().signal);
    feed.subscribe(stock, current => { view = current; });
    await request();
    assert.equal(view.quoteStale, false);
    payload = disputed;
    assert.equal((await request()).crossCheck.status, "conflict");
    assert.equal(view.quoteStale, true);
    assert.equal(view.issue, conflict);
    assert.equal(view.quote.crossCheck.secondary.price, 10.5);
    assert.equal(view.minutes.minuteCandles.length, 4);
    for (payload of [quote, checked(quote, "unavailable"), checked(quote, "incomparable")]) {
      await assert.rejects(request(), /报价冲突/);
      assert.equal(feed.read(stock).quote.crossCheck.status, "conflict");
    }
    assert.equal(preferIncomingQuote(disputed, { ...quote, time: "09:34:11" }), true);
    payload = matched;
    await request();
    assert.equal(view.quoteStale, false);
    assert.equal(view.issue, "");
  });

  test(market + " conflict blocks valuation, profit, order book and signals while preserving original evidence", () => {
    const first = applyPortfolioSnapshot({ date: "", price: null }, quote, market);
    assert.ok(currentMinuteSignals(first)?.evaluatedBars.length);
    if (!us) assert.ok(first.book);
    const raw = applyPortfolioSnapshot(first, disputed, market);
    assert.equal(raw.book, undefined);
    assert.equal(raw.price, 11);
    assert.equal(wasQuoteObserved(raw, market), false);
    assert.equal(sessionHoldingProfit(stock, raw), null);
    assert.equal(currentMinuteSignals(raw), undefined);
    assert.deepEqual(inspectMinuteSignals(disputed, market).evaluatedBars, []);
    const row = reviewPortfolioPrices({ [key]: { ...raw, score: 90, dailySignals: { closed: true } } }, holdings, now)[key];
    assert.equal(row.price, null);
    assert.equal(row.changePct, null);
    assert.equal(row.score, null);
    assert.equal(row.dailySignals, undefined);
    assert.equal(row.priceReview.valuationBlocked, true);
    assert.equal(row.crossCheck.detail, conflict);
    const feeds = describePortfolioFeeds(row, market, now);
    assert.equal(feeds.quote.label, "多源报价冲突");
    assert.equal(feeds.minute.state, "pending");
    const availability = portfolioFeedAvailability(raw, feeds);
    assert.equal(availability.direct, false);
    assert.equal(availability.retryRealtime, true);
    if (!us) {
      const candidate = { market, symbol: code, audit: { lastBarDate: date }, plan: {},
        limitStatus: { state: "not-listed", date }, quoteEvidence: { tradeDate: date, capturedAt: quote.fetchedAt } };
      assert.equal(checkCandidate(candidate, quote, now).ready, true);
      assert.deepEqual(checkCandidate(candidate, disputed, now), { ready: false, reason: conflict });
    }
    const prior = { ...bar, date: "2026-12-21", close: 10 };
    const daily = { candles: [prior], guides: [], history: { code, priceBasis: "不复权", covered: true, dataAt: prior.date,
      bars: new Map([[prior.date, prior]]), observedAt: date + " 09:34:11", source: "日 K" } };
    assert.equal(evaluateHolding(stock, quote, daily, now).snapshot.quality.minuteSignal, true);
    const { observations, snapshot } = evaluateHolding(stock, disputed, daily, now);
    assert.deepEqual(observations, []);
    assert.equal(snapshot.quality.valuation, "unavailable");
    assert.equal(snapshot.quality.dayProfit, "unavailable");
    assert.equal(snapshot.rawPrice, 11);
    assert.equal(snapshot.evidence.crossCheck.detail, conflict);
    const single = applyPortfolioSnapshot(raw, quote, market);
    assert.equal(single.crossCheck.status, "conflict");
    assert.ok(currentMinuteSignals(applyPortfolioSnapshot(single, matched, market))?.evaluatedBars.length);
  });

  test(market + " same-stamp conflict revokes close proof and earnings until a corrected pair agrees", () => {
    const time = us ? "16:00:00" : "15:00:00";
    const fetchedAt = date + (us ? "T21:01:00.000Z" : "T07:01:00.000Z");
    const asOf = new Date(Date.parse(fetchedAt) + 120000);
    const close = { ...quote, time, fetchedAt, minuteStatus: "empty", minuteCandles: [] };
    const dailyHistory = { code, source: "原始日 K", priceBasis: "不复权", dataAt: date, covered: true, bars: new Map([[date, bar]]),
      observedAt: date + (us ? " 16:01:00" : " 15:01:00"), updatedAt: fetchedAt };
    const initial = { ...close, candles: [bar], dailyHistory, status: "ready", dailyFetch: "ready", realtimeFetch: "ready" };
    const start = updatePortfolioFeeds({}, () => ({ [key]: initial }), asOf);
    const view = rows => reviewPortfolioPrices(rows, holdings, asOf);
    const patch = (rows, change) => updatePortfolioFeeds(rows, current => ({ [key]: { ...current[key], ...change } }), asOf);
    assert.ok(start[key].closeProof);
    const history = recordPortfolioEarnings({ version: 1, days: [] }, holdings, view(start), asOf);
    assert.equal(history.days[0].profit, 100);
    const rejected = patch(start, checked(close, "conflict"));
    assert.equal(rejected[key].closeProof, undefined);
    assert.equal(verifyHoldingDailyClose(dailyHistory, rejected[key], market, asOf), false);
    const review = reviewDailyClose(dailyHistory, rejected[key], market, asOf);
    assert.equal(review.conflict, true);
    assert.equal(reviewedDailyBars([bar], dailyHistory, market, review)[0].provisional, true);
    assert.equal(view(rejected)[key].price, null);
    assert.equal(buildSessionProfits(holdings, view(rejected), { CN: date, US: date })[market].priced, 0);
    const invalidated = recordPortfolioEarnings(history, holdings, view(rejected), asOf);
    assert.equal(invalidated.days[0].profit, null);
    assert.equal(invalidated.days[0].priceIssue, true);
    assert.equal(view(patch(rejected, { quoteRefreshFailed: true, realtimeFetch: "error" }))[key].price, null);
    assert.equal(preferIncomingQuote(rejected[key], { ...close, time: time.slice(0, 6) + "30" }), false);
    assert.equal(preferIncomingQuote(rejected[key], { ...quote, date: "2026-12-23",
      fetchedAt: quote.fetchedAt.replace(date, "2026-12-23") }), true);
    const restored = patch(rejected, checked(close, "matched"));
    assert.ok(restored[key].closeProof);
    assert.equal(view(restored)[key].verifiedCloseDate, date);
  });
}

test("a new dual-source CN check supersedes a later post-close fallback timestamp, without accepting older captures", async () => {
  const code = "600000";
  const market = "CN";
  const now = new Date(date + "T07:35:00.000Z");
  const stamp = date + "T07:31:05.000Z";
  const history = { code, source: "原始日 K", priceBasis: "不复权", dataAt: date, covered: true, bars: new Map([[date, bar]]),
    observedAt: date + " 15:30:00", updatedAt: date + "T07:30:00.000Z" };
  const fallback = { ...bar, code, time: "15:31:02", price: 11, change: 1, changePct: 10, previousClose: 10,
    source: "腾讯", fetchedAt: stamp, minuteStatus: "ready", minuteFetchedAt: stamp,
    minuteCandles: [{ ...bar, time: "15:00" }], bids: [], asks: [] };
  const primary = { ...fallback, time: "15:00:00", source: "新浪", fetchedAt: date + "T07:32:00.000Z" };
  const disputed = checked(primary, "conflict");
  const confirmed = checked(primary, "matched");
  assert.equal(preferIncomingQuote(fallback, primary), false);
  assert.equal(preferIncomingQuote(fallback, { ...disputed, time: "14:59:59" }), false);
  assert.equal(preferIncomingQuote(fallback, { ...disputed, fetchedAt: date + "T07:31:00.000Z" }), false);
  assert.equal(preferIncomingQuote(fallback, disputed), true);
  assert.equal(preferIncomingQuote(checked(fallback, "conflict"), confirmed), true);
  assert.equal(preferIncomingQuote(disputed, checked(fallback, "matched")), false);
  assert.equal(preferIncomingQuote({ ...disputed, price: null }, checked(fallback, "matched")), false);
  let payload = fallback;
  const feed = createRealtimeFeed(async () => Response.json(payload));
  let rows = { [code]: { date: "", dailyFetch: "ready", dailyHistory: history } };
  const acquire = async () => {
    const received = await feed.request({ code, market }, new AbortController().signal);
    rows = updatePortfolioFeeds(rows, current => ({ [code]: applyPortfolioSnapshot(current[code], received, market) }), now);
    return rows[code];
  };
  assert.ok((await acquire()).closeProof);
  payload = disputed;
  assert.equal((await acquire()).closeProof, undefined);
  assert.equal(reviewPortfolioPrices(rows, {}, now)[code].price, null);
  payload = confirmed;
  assert.ok((await acquire()).closeProof);
});
