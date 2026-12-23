import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../app/api/us-stock-realtime/route.ts";
import { applyPortfolioSnapshot } from "../app/features/portfolio/quoteSnapshot.ts";
import { describePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";
import { auditSignalObservation, describeSignalCoverage } from "../app/lib/holdingSignalCoverage.ts";
import { parseSignalObservations } from "../app/lib/holdingSignalStore.ts";
import { buildSignalObservation } from "../app/lib/holdingSignalTimeline.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";
import { combineUSMinutes, loadUSMinutes, parseEastmoneyUSMinutes, parseSinaUSMinutes } from "../app/lib/usMinuteMarket.ts";
import { extendedQuote, usDataAge, usMinuteSources } from "../app/lib/usMinuteSession.ts";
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

test("US route combines independent feeds and keeps the quote on a minute outage", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const fields = Array(31).fill("0");
  Object.assign(fields, { 0: "Apple", 1: "10", 25: "Dec 21 04:00PM EST", 26: "9" });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("hq.sinajs.cn")) return new Response('var hq_str_gb_aapl="' + fields.join(",") + '";');
    if (String(url).includes("getMinK?symbol=AAPL&type=1")) return new Response(JSON.stringify([sina(date + " 09:31:00")]));
    return new Response("", { status: 503 });
  });
  for (const code of ["AAPL", "MSFT"]) {
    const response = await POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ code }) }));
    const result = await response.json();
    assert.equal(result.price, 10);
    assert.equal(result.minuteStatus, code === "AAPL" ? "ready" : "error");
  }
});
