import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../app/api/us-stock-realtime/route.ts";
import { applyPortfolioSnapshot } from "../app/features/portfolio/quoteSnapshot.ts";
import { describePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { auditSignalObservation, describeSignalCoverage } from "../app/lib/holdingSignalCoverage.ts";
import { parseSignalObservations } from "../app/lib/holdingSignalStore.ts";
import { buildSignalObservation } from "../app/lib/holdingSignalTimeline.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";
import { createRealtimeFeed } from "../app/lib/realtimeFeed.ts";
import { missingUSSession, describeUSMinuteCoverage, realtimePollDelay } from "../app/lib/minuteQuality.ts";
import { combineUSMinutes, loadUSMinutes, parseEastmoneyUSMinutes, parseSinaUSMinutes } from "../app/lib/usMinuteMarket.ts";
import { currentExtendedQuote, extendedQuote, usDataAge, usMinuteSources } from "../app/lib/usMinuteSession.ts";
import { fetchUSSessionTrade, parseUSSessionTrade } from "../app/lib/usSessionTrade.ts";
import { parseUSQuoteResponse, usMarketStatus } from "../app/lib/usStockRealtime.ts";

const date = "2026-12-21";
const now = new Date("2026-12-21T21:00:03.000Z");
const bar = (time) => ({ time, open: 10, high: 11, low: 9, close: 10, volume: 100, amount: 1000 });
const session = (count) => Array.from({ length: count }, (_, index) => {
  const minute = 571 + index;
  return bar(String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0"));
});
const snap = {
  date, code: "AAPL", source: "常规报价", quoteKind: "delayed", previousClose: 9, price: 10,
  time: "16:00:00", fetchedAt: now.toISOString(), minuteStatus: "ready", minuteSource: usMinuteSources.sina,
  minuteCandles: session(390),
};
const sina = (d, v = 100) => ({ d, v, o: "10", h: "11", l: "9", c: "10", a: "1000" });

test("Sina filters prior sessions, duplicate timestamps, nil volume, extended hours and unfinished bars", () => {
  const rows = [sina("2026-12-18 16:00:00"), sina(date + " 09:29:00"), sina(date + " 09:31:00"),
    sina(date + " 09:31:00", 115), sina(date + " 09:32:00", 0), sina(date + " 09:33:00"), sina(date + " 16:01:00")];
  const data = parseSinaUSMinutes("var rows=(" + JSON.stringify(rows) + ")", new Date(date + "T14:32:31Z"));
  assert.equal(data.date, date);
  assert.deepEqual(data.candles, [{ ...bar("09:31"), volume: 115 }]);
  assert.equal(combineUSMinutes(snap, data).minuteStatus, "ready");
  assert.equal(combineUSMinutes({ ...snap, date: "2026-12-22" }, data).minuteCandles.length, 0);
  assert.equal(combineUSMinutes(snap).minuteStatus, "error");
  assert.match(missingUSSession(combineUSMinutes(snap)), /09:31–16:00.*390 分钟/);
});

test("Eastmoney converts Beijing timestamps across midnight and US DST, preserving ticker identity", () => {
  const input = (times) => ({ data: { code: "AAPL", market: 105, klines: times.map((stamp) => stamp + ",10,10,11,9,100,1000") } });
  const data = parseEastmoneyUSMinutes(input(["2026-12-21 22:31", "2026-12-22 05:00", "2026-12-22 05:01"]), "105.AAPL", now);
  assert.equal(data.date, date);
  assert.deepEqual(data.candles, [bar("09:31"), bar("16:00")]);
  assert.throws(() => parseEastmoneyUSMinutes(input([]), "105.MSFT", now));
  const summer = parseEastmoneyUSMinutes(input(["2026-06-01 21:31", "2026-06-02 04:00"]), "105.AAPL", now);
  assert.deepEqual(summer.candles, data.candles);
  assert.equal(usDataAge("2026-06-01", "09:31", "2026-06-01T13:42:00Z"), "采集时距数据 11 分钟");
});

test("zero-volume and zero-amount intervals are reported separately from missing, invalid and traded minutes", () => {
  const empty = { ...sina(date + " 09:32:00", "0"), a: "0.00" };
  const feed = row => parseSinaUSMinutes(JSON.stringify([
    sina(date + " 09:31:00"), row, sina(date + " 09:33:00"), { ...empty, d: date + " 16:01:00" },
  ]), now);
  const quote = { ...snap, time: "09:33:00" };
  const east = parseEastmoneyUSMinutes({ data: { code: "AAPL", market: 105, klines: [
    "2026-12-21 22:31,10,10,11,9,100,1000", "2026-12-21 22:32,10,10,10,10,0,0", "2026-12-21 22:33,10,10,11,9,100,1000",
  ] } }, "105.AAPL", now);
  for (const minutes of [feed(empty), east]) {
    assert.deepEqual(minutes.noTradeMinutes, ["09:32"]);
    assert.deepEqual(minutes.candles.map(candle => candle.time), ["09:31", "09:33"]);
    const snapshot = combineUSMinutes(quote, minutes);
    const series = inspectMinuteSignals(snapshot, "US");
    assert.equal(series.minuteIssue, "no-trade");
    assert.deepEqual(series.evaluatedBars, []);
    const holding = applyPortfolioSnapshot({}, snapshot, "US");
    assert.match(describePortfolioFeeds(holding, "US", now).minute.label, /零成交/);
    assert.equal(buildSignalObservation("US:AAPL", "1m", holding.minuteSignals), undefined);
    assert.equal(combineUSMinutes({ ...quote, date: "2026-12-22" }, minutes).noTradeMinutes, undefined);
    assert.equal(inspectMinuteSignals(combineUSMinutes(snap, minutes), "US").minuteIssue, "gap", "closing coverage is missing");
  }
  for (const v of [null, "", -1, undefined, false]) {
    const partial = combineUSMinutes(quote, feed({ ...empty, v }));
    assert.deepEqual(partial.noTradeMinutes, []);
    assert.equal(inspectMinuteSignals(partial, "US").minuteIssue, "gap");
    assert.match(describePortfolioFeeds(applyPortfolioSnapshot({}, partial, "US"), "US", now).minute.label, /是否成交未知/);
  }
  const traded = feed({ ...empty, d: date + " 09:31:00" });
  assert.deepEqual(traded.noTradeMinutes, []);
  const zeros = parseSinaUSMinutes(JSON.stringify([{ ...empty, d: date + " 09:31:00" }]), now);
  const noPrint = combineUSMinutes({ ...snap, time: "09:31:00" }, zeros);
  assert.equal(applyPortfolioSnapshot({}, noPrint, "US").minuteFetch.status, "no-trade");
  assert.deepEqual(noPrint.minuteCandles, []);
});

test("historical gaps do not trigger fast quote retries or repeated minute downloads through the next open", async t => {
  for (const phase of ["盘后", "盘前", "夜盘时段", "休市"]) {
    assert.equal(realtimePollDelay("US", phase, false, true), 15_000);
    assert.equal(realtimePollDelay("US", phase, true, true), 3_000);
  }
  assert.equal(realtimePollDelay("US", "交易中", false, true), 3_000);
  assert.equal(realtimePollDelay("US", "交易中"), 10_000);
  assert.equal(realtimePollDelay("CN", "已收盘", false, true), 3_000);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T18:02:00Z") });
  let requests = 0;
  let day = "2026-12-24";
  t.mock.method(globalThis, "fetch", async url => {
    if (!String(url).includes("getMinK")) return new Response("", { status: 503 });
    requests++;
    return Response.json([sina(day + " 09:31:00"), sina(day + " 09:33:00"), sina(day + " 13:00:00")]);
  });
  const read = () => loadUSMinutes("SPARSE", new AbortController().signal);
  const first = await read();
  t.mock.timers.tick(299_999);
  assert.equal((await read()).fetchedAt, first.fetchedAt);
  assert.equal(requests, 1);
  t.mock.timers.tick(1);
  await read();
  assert.equal(requests, 2);
  t.mock.timers.setTime(Date.parse("2026-12-28T14:29:00Z"));
  await read();
  day = "2026-12-28";
  t.mock.timers.tick(120_000);
  assert.equal((await read()).date, day);
  assert.equal(requests, 4);
});

test("a corrected US final trade leaves the closing quote intact and only the final minute provisional", () => {
  const current = applyPortfolioSnapshot({}, snap, "US");
  const updated = { ...snap, minuteCandles: [...snap.minuteCandles.slice(0, -1), { ...bar("16:00"), close: 9.99 }],
    fetchedAt: date + "T21:02:00.000Z", minuteFetchedAt: date + "T21:01:59.000Z" };
  const holding = applyPortfolioSnapshot(current, updated, "US");
  assert.equal(holding.price, 10);
  assert.equal(holding.minuteFetch.status, "ready");
  assert.equal(holding.minuteSignals.closed, false);
  assert.equal(holding.minuteSignals.evaluatedBars.filter(row => row.provisional).length, 1);
  const daily = { ...bar("16:00"), date };
  const dailyHistory = { code: "AAPL", dataAt: date, priceBasis: "不复权", bars: new Map([[date, daily]]), observedAt: date + " 16:00:02" };
  const feeds = describePortfolioFeeds({ ...holding, ...daily, time: updated.time, dailyHistory }, "US", new Date(updated.fetchedAt));
  assert.equal(feeds.daily.state, "close");
  assert.match(feeds.minute.label, /末分钟与常规收盘价不同/);
});

test("only a matching, witnessed close confirms the regular session, including a US early close and uninterrupted noon", () => {
  for (const [day, time, count, fetchedAt] of [[date, "16:00", 390, now.toISOString()], ["2026-12-24", "13:00", 210, "2026-12-24T19:00:15.000Z"]]) {
    const current = { ...snap, date: day, fetchedAt, time: time + ":00" };
    const captured = inspectMinuteSignals(current, "US");
    assert.equal(captured.count, count);
    assert.equal(captured.lastTime, time);
    assert.equal(captured.closed, true);
    assert.equal(inspectMinuteSignals({ ...current, price: 11 }, "US").closed, false);
    const saved = buildSignalObservation("US:AAPL", "1m", captured);
    assert.equal(parseSignalObservations([saved], fetchedAt)[0].bars.length, count);
    const audit = auditSignalObservation(saved);
    assert.equal(audit.verifiedThrough, time);
    const coverage = describeSignalCoverage({ stock_key: saved.stockKey, period: saved.period, trade_date: day,
      observed_at: fetchedAt, evaluated: JSON.stringify(audit.evaluated), verified_through: time, events: "[]" }, new Date(fetchedAt));
    assert.deepEqual(coverage.spans, [{ from: "09:31", through: time, state: "no-signal" }]);
    assert.equal(parseSignalObservations([{ ...saved, bars: [{ ...saved.bars[0], time: "16:01" }] }], fetchedAt), null);
  }
  assert.equal(usMarketStatus(new Date("2026-12-24T18:05:00Z")), "盘后");
  assert.equal(usMarketStatus(new Date("2026-12-25T18:05:00Z")), "休市");
  assert.equal(inspectMinuteSignals({ ...snap, date: "2026-12-25" }, "US").count, 0);
  assert.equal(inspectMinuteSignals({ ...snap, minuteSource: undefined }, "US").count, 0);
  assert.equal(inspectMinuteSignals({ ...snap, minuteFetchedAt: date + "T20:59:00.000Z" }, "US").closed, false);
});

test("portfolio does not manufacture signal coverage across gaps, stale or missing sources", () => {
  const current = applyPortfolioSnapshot({}, snap, "US");
  assert.equal(describePortfolioFeeds(current, "US", now).minute.state, "pending", "wait for the raw day bar before publishing a close");
  const day = { date, open: 10, high: 11, low: 9, close: 10, volume: 5000 };
  const dailyHistory = { code: "AAPL", dataAt: date, priceBasis: "不复权", bars: new Map([[date, day]]), observedAt: date + " 16:00:02" };
  assert.equal(describePortfolioFeeds({ ...current, ...day, dailyHistory }, "US", now).minute.state, "close");
  const partial = applyPortfolioSnapshot({}, { ...snap, minuteCandles: [bar("09:31"), bar("09:33")] }, "US");
  assert.equal(partial.minuteSignals.count, 2);
  assert.deepEqual(partial.minuteSignals.evaluatedBars, []);
  assert.equal(buildSignalObservation("US:AAPL", "1m", partial.minuteSignals), undefined);
  assert.equal(describePortfolioFeeds(partial, "US", now).minute.state, "insufficient");
  const failed = applyPortfolioSnapshot(current, { ...snap, fetchedAt: date + "T21:02:00.000Z", minuteStatus: "error" }, "US");
  assert.equal(failed.minuteSignals, current.minuteSignals);
  assert.equal(describePortfolioFeeds(failed, "US", now).minute.state, "failed");
});

test("a gap in MSOX probes the backup without splicing provider rows or borrowing another trading day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  let backup = ["2026-12-21 22:31", "2026-12-21 22:32", "2026-12-21 22:33"];
  t.mock.method(globalThis, "fetch", async (url) => {
    const host = new URL(url).hostname;
    if (host.includes("sina.")) return Response.json([sina(date + " 09:31:00", 321), sina(date + " 09:33:00", 321)]);
    if (host.includes("searchapi.")) return Response.json({ QuotationCodeTable: { Data: [
      { Classify: "UsStock", Code: "MSOX", MktNum: "107", QuoteID: "107.MSOX" },
    ] } });
    return Response.json({ data: { code: "MSOX", market: 107, klines: backup.map(stamp => stamp + ",10,10,11,9,100,1000") } });
  });
  const request = () => loadUSMinutes("MSOX", new AbortController().signal);
  const complete = await request();
  assert.equal(complete.source, usMinuteSources.eastmoney);
  assert.deepEqual(complete.candles, session(3));
  for (const alternate of [["2026-12-21 22:32"], ["2026-12-18 22:31"]]) {
    backup = alternate;
    t.mock.timers.tick(11_000);
    const incomplete = await request();
    assert.equal(incomplete.source, usMinuteSources.sina);
    assert.deepEqual(incomplete.candles.map(row => row.volume), [321, 321]);
  }
});

test("an explicit no-trade backup can explain a primary gap without borrowing its candles", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(date + "T14:34:00Z") });
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getMinK")) return Response.json([sina(date + " 09:31:00", 321), sina(date + " 09:33:00", 321)]);
    if (String(url).includes("searchapi.")) return Response.json({ QuotationCodeTable: { Data: [
      { Classify: "UsStock", Code: "THIN", MktNum: "107", QuoteID: "107.THIN" },
    ] } });
    return Response.json({ data: { code: "THIN", market: 107, klines: [
      "2026-12-21 22:31,10,10,11,9,100,1000", "2026-12-21 22:32,10,10,10,10,0,0", "2026-12-21 22:33,10,10,11,9,100,1000",
    ] } });
  });
  const selected = await loadUSMinutes("THIN", new AbortController().signal);
  assert.equal(selected.source, usMinuteSources.eastmoney);
  assert.deepEqual(selected.noTradeMinutes, ["09:32"]);
  assert.deepEqual(selected.candles.map(row => row.volume), [100, 100]);
});

