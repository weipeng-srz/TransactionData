import test from "node:test";
import assert from "node:assert/strict";
import { reviewDailyClose, reviewedDailyBars } from "../app/lib/dailyCloseReview.ts";
import { matchesUSDailyPrice, officialUSCloses } from "../app/lib/usCloseEvidence.ts";
import { buildHoldingDailyLevels, readHoldingDailyHistory, verifyHoldingDailyClose } from "../app/lib/holdingDailyLevels.ts";
import { isCurrentRiskQuote } from "../app/lib/researchWindows.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { applyPortfolioSnapshot, currentMinuteSignals } from "../app/features/portfolio/quoteSnapshot.ts";
import { describePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";
import { buildSignalObservation } from "../app/lib/holdingSignalTimeline.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";
import { fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";
import { parseMarketCsv } from "../app/lib/market.ts";
import { candidateResult } from "../app/lib/candidateEvidence.ts";

const date = "2026-12-22";
const now = new Date(date + "T21:05:00Z");
const bar = { date, open: .591, high: .6112, low: .476, close: .48, volume: 3739788 };
const prior = { ...bar, date: "2026-12-21", low: .479, close: .5901 };
const history = { code: "MSOX", bars: new Map([[prior.date, prior], [date, bar]]), dataAt: date, covered: true,
  observedAt: date + " 16:04:00", priceBasis: "不复权", source: "fixture daily" };
const quote = {
  ...bar, code: "MSOX", price: .4778, previousClose: .5901, date, time: "16:00:00", source: "fixture quote",
  quoteKind: "delayed", fetchedAt: date + "T21:03:00Z", minuteStatus: "ready", minuteSource: usMinuteSources.sina,
  minuteFetchedAt: date + "T21:02:00Z", minuteCandles: [{ time: "16:00", volume: 1, close: .4774 }],
};
const key = "US:MSOX";
const owner = { [key]: { code: "MSOX", market: "US", currency: "USD", cost: .6, shares: 10, updatedAt: "2026-12-09T21:00:00Z" } };
// Synthetic exchange evidence exercises the resolution path. No official price is asserted here.
const record = { code: "MSOX", date, venue: "NYSE Arca", price: .48, publishedAt: date + "T21:01:00Z", reference: "test-only, synthetic notice" };

test("regular closes price all four holdings independently of final trades and source rounding", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const cases = [
    ["BE", 207.01, 207, 210.72, 201.42, 207.22, 197.44, "201.42", "207.22", "197.44", "207.01"],
    ["ANT", 137.85, 137.51, 148.5, 143.515, 146.5, 135.12, "143.51", "146.50", "135.12", "137.85"],
    ["SOXL", 38.15, 38.195, 44.24, 37.95, 38.58, 35.81, "37.95", "38.58", "35.81", "38.15"],
    ["MSOX", .4778, .4774, .5901, .591, .6112, .476, "0.59", "0.61", "0.48", "0.48"],
  ];
  const holdings = {}, quotes = {};
  t.mock.method(globalThis, "fetch", async url => {
    if (!String(url).includes("getDailyK")) return new Response("", { status: 503 });
    const [o, h, l, c] = cases.find(([symbol]) => symbol === new URL(url).searchParams.get("symbol")).slice(-4);
    return Response.json([{ d: date, o, h, l, c, v: 10000 }]);
  });
  for (const [code, price, last, previousClose, open, high, low] of cases) {
    const csv = await fetchUSMarketCsv({ code, days: 20 });
    const dailyHistory = readHoldingDailyHistory(parseMarketCsv(csv), code, "US", "fixture", now.toISOString(), csv);
    const daily = dailyHistory.bars.get(date);
    const snapshot = { ...quote, code, price, previousClose, open, high, low,
      minuteCandles: [{ time: "16:00", open: last, high: last, low: last, close: last, volume: 1, amount: last }] };
    const review = reviewDailyClose(dailyHistory, snapshot, "US", now);
    assert.equal(review.verified, true, code + " " + review.reason);
    assert.equal(review.conflict, false);
    assert.equal(review.evidence.official, undefined);
    assert.equal(review.evidence.minuteDiffers, true);
    assert.equal(review.evidence.rounded, code === "MSOX" || code === "ANT");
    assert.match(review.reason, /末分钟与收盘价不同/);
    assert.equal(reviewedDailyBars([daily], dailyHistory, "US", review)[0].provisional, undefined);
    assert.equal(buildHoldingDailyLevels(dailyHistory, snapshot, "US", now).comparisonQuote?.price, price);
    const id = "US:" + code;
    holdings[id] = { ...owner[key], code };
    quotes[id] = { ...applyPortfolioSnapshot({}, snapshot, "US"), dailyHistory, candles: [daily], dailyFetch: "ready", partial: true };
    if (code === "MSOX") {
      assert.equal(daily.close, .48);
      assert.match(review.reason, /来源精度/);
      const withOfficial = { ...dailyHistory, officialCloses: [{ ...record, price }] };
      assert.equal(reviewDailyClose(withOfficial, snapshot, "US", now).verified, true);
      assert.equal(reviewDailyClose(withOfficial, { ...snapshot, price: .4779 }, "US", now).conflict, true);
      assert.equal(reviewDailyClose(dailyHistory, { ...snapshot, high: .6151 }, "US", now).verified, false);
    }
  }
  const rows = reviewPortfolioPrices(quotes, holdings, now);
  for (const [code, price] of cases) {
    const row = rows["US:" + code];
    assert.equal(row.price, price);
    assert.equal(describePortfolioFeeds(row, "US", now).daily.state, "close");
    assert.equal(currentMinuteSignals(row), undefined, "a gap still pauses minute signals");
  }
  const day = recordPortfolioEarnings({ version: 1, days: [] }, holdings, rows, now).days[0];
  assert.equal(day.status, "estimated");
  assert.equal(day.priced, 4);
  assert.ok(Math.abs(day.profit - cases.reduce((sum, [,price,,previous]) => sum + (price - previous) * 10, 0)) < 1e-8);
});

test("sub-dollar rounding depends on the reported scale and never on the last trade or UI formatting", () => {
  for (const price of [.475, .4778, .4849]) assert.equal(matchesUSDailyPrice(price, .48, 2), true);
  for (const price of [.4749, .485, .501]) assert.equal(matchesUSDailyPrice(price, .48, 2), false);
  for (const digits of [undefined, 1, 3, 4]) assert.equal(matchesUSDailyPrice(.4778, .48, digits), false);
  assert.equal(matchesUSDailyPrice(.4778, .478, 3), true);
  assert.equal(matchesUSDailyPrice(207.011, 207.01, 2), false);
  assert.equal(matchesUSDailyPrice(143.5151, 143.51, 2, "open"), false);
  const missing = reviewDailyClose(undefined, quote, "US", now);
  assert.equal(missing.conflict, false);
  assert.equal(missing.pendingUSClose, true);
  assert.equal(missing.verified, false);
});

test("without source precision, conflicting raw closes are isolated before computing any breach", () => {
  for (const code of ["MSOX", "TEST"]) {
    const raw = { ...quote, code };
    const day = { ...history, code };
    const review = reviewDailyClose(day, raw, "US", now);
    assert.equal(review.verified, false);
    assert.equal(review.conflict, true);
    assert.match(review.reason, /收盘价冲突.*0\.4778.*0\.4800.*0\.4774.*官方收盘价待核验/);
    assert.equal(verifyHoldingDailyClose(day, raw, "US", now), false);
    assert.equal(reviewedDailyBars([bar], day, "US", review)[0].provisional, true);
    const levels = buildHoldingDailyLevels(day, raw, "US", now);
    assert.equal(levels.previousLow.price, .479);
    assert.equal(levels.previousLow.distancePct, null);
    assert.equal(levels.previousLow.crossing, null);
    assert.equal(levels.comparisonQuote, null);
    assert.equal(isCurrentRiskQuote(raw, "US", now), false);
    const withThirdPrice = { ...day, officialCloses: [{ ...record, code, price: .501 }] };
    const conflict = reviewDailyClose(withThirdPrice, { ...raw, price: .48, minuteCandles: [] }, "US", now);
    assert.equal(conflict.verified, false);
    assert.match(conflict.reason, /0\.5010/);
  }
});

test("portfolio isolates conflicting estimates, stale decisions and signal writes without erasing the original snapshot", () => {
  const bars = Array.from({ length: 390 }, (_, i) => {
    const m = 571 + i;
    return { ...bar, time: String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"),
      amount: 100, close: quote.price };
  });
  const snapshot = applyPortfolioSnapshot({}, { ...quote, minuteCandles: bars }, "US");
  assert.equal(snapshot.minuteSignals.closed, true);
  const raw = { ...snapshot, dailyHistory: history, dailyFetch: "ready", candles: [bar], score: { score: 89 },
    prediction: {}, technicalSignal: { side: "B" }, dailySignals: { closed: true } };
  const estimated = recordPortfolioEarnings({ version: 1, days: [] }, owner, { [key]: raw }, now);
  assert.equal(estimated.days[0].status, "estimated");
  for (const clock of [now, new Date("2026-12-23T13:22:00Z"), new Date("2026-12-23T14:33:00Z")]) {
    const row = reviewPortfolioPrices({ [key]: raw }, owner, clock)[key];
    assert.equal(row.price, null);
    assert.equal(row.score, null);
    assert.equal(row.prediction, null);
    assert.equal(row.technicalSignal, null);
    assert.equal(row.dailySignals, undefined);
    assert.equal(buildSignalObservation(key, "1m", currentMinuteSignals(row)), undefined);
    const feeds = describePortfolioFeeds(row, "US", clock);
    assert.equal(feeds.quote.label, "收盘价冲突");
    assert.match(feeds.daily.finality, /0\.4778.*0\.4800/);
    assert.notEqual(feeds.minute.state, "close");
    assert.equal(recordPortfolioEarnings(estimated, owner, { [key]: row }, now).days[0].profit, null);
  }
  assert.equal(raw.price, quote.price);
  assert.equal(raw.minuteSignals.evaluatedBars.length, 390);
  const tomorrow = new Date("2026-12-23T14:33:00Z");
  const next = { ...raw, date: "2026-12-23", time: "09:32:00", fetchedAt: tomorrow.toISOString(),
    price: .49, previousClose: .48, minuteCandles: [], minuteSignals: undefined };
  assert.equal(reviewPortfolioPrices({ [key]: next }, owner, tomorrow)[key].price, .49);
  const unresolved = { ...history, officialCloses: [{ ...record, price: .501 }] };
  const review = reviewDailyClose(unresolved, next, "US", tomorrow);
  assert.equal(reviewedDailyBars([prior, bar], unresolved, "US", review)[1].provisional, true);
  assert.equal(buildHoldingDailyLevels(unresolved, next, "US", tomorrow).previousLow, null);
});

test("15:59, failed refreshes, future timestamps and daily fallbacks cannot certify a US close", () => {
  const day = { ...history, code: "XYZ" };
  const matched = { ...quote, code: "XYZ", price: .48, minuteCandles: [] };
  assert.equal(reviewDailyClose(day, matched, "US", now).verified, true);
  assert.equal(reviewDailyClose(day, { ...matched, price: .4799 }, "US", now).conflict, true);
  for (const change of [{ time: "15:59:00" }, { quoteRefreshFailed: true }, { fetchedAt: date + "T21:06:00Z" }, { quoteKind: "daily-close" }]) {
    const input = { ...matched, ...change, score: { score: 78 }, dailyHistory: day };
    const review = reviewDailyClose(day, input, "US", now);
    assert.equal(review.verified, false);
    assert.equal(review.pendingUSClose, true);
    assert.equal(reviewPortfolioPrices({ "US:XYZ": input }, {}, now)["US:XYZ"].score, null);
    assert.equal(buildHoldingDailyLevels(day, input, "US", now).comparisonQuote, null);
    assert.equal(isCurrentRiskQuote(input, "US", now), false);
  }
  assert.equal(isCurrentRiskQuote(matched, "US", now, date), true);
});

test("a known listing validates notices without requiring a notice for an otherwise matching close", () => {
  const matched = { ...quote, price: .48, minuteCandles: [] };
  assert.equal(reviewDailyClose(history, matched, "US", now).verified, true);
  for (const change of [{ code: "AAPL" }, { venue: "Nasdaq" }, { reference: "" }, { price: 0 }, { date: "2026-12-25" },
    { publishedAt: date + "T20:59:59Z" }, { publishedAt: date + "T21:05:00Z" }]) {
    assert.deepEqual(officialUSCloses(JSON.stringify([{ ...record, ...change }]), "MSOX", history.observedAt), []);
  }
  assert.deepEqual(officialUSCloses(JSON.stringify([record, record]), "MSOX", history.observedAt), []);
  assert.deepEqual(officialUSCloses("broken", "MSOX", history.observedAt), []);
  const officialCloses = officialUSCloses(JSON.stringify([record]), "MSOX", history.observedAt);
  const resolved = { ...history, officialCloses };
  assert.equal(reviewDailyClose(resolved, quote, "US", now).verified, false);
  const reviewed = reviewDailyClose(resolved, matched, "US", now);
  assert.equal(reviewed.verified, true);
  assert.match(reviewed.reason, /官方收盘价与报价.*一致.*synthetic notice/);
  const different = { ...matched, minuteCandles: Array.from({ length: 390 }, (_, i) => {
    const m = 571 + i;
    return { ...bar, time: String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"),
      amount: 100, close: .4795 };
  }) };
  const checked = reviewDailyClose(resolved, different, "US", now);
  assert.equal(checked.verified, true);
  assert.equal(checked.evidence.minuteDiffers, true);
  assert.equal(inspectMinuteSignals(different, "US").closed, false);
});

test("operator-provided records survive CSV transport without leaking other symbols or accepting request overrides", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const before = process.env.US_OFFICIAL_CLOSES;
  t.after(() => {
    if (before === undefined) delete process.env.US_OFFICIAL_CLOSES;
    else process.env.US_OFFICIAL_CLOSES = before;
  });
  t.mock.method(globalThis, "fetch", async url => String(url).includes("getDailyK")
    ? Response.json([{ d: date, o: bar.open, h: bar.high, l: bar.low, c: bar.close, v: bar.volume }])
    : new Response("", { status: 503 }));
  const request = { code: "MSOX", days: 20, officialCloses: [record] };
  delete process.env.US_OFFICIAL_CLOSES;
  const unknown = await fetchUSMarketCsv(request);
  assert.doesNotMatch(unknown, /官方收盘记录/);
  const later = new Date("2026-12-23T15:30:00Z");
  const batch = { market: "US", target: date };
  assert.equal(candidateResult(batch, "MSOX", unknown, null, later).close, .48);
  process.env.US_OFFICIAL_CLOSES = JSON.stringify([{ ...record, price: .501 }]);
  assert.equal(candidateResult(batch, "MSOX", await fetchUSMarketCsv(request), null, later), null);
  process.env.US_OFFICIAL_CLOSES = JSON.stringify([{ ...record, privateField: "not-for-display" }, { ...record, code: "XYZ" }]);
  const csv = await fetchUSMarketCsv(request);
  assert.doesNotMatch(csv, /XYZ|not-for-display/);
  const daily = readHoldingDailyHistory(parseMarketCsv(csv), "MSOX", "US", "fixture", now.toISOString(), csv);
  assert.deepEqual(daily.officialCloses, [record]);
  assert.equal(reviewDailyClose(daily, { ...quote, price: .48 }, "US", now).verified, true);
  assert.equal(candidateResult(batch, "MSOX", csv, null, later).close, .48);
});

