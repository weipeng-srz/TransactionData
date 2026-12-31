import assert from "node:assert/strict";
import test from "node:test";
import { POST as lookupRoute } from "../app/api/local-stock-lookup/route.ts";
import { POST as realtimeRoute } from "../app/api/realtime-market/route.ts";
import { parseCsvRecords } from "../app/lib/csv.ts";
import { lookupStock, lookupStockCandidates, stockCandidates } from "../app/lib/stockLookup.ts";
import { normalizeRealtimeRequest, fetchRealtimeSnapshot, fetchPortfolioMinuteFallback, parseMinuteKlineResponse, parseQuoteResponse, parseTencentQuoteResponse } from "../app/lib/realtimeMarket.ts";
import { normalizeRemoteMarketRequest, fetchRemoteMarketCsv, parseTencentMarketProfile } from "../app/lib/remoteMarket.ts";
import { buildDailyTradesCsv, fetchDailyTradesCsv, normalizeDailyTradesRequest, parseTencentDailyTradePage, readDailyTradesMetadata } from "../app/lib/dailyTrades.ts";
import { fetchHoldingTurnoverReport } from "../app/lib/holdingTurnoverSource.ts";

const code = "000001";
const bank = { Code: code, Name: "Bank", Classify: "AStock", QuoteID: "0.000001" };

test("a six-digit lookup never relabels another symbol or a mismatched exchange as the requested stock", async t => {
  const payload = { QuotationCodeTable: { Data: [
    { ...bank, Code: "600000", QuoteID: "1.600000" },
    { ...bank, QuoteID: "0.000002" },
    { ...bank, QuoteID: "1.000001" },
  ] } };
  t.mock.method(globalThis, "fetch", async input => String(input).includes("sinajs")
    ? new Response('var trendsight="Other,11,000001,sh000001,Other;";')
    : Response.json(payload));
  assert.deepEqual(stockCandidates(payload, code), []);
  await assert.rejects(lookupStock(code), /没有找到/);
  assert.deepEqual(await lookupStockCandidates("Bank"), [{ code: "600000", name: "Bank" }]);
});

test("a parent deadline ends even a non-cooperative lookup response body", async t => {
  const controller = new AbortController();
  let bodySignal;
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (_, { signal }) => new Response(new ReadableStream({
    pull() { bodySignal = signal; started.resolve(); return pending.promise; },
  })));
  const lookup = lookupStock(code, controller.signal);
  await started.promise;
  controller.abort();
  try {
    assert.equal(bodySignal.aborted, true);
    await assert.rejects(lookup, { name: "AbortError" });
  } finally {
    pending.resolve(JSON.stringify({ QuotationCodeTable: { Data: [bank] } }));
  }
});


const date = "2026-08-17";
const fixed = new Date(date + "T07:05:00Z");
const quote = (symbol = "sz000001", extras = {}) => {
  const fields = Array(33).fill("");
  Object.assign(fields, { 0: "Bank", 1: "10", 2: "9", 3: "11", 4: "12", 5: "9", 8: "100", 9: "1050", 30: date, 31: "15:00:00" }, extras);
  return new Response(`var hq_str_${symbol}="${fields.join(",")}";`);
};
function tencent(symbol = "sz000001", extras = {}) {
  const fields = Array(80).fill("");
  Object.assign(fields, { 1: "Bank", 2: code, 3: "10", 4: "9", 5: "10", 6: "1", 30: "20260817150000", 33: "12", 34: "9", 35: "10/1/1000", 72: "10000" }, extras);
  return `v_${symbol}="${fields.join("~")}";`;
}

test("mismatched Sina quotes use a verified Tencent fallback. Neither provider can relabel a different stock", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  let secondary = tencent();
  t.mock.method(globalThis, "fetch", async input => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") return quote("sh000001");
    if (host === "qt.gtimg.cn") return new Response(secondary);
    return new Response("", { status: 502 });
  });
  const backup = await fetchRealtimeSnapshot(code);
  assert.match(backup.source, /腾讯/);
  assert.equal(backup.price, 10);
  for (secondary of [tencent("sh000001"), tencent("sz000001", { 2: "000002" })]) {
    await assert.rejects(fetchRealtimeSnapshot(code), /代码|证券/);
  }
});