test("US regular price is isolated from the latest extended tick, including canceled LNOK prints", () => {
  const fields = Array(31).fill("0");
  Object.assign(fields, { 0: "Apple", 1: "10", 21: "14", 24: "Dec 21 04:10PM EST", 25: "Dec 21 04:00PM EST", 26: "9", 27: "52" });
  const quote = parseUSQuoteResponse('var hq_str_gb_aapl="' + fields.join(",") + '";', "AAPL", new Date("2026-12-21T21:11:00Z"));
  assert.equal(quote.price, 10);
  assert.equal(quote.usExtended.price, 14);
  assert.equal(quote.usExtended.session, "盘后");
  assert.equal(extendedQuote("LNOK", date, "07:59:00", 14, 3), undefined);
  assert.equal(extendedQuote("LNOK", "2026-12-20", "21:00:00", 14, 3), undefined);
  assert.equal(extendedQuote("AAPL", "2026-12-20", "21:00:00", 14, 3).session, "夜盘时段");
  assert.equal(extendedQuote("LNOK", date, "08:10:00", 14, 0).volumeVerified, false);
  assert.equal(extendedQuote("LNOK", date, "08:10:00", 14, 2).session, "盘前");
});

const venue = {
  symbol: "SOXL", state: "active", trading_halted: false, last_non_reg_trade_price: "39.190000",
  venue_last_non_reg_trade_time: "2026-12-29T09:16:00.123456789Z", updated_at: "2026-12-29T09:16:10Z",
  last_trade_price: "39.640000", venue_last_trade_time: "2026-12-28T21:00:00Z",
};

