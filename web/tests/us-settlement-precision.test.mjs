import assert from "node:assert/strict";
import test from "node:test";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { reviewDailyClose } from "../app/lib/dailyCloseReview.ts";
import { preferIncomingQuote } from "../app/lib/quoteEvidence.ts";
import { fetchUSRealtimeSnapshot } from "../app/lib/usStockRealtime.ts";

// Recorded OHLC, shares and scales from Dec 28 US regular trading. Only
// these public fields are replayed, with synthetic wrappers and fetch clocks.
const date = "2026-12-28";
const captured = Date.parse("2026-12-29T05:13:12.000Z");
const samples = [
  ["SOXL.AM", ["36.9000", "40.2050", "36.4104", "39.6400"], ["36.90", "40.21", "36.41", "39.64"], "38.7700", "168371292", "168371308", ["high"]],
  ["ANT.OQ", ["157.6850", "157.7900", "152.4100", "154.1600"], ["157.69", "157.79", "152.41", "154.16"], "157.0500", "96213263", "96213263", ["open"]],
  ["SNDK.OQ", ["83.4000", "88.2779", "82.7900", "87.7000"], ["83.40", "88.28", "82.79", "87.70"], "87.4600", "73447172", "73447172", ["high"]],
  ["MUU.OQ", ["12.2700", "13.2234", "12.2550", "12.9500"], ["12.27", "13.22", "12.26", "12.95"], "13.4900", "23254223", "23254223", ["high", "low"]],
];

function providers(t, [listing, primary, secondary, previous, shares, otherShares]) {
  t.mock.timers.enable({ apis: ["Date"], now: captured });
  const code = listing.split(".")[0];
  const sina = Array(31).fill("");
  Object.assign(sina, { 0: code, 1: primary[3], 5: primary[0], 6: primary[1], 7: primary[2], 10: shares,
    25: "Dec 28 04:00PM EST", 26: previous });
  const qt = Array(38).fill("");
  Object.assign(qt, { 0: "200", 2: listing, 3: secondary[3], 5: secondary[0], 6: otherShares, 30: date + " 16:00:01",
    33: secondary[1], 34: secondary[2], 35: "USD", 36: otherShares });
  const embedded = [...qt];
  embedded[0] = "delay";
  const day = [date, ...[0, 3, 1, 2].map(i => secondary[i] + "0"), otherShares + ".000"];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "hq.sinajs.cn") return new Response('var hq_str_gb_' + code.toLowerCase() + '="' + sina.join(",") + '";');
    if (url.hostname === "qt.gtimg.cn") return new Response('v_us' + code + '="' + qt.join("~") + '";');
    if (url.hostname === "web.ifzq.gtimg.cn") {
      const symbol = "us" + listing;
      return Response.json({ code: 0, data: { [symbol]: { day: [day], qt: { [symbol]: embedded } } } });
    }
    throw new Error("unexpected provider " + url.hostname);
  });
  const read = () => fetchUSRealtimeSnapshot(code);
  return { code, sina, qt, embedded, day, read };
}

function reviewed(quote, dailyHistory) {
  const key = "US:" + quote.code;
  const holding = { code: quote.code, market: "US", currency: "USD", shares: 100, cost: 10, updatedAt: "2026-12-02T00:00:00Z" };
  const row = { ...quote, dailyHistory, dailyFetch: dailyHistory ? "ready" : "error", realtimeFetch: "ready",
    dailySignals: { closed: true }, minuteSignals: { closed: true, records: [{}] }, score: 88 };
  return reviewPortfolioPrices({ [key]: row }, { [key]: holding })[key];
}

for (const sample of samples) {
  test(sample[0] + " independently corroborates the close without finalising signals from padded digits", async t => {
    const { read } = providers(t, sample);
    const quote = await read();
    const check = quote.crossCheck;
    assert.equal(check.status, "matched", check.detail);
    assert.equal(check.settlement.close, "matched");
    assert.equal(check.settlement.ohlc, "rounding-candidate");
    assert.deepEqual(check.settlement.rounding.map(item => item.field), sample[6]);
    assert.equal(check.settlement.updatedAt, date + " 16:00:01");
    assert.equal(check.secondary.time, "");
    assert.equal(check.primary.price, check.secondary.price);
    assert.match(check.detail, /收盘价一致.*舍入候选/);
    assert.match(reviewDailyClose(undefined, quote, "US").reason, /收盘价一致.*仅供估值.*缺少当日完整日 K/);
    const row = reviewed(quote);
    assert.equal(row.price, Number(sample[1][3]));
    assert.equal(row.verifiedCloseDate, undefined);
    assert.equal(row.dailySignals, undefined);
    assert.equal(row.score, null);
    assert.deepEqual(row.minuteSignals.records, []);
  });
}

