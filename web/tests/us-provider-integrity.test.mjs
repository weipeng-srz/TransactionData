import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { POST as lookup } from "../app/api/us-stock-lookup/route.ts";
import { POST as realtime } from "../app/api/us-stock-realtime/route.ts";
import { aggregateCandles, parseMarketCsv } from "../app/lib/market.ts";
import { readHoldingDailyHistory, verifyHoldingDailyClose } from "../app/lib/holdingDailyLevels.ts";
import { fetchUSDailyRows, fetchUSMarketCsv, parseUSDailyResponse } from "../app/lib/usStockMarket.ts";
import { parseUSQuoteResponse } from "../app/lib/usStockRealtime.ts";
import { adjustUSDailyRows, parseUSActions } from "../app/lib/usCorporateActions.ts";
import { parseUSStockSuggestions } from "../app/lib/usStockLookup.ts";
import { combineUSMinutes, loadUSMinutes, parseEastmoneyUSMinutes, parseSinaUSMinutes } from "../app/lib/usMinuteMarket.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { reviewPrice } from "../app/lib/corporateActions.ts";

const date = "2026-12-24";
const row = { d: date, o: "100.00", h: "110.00", l: "95.00", c: "101.00", v: 101, a: "10240.25" };
const market = { code: "AAPL", days: 20 };
const closed = new Date(date + "T18:05:00Z");
const post = body => new Request("http://localhost", { method: "POST", body: JSON.stringify(body) });
const unavailable = () => new Response("", { status: 503 });
const suggestions = () => new Response('var trendsight="Microsoft,41,msft,msft,Microsoft,,Microsoft,99;";');
const daily = rows => Response.json(rows);
function quoteBody(symbol, overrides = {}) {
  const cells = Array(31).fill("");
  Object.assign(cells, { 0: "stock", 1: "101", 4: "1", 5: "100", 6: "110", 7: "95", 10: "101",
    25: "Dec 24 01:00PM EST", 26: "100", 30: "10240.25", ...overrides });
  return 'var hq_str_gb_' + symbol + '="' + cells.join(",") + '";';
}

test("ticker-shaped searches do not silently select a different listing or mislabel its daily history", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("suggest3")) return suggestions();
    if (String(url).includes("getDailyK")) return daily([row]);
    return unavailable();
  });
  assert.equal((await lookup(post({ query: "AAPL" }))).status, 404);
  assert.equal((await (await lookup(post({ query: "Microsoft" }))).json()).code, "MSFT");
  assert.equal((await (await lookup(post({ query: "Microsoft Corp" }))).json()).code, "MSFT");
  assert.equal((await (await lookup(post({ query: "AAPL", multiple: true }))).json())[0].code, "MSFT");
  const data = parseMarketCsv(await fetchUSMarketCsv(market));
  assert.equal(data.stockNames.AAPL, "AAPL");
});

test("a matching ticker is real even if the provider uses the ticker itself as a name", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response('var trendsight="AAPL,41,aapl,aapl,AAPL,,AAPL,99;";'));
  assert.equal((await (await lookup(post({ query: "AAPL" }))).json()).code, "AAPL");
});

test("contradictory ticker columns cannot attach another company's name to history", async t => {
  const records = "Microsoft,41,aapl,msft,Microsoft,,Microsoft,99;BRK.B,41,brk$b,brk.b,Berkshire,,BRK.B,99;Apple,41,aapl,,Apple,,Apple,99;";
  const parsed = parseUSStockSuggestions('var trendsight="' + records + '";');
  assert.deepEqual(parsed.map(item => [item.code, item.name]), [["BRK.B", "Berkshire"], ["AAPL", "Apple"]]);
  t.mock.method(globalThis, "fetch", async () => new Response('var trendsight="AAPL,41,msft,msft,AAPL,,AAPL,99;";'));
  assert.equal((await lookup(post({ query: "AAPL" }))).status, 404);
});

test("an upstream block page is a failed lookup, not proof that no ticker exists", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response("<html>rate limited</html>"));
  assert.equal((await lookup(post({ query: "AAPL" }))).status, 502);
  assert.equal((await lookup(post({ query: "AAPL", multiple: true }))).status, 502);
});