test("SOXL premarket route and portfolio preserve both the regular close and the precise venue trade", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(venue.updated_at) });
  const fields = Array(31).fill("0");
  Object.assign(fields, { 0: "SOXL", 1: "39.64", 21: "40", 24: "Dec 28 06:10PM EST", 25: "Dec 28 04:00PM EST", 26: "38.77" });
  let offline = false;
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("hq.sinajs.cn")) return new Response('var hq_str_gb_soxl="' + fields.join(",") + '";');
    if (String(url) === "https://api.robinhood.com/quotes/?symbols=SOXL" && !offline) return Response.json({ results: [venue] });
    return new Response("", { status: 503 });
  });
  const read = async () => (await POST(new Request("http://localhost/api/us-stock-realtime",
    { method: "POST", body: JSON.stringify({ code: "SOXL" }) }))).json();
  const snapshot = await read();
  const stock = applyPortfolioSnapshot({ date: "" }, snapshot, "US");
  assert.deepEqual([stock.price, stock.date, stock.time], [39.64, "2026-12-28", "16:00:00"]);
  assert.equal(snapshot.usExtended.tradedAt, venue.venue_last_non_reg_trade_time);
  const current = currentExtendedQuote(stock, false);
  assert.deepEqual([current.session, current.price, current.ageSeconds, current.stale], ["盘前", 39.19, 9, false]);
  assert.equal(current.fetchedAt, new Date().toISOString());
  t.mock.timers.tick(112_000);
  assert.equal(currentExtendedQuote(stock, false).stale, true);
  offline = true;
  const failed = await read();
  assert.equal(failed.price, 39.64);
  assert.equal(currentExtendedQuote(failed, false).price, null, "previous post-market print is not pre-market data");
});