test("a disputed close cannot seed the portfolio model cache or restore old scores after a daily correction", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const { default: ts } = await import("typescript");
  const source = readFileSync(new URL("../app/components/PortfolioHome.tsx", import.meta.url), "utf8");
  const handlers = source.slice(source.indexOf("const pausedModels"), source.indexOf("export default function PortfolioHome"))
    + source.slice(source.indexOf("  const loadQuote ="), source.indexOf("  const refreshRealtimeQuotes ="))
    + "\nglobalThis.load = loadQuote;";
  const { outputText } = ts.transpileModule(handlers, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  let quotes = {};
  let modelRuns = 0;
  let loadedHistory = history;
  const sandbox = {
    Date, AbortSignal, emptyQuote: { candles: [] }, stockStorageKey: () => key, marketOf: () => "US",
    useCallback: fn => fn, setQuotes: update => { quotes = update(quotes); },
    requestPortfolioText: async () => "fixture", parseMarketCsv: () => ({ codes: ["MSOX"] }),
    aggregateCandles: () => [bar], calculateIndicators: () => ({ guidePoints: [null] }),
    readHoldingDailyHistory: () => loadedHistory, writeCachedText() {}, analyzeMarketIntent: () => null,
    rawDailyQuote: () => ({ price: bar.close, date }),
    realtimeFeed: { request: async () => quote }, loadNews: async () => [], loadPortfolioBenchmark: async () => null,
    applyPortfolioSnapshot, verifyHoldingDailyClose, buildHoldingDailyLevels, reviewDailyClose, reviewedDailyBars,
    emptyFinancialDataset: () => ({}), calculateRiskMetrics: () => ({}), backtestGuideSignals: () => ({}),
    buildStockScore: () => { modelRuns++; return {}; }, buildNextDayPrediction: () => { modelRuns++; return {}; },
    ...(await import("../app/lib/signalEvidence.ts")), ...(await import("../app/lib/quoteEvidence.ts")),
  };
  runInNewContext(outputText, sandbox);
  const load = dailyOnly => sandbox.load({ code: "MSOX" }, new AbortController().signal, dailyOnly ? "daily" : "all");
  await load(false);
  assert.equal(quotes[key].dailyFetch, "ready");
  assert.equal(quotes[key].price, quote.price);
  assert.equal(quotes[key].predictionStatus, "error");
  assert.equal(modelRuns, 0);
  const previous = { ...quotes[key], score: { score: 81 }, prediction: {}, dailySignals: { closed: true } };
  const updated = sandbox.receiveRealtime(previous, { ...quote, fetchedAt: now.toISOString() }, "US");
  assert.equal(updated.score, null);
  assert.equal(updated.prediction, null);
  assert.equal(updated.dailySignals, undefined);
  quotes[key] = previous;
  await load(true);
  assert.equal(quotes[key].dailyFetch, "ready");
  assert.equal(quotes[key].score, null);
  assert.equal(quotes[key].prediction, null);
  loadedHistory = { ...history, officialCloses: [record] };
  quotes[key] = { ...quotes[key], price: record.price, minuteCandles: [] };
  await load(true);
  assert.equal(quotes[key].dailySignals.closed, true);
  assert.equal(quotes[key].score, null);
  assert.equal(quotes[key].prediction, null);
});

