import assert from "node:assert/strict";
import test from "node:test";

import { GET } from "../app/api/global-indexes/route.ts";
import { equitySessionClose, equitySessionLabel, previousEquitySessions } from "../app/lib/equitySessions.ts";
import {
  analyzeShanghaiIndexHistory, fetchGlobalIndexFeed, GLOBAL_INDEXES,
  parseFearGaugeQuotes, parseGlobalIndexResponse, parseShanghaiIndexHistory, parseVixHistoryCsv, summarizeIndexBreadth,
} from "../app/lib/globalIndexes.ts";
import { parseUSMarketResponse, US_INDEXES, usIndexEvidence } from "../app/lib/usMarketIndexes.ts";
import { currentExtendedQuote, extendedQuote } from "../app/lib/usMinuteSession.ts";

const line = (symbol, fields) => `var hq_str_${symbol}="${fields.join(",")}";`;
const at = new Date("2026-12-14T18:00:00Z");
const usLine = (symbol, clock) => line(symbol, ["index", "100", "1", clock]);
const globalFeed = GLOBAL_INDEXES.map(({ symbol }) => line(symbol, ["index", "100", "1", "1"])).join("\n");
const usFeed = US_INDEXES.map(({ cashSymbol }) => usLine(cashSymbol, "Dec 14 01:00PM EST")).join("\n");

test("2027 Shanghai and Shenzhen holiday periods and weekend make-up days remain closed", () => {
  for (const [closed, next] of [
    ["01-01", "01-04"], ["02-05", "02-15"], ["04-05", "04-06"], ["05-03", "05-06"],
    ["06-09", "06-10"], ["09-15", "09-16"], ["10-01", "10-08"],
  ]) {
    for (let day = Date.parse("2027-" + closed); day < Date.parse("2027-" + next); day += 86_400_000) {
      const date = new Date(day).toISOString().slice(0, 10);
      assert.equal(equitySessionClose("CN", date), null, date);
    }
    assert.equal(equitySessionClose("CN", "2027-" + next), "15:00:00");
  }
  for (const date of ["01-31", "02-14", "05-08", "09-26", "10-09"]) {
    assert.equal(equitySessionClose("CN", "2027-" + date), null);
  }
});

test("US early closes stop extended price observations at 17:00 ET without changing regular or overnight sessions", () => {
  const date = "2026-12-24";
  const prior = extendedQuote("ABC", date, "16:59:59", 100, 2);
  assert.equal(prior.session, "盘后");
  assert.equal(equitySessionLabel("US", date, "13:00:00"), "常规盘");
  assert.equal(equitySessionLabel("US", date, "17:00:00"), "休市");
  assert.equal(extendedQuote("ABC", date, "18:00:00", 100, 2), undefined);
  assert.equal(currentExtendedQuote({ usExtended: prior, fetchedAt: "2026-12-24T22:00:00Z" }, false, new Date("2026-12-24T23:00:00Z")), null);
  assert.equal(equitySessionLabel("US", date, "20:00:00"), "休市");
  assert.equal(equitySessionLabel("US", "2026-12-23", "17:00:00"), "盘后");
  assert.equal(equitySessionLabel("US", "2026-12-27", "21:00:00"), "夜盘时段");
});

test("ASX 200 follows AS51 without substituting the separate AS30 All Ordinaries series", () => {
  const allOrdinaries = line("b_AS30", ["All Ordinaries", "9000", "9", "0.1"]);
  const asx200 = line("b_AS51", ["ASX 200", "8900", "89", "1"]);
  assert.deepEqual(parseGlobalIndexResponse(allOrdinaries, at), []);
  const [quote] = parseGlobalIndexResponse([allOrdinaries, asx200].join("\n"), at);
  assert.equal(quote.id, "asx");
  assert.equal(quote.code, "AS51");
  assert.equal(quote.price, 8900);
});

test("VIX distinguishes omitted changes and genuine flat moves, and never splices source and collection clocks", () => {
  const [partial] = parseFearGaugeQuotes(line("b_VIX", ["VIX", "19.25", " ", "", "", "", "2026-12-11"]), [], at);
  assert.equal(partial.change, null);
  assert.equal(partial.changePct, null);
  assert.equal(partial.components[0].value, "—");
  assert.equal(partial.updatedAt, "2026-12-14 13:00:00");
  assert.match(partial.source, /纽约采集/);
  const [flat] = parseFearGaugeQuotes(line("b_VIX", ["VIX", "19.25", "0", "0", "", "", "2026-12-11", "22:30:00"]), [], at);
  assert.equal(flat.changePct, 0);
  assert.equal(flat.updatedAt, "2026-12-11 22:30:00");
  assert.match(flat.source, /源时间/);
  const [invalid] = parseGlobalIndexResponse(line("b_DAX", ["dax", "101", "1", "1", "", "", "2026-02-31", "29:72:00"]), at);
  assert.equal(invalid.timestampKind, "collection");
});