test("US venue trades require an exact instrument and a valid same-session instant, even at midnight and early closes", () => {
  const read = (tradedAt, now, patch = {}, code = "SOXL") => parseUSSessionTrade(
    { results: [{ ...venue, venue_last_non_reg_trade_time: tradedAt, ...patch }] }, code, new Date(now));
  for (const [at, captured, expected] of [
    ["2026-12-29T04:59:59Z", "2026-12-29T05:00:10Z", "夜盘时段"],
    ["2026-12-28T03:59:59Z", "2026-12-28T04:00:02Z", "夜盘时段"],
    ["2026-07-01T08:00:01Z", "2026-07-01T08:00:02Z", "盘前"],
    ["2026-12-24T18:00:01Z", "2026-12-24T18:01:20Z", "盘后"],
    ["2026-12-24T18:00:00Z", "2026-12-24T18:00:04Z", undefined],
    ["2026-12-24T22:00:01Z", "2026-12-24T22:00:02Z", undefined],
    ["2026-12-29T08:59:59Z", "2026-12-29T09:00:01Z", undefined],
    ["2026-12-29T09:00:03Z", "2026-12-29T09:00:01Z", undefined],
    ["2026-12-28T05:01:00Z", "2026-12-29T05:01:00Z", undefined],
  ]) assert.equal(read(at, captured)?.session, expected, at);
  for (const patch of [{ symbol: "SOXS" }, { trading_halted: true }, { state: "inactive" }, { currency: "CAD" },
    { last_non_reg_trade_price: "0" }, { last_non_reg_trade_price: null }, { venue_last_non_reg_trade_time: null },
    { venue_last_non_reg_trade_time: "2026-12-29T09:16:00" }]) {
    assert.equal(read(venue.venue_last_non_reg_trade_time, venue.updated_at, patch), undefined);
  }
  assert.equal(read("2026-12-21T10:00:00Z", "2026-12-21T10:00:01Z", { symbol: "LNOK" }, "LNOK"), undefined);
  assert.equal(parseUSSessionTrade({ results: [venue, venue] }, "SOXL", new Date(venue.updated_at)), undefined);
});