test("no opening or previous close substitutes for a missing last quote. Reject impossible clocks and contradictory OHLC", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  for (const fields of [{ 3: "" }, { 3: "0" }, { 30: "2026-02-30" }, { 31: "16:60:00" }, { 4: "9" }]) {
    const body = await quote("sz000001", fields).text();
    assert.throws(() => parseQuoteResponse(body));
  }
  for (const fields of [{ 3: "0" }, { 30: "20260817250000" }, { 30: "20260818150000" }, { 34: "10.25" }]) {
    assert.throws(() => parseTencentQuoteResponse(tencent("sz000001", fields)));
  }
});

test("a valid quote survives wrong-market, failed or wrong-symbol backup minutes without acquiring false close evidence", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  let data;
  t.mock.method(globalThis, "fetch", async input => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") return quote();
    if (host.includes("eastmoney")) return Response.json({ rc: 0, data });
    return new Response("", { status: 502 });
  });
  for (const metadata of [{ code: "000002" }, { code, market: 1 }]) {
    data = { ...metadata, klines: [date + " 15:00,10,11,12,9,1,1050"] };
    const result = await fetchRealtimeSnapshot(code);
    assert.equal(result.price, 11);
    assert.equal(result.minuteStatus, "error");
    assert.deepEqual(result.minuteCandles, []);
  }
  data = { code, market: 0, klines: [date + " 15:00,10,11,12,9,1,1050"] };
  assert.equal((await fetchRealtimeSnapshot(code)).minuteStatus, "ready");
});

test("an invalid minute price range and a non-boundary timestamp cannot certify the last minute", () => {
  const row = { day: date + " 15:00:00", open: 10, close: 11, low: 9, high: 12, volume: 100, amount: 1050 };
  const rows = [row, { ...row, day: date + " 15:00:45" }, { ...row, low: 12 }, { ...row, high: 10 }];
  assert.equal(parseMinuteKlineResponse(JSON.stringify(rows)).length, 1);
});

const historyRequest = { code, days: 20, kind: "stock" };
const validDay = { day: date, open: "10", high: "12", low: "9", close: "11", volume: "100" };
function mockHistory(t, bars, delayName = false) {
  t.mock.method(globalThis, "fetch", async input => {
    const url = String(input);
    if (url.includes("qfq.js")) return Response.json({ data: [] });
    if (url.includes("getKLineData")) return Response.json(bars);
    if (url.includes("qt.gtimg.cn")) return new Response(tencent());
    if (delayName) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(2000);
    }
    return Response.json({ QuotationCodeTable: { Data: [bank] } });
  });
}

test("a slow name lookup cannot move the CN daily observation past 15:00", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(date + "T06:59:59.000Z") });
  mockHistory(t, [validDay], true);
  const csv = await fetchRemoteMarketCsv(historyRequest);
  assert.match(csv, /采集时间=2026-08-17T06:59:59.000Z/);
  assert.equal(new Date().toISOString(), "2026-08-17T07:00:01.000Z");
});

test("reject ambiguous days, impossible calendar dates, impossible prices or blank volumes before aggregating historical prices", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  const bars = [];
  mockHistory(t, bars);
  for (const changes of [{ high: "10.5" }, { volume: "" }, { volume: "-2" }, { open: null }, { day: "2026-02-30" }, { day: "2026-08-18" }, { day: "2026-08-16" }, { symbol: "sh000001" }, { code: "000002" }]) {
    bars.splice(0, bars.length, { ...validDay, ...changes });
    await assert.rejects(fetchRemoteMarketCsv(historyRequest));
  }
  bars.splice(0, bars.length, validDay, { ...validDay, close: "9" });
  await assert.rejects(fetchRemoteMarketCsv(historyRequest));
  assert.equal(parseTencentMarketProfile(tencent("sh000001"), code), null);
  assert.equal(parseTencentMarketProfile(tencent("sz000001", { 30: "20260230150000" }), code), null);
});