test("open breadth excludes expired US cash without losing it from snapshots or replacing a missing previous close", () => {
  const quotes = parseUSMarketResponse([
    usLine("gb_inx", "Dec 11 04:00PM EST"),
    usLine("gb_ixic", "Dec 14 12:59PM EST"),
  ].join("\n"), at);
  assert.equal(quotes[1].closePrice, null);
  assert.match(quotes[0].phaseIssue, /超时/);
  assert.equal(quotes[1].phaseIssue, undefined);
  const { open, snapshot, staleOpenIds } = summarizeIndexBreadth([], quotes, at);
  assert.equal(open.available, 1);
  assert.equal(snapshot.available, 2);
  assert.equal(open.missing, 6);
  assert.deepEqual([...staleOpenIds], ["sp500"]);
  assert.equal(summarizeIndexBreadth([], quotes, new Date("2026-12-15T18:00:00Z")).open.available, 0);
});

test("expired non-US prices are retained for snapshots but identified outside open breadth", () => {
  const quotes = parseGlobalIndexResponse(line("b_GSPTSE", ["TSX", "100", "1", "1", "", "", "2026-12-11", "17:00:00"]), at);
  const { open, snapshot, staleOpenIds } = summarizeIndexBreadth(quotes, [], at);
  assert.equal(snapshot.available, 1);
  assert.equal(open.available, 0);
  assert.deepEqual([...staleOpenIds], ["tsx"]);
});

test("open breadth drops a 20-minute lag at the exact boundary while retaining the latest snapshot", () => {
  const collected = new Date("2026-12-15T02:00:00.000Z");
  const quotes = parseGlobalIndexResponse([
    line("s_sh000001", ["Shanghai", 100, 1, 1, "", "", "2026-12-15", "09:40:00"]),
    line("s_sz399001", ["Shenzhen", 100, 0, 0, "", "", "2026-12-15", "09:40:01"]),
    line("b_HSI", ["Hong Kong", 100, -1, -1, "", "", "2026-12-15", "10:00:01"]),
    line("b_KOSPI", ["Seoul", 100, 1, 1, "", "", "2026-12-15", "10:59:00"]),
  ].join("\n"), collected);
  const initial = summarizeIndexBreadth(quotes, [], collected);
  assert.deepEqual([...initial.staleOpenIds], ["shanghai", "hsi"]);
  assert.equal(initial.open.available, 2);
  assert.equal(initial.open.risingPct, 50);
  assert.equal(initial.open.flat, 1);
  assert.equal(initial.snapshot.available, 4);
  assert.equal(initial.nextCheckAt, collected.getTime() + 1000);
  const after = summarizeIndexBreadth(quotes, [], collected, new Date(collected.getTime() + 1000));
  assert.equal(after.open.available, 1);
  assert.deepEqual([...after.staleOpenIds], ["shanghai", "szse", "hsi"]);
  assert.deepEqual(after.snapshot, initial.snapshot);
  // The exchange was open when the observation was made. A held snapshot cannot keep it open.
  const lunch = summarizeIndexBreadth(quotes, [], collected, new Date("2026-12-15T03:30:00Z"));
  assert.equal(lunch.statuses.get("shanghai"), "午间休市");
  assert.equal(lunch.open.available, 0);
});

test("both venue and Beijing clocks must pass the same age limit, including Beijing midnight", () => {
  for (const [symbol, date, time, expected] of [
    ["b_GSPTSE", "2026-12-14", "12:40", 0],
    ["b_GSPTSE", "2026-12-14", "12:41", 1],
    ["b_GSPTSE", "2026-12-15", "01:40:00", 0],
    ["b_GSPTSE", "2026-12-15", "01:40:01", 1],
  ]) {
    const quotes = parseGlobalIndexResponse(line(symbol, ["index", 100, 1, 1, "", "", date, time]), at);
    assert.equal(summarizeIndexBreadth(quotes, [], at).open.available, expected, date + " " + time);
  }
});