test("no extended feed during regular hours, a hung venue cannot consume the regular quote budget", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-29T15:00:00Z") });
  t.mock.method(globalThis, "fetch", () => new Promise(() => {}));
  const read = () => fetchUSSessionTrade("SOXL", new AbortController().signal);
  assert.equal(await read(), undefined);
  assert.equal(fetch.mock.callCount(), 0);
  t.mock.timers.tick(7 * 3600_000);
  const pending = read();
  await Promise.resolve();
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(1501);
  assert.equal(await pending, undefined);
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true);
});

test("US route combines independent feeds and keeps the quote on a minute outage", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const fields = Array(31).fill("0");
  Object.assign(fields, { 0: "Apple", 1: "10", 25: "Dec 21 04:00PM EST", 26: "9" });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("hq.sinajs.cn")) return new Response('var hq_str_' + String(url).split("list=")[1] + '="' + fields.join(",") + '";');
    if (String(url).includes("getMinK?symbol=AAPL&type=1")) return new Response(JSON.stringify([sina(date + " 09:31:00")]));
    return new Response("", { status: 503 });
  });
  for (const code of ["AAPL", "MSFT"]) {
    const response = await POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ code }) }));
    const result = await response.json();
    assert.equal(result.code, code);
    assert.equal(result.price, 10);
    assert.equal(result.minuteStatus, code === "AAPL" ? "ready" : "error");
  }
});