const request = { code, name: "Bank", date, previousClose: 10 };
const timeline = 'v_detail_time_sz000001=[20260817,"09:25:00~09:33:24|09:33:27~09:36:54"]';
const page = (index, value, symbol = "sz000001") => `v_detail_data_${symbol}=[${index},"${value}"]`;
const first = page(0, "0/09:25:00/11.20/0.09/10/11200/B");
const second = page(1, "1/09:33:27/11.21/0.01/10/11210/B");
function mockTrades(t, fixture) {
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.searchParams.get("action") === "timeline") return new Response(fixture.timeline ?? timeline);
    if (url.searchParams.get("action") === "data") return new Response(url.searchParams.get("p") === "0" ? first : fixture.second ?? second);
    return fixture.primary ? Response.json(fixture.primary) : new Response("", { status: 503 });
  });
}

test("empty, wrong-stock or unusable primary trades trigger the dated Tencent fallback", async t => {
  const fixture = {};
  mockTrades(t, fixture);
  for (const item of [{ details: [] }, { code: "000002" }, { details: ["09:30:03,11.19,,1,1"] }, { details: ["29:30:03,11.19,10,1,1"] }]) {
    fixture.primary = { rc: 0, data: { code, prePrice: 10, details: ["09:30:03,11.19,10,1,1"], ...item } };
    const csv = await fetchDailyTradesCsv(request);
    assert.match(csv, /腾讯公开Level-1/);
    assert.match(csv, /09:33:27,2,000001/);
  }
});

test("no partial L1 export from the wrong timeline, duplicate or empty pages, or a missing source amount", async t => {
  const fixture = { timeline: timeline.replace("sz000001", "sz000002") };
  mockTrades(t, fixture);
  await assert.rejects(fetchDailyTradesCsv(request));
  fixture.timeline = timeline;
  for (fixture.second of [first, page(1, ""), second.replace("sz000001", "sz000002"), second.replace("/11210/", "//")]) {
    await assert.rejects(fetchDailyTradesCsv(request));
  }
  assert.throws(() => normalizeDailyTradesRequest({ ...request, date: "2026-02-30" }), /日期/);
});

test("a stuck primary quote body does not indefinitely block Tencent fallback or later refreshes", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: fixed });
  let stuck = true;
  const started = Promise.withResolvers();
  const body = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async input => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") return stuck
      ? new Response(new ReadableStream({ pull() { started.resolve(); return body.promise; } })) : quote();
    if (host === "qt.gtimg.cn") return new Response(tencent());
    return new Response("", { status: 502 });
  });
  const job = fetchRealtimeSnapshot(code);
  await started.promise;
  t.mock.timers.tick(10_001);
  await new Promise(resolve => setImmediate(resolve));
  // Release even a broken implementation to avoid leaving dangling work.
  body.resolve(await quote().arrayBuffer());
  assert.match((await job).source, /腾讯/);
  stuck = false;
  assert.match((await fetchRealtimeSnapshot(code)).source, /新浪/);
});

test("a conflicting adjustment, a different stock's factor file, or a truncated one cannot establish the price basis", async t => {
  const fixture = { body: "" };
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input).includes("qfq.js")) return new Response(fixture.body);
    if (String(input).includes("getKLineData")) return Response.json([validDay]);
    return new Response("", { status: 503 });
  });
  for (fixture.body of [
    'var sz000002qfq={"total":1,"data":[{"d":"1900-01-01","f":"1"}]}',
    'var sz000001qfq={"total":2,"data":[{"d":"1900-01-01","f":"1"}]}',
    'var sz000001qfq={"total":2,"data":[{"d":"1900-01-01","f":"1"},{"d":"1900-01-01","f":"2"}]}',
  ]) {
    await assert.rejects(fetchRemoteMarketCsv(historyRequest), /前复权/);
  }
  fixture.body = 'var sz000001qfq={"total":1,"data":[{"d":"1900-01-01","f":"1"}]}';
  assert.match(await fetchRemoteMarketCsv(historyRequest), /前复权因子=1\.0000000000/);
});