test("an explicit overseas offset identifies exactly one instant even over midnight or a session break", () => {
  for (const [symbol, date, time, collected, available] of [
    ["b_FTSE", "2026-12-31", "16:15:00+08:00", "2026-12-31T08:16:05Z", 1],
    ["b_FTSE", "2026-12-31", "08:15:00Z", "2026-12-31T08:16:05Z", 1],
    ["b_FTSE", "2026-12-31", "16:15:00Z", "2026-12-31T08:16:05Z", 0],
    ["b_FTSE", "2026-12-31", "07:59:59Z", "2026-12-31T08:00:01Z", 0],
    ["b_FTSE", "2026-12-31", "08:00:00Z", "2026-12-31T08:20:00Z", 0],
    ["b_GSPTSE", "2026-12-15", "01:59+08:00", "2026-12-14T18:00:00Z", 1],
    ["b_GSPTSE", "2026-12-14", "12:59:00-05:00", "2026-12-14T18:00:00Z", 1],
    ["b_NKY", "2026-12-15", "12:29+09:00", "2026-12-15T03:31:00Z", 0],
  ]) {
    const now = new Date(collected);
    const quotes = parseGlobalIndexResponse(line(symbol, ["index", 100, 1, 1, "", "", date, time]), now);
    assert.equal(quotes[0].timestampKind, "quote");
    assert.equal(quotes[0].time, time);
    const result = summarizeIndexBreadth(quotes, [], now);
    assert.equal(result.open.available, available, time);
    assert.equal(result.includedIds.size, result.open.available);
    assert.equal(result.snapshot.available, 1);
  }
  for (const time of ["12:59+15:00", "12:59+08:60", "12:59-00:00", "24:01Z"]) {
    const quotes = parseGlobalIndexResponse(line("b_GSPTSE", ["index", 100, 1, 1, "", "", "2026-12-14", time]), at);
    assert.equal(quotes[0].timestampKind, "collection");
    assert.equal(summarizeIndexBreadth(quotes, [], at).open.available, 0);
  }
});

test("cash index freshness is stricter than US sentiment eligibility, including EST and EDT", () => {
  for (const [day, timezone, stamp] of [
    ["Dec 14", "EST", "2026-12-14T18:00:00Z"],
    ["Jul 14", "EDT", "2026-07-14T17:00:00Z"],
  ]) {
    const collected = new Date(stamp);
    const us = parseUSMarketResponse([
      usLine("gb_inx", day + " 12:40PM " + timezone),
      usLine("gb_ixic", day + " 12:41PM " + timezone),
      usLine("gb_ndx", day + " 01:01PM " + timezone),
    ].join("\n"), collected);
    const result = summarizeIndexBreadth([], us, collected);
    assert.equal(result.open.available, 1);
    assert.equal(result.snapshot.available, 3);
    assert.deepEqual([...result.staleOpenIds], ["sp500", "nasdaq100"]);
    assert.equal(usIndexEvidence(us[0], "SPX").input, 1);
    const later = new Date(collected.getTime() + 60_000);
    assert.equal(summarizeIndexBreadth([], us, collected, later).open.available, 0);
  }
});

test("the open snapshot requires a source clock within this venue's current session, including lunch boundaries", () => {
  for (const [symbol, date, time, sampled, available] of [
    ["b_GSPTSE", "2026-12-15", "05:00:00", "2026-12-15T15:00:00Z", 0],
    ["b_GSPTSE", "2026-12-11", "", "2026-12-15T15:00:00Z", 0],
    ["b_GSPTSE", "2026-12-15", "09:59:00", "2026-12-15T15:00:00Z", 1],
    ["b_DAX", "2026-12-15", "17:58:00", "2026-12-15T10:00:00Z", 1],
    ["b_DAX", "2026-12-15", "23:55:00", "2026-12-15T10:00:00Z", 0],
    ["b_HSI", "2026-12-15", "15:50:00", "2026-12-15T01:50:00Z", 0],
    ["b_HSI", "2026-12-15", "11:59:00", "2026-12-15T07:50:00Z", 0],
    ["b_HSI", "2026-12-15", "15:48:00", "2026-12-15T07:50:00Z", 1],
    ["s_sh000001", "", "", "2026-12-15T01:50:00Z", 0],
  ]) {
    const now = new Date(sampled);
    const quotes = parseGlobalIndexResponse(line(symbol, ["x", "100", "1", "1", "", "", date, time]), now);
    const result = summarizeIndexBreadth(quotes, [], now);
    assert.equal(result.snapshot.available, 1);
    assert.equal(result.open.available, available, symbol + " " + time);
    assert.equal(result.staleOpenIds.size, 1 - available);
  }
});