test("sparse US sessions count missing leading, middle and trailing minutes without inventing zero trades or signals", () => {
  for (const [code, count] of [["MSOX", 291], ["LNOK", 62]]) {
    const partial = { ...snap, code, minuteCandles: snap.minuteCandles.slice(2, count + 3).filter(bar => bar.time !== "09:40") };
    const holding = applyPortfolioSnapshot({}, partial, "US");
    const summary = describeUSMinuteCoverage(partial);
    assert.ok(summary.startsWith(`本次截至美东 16:00 共 390 分钟 · 有量 ${count} 根 · 明确零成交 0 分钟 · 未知缺失 ${390 - count} 分钟`));
    assert.match(summary, /缺口 09:31–09:32、09:40、/);
    const { minute } = describePortfolioFeeds(holding, "US", now);
    assert.ok(minute.label.includes(summary));
    assert.match(minute.finality, /暂停分钟 B\/S/);
    assert.equal(holding.minuteSignals.count, count);
    assert.deepEqual(holding.minuteSignals.evaluatedBars, []);
  }
});

test("US coverage is limited to observed regular minutes and does not count duplicate or superseded zeros", () => {
  const sparse = { ...snap, time: "09:36:00", minuteFetchedAt: "2026-12-21T14:35:30Z",
    minuteCandles: [bar("09:31"), bar("09:31"), bar("09:33"), bar("09:36")],
    noTradeMinutes: ["09:29", "09:31", "09:32", "09:32", "09:36", "16:01"] };
  assert.match(describeUSMinuteCoverage(sparse), /09:35 共 5 分钟 · 有量 2 根 · 明确零成交 1 分钟 · 未知缺失 2 分钟/);
  assert.match(describeUSMinuteCoverage({ ...sparse, time: "09:31:00" }), /09:33 共 3 分钟 .*未知缺失 0 分钟/);
  const allZero = { ...snap, time: "09:32:00", minuteCandles: [], noTradeMinutes: ["09:31", "09:32"] };
  assert.match(describeUSMinuteCoverage(allZero), /有量 0 根 · 明确零成交 2 分钟 · 未知缺失 0 分钟/);
  assert.match(describeUSMinuteCoverage({ ...snap, date: "2026-12-24", fetchedAt: "2026-12-24T18:02:00Z", time: "13:00:00" }),
    /13:00 共 210 分钟 · 有量 210 根 · 明确零成交 0 分钟 · 未知缺失 0 分钟/);
  for (const overrides of [{ minuteSource: undefined }, { minuteStatus: "error" }, { minuteStatus: "empty" },
    { date: "2026-12-25" }, { minuteFetchedAt: "2026-12-20T21:00:00Z" }]) {
    assert.equal(describeUSMinuteCoverage({ ...sparse, ...overrides }), undefined);
  }
});

test("MSOX with 291 trades and 99 explicit zeros accounts for every slot but remains display only", () => {
  const sparse = { ...snap, code: "MSOX", minuteSource: usMinuteSources.eastmoney,
    minuteCandles: snap.minuteCandles.slice(99), noTradeMinutes: session(99).map(bar => bar.time) };
  const holding = applyPortfolioSnapshot({}, sparse, "US");
  const { minute } = describePortfolioFeeds(holding, "US", now);
  assert.equal(holding.minuteFetch.status, "no-trade");
  assert.match(minute.label, /有量 291 根 · 明确零成交 99 分钟 · 未知缺失 0 分钟/);
  assert.match(minute.finality, /暂停分钟 B\/S/);
  assert.equal(buildSignalObservation("US:MSOX", "1m", holding.minuteSignals), undefined);
});

test("the latest sparse sample has its own coverage even when the chart retains the previous complete snapshot", () => {
  const current = applyPortfolioSnapshot({}, snap, "US");
  const partial = applyPortfolioSnapshot(current, { ...snap, fetchedAt: date + "T21:01:00Z",
    minuteCandles: [bar("09:31"), bar("16:00")], noTradeMinutes: ["09:32"] }, "US");
  assert.equal(partial.minuteSignals, current.minuteSignals);
  assert.equal(partial.minuteFetch.status, "gap");
  assert.match(describePortfolioFeeds(partial, "US", now).minute.label, /有量 2 根 · 明确零成交 1 分钟 · 未知缺失 387 分钟.* · 保留旧值/);
  const restored = applyPortfolioSnapshot(partial, { ...snap, fetchedAt: date + "T21:02:00Z" }, "US");
  assert.equal(restored.minuteFetch.status, "ready");
  assert.equal(restored.minuteFetch.coverage, undefined);
});