test("quote identity and previous close must be verifiable, including share-class symbols and a true unchanged quote", () => {
  assert.throws(() => parseUSQuoteResponse(quoteBody("msft"), "AAPL", closed));
  assert.throws(() => parseUSQuoteResponse(quoteBody("msft") + quoteBody("aapl"), "AAPL", closed));
  assert.equal(parseUSQuoteResponse(quoteBody("brk$b"), "BRK.B", closed).code, "BRK.B");
  assert.throws(() => parseUSQuoteResponse(quoteBody("aapl", { 4: "", 26: "" }), "AAPL", closed));
  assert.throws(() => parseUSQuoteResponse(quoteBody("aapl", { 4: "103", 26: "" }), "AAPL", closed));
  const flat = parseUSQuoteResponse(quoteBody("aapl", { 4: "0", 26: "" }), "AAPL", closed);
  assert.equal(flat.previousClose, flat.price);
  assert.equal(flat.changePct, 0);
  const quote = parseUSQuoteResponse(quoteBody("aapl", { 2: "-12", 4: "-12", 5: "", 6: "", 7: "" }), "AAPL", closed);
  assert.deepEqual([quote.open, quote.high, quote.low], [0, 0, 0]);
  assert.deepEqual([quote.change, quote.changePct], [1, 1]);
  assert.throws(() => parseUSQuoteResponse(quoteBody("aapl", { 1: "0xff" }), "AAPL", closed));
  assert.throws(() => parseUSQuoteResponse(quoteBody("aapl", { 7: "102" }), "AAPL", closed));
  assert.throws(() => parseUSQuoteResponse(quoteBody("aapl", { 10: "" }), "AAPL", closed));
});

test("a minute feed for another listing cannot join a same-day quote, with or without an echoed code", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  const bar = { ...row, d: date + " 09:31:00" };
  t.mock.method(globalThis, "fetch", async url => {
    if (!String(url).includes("getMinK")) return unavailable();
    return Response.json([String(url).includes("symbol=WRONG") ? { ...bar, symbol: "OTHER" } : bar]);
  });
  const signal = new AbortController().signal;
  const mismatched = await loadUSMinutes("WRONG", signal);
  assert.equal(mismatched, undefined);
  const good = await loadUSMinutes("RIGHT", signal);
  assert.equal(combineUSMinutes({ code: "RIGHT", date }, good).minuteCandles.length, 1);
  assert.equal(combineUSMinutes({ code: "OTHER", date }, good).minuteCandles.length, 0);
});

test("contradictory prints cannot be resolved by row order, while a clean independent minute source remains usable", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(date + "T14:31:15Z") });
  const first = { ...row, d: date + " 09:31:00" }, other = { ...first, c: "103" };
  for (const batch of [[first, other], [other, first]]) {
    assert.throws(() => parseSinaUSMinutes(JSON.stringify(batch)), /冲突/);
  }
  const stale = [first, other].map(bar => ({ ...bar, d: "2026-12-23 09:31:00" }));
  assert.equal(parseSinaUSMinutes(JSON.stringify([...stale, first])).date, date);
  const backup = { code: "MTEST", market: 105, klines: [date + " 22:31,100,101,110,95,100,10100"] };
  assert.throws(() => parseEastmoneyUSMinutes({ data: { ...backup, klines: [
    ...backup.klines, date + " 22:31,100,103,110,95,100,10300",
  ] } }, "105.MTEST"), /冲突/);
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getMinK")) return Response.json([first, other]);
    if (String(url).includes("searchapi.")) return Response.json({ QuotationCodeTable: { Data: [
      { Classify: "UsStock", Code: "MTEST", MktNum: "105", QuoteID: "105.MTEST" },
    ] } });
    return Response.json({ data: backup });
  });
  const selected = await loadUSMinutes("MTEST", new AbortController().signal);
  assert.match(selected.source, /东方财富/);
  assert.equal(selected.candles[0].close, 101);
});

test("a slow failed minute supplement cannot roll the completed cache back to an earlier prefix", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  const full = Array.from({ length: 210 }, (_, i) => ({
    ...row, d: date + " " + new Date(Date.UTC(2026, 11, 24, 9, 31 + i)).toISOString().slice(11, 19),
  }));
  let calls = 0;
  const pendingSearch = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getMinK")) return Response.json(++calls === 1 ? full.slice(0, 9) : full);
    if (String(url).includes("searchapi.")) return pendingSearch.promise;
    return unavailable();
  });
  const load = () => loadUSMinutes("RACET", new AbortController().signal);
  const older = load();
  await setImmediate();
  t.mock.timers.tick(300);
  assert.equal((await load()).candles.length, 210);
  pendingSearch.resolve(unavailable());
  assert.equal((await older).candles.length, 9);
  assert.equal((await load()).candles.length, 210);
  assert.equal(calls, 2);
  t.mock.timers.tick(240_000);
  assert.equal((await load()).candles.length, 210);
  assert.equal(calls, 3);
});