test("full A-share and Hong Kong index rows supply the price and clock together, with explicit summary fallback", () => {
  const now = new Date("2026-12-15T01:50:05Z");
  const compact = line("s_sz399001", ["深证成指", "100.15", "0.151", "0.15"]);
  const shenzhen = Object.assign(Array(33).fill(""), { 0: "深证成指", 2: "100", 3: "100.151", 30: "2026-12-15", 31: "09:50:00" });
  const hongKong = Object.assign(Array(25).fill(""), { 0: "HSI", 1: "恒生指数", 6: "22000.500", 7: "10.500", 8: "0.048", 17: "2026/12/15", 18: "09:50:01" });
  const [sz, hk] = parseGlobalIndexResponse([compact, line("sz399001", shenzhen), line("rt_hkHSI", hongKong)].join("\n"), now);
  assert.deepEqual([sz.symbol, sz.price, sz.change, sz.changePct, sz.priceDigits], ["sz399001", 100.151, 0.151, 0.15, 3]);
  assert.deepEqual([hk.symbol, hk.price, hk.date, hk.time], ["rt_hkHSI", 22000.5, "2026-12-15", "09:50:01"]);
  assert.equal(summarizeIndexBreadth([sz, hk], [], now).open.available, 2);
  const newer = line("b_HSI", ["HSI", 22001, 11, "0.05", "", "", "2026-12-15", "09:50:03"]);
  assert.equal(parseGlobalIndexResponse(newer + line("rt_hkHSI", hongKong), now)[0].symbol, "b_HSI");
  hongKong[18] = "09:50:03";
  assert.equal(parseGlobalIndexResponse(newer + line("rt_hkHSI", hongKong), now)[0].symbol, "rt_hkHSI");
  hongKong[17] = "2026/12/14";
  const [current] = parseGlobalIndexResponse(newer + line("rt_hkHSI", hongKong), now);
  assert.deepEqual([current.symbol, current.price, current.time], ["b_HSI", 22001, "09:50:03"]);
  shenzhen[2] = "";
  hongKong[0] = "HSCEI";
  const fallback = parseGlobalIndexResponse([compact, line("sz399001", shenzhen), line("rt_hkHSI", hongKong)].join("\n"), now);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].timestampKind, "collection");
  assert.equal(fallback[0].price, 100.15);
  assert.equal(summarizeIndexBreadth(fallback, [], now).open.available, 0);
});

test("known old A-share quote does not contribute to today's opening pressure", () => {
  const now = new Date("2026-12-15T01:50:05Z");
  const stale = line("s_sh000001", ["x", 100, -1, -1, "", "", "2026-12-11", "15:00:00"]);
  const live = line("s_sh000300", ["x", 100, 1, 1, "", "", "2026-12-15", "09:50:00"]);
  assert.deepEqual(parseFearGaugeQuotes(stale, parseGlobalIndexResponse(stale, now), now), []);
  const [pressure] = parseFearGaugeQuotes("", parseGlobalIndexResponse(stale + live, now), now);
  assert.match(pressure.description, /1 个核心指数/);
  assert.equal(pressure.value, 15);
});

test("malformed or seasonally inconsistent US times cannot become valid mood evidence", () => {
  for (const clock of ["Dec 14 13:00PM EST", "Dec 14 02:00PM EDT"]) {
    const [quote] = parseUSMarketResponse(usLine("gb_inx", clock), at);
    assert.equal(usIndexEvidence(quote, "SPX").input, null, clock);
  }
  assert.equal(parseUSMarketResponse(line("gb_inx", ["x", "100", "0x10", "Dec 14 01:00PM EST"]), at).length, 0);
  const future = Object.assign(Array(14).fill(""), { 0: "101", 6: "09:15:00", 7: "100", 12: "2026-02-30" });
  const [overnight] = parseUSMarketResponse(usLine("gb_inx", "Feb 27 04:00PM EST") + line("hf_ES", future), new Date("2026-03-02T01:15:00Z"));
  assert.equal(usIndexEvidence(overnight, "SPX").input, null);
});