test("the full turnover report can retry a transient missing float before its minute cache expires", async t => {
  const now = new Date(date + "T01:35:30Z");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.hostname === "qt.gtimg.cn") {
      if (++calls === 1) throw new Error("transient");
      return new Response(tencent("sz000001", { 30: "20260817093520" }));
    }
    if (url.hostname === "quotes.sina.cn") return Response.json([{ day: date + " 09:35:00", close: 10, amount: 5000, volume: 500 }]);
    return Response.json({ success: true, result: { data: [] } });
  });
  const before = await fetchHoldingTurnoverReport(code, now);
  assert.equal(before.turnover.turnoverPct, null);
  assert.match(before.profileError, /腾讯/);
  const after = await fetchHoldingTurnoverReport(code, now);
  assert.equal(after.turnover.turnoverPct, 5);
  assert.equal(calls, 2);
});

test("a fast industry response without usable prices cannot preempt a slower same-cutoff series", async t => {
  const now = new Date(date + "T01:35:30Z");
  t.mock.method(globalThis, "fetch", async url => {
    if (url.hostname === "qt.gtimg.cn") return new Response("", { status: 503 });
    if (url.hostname === "quotes.sina.cn") return Response.json([{ day: date + " 09:35:00", close: 10, amount: 5000, volume: 500 }]);
    if (url.hostname.startsWith("datacenter")) {
      const data = url.searchParams.get("filter").includes("SECUCODE")
        ? [{ SECUCODE: "000002.SZ", BOARD_CODE_BK_2LEVEL: "BK1000", BOARD_NAME_2LEVEL: "行业" }] : [];
      return Response.json({ success: true, result: { data } });
    }
    if (url.hostname.startsWith("7.")) {
      await new Promise(resolve => setImmediate(resolve));
      return Response.json({ data: { code: "BK1000", trends: ["2026-08-14 15:00,0,100", date + " 09:35,0,105"] } });
    }
    return Response.json({ data: { code: "BK1000", trends: ["2026-08-14 15:00,0,100", date + " 09:35,0,-"] } });
  });
  const result = await fetchHoldingTurnoverReport("000002", now);
  assert.equal(result.industry?.changePct.toFixed(1), "5.0");
});

test("conflicting CN venue markers, Beijing stocks and Shenzhen indexes cannot become Shanghai or Shenzhen stock quotes", () => {
  for (const value of ["sh000001", "600519.SZ", "sz000001.sh", "920001", "430047", "831087", "399001", "200012", "900901"]) {
    assert.throws(() => normalizeRemoteMarketRequest({ code: value }));
    assert.throws(() => normalizeRealtimeRequest({ code: value }));
    assert.throws(() => normalizeDailyTradesRequest({ code: value, date }));
  }
  assert.equal(normalizeRealtimeRequest({ code: "510300.sh" }).code, "510300");
  assert.equal(normalizeRealtimeRequest({ code: "sz159915" }).code, "159915");
  assert.equal(normalizeRemoteMarketRequest({ code: "399006.SZ", kind: "index" }).code, "399006");
  assert.throws(() => normalizeRemoteMarketRequest({ code: "600519", kind: "index" }));
});

test("a quote ahead of its own capture time switches feeds even if the minute response arrives after that time", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(date + "T06:59:58Z") });
  t.mock.method(globalThis, "fetch", async input => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") return quote();
    if (host === "qt.gtimg.cn") return new Response(tencent());
    if (host === "quotes.sina.cn") {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(3000);
    }
    return new Response("", { status: 502 });
  });
  const snapshot = await fetchRealtimeSnapshot(code);
  assert.match(snapshot.source, /腾讯/);
  assert.equal(snapshot.fetchedAt, date + "T07:00:01.000Z");
});

