import test from "node:test";
import assert from "node:assert/strict";
import { POST } from "../app/api/us-stock-data/route.ts";
import { evaluateHolding, parseMonitorDaily } from "../app/lib/monitorMarket.ts";
import { fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";
import { reviewDailyClose } from "../app/lib/dailyCloseReview.ts";
import { supplementaryUSClose } from "../app/lib/usCloseEvidence.ts";

const date = "2026-12-28", prior = "2026-12-24";
const at = "2026-12-29T09:53:36.000Z";
const soxl = [
  { d: prior, o: "39.45", c: "38.84", h: "40.60", l: "37.94", v: 108280231 },
  { d: date, o: "36.90", c: "39.64", h: "40.20", l: "36.41", v: 168371292 },
];
const rawDaily = ["2026-12-24,39.450,38.770,40.600,37.940,114507153,4530806784.000",
  "2026-12-28,36.900,39.640,40.205,36.410,168371308,6334251264.000"];

function upstream(t, code, bars, raw) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const symbol = "us" + code + ".AM";
  const fields = Array(38).fill("");
  Object.assign(fields, { 0: "200", 2: code + ".AM", 35: "USD", 30: date + " 16:00:01" });
  const feed = { fields, raw, bars, code, unavailable: false, days: [] };
  t.mock.method(globalThis, "fetch", async url => {
    const { hostname, pathname } = new URL(url);
    if (pathname.endsWith("getDailyK")) return Response.json(feed.bars);
    if (pathname.endsWith("_qfq.js")) return new Response("var " + code + '_qfq= {"total":1,"data":[{"d":"1900-01-01","f":1,"c":0}]}');
    if (hostname === "qt.gtimg.cn") return new Response('v_us' + code + '="' + fields.join("~") + '";');
    if (hostname === "push2his.eastmoney.com" && !feed.unavailable) return Response.json({
      rc: 0, data: { market: 107, code: feed.code, decimal: 3, klines: feed.raw },
    });
    if (hostname === "web.ifzq.gtimg.cn") return Response.json({ code: 0,
      data: { [symbol]: { day: feed.days, qt: { [symbol]: [...fields] } } } });
    return new Response("", { status: 503 });
  });
  return feed;
}

const stock = code => ({ code, market: "US", currency: "USD", shares: 1, cost: 1, updatedAt: "2026-12-18T14:00:00Z" });
const snapshot = (code, time, price, previousClose, open, high, low, volume) => ({
  code, time, price, previousClose, open, high, low, volume, date, quoteKind: "delayed",
  fetchedAt: at, source: "新浪美股常规时段延时报价（美东时间）", minuteCandles: [],
});

test("SOXL history requires the dated issuer market price and complete independent raw bar, never NAV or a ticker exception", async t => {
  const code = "SOXL";
  const feed = upstream(t, code, soxl, rawDaily);
  const quote = snapshot(code, "16:00:00", 39.64, 38.77, 36.9, 40.205, 36.4104, 168371292);
  const check = async () => {
    const csv = await fetchUSMarketCsv({ code });
    const daily = parseMonitorDaily(csv, stock(code), new Date());
    const row = evaluateHolding(stock(code), quote, daily, new Date()).snapshot;
    return { csv, row, previous: daily.history.bars.get(prior) };
  };
  const good = await check();
  assert.equal(good.row.quality.dayProfit, "verified");
  assert.equal(good.row.risk.verifiedCloseDate, date);
  assert.ok(Math.abs(good.row.profit - 0.87) < 1e-9);
  assert.match(good.row.evidence.close.reason, /Direxion.*38\.7700/);
  assert.match(good.csv, /历史收盘补证=.*38\.84.*Direxion.*www\.direxion\.com/);
  assert.deepEqual([good.previous.close, good.previous.volume], [38.77, 114507153]);
  assert.equal(soxl[0].c, "38.84");
  for (const edit of [
    { raw: [rawDaily[1]] }, { raw: [rawDaily[0], ...rawDaily] },
    { raw: [rawDaily[0].replace("38.770", "38.800"), rawDaily[1]] },
    { raw: [rawDaily[0].replace("40.600", "40.610"), rawDaily[1]] },
    { raw: [rawDaily[0].replace("114507153", "114509153"), rawDaily[1]] },
    { raw: [rawDaily[0], rawDaily[1].replace("39.640", "39.641")] }, { code: "SOXS" },
  ]) {
    Object.assign(feed, { raw: rawDaily, code }, edit);
    const rejected = await check();
    assert.equal(rejected.previous.close, 38.84);
    assert.equal(rejected.row.profit, null);
    assert.equal(rejected.row.risk.verifiedCloseDate, undefined);
  }
  Object.assign(feed, { raw: rawDaily, code });
  t.mock.timers.setTime(Date.parse("2026-12-29T09:43:59Z"));
  assert.doesNotMatch(await fetchUSMarketCsv({ code }), /历史收盘补证/);
  t.mock.timers.setTime(Date.parse(at));
  feed.bars = [soxl[0]];
  assert.doesNotMatch(await fetchUSMarketCsv({ code }), /历史收盘补证/);
});