test("malformed corporate-action values cannot manufacture a split or dividend", () => {
  const factors = patch => "var AAPL_qfq=" + JSON.stringify({ total: 2, data: [
    { d: date, f: 1, c: 0 }, { d: "1970-01-01", f: "0.5", c: "-0.25", ...patch },
  ] });
  for (const patch of [{ f: true }, { f: [2] }, { c: false }, { c: " " }, { c: ["-1"] }]) {
    assert.throws(() => parseUSActions(factors(patch), "AAPL"));
  }
  const [event] = parseUSActions(factors({}), "AAPL");
  assert.equal(event.cash, .5);
  assert.equal(event.ratio, 2);
});

test("cash adjustments need the actual previous session close, while a pure split still uses its ratio", () => {
  const event = { date, cash: 20, ratio: 1, source: "新浪美股复权" };
  const older = { date: "2026-12-22", close: 100 }, prior = { date: "2026-12-23", close: 120 };
  const current = { date, open: 100, close: 100 };
  const complete = adjustUSDailyRows([older, prior, current], "AAPL", [event]);
  assert.equal(complete.get(older.date).factor, 1.2);
  assert.equal(complete.get(date).uncertain, false);
  const missing = adjustUSDailyRows([older, current], "AAPL", [event]);
  assert.equal(missing.get(older.date).factor, 1);
  assert.equal(missing.get(date).uncertain, true);
  const split = adjustUSDailyRows([older, current], "AAPL", [{ ...event, cash: 0, ratio: 2 }]);
  assert.equal(split.get(older.date).factor, 2);
  assert.equal(split.get(date).uncertain, false);
});

test("wrong-symbol quotes fall back to dated daily data and never use the opening price as yesterday's close", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  const rows = [row];
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("hq.sinajs.cn")) return new Response(quoteBody("msft", { 1: "102" }));
    if (String(url).includes("getDailyK")) return daily(rows);
    if (String(url).includes("suggest3")) return suggestions();
    return unavailable();
  });
  assert.equal((await realtime(post(market))).status, 502);
  rows.unshift({ ...row, d: "2026-12-22", c: 98 });
  assert.equal((await realtime(post(market))).status, 502, "a two-session gap is not yesterday's close");
  rows.unshift({ ...row, d: "2026-12-23", c: 99 });
  const result = await (await realtime(post(market))).json();
  assert.equal(result.code, "AAPL");
  assert.equal(result.name, "AAPL");
  assert.equal(result.date, date);
  assert.equal(result.time, "");
  assert.equal(result.quoteKind, "daily-bar");
  assert.equal(result.previousClose, 99);
  assert.equal(result.price, 101);
});

test("daily parsing isolates malformed values, orders rows and refuses conflicting observations for one date", () => {
  const older = { ...row, d: "2026-12-23" };
  const invalid = [
    { d: "2026-02-31" }, { d: "2026-12-25" }, { d: "2026-12-26" },
    { l: 102 }, { h: 98 }, { h: 94 }, { c: false }, { o: [100] },
    { v: null }, { v: " " }, { v: false }, { v: "-1" }, { v: 3.5 },
  ].map(patch => ({ ...row, d: "2026-12-22", ...patch }));
  const parsed = parseUSDailyResponse(JSON.stringify([null, row, ...invalid, older, row]));
  assert.deepEqual(parsed.map(item => item.date), ["2026-12-23", date]);
  assert.throws(() => parseUSDailyResponse(JSON.stringify([row, { ...row, c: 105 }])), /冲突/);
  assert.throws(() => parseUSDailyResponse(JSON.stringify([{ ...row, symbol: "MSFT" }]), "AAPL"), /请求证券/);
});

test("daily OHLC proxies preserve provider shares and USD cents, including half days and tiny volumes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  const rows = [row, { ...row, d: "2026-12-23", v: "1", a: "100.01" }, { ...row, d: "2026-12-22", v: 3, a: null }];
  t.mock.method(globalThis, "fetch", async url => String(url).includes("getDailyK") ? daily(rows) : unavailable());
  const csv = await fetchUSMarketCsv(market);
  const data = parseMarketCsv(csv);
  const candles = aggregateCandles(data.rows, "AAPL", "1d");
  assert.deepEqual(candles.map(c => [c.date, c.volume, Math.round(c.amount * 100)]),
    [["2026-12-22", 3, 30300], ["2026-12-23", 1, 10001], [date, 101, 1024025]]);
  assert.equal(data.rows.filter(r => r.date === date).at(-1).time, "13:00:00");
  assert.equal(data.rows.filter(r => r.date === "2026-12-23").at(-1).time, "16:00:00");
  assert.ok(data.rows.every(r => r.volume > 0 || r.amount === 0));
  assert.equal(data.dailyContexts["2026-12-22"].amountEstimated, true);
  assert.equal(data.dailyContexts[date].amountEstimated, undefined);
  assert.ok(Math.abs(candles.at(-1).vwap - Number(row.a) / row.v) < 1e-8);
  assert.match(data.amountBasis, /估算/);
  assert.match(csv, /数据截止=2026-12-24/);
});