test("a stuck L1 body leaves time to fall back, and a bad page cancels sibling requests", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  let pending;
  let broken = false;
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = new URL(input);
    if (url.hostname === "qt.gtimg.cn") return new Response("", { status: 503 });
    if (url.searchParams.get("action") === "timeline") return new Response(timeline);
    if (url.searchParams.get("action") === "data") {
      if (url.searchParams.get("p") === "0") return new Response(broken ? "invalid" : first);
      if (!broken) return new Response(second);
      pending = signal;
      return new Promise(() => {});
    }
    if (broken) return new Response("", { status: 502 });
    return new Response(new ReadableStream({ pull() { started.resolve(); return new Promise(() => {}); } }));
  });
  const job = fetchDailyTradesCsv(request);
  await started.promise;
  t.mock.timers.tick(8001);
  assert.match(await job, /腾讯公开Level-1/);
  broken = true;
  await assert.rejects(fetchDailyTradesCsv(request), /腾讯成交明细/);
  assert.equal(pending.aborted, true);
});

test("a Tencent fallback can use the current request's healthy Sina series, preserving its own earlier capture", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  let barDate = date;
  t.mock.method(globalThis, "fetch", async input => {
    const host = new URL(input).hostname;
    if (host === "quotes.sina.cn") return Response.json([{ day: barDate + " 15:00:00", open: 10, high: 10, low: 10, close: 10, volume: 100, amount: 1000 }]);
    if (host === "qt.gtimg.cn") {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(2000);
      return new Response(tencent());
    }
    return new Response("", { status: 503 });
  });
  const backup = await fetchRealtimeSnapshot(code);
  assert.match(backup.source, /腾讯/);
  assert.equal(backup.minuteSource, "新浪分钟 K");
  assert.equal(backup.minuteStatus, "ready");
  assert.equal(backup.minuteFetchedAt, fixed.toISOString());
  assert.equal(backup.fetchedAt, date + "T07:05:02.000Z");
  barDate = "2026-08-14";
  const wrongDay = await fetchRealtimeSnapshot(code);
  assert.equal(wrongDay.minuteStatus, "error");
  assert.deepEqual(wrongDay.minuteCandles, []);
});

test("malformed levels cannot count as a complete book; genuine explicit zero levels retain their original numbers", async () => {
  const sina = await quote("sz000001", { 10: "", 11: "10", 12: "0", 13: "0", 14: "300", 15: "9.95" }).text();
  const qq = tencent("sz000001", { 9: "10", 10: "N/A", 11: "0", 12: "0", 13: "9.95", 14: "3" });
  for (const snapshot of [parseQuoteResponse(sina), parseTencentQuoteResponse(qq)]) {
    assert.deepEqual(snapshot.bids, [{ level: 2, price: 0, volume: 0 }, { level: 3, price: 9.95, volume: 300 }]);
  }
});

test("duplicated Eastmoney records or repeated Tencent records under different page numbers cannot inflate L1 totals", async t => {
  const fixture = { primary: { rc: 0, data: { code, prePrice: 10, details: Array(2).fill("09:30:03,11.19,10,1,1") } } };
  mockTrades(t, fixture);
  assert.match(await fetchDailyTradesCsv(request), /腾讯公开Level-1/);
  fixture.second = first.replace("[0,", "[1,");
  await assert.rejects(fetchDailyTradesCsv(request));
});

function post(body, signal) {
  return new Request("https://example.test/", { method: "POST", body: JSON.stringify(body), signal });
}

