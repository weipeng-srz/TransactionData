import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../app/api/us-stock-data/route.ts";
import { parseMarketCsv } from "../app/lib/market.ts";
import { readHoldingDailyHistory, retainUSHistoryEvidence } from "../app/lib/holdingDailyLevels.ts";
import { adjustUSDailyRows, parseUSActions } from "../app/lib/usCorporateActions.ts";
import { fetchUSDailyRows, fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";

const now = "2026-12-29T04:00:00Z";
const neutral = { d: "1900-01-01", f: "1", c: "0" };
const factors = (code, data) => "var " + code + "_qfq= " + JSON.stringify({ total: data.length, data });
const quote = (code, currency = "USD", suffix = ".AM") => {
  const cells = Array(36).fill("");
  Object.assign(cells, { 0: "200", 2: code + suffix, 35: currency });
  return 'v_us' + code + '="' + cells.join("~") + '";';
};
const day = (d, price) => ({ d, o: price, c: price, l: price, h: price, v: 100, a: Number(price) * 100 });
const line = (date, price) => [date, ...Array(4).fill(Number(price).toFixed(3)), "100", Number(price) * 100].join(",");
const unavailable = () => new Response("", { status: 503 });
function serve(t, code, bars) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const source = { listing: quote(code), events: factors(code, [neutral]), bars, code, market: 107, raw: [], adjusted: [], requests: [] };
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("getDailyK")) return Response.json(source.bars);
    if (url.pathname.endsWith("_qfq.js")) return source.events ? new Response(source.events) : unavailable();
    if (url.hostname === "qt.gtimg.cn") return new Response(source.listing);
    if (url.hostname !== "push2his.eastmoney.com") return unavailable();
    source.requests.push(url);
    const klines = url.searchParams.get("fqt") === "0" ? source.raw : source.adjusted;
    return klines ? Response.json({ rc: 0, data: { code: source.code, market: source.market, decimal: 3, klines } }) : unavailable();
  });
  return source;
}
function history(code, csv) {
  return readHoldingDailyHistory(parseMarketCsv(csv), code, "US", "public", now, csv);
}

test("BE and NBIL neutral 1900 files are distinct from missing or malformed action series", () => {
  for (const code of ["BE", "NBIL"]) {
    assert.deepEqual(parseUSActions(factors(code, [neutral]), code), []);
    for (const records of [[], [{ ...neutral, f: 0.5 }], [{ ...neutral, c: "-0.5" }], [{ ...neutral, d: "1900-01-02" }],
      [{ ...neutral, d: "2026-12-10" }, neutral]]) {
      assert.throws(() => parseUSActions(factors(code, records), code));
    }
    assert.throws(() => parseUSActions(factors(code, [neutral]), "WRONG"));
    assert.throws(() => parseUSActions(factors(code, [neutral]).replace('"total":1', '"total":2'), code));
  }
});

test("a neutral file cannot remove a known split when refreshed", async t => {
  const code = "BE";
  const source = serve(t, code, [day("2026-12-23", "10.00"), day("2026-12-24", "9.00")]);
  const current = history(code, await fetchUSMarketCsv({ code }));
  assert.equal(current.adjustmentUnavailable, false);
  const split = { date: "2026-12-24", cash: 0, ratio: 2, source: "新浪美股复权" };
  const retained = retainUSHistoryEvidence({ ...current, actions: [split] }, current);
  assert.equal(retained.adjustmentGap, true);
  assert.deepEqual(retained.actions, [split]);
  const independent = { date: "2026-12-23", cash: 1, ratio: 1, source: "新浪美股复权" };
  const mixed = retainUSHistoryEvidence({ ...current, actions: [split] }, { ...current, actions: [independent] });
  assert.equal(mixed.adjustmentGap, true);
  assert.deepEqual(mixed.actions, [independent, split]);
  assert.equal(source.requests.length, 0);
  source.events = null;
  assert.equal(history(code, await fetchUSMarketCsv({ code })).adjustmentUnavailable, true);
});