test("sparse half-day ETF coverage accounts for all 210 slots and never generates a minute confirmation", () => {
  for (const [code, count] of [["AXTC", 9], ["LNOK", 25], ["MSOX", 150], ["SKHU", 146], ["SPCF", 165], ["INTW", 208]]) {
    const snapshot = { ...snap, code, date: "2026-12-24", time: "13:00:00", fetchedAt: "2026-12-24T18:02:00Z",
      minuteCandles: session(count) };
    assert.ok(describeUSMinuteCoverage(snapshot).includes("共 210 分钟 · 有量 " + count + " 根 · 明确零成交 0 分钟 · 未知缺失 " + (210 - count)));
    assert.deepEqual(inspectMinuteSignals(snapshot, "US").evaluatedBars, []);
    const earlier = { ...snapshot, time: snapshot.minuteCandles.at(-1).time + ":00" };
    assert.match(describeUSMinuteCoverage(earlier), /全盘 210 分钟/);
    assert.equal(inspectMinuteSignals(earlier, "US").minuteIssue, "gap");
  }
});

function halfDayProviders(t, code, primary, backup) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T18:02:00Z") });
  const fields = Array(31).fill("0");
  Object.assign(fields, { 0: code, 1: "10", 25: "Dec 24 01:00PM EST", 26: "9" });
  const sources = { primary, backup, calls: 0 };
  t.mock.method(globalThis, "fetch", async url => {
    const { hostname } = new URL(url);
    if (hostname === "hq.sinajs.cn") return new Response('var hq_str_gb_' + code.toLowerCase() + '="' + fields.join(",") + '";');
    if (hostname === "stock.finance.sina.com.cn") return Response.json(sources.primary);
    if (hostname === "searchapi.eastmoney.com") return Response.json({ QuotationCodeTable: { Data: [
      { Classify: "UsStock", Code: code, MktNum: "107", QuoteID: "107." + code },
    ] } });
    if (hostname !== "push2his.eastmoney.com") throw new Error("unexpected data source");
    sources.calls++;
    t.mock.timers.tick(100);
    return Response.json({ data: { code, market: 107, klines: sources.backup } });
  });
  return sources;
}

test("US route checks a truncated 9-bar half day and discloses the backup trades and zero slots", async t => {
  const primary = session(9).map(row => sina("2026-12-24 " + row.time + ":00", 321));
  halfDayProviders(t, "AXTC", primary, [
    "2026-12-24 22:39,10,10,11,9,100,1000", "2026-12-24 22:40,10,10,11,9,0,0",
    "2026-12-24 22:41,10,10,11,9,100,1000", "2026-12-25 02:00,10,10,11,9,100,1000",
    "2026-12-25 02:01,10,10,11,9,100,1000", "2026-12-24 22:42,10,10,11,9,0,500",
  ]);
  const response = await POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ code: "AXTC" }) }));
  const result = await response.json();
  assert.equal(result.minuteSource, usMinuteSources.supplemented);
  assert.equal(result.minuteCandles[8].volume, 321);
  assert.equal(result.minuteCandles.length, 11);
  assert.deepEqual(result.noTradeMinutes, ["09:40"]);
  assert.deepEqual(result.minuteSupplement, {
    primaryFetchedAt: "2026-12-24T18:02:00.000Z", fetchedAt: "2026-12-24T18:02:00.100Z",
    source: usMinuteSources.eastmoney, traded: ["09:41", "13:00"], noTrade: ["09:40"],
  });
  const holding = applyPortfolioSnapshot({}, result, "US");
  const { minute } = describePortfolioFeeds(holding, "US", new Date());
  assert.match(minute.label, /有量 11 根 · 明确零成交 1 分钟 · 未知缺失 198 分钟 · 东方财富补入有量 2 根、零成交 1 分钟/);
  assert.match(minute.finality, /双源补缺仅供查看 · 暂停分钟 B\/S/);
  assert.deepEqual(holding.minuteSignals.evaluatedBars, []);
  const otherDate = combineUSMinutes(snap, await loadUSMinutes("AXTC", new AbortController().signal));
  assert.equal(otherDate.minuteSupplement, undefined);
  assert.deepEqual(otherDate.minuteCandles, []);
});