test("lookup distinguishes a real empty table from provider error envelopes and rejects wrong venues before requesting", async t => {
  let response;
  const calls = t.mock.method(globalThis, "fetch", async input => String(input).includes("sinajs")
    ? new Response("<html>blocked</html>") : Response.json(response));
  assert.equal((await lookupRoute(post({ query: "sh000001" }))).status, 400);
  assert.equal(calls.mock.calls.length, 0);
  for (response of [{ success: false }, { QuotationCodeTable: { Status: 1, Data: [] } }]) {
    assert.equal((await lookupRoute(post({ query: code }))).status, 502);
    assert.equal((await lookupRoute(post({ query: "Bank", multiple: true }))).status, 502);
  }
  response = { QuotationCodeTable: { Status: 0, Data: null, TotalCount: 0 } };
  assert.equal((await lookupRoute(post({ query: code }))).status, 404);
  assert.deepEqual(await (await lookupRoute(post({ query: code, multiple: true }))).json(), []);
  response = { QuotationCodeTable: { Data: [bank, { ...bank, Code: "600000", Name: "Other", QuoteID: "1.600000" }] } };
  assert.equal((await (await lookupRoute(post({ query: "sh600000" }))).json()).code, "600000");
});

test("aborting a realtime HTTP request releases its own providers and cannot return its quote to the next request", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const controller = new AbortController();
  const signals = [];
  let fallbackCalls = 0;
  let checkCalls = 0;
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") {
      signals.push(signal);
      if (signals.length === 1) { started.resolve(); return gate.promise; }
      return quote();
    }
    if (host === "qt.gtimg.cn") {
      checkCalls++;
      assert.equal(signals.length, 2);
      return new Response(tencent("sz000001", { 3: "11", 35: "11/1/1050" }));
    }
    if (host !== "quotes.sina.cn") fallbackCalls++;
    return Response.json([{ day: date + " 15:00:00", open: 10, high: 11, low: 9, close: 11, volume: 100, amount: 1000 }]);
  });
  const old = realtimeRoute(post({ code, includeMinuteFallback: true }, controller.signal)).catch(() => {});
  await started.promise;
  controller.abort();
  const current = realtimeRoute(post({ code }));
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve(quote("sz000001", { 3: 10 }));
  await old;
  const latest = await (await current).json();
  assert.equal(latest.price, 11);
  assert.equal(latest.crossCheck.status, "matched");
  assert.equal(checkCalls, 1, "only the fresh request cross-checks the quote");
  assert.equal(signals[0].aborted, true);
  assert.equal(fallbackCalls, 0);
});

test("Tencent share-vs-lot selection uses the quoted price range when a rounded turnover field conflicts", () => {
  const base = { 6: "800925", 33: "12.13", 34: "12.01", 3: "12.06", 5: "12.05", 35: "12.06/800925/968212327",
    38: "0.01", 72: "19405684991" };
  const body = tencent("sz000001", base);
  assert.equal(parseTencentQuoteResponse(body).volume, 80092500);
  const zero = tencent("sz000001", { ...base, 38: "0.00" });
  assert.equal(parseTencentMarketProfile(zero, code).quotedTurnoverPct, 0);
  assert.throws(() => parseTencentQuoteResponse(tencent("sz000001", { ...base, 6: "-1" })));
});

test("a stuck or wrong-stock sector lookup cannot pin a missing industry for six hours", async t => {
  const now = new Date(date + "T01:35:30Z");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.hostname === "quotes.sina.cn") return Response.json([{ day: date + " 09:35:00", close: 10, amount: 5000, volume: 500 }]);
    if (url.hostname === "qt.gtimg.cn") return new Response("", { status: 503 });
    if (url.hostname.startsWith("datacenter")) {
      const data = url.searchParams.get("filter").includes("SECUCODE")
        ? [{ SECUCODE: ++calls === 1 ? "000001.SZ" : "000003.SZ", BOARD_CODE_BK_2LEVEL: "BK1001", BOARD_NAME_2LEVEL: "行业" }] : [];
      return Response.json({ success: true, result: { data } });
    }
    return Response.json({ data: { code: "BK1001", trends: ["2026-08-14 15:00,0,100", date + " 09:35,0,105"] } });
  });
  const before = await fetchHoldingTurnoverReport("000003", now);
  const after = await fetchHoldingTurnoverReport("000003", now);
  assert.equal(before.industryFailed, true);
  assert.equal(after.industryName, "行业");
  assert.equal(calls, 2);
});