test("daily USD turnover remains raw while adjusted VWAP respects the split factor", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getDailyK")) return daily([
      { ...row, d: "2026-12-23" }, { ...row, o: 50, h: 55, l: 47, c: 50.5, a: 5120 },
    ]);
    if (String(url).endsWith("_qfq.js")) return new Response("var AAPL_qfq=" + JSON.stringify({ total: 2, data: [
      { d: date, f: 1, c: 0 }, { d: "1970-01-01", f: .5, c: 0 },
    ] }));
    return unavailable();
  });
  const data = parseMarketCsv(await fetchUSMarketCsv(market));
  const [prior] = aggregateCandles(data.rows, "AAPL", "1d");
  assert.equal(prior.close, 50.5);
  assert.ok(Math.abs(prior.amount - Number(row.a)) < 1e-8);
  assert.ok(Math.abs(prior.vwap - Number(row.a) / row.v / 2) < 1e-8);
});

test("one-share sub-cent daily prints retain their four-decimal turnover and VWAP", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  let tick;
  t.mock.method(globalThis, "fetch", async url => String(url).includes("getDailyK")
    ? daily([{ d: date, o: tick, h: tick, l: tick, c: tick, v: 1, a: tick }]) : unavailable());
  for (tick of ["0.0012", "0.0245", "0.0475", "1.0050"]) {
    const data = parseMarketCsv(await fetchUSMarketCsv(market));
    const [candle] = aggregateCandles(data.rows, "AAPL", "1d");
    assert.deepEqual([candle.close, candle.amount, candle.vwap], Array(3).fill(Number(tick)));
  }
});

test("daily rows cannot outrun the New York open", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(date + "T14:29:59Z") });
  t.mock.method(globalThis, "fetch", async () => daily([{ ...row, d: "2026-12-23" }, row, { ...row, d: "2026-12-28" }]));
  assert.deepEqual((await fetchUSDailyRows("AAPL")).map(r => r.date), ["2026-12-23"]);
  t.mock.timers.tick(1000);
  assert.deepEqual((await fetchUSDailyRows("AAPL")).map(r => r.date), ["2026-12-23", date]);
});

test("a malformed in-window observation cannot shorten or shift the screener lookback", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  const days = [...previousEquitySessions("US", date, 21).reverse(), date];
  const rows = days.map(d => ({ ...row, d }));
  t.mock.method(globalThis, "fetch", async () => daily(rows));
  rows[0].l = 120;
  assert.equal((await fetchUSDailyRows("AAPL", 20)).length, 20, "out-of-window anomalies stay isolated");
  rows[18].l = 120;
  await assert.rejects(fetchUSDailyRows("AAPL", 20), /价量/);
  rows[18].l = row.l;
  rows.at(-1).v = undefined;
  await assert.rejects(fetchUSDailyRows("AAPL", 20), /价量/);
});

test("a split before the visible window still blocks unreconciled holdings without manufacturing old prices", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: closed.getTime() });
  const days = [...previousEquitySessions("US", date, 211).reverse(), date];
  const split = days[10];
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getDailyK")) return daily(days.map(d => ({
      d, o: d < split ? 100 : 50, h: d < split ? 100 : 50, l: d < split ? 100 : 50, c: d < split ? 100 : 50, v: 100,
    })));
    if (String(url).endsWith("_qfq.js")) return new Response("var AAPL_qfq=" + JSON.stringify({ total: 2, data: [
      { d: split, f: 1, c: 0 }, { d: "1970-01-01", f: .5, c: 0 },
    ] }));
    return unavailable();
  });
  for (const window of [180, 1250]) {
    const csv = await fetchUSMarketCsv({ code: "AAPL", days: window });
    const data = parseMarketCsv(csv);
    const history = readHoldingDailyHistory(data, "AAPL", "US", "fixture", closed.toISOString(), csv);
    assert.equal(history.actions.length, 1);
    assert.equal(history.actions[0].ratio, 2);
    assert.equal(history.bars.has(split), window === 1250);
    assert.equal(aggregateCandles(data.rows, "AAPL", "1d")[0].close, 50);
    const quote = { code: "AAPL", date, price: 50, previousClose: 50 };
    const holding = { code: "AAPL", market: "US", shares: 100, cost: 100, updatedAt: "2025-12-10T20:00:00Z" };
    assert.equal(reviewPrice("AAPL", "US", quote, history, holding).splitPending, true);
    assert.ok(!reviewPrice("AAPL", "US", quote, history, { ...holding, updatedAt: "2026-12-10T20:00:00Z" })?.splitPending);
  }
});