test("valid ETF evidence cannot promote an intraday or wrong-session cash snapshot to a close", () => {
  const now = new Date("2026-12-14T21:05:00Z");
  const proxy = line("gb_spy", Object.assign(Array(25).fill(""), { 21: "102", 22: "0.4", 24: "Dec 14 04:03PM EST" }));
  for (const clock of ["Dec 14 03:01PM EST", "Dec 11 04:01PM EST", "Dec 14 06:00PM EST", ""]) {
    const [quote] = parseUSMarketResponse(usLine("gb_inx", clock) + proxy, now);
    assert.equal(quote.cashPrice, 100);
    assert.equal(quote.closePrice, null);
    assert.equal(quote.closeLabel, "最近现货快照");
    const evidence = usIndexEvidence(quote, "SPX");
    assert.doesNotMatch(evidence.cash, /收盘/);
    assert.equal(evidence.input, 0.4);
  }
  const [closed] = parseUSMarketResponse(usLine("gb_inx", "Dec 14 04:01PM EST") + proxy, now);
  assert.equal(closed.closePrice, 100);
  assert.equal(closed.closeLabel, "最近现货收盘");
});

test("US cash evidence follows the latest closed session across half days, DST and New Year", () => {
  for (const [sample, stamp, close] of [
    ["2026-12-24T18:01:00Z", "Dec 24 12:59PM EST", null],
    ["2026-12-24T18:01:00Z", "Dec 24 01:00PM EST", 100],
    ["2026-12-28T13:30:00Z", "Dec 24 01:01PM EST", 100],
    ["2027-01-04T12:45:00Z", "Dec 31 04:00PM EST", 100],
    ["2026-11-02T12:45:00Z", "Oct 30 04:00PM EDT", 100],
    ["2026-11-02T12:45:00Z", "Oct 30 04:00PM EST", null],
  ]) {
    const [quote] = parseUSMarketResponse(usLine("gb_inx", stamp), new Date(sample));
    assert.equal(quote.closePrice, close, stamp);
  }
  const cash = Object.assign(Array(27).fill(""), { 1: "100", 2: "1", 25: "Dec 11 04:01PM EST", 26: "99" });
  assert.equal(parseUSMarketResponse(line("gb_inx", cash), at)[0].closePrice, null);
});

const sohuDay = date => [date, "100", "101", "", "", "99", "102", "", "200"];
const shanghaiDates = previousEquitySessions("CN", "2026-12-15", 23).reverse();
const report = (code, dates = shanghaiDates, status = 0) => JSON.stringify([{ status, code, hq: dates.map(sohuDay) }]);

test("Shanghai history rejects failed status, wrong index identity and impossible dates", () => {
  assert.deepEqual(parseShanghaiIndexHistory(report("zs_000001", shanghaiDates, 2)), []);
  assert.deepEqual(parseShanghaiIndexHistory(report("zs_399106"), "zs_000001"), []);
  assert.deepEqual(parseShanghaiIndexHistory(report("zs_000001", ["2026-02-29", "2026-11-31"])), []);
  assert.equal(parseShanghaiIndexHistory(report("zs_000001"), "zs_000001").length, shanghaiDates.length);
  const duplicate = JSON.stringify([...JSON.parse(report("zs_000001")), ...JSON.parse(report("zs_000001"))]);
  assert.deepEqual(parseShanghaiIndexHistory(duplicate, "zs_000001"), []);
});

test("overprecise rows cannot reach the index and history price formatters", () => {
  const price = "3200." + "1".repeat(101);
  assert.deepEqual(parseGlobalIndexResponse(line("s_sh000001", ["x", price, 1, 1]), at), []);
  const day = ["2026-12-14", "3200", price, "", "", "3199", "3201", "", "200"];
  assert.deepEqual(parseShanghaiIndexHistory(JSON.stringify([{ hq: [day] }])), []);
});

test("duplicate daily rows never let response order pick a conflicting price or turnover", () => {
  const first = sohuDay("2026-12-14");
  const second = [...first];
  second[8] = "9999";
  const a = "12/14/2026,20,22,19,21";
  const b = "12/14/2026,20,22,19,20";
  const vix = (...rows) => parseVixHistoryCsv(["DATE,OPEN,HIGH,LOW,CLOSE", ...rows].join("\n"));
  const sohu = (...rows) => parseShanghaiIndexHistory(JSON.stringify([{ hq: rows }]));
  assert.equal(sohu(first, first).length, 1);
  assert.equal(vix(a, a).length, 1);
  assert.deepEqual(sohu(first, second, first), []);
  assert.deepEqual(sohu(second, first), []);
  assert.deepEqual(vix(a, b, a), []);
  assert.deepEqual(vix(b, a), []);
});