test("a transport failure can use confirmed Tencent raw history but malformed or conflicting responses cannot be voted away", async t => {
  const code = "SOXL";
  const feed = upstream(t, code, soxl, rawDaily);
  feed.days = [[prior, "39.450", "38.770", "40.600", "37.940", "114507153.000"],
    [date, "36.900", "39.640", "40.210", "36.410", "168371308.000"]];
  feed.unavailable = true;
  const result = await POST(new Request("https://unit.invalid", { method: "POST", body: JSON.stringify({ code }) }));
  assert.match(result.headers.get("X-TrendSight-Source"), /tencent-us-daily/);
  const csv = await result.text();
  assert.match(csv, /日线来源=腾讯不复权日K,.*历史收盘补证=.*成交金额估算=1/);
  feed.unavailable = false;
  for (const raw of [[], [rawDaily[0].replace("38.770", "38.780"), rawDaily[1]]]) {
    feed.raw = raw;
    assert.doesNotMatch(await fetchUSMarketCsv({ code }), /历史收盘补证/);
  }
  feed.raw = rawDaily;
  const saved = process.env.US_OFFICIAL_CLOSES;
  t.after(() => {
    if (saved === undefined) delete process.env.US_OFFICIAL_CLOSES;
    else process.env.US_OFFICIAL_CLOSES = saved;
  });
  process.env.US_OFFICIAL_CLOSES = JSON.stringify([{ code, date: prior, venue: "NYSE Arca",
    publishedAt: prior + "T18:03:00Z", reference: "synthetic primary notice", price: 38.75 }]);
  assert.doesNotMatch(await fetchUSMarketCsv({ code }), /历史收盘补证/);
});

test("LNOK 15:59 can be corroborated by independent completed evidence, never converted to a 16:00 print", async t => {
  const code = "LNOK";
  const feed = upstream(t, code, [{ d: prior, o: "5.19", c: "5.29", h: "5.28", l: "5.19", v: 21035 },
    { d: date, o: "5.12", c: "5.25", h: "5.25", l: "5.12", v: 12470 }],
  ["2026-12-24,5.190,5.290,5.330,5.190,21574,114269.000", "2026-12-28,5.121,5.250,5.250,5.120,12532,64406.000"]);
  Object.assign(feed.fields, { 3: "5.25", 5: "5.12", 6: "12532", 33: "5.25", 34: "5.12", 36: "12532", 37: "64543" });
  const quote = snapshot(code, "15:59:00", 5.25, 5.29, 5.1211, 5.25, 5.12, 12470);
  const read = async () => parseMonitorDaily(await fetchUSMarketCsv({ code }), stock(code), new Date());
  const daily = await read();
  const row = evaluateHolding(stock(code), quote, daily, new Date()).snapshot;
  assert.equal(row.time, "15:59:00");
  assert.equal(row.risk.verifiedCloseDate, date);
  assert.equal(row.quality.minuteSignal, false);
  assert.ok(Math.abs(row.profit + 0.04) < 1e-9);
  assert.match(row.evidence.close.reason, /东方财富.*腾讯.*16:00:01/);
  for (const patch of [{ time: "15:58:00" }, { volume: 12000 }, { price: 5.2499 }, { quoteRefreshFailed: true }]) {
    assert.equal(reviewDailyClose(daily.history, { ...quote, ...patch }, "US").verified, false);
  }
  for (const patch of [{ code: "OTHER" }, { updatedAt: date + " 15:59:59" }, { fetchedAt: date + "T21:19:59.000Z" },
    { fetchedAt: "2026-12-29T09:53:37.000Z" }, { volume: 0 }]) {
    assert.equal(supplementaryUSClose(JSON.stringify({ ...daily.history.supplementaryClose, ...patch }), code, "2026-12-29 04:53:36"), undefined);
  }
  feed.unavailable = true;
  feed.days = [[prior, "5.190", "5.290", "5.330", "5.190", "21574.000"],
    [date, "5.120", "5.250", "5.250", "5.120", "12532.000"]];
  assert.equal(reviewDailyClose((await read()).history, quote, "US").verified, true);
  feed.fields[37] = "90000";
  assert.equal(reviewDailyClose((await read()).history, quote, "US").verified, false);
});