test("a slow name lookup cannot move a pre-close daily observation past the closing bell", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(date + "T17:59:59.500Z") });
  let release;
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getDailyK")) return daily([row]);
    if (String(url).includes("suggest3")) return new Promise(resolve => { release = resolve; });
    return unavailable();
  });
  const pending = fetchUSMarketCsv(market);
  await setImmediate();
  t.mock.timers.tick(1300);
  release(suggestions());
  const csv = await pending;
  const history = readHoldingDailyHistory(parseMarketCsv(csv), "AAPL", "US", "fixture", new Date().toISOString(), csv);
  assert.equal(history.observedAt, date + " 12:59:59");
  assert.equal(verifyHoldingDailyClose(history, parseUSQuoteResponse(quoteBody("aapl"), "AAPL"), "US"), false);
});

test("a later cross-check has its own receipt bound without advancing the daily price timestamp", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(date + "T18:25:00Z") });
  const start = Date.parse(date + "T14:30:00Z") / 1000;
  const end = Date.parse(date + "T18:00:00Z") / 1000;
  let send;
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getDailyK")) return daily([row]);
    if (String(url).includes("finance.yahoo.com")) return new Promise(resolve => { send = resolve; });
    return unavailable();
  });
  const pending = fetchUSMarketCsv(market);
  await setImmediate();
  t.mock.timers.tick(1100);
  send(Response.json({ chart: { result: [{
    meta: { symbol: "AAPL", currency: "USD", exchangeTimezoneName: "America/New_York", dataGranularity: "1d",
      instrumentType: "EQUITY", regularMarketPrice: 101, regularMarketTime: end, currentTradingPeriod: { regular: { start, end } } },
    timestamp: [start], indicators: { quote: [{ open: [100], high: [110], low: [95], close: [101], volume: [101] }] },
  }] } }));
  const csv = await pending;
  const history = readHoldingDailyHistory(parseMarketCsv(csv), "AAPL", "US", "fixture", new Date().toISOString(), csv);
  assert.equal(history.observedAt, date + " 13:25:00");
  assert.equal(history.publicClose?.observedAt, date + " 13:25:01");
});

test("the exchange directory is optional even when its response body ignores cancellation", async t => {
  const { withUSExchange: isolated } = await import("../app/lib/usExchangeDirectory.ts?timeout");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: closed.getTime() });
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () => {
    reads++;
    return { ok: true, json: () => new Promise(() => {}) };
  });
  const candidates = [{ code: "AAPL", market: "US", currency: "USD", name: "Apple" }];
  const pending = isolated(candidates);
  await setImmediate();
  t.mock.timers.tick(1801);
  assert.equal((await pending)[0].code, "AAPL");
  assert.equal((await isolated(candidates))[0].exchange, undefined);
  assert.equal(reads, 1);
});

test("caller cancellation reaches optional and mandatory US history providers even if fetch ignores abort", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: closed.getTime() });
  const signals = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    signals.push(init.signal);
    return new Promise(() => {});
  });
  const caller = new AbortController();
  const pending = fetchUSMarketCsv(market, caller.signal);
  await setImmediate();
  caller.abort();
  assert.ok(signals.length >= 3);
  assert.ok(signals.every(signal => signal.aborted));
  await assert.rejects(pending, { name: "AbortError" });
});

test("independent directory requests cannot cancel or replace one another's completed cache", async t => {
  const { withUSExchange: isolated } = await import("../app/lib/usExchangeDirectory.ts?concurrent");
  const candidates = [{ code: "BRK.B", market: "US", currency: "USD", name: "Berkshire Hathaway" }];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) return new Promise(() => {});
    return Response.json({ fields: ["ticker", "exchange"], data: [["BRK-B", "NYSE"]] });
  });
  const caller = new AbortController();
  const pending = isolated(candidates, caller.signal);
  await setImmediate();
  const other = isolated(candidates);
  caller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal((await other)[0].exchange, "NYSE");
  assert.equal((await isolated(candidates))[0].exchange, "NYSE");
  assert.equal(calls, 2);
});