test("without an opening reference, the first L1 change is blank and a quoted multiline name cannot break metadata", () => {
  const trades = parseTencentDailyTradePage(page(0, "0/09:25:00/11.20//21048/23573760/B|1/09:30:03/11.19//8879/9942002/S"));
  const output = buildDailyTradesCsv({ ...request, name: "平安\n银行", previousClose: null }, {
    code, trades, previousClose: null, source: "腾讯", recordKind: "aggregate", granularity: "3s", tradeCountBasis: "未提供", amountBasis: "源金额",
  });
  const records = parseCsvRecords(output);
  assert.equal(records[2][6], "");
  assert.equal(records[3][6], "-0.010");
  assert.equal(readDailyTradesMetadata(output).source, "腾讯");
});

test("a faster sparse minute-only response cannot displace a complete live series", async t => {
  const now = new Date(date + "T01:35:30Z");
  const bars = ["09:31", "09:32", "09:33", "09:34", "09:35"].map(time => ({
    day: date + " " + time + ":00", open: 10, high: 11, low: 9, close: 10, amount: 1000, volume: 100,
  }));
  t.mock.method(globalThis, "fetch", async input => {
    if (new URL(input).hostname.includes("eastmoney")) return Response.json({ data: {
      code, market: 0, klines: [date + " 09:31,10,10,11,9,1,1000"],
    } });
    await new Promise(resolve => setImmediate(resolve));
    return Response.json(bars);
  });
  const result = await fetchPortfolioMinuteFallback(code, now);
  assert.equal(result.minuteSource, "新浪分钟 K");
  assert.equal(result.minuteCandles.length, 5);
});

test("late or prior-day Sina quotes try a newer Tencent observation only with same-request evidence of later trading", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(date + "T02:00:30Z") });
  let primaryTime = "09:31:00";
  let primaryDate = date;
  let fallback = "20260817100015";
  let calls = 0;
  t.mock.method(globalThis, "fetch", async input => {
    const host = new URL(input).hostname;
    if (host === "hq.sinajs.cn") return quote("sz000001", { 30: primaryDate, 31: primaryTime });
    if (host === "qt.gtimg.cn") {
      calls++;
      return fallback ? new Response(tencent("sz000001", { 30: fallback })) : new Response("", { status: 503 });
    }
    if (host === "quotes.sina.cn") return Response.json([{ day: date + " 10:00:00", open: 10, low: 9, high: 11, close: 10, volume: 100 }]);
    return new Response("", { status: 503 });
  });
  assert.equal((await fetchRealtimeSnapshot(code)).time, "10:00:15");
  primaryDate = "2026-08-14";
  assert.equal((await fetchRealtimeSnapshot(code)).date, date);
  primaryDate = date;
  fallback = "20260817093000";
  assert.equal((await fetchRealtimeSnapshot(code)).time, primaryTime);
  fallback = "";
  assert.equal((await fetchRealtimeSnapshot(code)).time, primaryTime);
  primaryTime = "10:00:00";
  assert.equal((await fetchRealtimeSnapshot(code)).time, primaryTime);
  assert.equal(calls, 4);
});

