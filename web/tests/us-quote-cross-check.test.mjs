import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { POST } from "../app/api/us-stock-realtime/route.ts";
import { fetchUSRealtimeSnapshot } from "../app/lib/usStockRealtime.ts";
import { fetchUSFinancials } from "../app/lib/usStockFinancials.ts";

const day = "2026-12-24"; // 13:00 ET close
const now = Date.parse(day + "T18:20:00Z");
function sina(code, override = {}) {
  const fields = Array(31).fill("");
  Object.assign(fields, { 0: "Demo", 1: "101.0000", 4: "1", 5: "100.005", 6: "110", 7: "95", 10: "35000",
    21: "111", 24: "Dec 24 01:18PM EST", 25: "Dec 24 01:00PM EST", 26: "100", 27: "1", 30: "3535000", ...override });
  return new Response('var hq_str_gb_' + code.toLowerCase().replaceAll(".", "$") + '="' + fields.join(",") + '";');
}

function tencent(code, override = {}) {
  const fields = Array(38).fill("");
  Object.assign(fields, { 0: "200", 2: code + ".N", 3: "101.00", 4: "100", 5: "100.01", 6: "35000",
    30: day + " 13:00:01", 33: "110.00", 34: "95.00", 35: "USD", 36: "35000", 37: "3535000", ...override });
  return fields;
}

function feed(t, { code = "BRK.B", captured = now } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: captured });
  const row = [day, "100.01", "101.00", "110.00", "95.00", "35002"];
  const key = "us" + code + ".N";
  const ticker = tencent(code);
  const box = { day: [row], qt: { [key]: [...ticker] }, pandata: { last: "111.00", tag: "after" } };
  const api = { primary: {}, ticker, box, row, key, calls: [], daily: { code: 0, data: { [key]: box } } };
  t.mock.method(globalThis, "fetch", async (input, opts) => {
    const url = new URL(input);
    api.calls.push(url);
    if (url.hostname === "hq.sinajs.cn") return sina(code, api.primary);
    if (url.hostname === "qt.gtimg.cn") return api.secondary ? api.secondary(opts) : new Response('v_us' + code + '="' + api.ticker.join("~") + '";');
    if (url.hostname === "web.ifzq.gtimg.cn") return api.bar ? api.bar(opts) : Response.json(api.daily);
    if (url.hostname === "www.sec.gov") return Response.json({ 0: { ticker: code, cik_str: 123 } });
    if (url.hostname === "data.sec.gov") {
      const filing = { fy: 2025, fp: "FY", start: "2025-01-01", end: "2025-12-31", form: "10-K", filed: "2026-02-01", accn: "1" };
      return Response.json({ cik: 123, facts: { "us-gaap": {
        Revenues: { units: { USD: [{ ...filing, val: 123 }] } },
        EntityCommonStockSharesOutstanding: { units: { shares: [{ ...filing, val: 100 }] } },
      } } });
    }
    return new Response("", { status: 503 });
  });
  return api;
}

test("half-day comparison uses the dated raw bar and the actual listing, never the extended print or a fabricated close time", async t => {
  const api = feed(t);
  api.ticker[3] = "111.00";
  api.box.qt[api.key][3] = "111.00";
  const quote = await fetchUSRealtimeSnapshot("brk.b");
  assert.equal(quote.crossCheck.status, "matched");
  assert.equal(quote.price, 101);
  assert.equal(quote.usExtended.price, 111);
  assert.match(quote.crossCheck.detail, /来源精度.*股数有差异/);
  assert.equal(quote.crossCheck.secondary.time, "");
  assert.equal(quote.crossCheck.secondary.amount, null);
  assert.equal(quote.crossCheck.secondary.price, 101);
  assert.equal(quote.crossCheck.secondary.volume, 35002);
  assert.equal(api.calls[2].searchParams.get("param"), "usBRK.B.N,day,,,3");
  assert.equal(quote.fetchedAt, new Date(now).toISOString());
});