test("a complementary 210-minute chart is visible but cannot confirm signals until one continuous source recovers", async t => {
  const full = session(210).map(row => sina("2026-12-24 " + row.time + ":00"));
  const feeds = halfDayProviders(t, "SPCF", full.filter((_, index) => index !== 1), [
    "2026-12-24 22:31,10,10,11,9,100,1000", "2026-12-24 22:32,10,10,11,9,200,2000",
  ]);
  const stock = { market: "US", code: "SPCF" };
  const feed = createRealtimeFeed((url, options) => POST(new Request("http://localhost" + url, options)));
  let view;
  feed.subscribe(stock, current => { view = current; });
  const read = () => feed.request(stock, new AbortController().signal);
  await read();
  assert.equal(view.partialMinutes, true);
  const display = inspectMinuteSignals(view.minutes, "US");
  assert.equal(display.count, 210);
  assert.equal(display.candles[1].volume, 200);
  assert.equal(display.minuteIssue, "supplemented");
  assert.equal(display.closed, false);
  assert.deepEqual(display.evaluatedBars, []);
  assert.equal(buildSignalObservation("US:SPCF", "1m", display), undefined);
  feeds.primary = full;
  t.mock.timers.tick(300_000);
  const restored = inspectMinuteSignals(await read(), "US", display);
  assert.equal(restored.closed, true);
  assert.equal(restored.minuteIssue, undefined);
  assert.equal(feeds.calls, 1, "the full regular session no longer requires a fallback");
  const saved = buildSignalObservation("US:SPCF", "1m", restored);
  assert.equal(parseSignalObservations([{ ...saved, source: usMinuteSources.supplemented }], saved.observedAt), null);
});

test("disagreeing overlapping closes never splice and a partial backup cannot overwrite explicit zeros", async t => {
  const feeds = halfDayProviders(t, "SKHU", [
    sina("2026-12-24 09:31:00"), { ...sina("2026-12-24 09:32:00", 0), a: 0 }, sina("2026-12-24 09:34:00"),
  ], [
    "2026-12-24 22:31,10,10.05,11,9,100,1000", "2026-12-24 22:32,10,10,11,9,100,1000",
    "2026-12-24 22:33,10,10,11,9,100,1000",
  ]);
  const read = () => loadUSMinutes("SKHU", new AbortController().signal);
  const rejected = await read();
  assert.equal(rejected.source, usMinuteSources.sina);
  assert.match(rejected.minuteBackupNote, /09:31 收价不符（10.05 \/ 10），未补入/);
  feeds.backup[0] = "2026-12-24 22:31,10,10,11,9,100,1000";
  t.mock.timers.tick(300_000);
  const filled = await read();
  assert.deepEqual(filled.minuteSupplement.traded, ["09:33"]);
  assert.deepEqual(filled.noTradeMinutes, ["09:32"]);
  assert.deepEqual(filled.candles.map(bar => bar.time), ["09:31", "09:33", "09:34"]);
});

test("the trend endpoint can explain empty slots when Eastmoney K is down without converting carried prices to trades", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(date + "T14:38:30Z") });
  const ticker = "LNOK";
  let requested = 0;
  t.mock.method(globalThis, "fetch", async url => {
    const { hostname } = new URL(url);
    if (hostname === "stock.finance.sina.com.cn") return Response.json([sina(date + " 09:31:00"), sina(date + " 09:32:00")]);
    if (hostname === "searchapi.eastmoney.com") return Response.json({ QuotationCodeTable: { Data: [
      { Classify: "UsStock", Code: ticker, MktNum: "107", QuoteID: "107." + ticker },
    ] } });
    if (hostname === "push2his.eastmoney.com") return new Response("", { status: 503 });
    requested++;
    return Response.json({ data: { market: 107, code: ticker, trends: [
      "2026-12-21 22:31,10,10,11,9,100,1000,10", "2026-12-21 22:33,10,10,10,10,0,0,10",
      "2026-12-21 22:34,10,10,10,10,1,0,10", "2026-12-21 22:35,10,10,10,10,,,10",
      "2026-12-21 22:36,10,10,11,9,100,1000,10", "2026-12-21 22:39,10,10,11,9,100,1000,10",
    ] } });
  });
  const quote = { ...snap, code: ticker, time: "09:38:00", fetchedAt: new Date().toISOString() };
  const minutes = await loadUSMinutes(ticker, new AbortController().signal, Promise.resolve(quote));
  assert.equal(requested, 1, "an intraday prefix trails the observed quote by more than two minutes");
  assert.deepEqual(minutes.minuteSupplement.traded, ["09:36"]);
  assert.deepEqual(minutes.minuteSupplement.noTrade, ["09:33"]);
  assert.equal(minutes.minuteSupplement.source, usMinuteSources.eastmoneyTrends);
  assert.match(describeUSMinuteCoverage(combineUSMinutes(quote, minutes)), /有量 3 根 · 明确零成交 1 分钟 · 未知缺失 4 分钟/);
});