test("exact-code lookup switches to verified Sina stock rows only on an unusable primary", async t => {
  let primary = { result: { unrelated: [] } };
  let secondary = 'var trendsight="foo,11,600001,sh600001,Other;bar,11,000001,sh000001,Index;sz000001,11,000001,sz000001,Bank;";';
  let extra = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.hostname === "searchapi.eastmoney.com") return Response.json(primary);
    assert.equal(url.hostname, "suggest3.sinajs.cn");
    assert.equal(url.searchParams.get("key"), code);
    extra++;
    return new Response(secondary);
  });
  assert.deepEqual(await lookupStockCandidates(code), [{ code, name: "Bank" }]);
  assert.deepEqual(await lookupStock(code), { code, name: "Bank" });
  assert.equal(extra, 2);
  primary = { QuotationCodeTable: { Data: [bank] } };
  assert.deepEqual(await lookupStock(code), { code, name: "Bank" });
  assert.equal(extra, 2);
  primary = { QuotationCodeTable: { Data: [] } };
  secondary = 'var trendsight="Other,11,600000,sh600000,Other;Index,11,000001,sh000001,Index;";';
  assert.deepEqual(await lookupStockCandidates(code), []);
  primary = { success: false };
  await assert.rejects(lookupStockCandidates(code), /异常数据/);
});

test("lookup refuses compound identity fields and prefers the primary official name on duplicate suggestions", async t => {
  const compound = ["Code", "QuoteID", "Name"].map(field => ({ ...bank, [field]: [bank[field]] }));
  assert.deepEqual(stockCandidates({ QuotationCodeTable: { Data: compound } }, code), []);
  t.mock.method(globalThis, "fetch", async url => url.hostname === "searchapi.eastmoney.com"
    ? Response.json({ QuotationCodeTable: { Data: [bank] } })
    : new Response('var trendsight="Bank,11,000001,sz000001,Old Name;";'));
  assert.deepEqual(await lookupStockCandidates("Bank"), [{ code, name: "Bank" }]);
});

test("CN daily data retains prior history but excludes a pre-auction bar until 09:25 Shanghai time", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(date + "T01:24:59Z") });
  const prior = { ...validDay, day: "2026-08-14" };
  mockHistory(t, [validDay, prior]);
  const prices = async () => parseCsvRecords(await fetchRemoteMarketCsv(historyRequest))
    .filter(row => /^\d{4}-/.test(row[0])).map(row => row[0]);
  assert.deepEqual(await prices(), Array(4).fill(prior.day));
  t.mock.timers.tick(1000);
  assert.deepEqual(await prices(), [...Array(4).fill(prior.day), ...Array(4).fill(date)]);
});

test("CN factor evidence rejects foreign symbols, other adjustments, coerced dates and factors that serialize as zero", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  let source;
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input).includes("qfq.js")) return new Response(source);
    if (String(input).includes("getKLineData")) return Response.json([validDay]);
    return new Response("", { status: 503 });
  });
  const factors = (id, d = "1900-01-01", f = 1) => "var " + id + " = " + JSON.stringify({ data: [{ d, f }] }) + ";";
  for (source of [factors("SH600000qfq"), factors("sz000001hfq"), factors("SOXL_qfq"),
    factors("sz000001qfq", ["1900-01-01"]), factors("sz000001qfq", undefined, "1e-13")]) {
    await assert.rejects(fetchRemoteMarketCsv(historyRequest), /前复权因子/);
  }
  source = factors("SZ000001qfq", "1900-01-01", "1.25") + " /* signature */";
  assert.match(await fetchRemoteMarketCsv(historyRequest), /前复权因子=1\.2500000000/);
});

test("explicit factor identities must match at file and event level even without a symbol wrapper", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: fixed });
  let payload;
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input).includes("qfq.js")) return Response.json(payload);
    if (String(input).includes("getKLineData")) return Response.json([validDay]);
    return new Response("", { status: 503 });
  });
  const row = { d: "1900-01-01", f: "9" };
  for (payload of [{ symbol: "sh600000", data: [row] }, { code: "000001.SH", data: [row] },
    { symbol: "sz000001", data: [{ ...row, symbol: "sh600000" }] },
    { data: [{ ...row, code: "600000" }] }]) {
    await assert.rejects(fetchRemoteMarketCsv(historyRequest), /前复权因子证券代码/);
  }
  for (payload of [{ data: [row] }, { code, data: [{ ...row, symbol: "000001.SZ" }] }]) {
    assert.match(await fetchRemoteMarketCsv(historyRequest), /前复权因子=9\.0000000000/);
  }
});