test("cross-provider disagreements reach the realtime route, block SEC valuation and cannot persist after recovery", async t => {
  const api = feed(t, { code: "TEST" });
  api.row[2] = "102.00";
  const read = () => POST(new Request("https://example.test/api/us-stock-realtime", {
    method: "POST", headers: { "X-TrendSight-Snapshot": "shared" }, body: JSON.stringify({ code: "TEST" }),
  })).then(response => response.json());
  const quote = await read();
  assert.equal(quote.price, 101);
  assert.equal(quote.crossCheck.status, "conflict");
  assert.equal(quote.crossCheck.secondary.price, 102);
  const blocked = await fetchUSFinancials("TEST");
  assert.equal(blocked.analysis.periods[0].cumulative.revenue, 123);
  assert.equal(blocked.snapshot.closePrice, null);
  assert.equal(blocked.snapshot.totalMarketCap, null);
  assert.equal(blocked.valuationEvidence, undefined);
  api.row[2] = "101.00";
  assert.equal((await read()).crossCheck.status, "matched");
  assert.equal((await fetchUSFinancials("TEST")).snapshot.closePrice, 101);
});

test("invalid listing, currency, date, freshness, duplicate bars and adjusted-only data never corroborate a close", async t => {
  const api = feed(t);
  const check = async () => {
    const quote = await fetchUSRealtimeSnapshot("BRK.B");
    assert.equal(quote.price, 101);
    assert.equal(quote.crossCheck.status, "unavailable");
    assert.equal(quote.crossCheck.secondary, undefined);
  };
  for (const [k, value] of [[2, "BRK.A.N"], [2, "BRK.B.HK"], [35, "HKD"]]) {
    const before = api.ticker[k];
    api.ticker[k] = value;
    await check();
    api.ticker[k] = before;
  }
  assert.ok(api.calls.every(u => u.hostname !== "web.ifzq.gtimg.cn"));
  for (const [k, value] of [[2, "OTHER.N"], [35, "CNY"], [30, day + " 12:59:59"], [30, day + " 13:20:01"]]) {
    const stamp = api.box.qt[api.key];
    const before = stamp[k];
    stamp[k] = value;
    await check();
    stamp[k] = before;
  }
  for (const bar of [[...api.row.slice(0, 5), "0"], ["2026-12-23", ...api.row.slice(1)], [day, "0", ...api.row.slice(2)]]) {
    api.box.day = [bar];
    await check();
  }
  api.box.day = [api.row, api.row];
  await check();
  api.box.qfqday = [api.row];
  delete api.box.day;
  await check();
});

test("explicit sub-dollar rounding is distinguished from different OHLC and unit mismatches", async t => {
  const api = feed(t);
  Object.assign(api.primary, { 1: "0.4778", 5: "0.45", 6: "0.50", 7: "0.435", 26: "0.5", 30: "" });
  api.box.day = [[day, "0.45", "0.478", "0.50", "0.44", "35000"]];
  const check = async () => (await fetchUSRealtimeSnapshot("BRK.B")).crossCheck;
  const q = await check();
  assert.equal(q.status, "matched");
  assert.equal(q.primary.amount, null);
  api.box.day[0][2] = "0.4780";
  assert.equal((await check()).status, "conflict");
  api.box.day[0][2] = "0.478";
  api.box.day[0][3] = "0.60";
  assert.match((await check()).detail, /最高价冲突/);
  api.box.day[0][3] = "0.50";
  api.box.day[0][5] = "350";
  assert.equal((await check()).status, "conflict");
  api.box.day[0][5] = "30000";
  assert.equal((await check()).status, "incomparable");
});

test("the first 20 minutes after an early close, stale days and last-minute or extended prints cannot become a regular close", async t => {
  const api = feed(t, { captured: now - 1000 });
  const check = async () => (await fetchUSRealtimeSnapshot("BRK.B")).crossCheck;
  assert.equal((await check()).status, "incomparable");
  t.mock.timers.tick(1000);
  for (const time of ["Dec 24 12:59PM EST", "Dec 24 01:01PM EST", "Dec 23 04:00PM EST", ""]) {
    api.primary[25] = time;
    assert.equal((await check()).status, "incomparable");
  }
  assert.ok(api.calls.every(url => url.hostname === "hq.sinajs.cn"));
});

test("intraday comparisons require same security, day, trading minute and cumulative shares", async t => {
  const api = feed(t, { captured: Date.parse(day + "T17:20:00Z") });
  api.primary[25] = "Dec 24 12:15PM EST";
  api.primary[21] = "110";
  const check = async () => (await fetchUSRealtimeSnapshot("BRK.B")).crossCheck;
  for (const time of ["2026-12-23 12:15:01", day + " 12:14:58", day + " 13:00:01", day + " 12:20:01"]) {
    api.ticker[30] = time;
    assert.equal((await check()).status, "incomparable");
  }
  api.ticker[30] = day + " 12:15:15";
  assert.equal((await check()).status, "matched");
  api.ticker[3] = "102.00";
  assert.equal((await check()).status, "conflict");
  api.ticker[6] = api.ticker[36] = "35111";
  assert.equal((await check()).status, "incomparable");
  api.primary[25] = "Dec 24 11:59AM EST";
  assert.equal((await check()).status, "incomparable");
  assert.ok(api.calls.every(url => url.hostname !== "web.ifzq.gtimg.cn"));
});