test("independent raw daily OHLC is still required and conflicting close evidence wins", async t => {
  const { read } = providers(t, samples[0]);
  const quote = await read();
  const bar = { date, open: 36.9, high: 40.2, low: 36.41, close: 39.64, volume: 168371292,
    rawPriceDigits: { open: 2, high: 2, low: 2, close: 2 } };
  const history = { code: quote.code, source: "fixture", dataAt: date, priceBasis: "不复权", covered: true,
    bars: new Map([[date, bar]]), observedAt: date + " 16:30:00" };
  assert.equal(reviewDailyClose(history, quote, "US").verified, true);
  assert.match(reviewDailyClose(history, quote, "US").reason, /另经原始日 K 核验/);
  assert.equal(reviewed(quote, history).verifiedCloseDate, date);
  bar.high = 40.19;
  const pending = reviewed(quote, history);
  assert.equal(pending.price, 39.64);
  assert.equal(pending.verifiedCloseDate, undefined);
  assert.equal(pending.dailySignals, undefined);
  assert.deepEqual(pending.minuteSignals.records, []);
  bar.close = 39.65;
  assert.equal(reviewed(quote, history).price, null);
});

test("no generic half-cent tolerance, no unsupported precision or after-hours inference", async t => {
  const { sina, qt, embedded, day, read } = providers(t, samples[0]);
  const good = await read();
  for (const [source, field, value] of [
    [sina, 6, "40.2049"], [sina, 6, "40.20499"], [sina, 6, "40.20500"],
    [day, 3, "40.211"], [day, 3, "40.2100"], [day, 2, "39.641"],
    [qt, 33, "40.210"], [embedded, 33, "40.210"], [qt, 30, date + " 15:59:59"],
    [embedded, 6, "1"], [qt, 3, "39.62"], [sina, 30, "500"], [day, 5, "10000.000"],
    [qt, 37, "1000"], [sina, 10, "157000000"],
  ]) {
    const previous = source[field];
    source[field] = value;
    const bad = await read();
    assert.equal(bad.crossCheck.status, "conflict", field + "=" + value);
    assert.equal(reviewed(bad).price, null);
    assert.equal(preferIncomingQuote(bad, { ...good, crossCheck: undefined }), false);
    source[field] = previous;
  }
});

test("a different regular close overrides every candidate, even when both Tencent quotes agree on it", async t => {
  const { read, qt, embedded, day } = providers(t, samples[3]);
  qt[3] = embedded[3] = "12.96";
  day[2] = "12.960";
  const quote = await read();
  assert.equal(quote.crossCheck.settlement.close, "conflict");
  assert.equal(quote.crossCheck.status, "conflict");
  assert.equal(reviewed(quote).price, null);
});

test("SOXL previous-close disagreement remains a separate return blocker even after OHLC passes", async t => {
  const { read } = providers(t, samples[0]);
  const quote = await read();
  const bar = { date, open: 36.9, high: 40.2, low: 36.41, close: 39.64, volume: 168371292,
    rawPriceDigits: { open: 2, high: 2, low: 2, close: 2 } };
  const previous = { ...bar, date: "2026-12-24", open: 39.45, high: 40.6, low: 37.94, close: 38.84, volume: 108280231 };
  const history = { code: quote.code, source: "fixture", dataAt: date, priceBasis: "不复权", covered: true,
    bars: new Map([[previous.date, previous], [date, bar]]), observedAt: date + " 16:30:00" };
  assert.equal(reviewDailyClose(history, quote, "US").verified, true);
  const row = reviewed(quote, history);
  assert.equal(row.price, 39.64);
  assert.equal(row.previousClose, 38.77);
  assert.equal(row.verifiedCloseDate, undefined);
  assert.equal(row.change, null);
  assert.equal(row.score, null);
  assert.match(row.priceReview.issue, /前收/);
});

test("a genuine disagreement in any one extreme is not excused by a different field's rounding", async t => {
  const { read, qt, embedded, day } = providers(t, samples[3]);
  qt[34] = embedded[34] = "12.25";
  day[4] = "12.250"; // 12.2550 rounds up, not down.
  const quote = await read();
  assert.equal(quote.crossCheck.settlement.close, "matched");
  assert.equal(quote.crossCheck.settlement.ohlc, "conflict");
  assert.equal(quote.crossCheck.status, "conflict");
  assert.equal(reviewed(quote).price, null);
});