test("Shanghai five- and twenty-day comparisons require complete prior sessions, separately from one-day moves", () => {
  const history = parseShanghaiIndexHistory(report("zs_000001"));
  const short = analyzeShanghaiIndexHistory(history.slice(-2));
  assert.equal(short.amountChangePct, 0);
  assert.equal(short.amountVs5DayPct, null);
  assert.equal(short.fiveDayPriceChangePct, null);
  const twenty = analyzeShanghaiIndexHistory(history.slice(-20));
  assert.equal(twenty.amountVs20DayPct, null);
  assert.doesNotMatch(twenty.detail, /[高低]于20日均额/);
  assert.equal(twenty.fiveDayPriceChangePct, 0);
  assert.equal(analyzeShanghaiIndexHistory(history.slice(-21)).amountVs20DayPct, 0);
  const gap = analyzeShanghaiIndexHistory(history.toSpliced(-4, 1));
  assert.equal(gap.fiveDayPriceChangePct, null);
  assert.equal(gap.amountVs20DayPct, null);
  assert.equal(analyzeShanghaiIndexHistory(history.toSpliced(-2, 1)), null);
});

test("a partial quote group does not erase other markets and quote-only consumers skip all histories", async context => {
  const calls = [];
  let payload = globalFeed;
  context.mock.method(globalThis, "fetch", async url => {
    const host = new URL(url).hostname;
    calls.push(host);
    return host === "hq.sinajs.cn" ? new Response(payload) : new Response("", { status: 503 });
  });
  const first = await fetchGlobalIndexFeed(at, undefined, { includeHistory: false });
  assert.deepEqual(calls, ["hq.sinajs.cn"]);
  assert.equal(first.quotes.length, GLOBAL_INDEXES.length);
  assert.deepEqual(first.usQuotes, []);
  assert.deepEqual(first.shanghaiHistory, []);
  assert.equal(first.historyIssues, undefined);
  payload = usFeed;
  const second = await fetchGlobalIndexFeed(at, undefined, { includeHistory: false });
  assert.deepEqual(second.quotes, []);
  assert.equal(second.usQuotes.length, US_INDEXES.length);
  payload = usLine("gb_inx", "Dec 14 01:00PM EST");
  await assert.rejects(fetchGlobalIndexFeed(at, undefined, { includeHistory: false }), /有效指数/);
});

test("request abort prevents calls to all global market providers", async context => {
  const stub = context.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const controller = new AbortController();
  controller.abort();
  await GET(new Request("https://example.test/api/global-indexes", { signal: controller.signal }));
  assert.equal(stub.mock.callCount(), 0);
});

test("Sohu loads both venues in one request, matches reversed responses by code and labels stale fallback", async context => {
  const beforeClose = new Date("2026-12-14T06:59:59Z");
  context.mock.timers.enable({ apis: ["Date"], now: beforeClose.getTime() });
  let offline = false;
  const requests = [];
  context.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "hq.sinajs.cn") return new Response(globalFeed + "\n" + usFeed);
    if (url.hostname !== "q.stock.sohu.com" || offline) return new Response("", { status: 503 });
    requests.push(url.searchParams.get("code"));
    const dates = [...shanghaiDates, "2026-12-15"];
    const [shenzhen] = JSON.parse(report("zs_399106", dates));
    for (const row of shenzhen.hq) Object.assign(row, { 2: "99", 8: "300" });
    return Response.json([shenzhen, ...JSON.parse(report("zs_000001", dates))]);
  });
  const feed = await fetchGlobalIndexFeed(beforeClose);
  assert.deepEqual(requests, ["zs_000001,zs_399106"]);
  assert.equal(feed.shanghaiHistory.at(-1).date, "2026-12-11");
  assert.equal(feed.shanghaiHistory.at(-1).close, 101);
  assert.equal(feed.shanghaiHistory.at(-1).amountCny, 5_000_000);
  assert.equal(feed.historyIssues.length, 1);
  assert.match(feed.historyIssues[0], /VIX/);
  offline = true;
  context.mock.timers.tick(301_000);
  const fallback = await fetchGlobalIndexFeed(new Date());
  assert.deepEqual(fallback.shanghaiHistory, feed.shanghaiHistory);
  assert.ok(fallback.historyIssues.some(message => /沪深.*2026-12-11/.test(message)));
});