test("AXTC early print, SKHU split-cent close and MSOX rounded secondary evidence remain pending", () => {
  for (const [quote, close, other] of [
    [snapshot("AXTC", "15:35:00", 2.2528, 2.42, 2.26, 2.26, 2.115, 11267), 2.25, 2.25],
    [snapshot("SKHU", "15:59:00", 7.255, 7.6, 6.995, 7.32, 6.88, 971058), 7.25, 7.26],
    [snapshot("MSOX", "15:59:00", 0.4575, 0.5, 0.5, 0.5092, 0.45, 1645050), 0.46, 0.458],
  ]) {
    const bar = { ...quote, close, rawPriceDigits: { close: 2 } };
    const history = { code: quote.code, priceBasis: "不复权", covered: true, observedAt: "2026-12-29 04:53:36",
      dataAt: date, bars: new Map([[date, bar]]), supplementaryClose: { ...bar, observedAt: "2026-12-29 04:53:36", price: other } };
    assert.equal(reviewDailyClose(history, quote, "US", new Date(at)).verified, false);
  }
});

test("a complete history without gaps can corroborate the final regular minute, never an earlier print", async t => {
  const code = "THIN";
  const feed = upstream(t, code, [{ d: prior, o: "5.19", c: "5.29", h: "5.33", l: "5.19", v: 21035 },
    { d: date, o: "5.12", c: "5.25", h: "5.25", l: "5.12", v: 12470 }], []);
  Object.assign(feed.fields, { 3: "5.25", 5: "5.121", 6: "12532", 33: "5.25", 34: "5.12", 36: "12532", 37: "64543" });
  feed.days = [[date, "5.121", "5.250", "5.250", "5.120", "12532.000"]];
  const quote = snapshot(code, "15:59:00", 5.25, 5.29, 5.1211, 5.25, 5.12, 12470);
  const read = async () => parseMonitorDaily(await fetchUSMarketCsv({ code }), stock(code), new Date());
  const daily = await read();
  assert.equal(daily.history.supplementaryClose?.price, 5.25);
  assert.equal(reviewDailyClose(daily.history, quote, "US").verified, true);
  assert.equal(reviewDailyClose(daily.history, { ...quote, time: "15:58:00" }, "US").verified, false);
  feed.days[0][2] = "5.249";
  assert.equal((await read()).history.supplementaryClose, undefined);
});

test("a historical gap does not suppress last-print evidence on Eastmoney transport failure or get cleared by it", async t => {
  const code = "THIN";
  const feed = upstream(t, code, [{ d: prior, o: "3.19", c: "3.29", h: "3.33", l: "3.19", v: 21035 },
    { d: date, o: "5.12", c: "5.25", h: "5.25", l: "5.12", v: 12470 }], []);
  Object.assign(feed.fields, { 3: "5.25", 5: "5.121", 6: "12532", 33: "5.25", 34: "5.12", 36: "12532", 37: "64543" });
  feed.days = [[date, "5.121", "5.250", "5.250", "5.120", "12532.000"]];
  const read = async () => parseMonitorDaily(await fetchUSMarketCsv({ code }), stock(code), new Date()).history;
  feed.unavailable = true;
  const history = await read();
  assert.equal(history.supplementaryClose?.price, 5.25);
  assert.ok(history.unverifiedDates.includes(date), "a regular close is no evidence of a split or its absence");
  assert.equal(history.bars.get(date).open, 5.12);
  feed.days[0][2] = "5.249";
  assert.equal((await read()).supplementaryClose, undefined);
  feed.days[0][2] = "5.250";
  feed.unavailable = false;
  feed.raw = [date + ",5.121,5.240,5.250,5.120,12532,64543.000"];
  assert.equal((await read()).supplementaryClose, undefined, "a contradictory raw bar must not trigger Tencent fallback");
});

test("an unavailable closing feed preserves independent archival evidence and still forwards cancellation", async t => {
  const { archivedUSGapEvidence } = await import("../app/lib/usGapArchive.ts");
  const { supplementUSHistory, confirmsUSGap } = await import("../app/lib/usDailySupplement.ts");
  const captured = new Date(at);
  const bars = [...archivedUSGapEvidence("107.SOXL", captured).raw.values()];
  const feed = upstream(t, "SOXL", [], []);
  feed.unavailable = true;
  const request = signal => supplementUSHistory("SOXL", 20, bars, [], new Set(), signal, [], captured, true);
  const result = await request();
  assert.equal(result.closing, undefined);
  assert.equal(confirmsUSGap(result.evidence, bars[0], bars[1], 1), true);
  feed.days = [[bars[1].date, "44.820", "43.220", "44.850", "40.680", "400320880.000"]];
  const conflict = await request();
  assert.equal(conflict.closing, undefined);
  assert.equal(confirmsUSGap(conflict.evidence, bars[0], bars[1], 1), false);
  await assert.rejects(request(AbortSignal.abort()), { name: "AbortError" });
});