test("USD turnover must fit each provider's own share count and price range, excluding estimates", async t => {
  const api = feed(t, { captured: Date.parse(day + "T17:20:00Z") });
  api.primary[25] = "Dec 24 12:15PM EST";
  api.ticker[30] = day + " 12:15:15";
  const check = async () => (await fetchUSRealtimeSnapshot("BRK.B")).crossCheck;
  api.ticker[37] = "35350";
  const invalid = await check();
  assert.equal(invalid.status, "conflict");
  assert.match(invalid.detail, /腾讯.*成交额/);
  assert.equal(invalid.secondary.amount, 35350);
  assert.equal(invalid.primary.amount, 3535000);
  api.ticker[37] = "3535000";
  api.primary[30] = "353500000";
  const inflated = await check();
  assert.equal(inflated.status, "conflict");
  assert.match(inflated.detail, /新浪.*成交额/);
  api.primary[30] = "";
  api.ticker[37] = "";
  const missing = await check();
  assert.equal(missing.primary.amount, null);
  assert.equal(missing.secondary.amount, null);
  assert.equal(missing.status, "matched");
  // Low 94.995 rounds to 95.00. Tencent reports a whole-dollar total.
  api.primary[7] = "94.9950";
  api.primary[10] = api.ticker[6] = api.ticker[36] = "35001";
  api.ticker[37] = "3324919";
  assert.equal((await check()).status, "matched");
});

test("both US corroboration calls share one short deadline, preserving the original capture; caller abort propagates", async t => {
  const api = feed(t);
  let secondSignal;
  api.secondary = async () => {
    await new Promise(resolve => setTimeout(resolve, 1500));
    return new Response('v_usBRK.B="' + api.ticker.join("~") + '";');
  };
  api.bar = ({ signal }) => {
    secondSignal = signal;
    return new Response(new ReadableStream());
  };
  const pending = fetchUSRealtimeSnapshot("BRK.B");
  await setImmediate();
  t.mock.timers.tick(1500);
  await setImmediate();
  assert.equal(secondSignal.aborted, false);
  t.mock.timers.tick(400);
  const value = await pending;
  assert.equal(secondSignal.aborted, true);
  assert.equal(value.price, 101);
  assert.equal(value.fetchedAt, new Date(now).toISOString());
  assert.equal(value.crossCheck.status, "unavailable");
  api.secondary = () => new Promise(() => {});
  const caller = new AbortController();
  const next = fetchUSRealtimeSnapshot("BRK.B", caller.signal);
  await setImmediate();
  caller.abort();
  await assert.rejects(next, { name: "AbortError" });
});

test("regular-session previous closes are compared directly without using a historical level across a split", async t => {
  const api = feed(t, { captured: Date.parse(day + "T17:20:00Z") });
  api.primary[25] = "Dec 24 12:15PM EST";
  api.ticker[30] = day + " 12:15:15";
  api.ticker[4] = "50.00";
  const quote = await fetchUSRealtimeSnapshot("BRK.B");
  assert.equal(quote.crossCheck.status, "conflict");
  assert.match(quote.crossCheck.detail, /前收/);
  assert.equal(quote.previousClose, 100);
  assert.equal(quote.crossCheck.secondary.previousClose, 50);
});

test("only a live, regular Sina source can initiate a different-provider comparison", async t => {
  const { crossCheckUSQuote } = await import("../app/lib/usQuoteCrossCheck.ts");
  const api = feed(t);
  const quote = await fetchUSRealtimeSnapshot("BRK.B");
  api.calls.length = 0;
  for (const patch of [{ source: "腾讯美股常规报价" }, { quoteKind: "daily-close" }, { quoteKind: "daily-bar" },
    { fetchedAt: new Date(now + 1).toISOString() }]) {
    const result = await crossCheckUSQuote({ ...quote, ...patch }, new AbortController().signal);
    assert.equal(result.status, "incomparable");
  }
  assert.equal(api.calls.length, 0);
});