test("truncated successful histories cannot roll either cache backward or hide the cache dates", async context => {
  const isolated = await import("../app/lib/globalIndexes.ts?cache-regression");
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T08:00:00Z") });
  let mode = "full";
  const selected = dates => mode === "truncated" ? dates.slice(0, -3) : dates;
  const usDates = previousEquitySessions("US", "2026-12-14", 23).reverse();
  context.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "hq.sinajs.cn") return new Response(globalFeed + line("b_VIX", ["VIX", "19.25", 0, 0]));
    if (mode === "offline") return new Response("", { status: 503 });
    if (url.hostname === "q.stock.sohu.com") {
      return Response.json(["zs_000001", "zs_399106"].map(code => ({ code, status: 0, hq: selected(shanghaiDates).map(sohuDay) })));
    }
    const rows = selected(usDates).map(date => date.slice(5, 7) + "/" + date.slice(8) + "/" + date.slice(0, 4) + ",20,22,19,21");
    return new Response(["DATE,OPEN,HIGH,LOW,CLOSE", ...rows].join("\n"));
  });
  const first = await isolated.fetchGlobalIndexFeed();
  assert.equal(first.historyIssues, undefined);
  for (mode of ["truncated", "offline"]) {
    context.mock.timers.tick(6 * 3_600_000 + 1_000);
    const feed = await isolated.fetchGlobalIndexFeed();
    assert.deepEqual(feed.shanghaiHistory, first.shanghaiHistory);
    assert.deepEqual(feed.fearGauges.at(-1).history, first.fearGauges.at(-1).history);
    assert.ok(feed.historyIssues.some(message => /沪深.*2026-12-14/.test(message)));
    assert.ok(feed.historyIssues.some(message => /VIX.*2026-12-11/.test(message)));
  }
});

test("duplicate index conflicts stay quarantined per symbol, including VIX, cash and proxy records", () => {
  const up = line("s_sh000001", ["上证", 3001, 1, 0.03]);
  const down = line("s_sh000001", ["上证", 2999, -1, -0.03]);
  const asia = line("b_NKY", ["N225", 40000, 0, 0]);
  assert.deepEqual(parseGlobalIndexResponse(up + down + up + asia + asia, at).map(q => q.id), ["nikkei"]);
  const vix = line("b_VIX", ["VIX", 19, -1, -5]);
  assert.equal(parseFearGaugeQuotes(vix + vix, [], at).length, 1);
  assert.equal(parseFearGaugeQuotes(vix + line("b_VIX", ["VIX", 20, 0, 0]), [], at).length, 0);
  const dow = usLine("gb_$dji", "Dec 14 01:00PM EST");
  const sp = usLine("gb_inx", "Dec 14 01:00PM EST");
  assert.deepEqual(parseUSMarketResponse(dow + sp + line("gb_$dji", ["index", "98", "-1"]) + dow + sp, at).map(q => q.id), ["sp500"]);
  const night = new Date("2026-12-15T02:00:01Z");
  const future = price => line("hf_YM", Object.assign(Array(13).fill(""), { 0: price, 6: "10:00:00", 7: "100", 12: "2026-12-15" }));
  const [quote] = parseUSMarketResponse(dow + future(103) + future(99), night);
  assert.equal(quote.phaseIsProxy, false);
  assert.equal(quote.cashChangePct, 1);
  assert.ok(quote.phaseIssue);
});

test("a single impossible index or malformed precision never invalidates healthy neighbours", () => {
  const long = "99." + "9".repeat(101);
  const invalid = [
    line("sh000001", Object.assign(Array(33).fill(""), { 2: long, 3: "102", 30: "2026-12-14", 31: "15:00:00" })),
    line("s_sz399001", ["深证", long, 1, 1]),
    line("b_FTSE", ["FTSE", 100, -1, 1]),
    line("b_AS51", ["ASX", 1, 10, 1]),
  ].join("\n");
  const ok = line("b_NKY", ["N225", 40000, -0.01, 0]);
  assert.deepEqual(parseGlobalIndexResponse(invalid + ok, at).map(q => q.id), ["nikkei"]);
});