test("early close tie-break uses the configured exchange extract for valuation only", async t => {
  const early = "2026-12-24";
  const captured = new Date(early + "T18:05:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: captured.getTime() });
  const official = { code: "SOXL", venue: "NYSE Arca", date: early, price: 38.77,
    reference: "synthetic primary close", publishedAt: early + "T18:02:00Z" };
  const old = process.env.US_OFFICIAL_CLOSE_URL;
  t.after(() => {
    if (old === undefined) delete process.env.US_OFFICIAL_CLOSE_URL;
    else process.env.US_OFFICIAL_CLOSE_URL = old;
  });
  process.env.US_OFFICIAL_CLOSE_URL = "https://exchange.example/close";
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url) === "https://exchange.example/close?code=SOXL") return Response.json([official]);
    if (String(url).includes("getDailyK")) return Response.json([{ d: early, o: 39.45, h: 40.6, l: 37.94, c: 38.84, v: 500 }]);
    return new Response("", { status: 503 });
  });
  const csv = await fetchUSMarketCsv({ code: "SOXL", days: 20 });
  const day = readHoldingDailyHistory(parseMarketCsv(csv), "SOXL", "US", "fixture", captured.toISOString(), csv);
  const raw = { ...quote, code: "SOXL", date: early, time: "13:00:00", open: 39.45, high: 40.6, low: 37.94,
    fetchedAt: captured.toISOString(), price: 38.77, previousClose: 40.05, minuteFetchedAt: captured.toISOString(),
    minuteCandles: [{ time: "13:00", volume: 1, close: 38.84 }], dailyHistory: day, dailyFetch: "ready" };
  assert.deepEqual(day.officialCloses, [official]);
  const review = reviewDailyClose(day, raw, "US", captured);
  assert.equal(review.evidence.valuationOnly, true);
  assert.equal(review.verified, false);
  assert.match(review.reason, /synthetic primary close.*仅按常规报价估值/);
  assert.equal(day.bars.get(early).close, 38.84);
  const resolved = reviewPortfolioPrices({ "US:SOXL": raw }, {}, captured)["US:SOXL"];
  assert.equal(resolved.price, 38.77);
  assert.equal(resolved.score, null);
  assert.ok(resolved.priceReview.issue);
  for (const edit of [{ open: 39 }, { volume: 0 }, { quoteRefreshFailed: true }, { price: 38.78 }])
    assert.equal(reviewDailyClose(day, { ...raw, ...edit }, "US", captured).evidence.valuationOnly, false);
  assert.equal(reviewDailyClose({ ...day, officialCloses: [] }, raw, "US", captured).evidence.valuationOnly, false);
  assert.deepEqual(officialUSCloses(JSON.stringify([{ ...official, venue: "Nasdaq" }]), "SOXL", day.observedAt), []);
});