const repairs = [
  ["AXTC", { d: "2026-10-23", o: "8.85", h: "9.06", l: "8.60", c: "8.40", v: "870", a: "7714" },
    "2026-10-23,8.850,8.397,9.060,8.397,870,7716.000", "2026-10-26"],
  ["LNOK", { d: "2026-12-15", o: "7.54", h: "7.66", l: "7.41", c: "7.40", v: "7941", a: "59993" },
    "2026-12-15,7.541,7.396,7.660,7.396,7942,60011.000", "2026-12-16"],
  ["MRNX", { d: "2026-08-07", o: "24.41", h: "27.90", l: "24.41", c: "27.92", v: "16734", a: "443754" },
    "2026-08-07,24.410,27.924,27.924,24.410,16845,447000.000", "2026-08-10"],
];
for (const [code, bad, repaired, end] of repairs) {
  test(code + " damaged bar is replaced by one observed raw bar, with independent provenance", async t => {
    const source = serve(t, code, [bad, day(end, bad.c)]);
    source.raw = [repaired, line(end, bad.c)];
    const response = await POST(new Request("http://localhost", { method: "POST", body: JSON.stringify({ code, days: 20 }) }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("X-TrendSight-Source"), /eastmoney/);
    const csv = await response.text();
    assert.match(csv, /数据来源=新浪美股日K · 东方财富不复权日K补充1日/);
    assert.match(csv, /日线来源=东方财富不复权日K/);
    const result = history(code, csv);
    const bar = result.bars.get(bad.d);
    assert.deepEqual([bar.open, bar.close, bar.high, bar.low, bar.volume], repaired.split(",").slice(1, 6).map(Number));
    assert.equal(bar.rawPriceDigits.close, 3);
    assert.equal(result.bars.get(end).rawPriceDigits.close, 2);
    assert.equal(result.priceBasis, "不复权");
    assert.deepEqual(source.requests.map(url => ["secid", "klt", "fqt"].map(k => url.searchParams.get(k))), [["107." + code, "101", "0"]]);
    await assert.rejects(fetchUSDailyRows(code, 20), /价量异常/);
  });
}

test("unrepairable in-window damage, conflicting closes, duplicate and wrong-instrument responses fail closed", async t => {
  const [code, bad, repaired, end] = repairs[0];
  const source = serve(t, code, [bad, day(end, bad.c)]);
  const anchor = line(end, bad.c);
  const clean = { code, market: 107, raw: [repaired, anchor], listing: quote(code) };
  for (const patch of [
    { listing: quote(code, "EUR") }, { listing: quote(code, "USD", ".A.AM") }, { listing: quote("OTHER") },
    { code: "WRONG" }, { code: [code] }, { market: 105 }, { raw: null }, { raw: [anchor] }, { raw: [repaired, repaired, anchor] },
    { raw: [line(bad.d, 8.42), anchor] }, { raw: [repaired, line(end, 10)] },
    { raw: [repaired.replace("8.397,870", "8.397,0"), anchor] }, { raw: [repaired.replace("9.060", "7.060"), anchor] },
  ]) {
    Object.assign(source, clean, patch);
    await assert.rejects(fetchUSMarketCsv({ code }), /价量异常：2026-10-23/);
  }
  Object.assign(source, clean, { bars: [day("2026-10-22", "8.50"), bad] });
  await assert.rejects(fetchUSMarketCsv({ code }), /价量异常：2026-10-23/);
});

test("a gap requires an actual prior session bar, and never acquires a fabricated turnover", async t => {
  const code = "AXTC";
  const source = serve(t, code, [day("2026-12-23", "10.00"), day("2026-12-28", "10.00")]);
  source.raw = [line("2026-12-24", 10).replace(",100,1000", ",100,1500"), line("2026-12-28", 10)];
  const csv = await fetchUSMarketCsv({ code });
  assert.equal(history(code, csv).bars.size, 3);
  assert.equal(parseMarketCsv(csv).dailyContexts["2026-12-24"].amountEstimated, true);
  source.raw.shift();
  const missing = history(code, await fetchUSMarketCsv({ code }));
  assert.equal(missing.bars.has("2026-12-24"), false);
});

test("MRNX coverage counts damaged dates in the requested window, without losing a session or substituting an older row", async t => {
  const code = "MRNX";
  const dates = previousEquitySessions("US", "2026-12-28", 23).reverse();
  const bars = dates.map(date => day(date, "8.00"));
  bars[1].l = "8.01";
  bars[21].l = "8.01";
  bars[22].h = "7.99";
  bars.push(day("2026-12-28", "8.00"));
  const source = serve(t, code, bars);
  source.raw = bars.slice(-20).map(b => line(b.d, 8));
  const data = history(code, await fetchUSMarketCsv({ code, days: 20 }));
  assert.deepEqual([...data.bars.keys()], bars.slice(-20).map(b => b.d));
});

test("NBIL jump needs a valid action file, matching adjusted and raw OHLCV on both adjacent days", async t => {
  const code = "NBIL", before = "2026-11-20", after = "2026-11-23";
  const source = serve(t, code, [day(before, "2.29"), day(after, "3.90")]);
  source.listing = quote(code, "USD", ".OQ");
  source.market = 105;
  source.raw = [line(before, 2.29), line(after, 3.905)];
  source.adjusted = source.raw;
  const load = async () => history(code, await fetchUSMarketCsv({ code }));
  const good = await load();
  assert.deepEqual(good.unverifiedDates, []);
  assert.equal(good.bars.get(before).factor, 1);
  assert.equal(good.bars.get(after).open, 3.9);
  for (const adjusted of [null, [source.raw[1]], [line(before, 2.28), source.raw[1]],
    [source.raw[0], line(after, 3.904)], [source.raw[0], source.raw[1].replace(",100,", ",99,")]]) {
    source.adjusted = adjusted;
    assert.deepEqual((await load()).unverifiedDates, [after]);
  }
  source.adjusted = source.raw;
  source.events = null;
  assert.deepEqual((await load()).unverifiedDates, [after]);
});

test("MUU OCC correction is applied once and explains the full adjusted OHLC on both sides of the earlier gap", async t => {
  const code = "MUU", before = "2026-11-20", after = "2026-11-23", exDate = "2026-12-10";
  const source = serve(t, code, [
    { d: before, o: "12.38", c: "9.64", h: "12.54", l: "9.29", v: 72428250 },
    { d: after, o: "12.76", c: "13.33", h: "13.73", l: "11.97", v: 71662249 },
    day("2026-12-09", "13.64"), day(exDate, "12.07"),
  ]);
  source.listing = quote(code, "USD", ".OQ");
  source.market = 105;
  source.raw = [
    "2026-11-20,12.380,9.640,12.540,9.285,72428280,768281360.000",
    "2026-11-23,12.755,13.330,13.728,11.970,71662340,911818512.000", line(exDate, 12.07),
  ];
  source.adjusted = [
    "2026-11-20,11.926,9.287,12.080,8.945,72428280,768281360.000",
    "2026-11-23,12.288,12.842,13.225,11.531,71662340,911818512.000", line(exDate, 12.07),
  ];
  for (const events of [source.events, factors(code, [{ d: exDate, f: 1, c: 0 }, { d: "1970-01-01", f: 1, c: "-0.5" }])]) {
    source.events = events;
    const result = history(code, await fetchUSMarketCsv({ code }));
    assert.deepEqual(result.actions, [{ date: exDate, cash: 0.49981, ratio: 1, source: "OCC 60438" }]);
    assert.deepEqual(result.unverifiedDates, []);
    assert.equal(result.bars.get(after).factor, 13.64 / (13.64 - 0.49981));
    assert.equal(result.bars.get(exDate).factor, 1);
  }
  const older = adjustUSDailyRows([{ date: before, close: 9.64 }, { date: after, open: 12.76, close: 13.33 }], code, []);
  assert.equal(older.get(before).factor, 1);
  assert.equal(older.get(after).uncertain, true);
});
