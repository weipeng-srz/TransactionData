import assert from "node:assert/strict";
import test from "node:test";
import { fetchScreenerFeed, parseCNListResponse, parseUSListResponse } from "../app/lib/screenerData.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";

const day = "2026-12-25";
const timeline = [...previousEquitySessions("CN", day, 30).reverse(), day];
const rows = timeline.map(date => ({ day: date, open: 12, high: 12.5, low: 11.5, close: 12, volume: 1e7 }));
const quote = {
  code: "600000", symbol: "sh600000", name: "样本", trade: 12, settlement: 11.9, changepercent: 1,
  open: 11.9, high: 12.2, low: 11.7, volume: 1e7, amount: 1.2e8, turnoverratio: 2,
  ticktime: "15:00:00", day,
};
const zeroPool = { qdate: "20261225", tc: 0, pool: [] };
const offline = () => new Response("offline", { status: 404 });

function source(t) {
  const data = { quotes: [quote], history: rows, benchmark: rows, limit: zeroPool, down: zeroPool, symbols: [] };
  t.mock.method(Date, "now", () => Date.parse(day + "T07:03:00Z"));
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("getHQNodeStockCount")) return new Response(String(data.quotes.length));
    if (url.pathname.endsWith("getHQNodeData")) return Response.json(data.quotes);
    if (url.pathname.endsWith("getKLineData")) {
      const symbol = url.searchParams.get("symbol");
      if (symbol === "sh000300") return data.benchmark ? Response.json(data.benchmark) : offline();
      data.symbols.push(symbol);
      return Response.json(data.history);
    }
    if (url.hostname === "push2ex.eastmoney.com") {
      const pool = url.pathname.endsWith("getTopicZTPool") ? data.limit : data.down;
      return pool ? Response.json({ data: pool }) : offline();
    }
    return offline();
  });
  return data;
}

const scan = () => fetchScreenerFeed("CN", undefined, true);

test("a mismatched A-share ticker never supplies daily bars to a different code or inflates breadth", async t => {
  const data = source(t);
  data.quotes = [quote, { ...quote, code: "600001", symbol: "sh600002" }];
  const result = await scan();
  assert.deepEqual(data.symbols, ["sh600000"]);
  assert.deepEqual(result.opportunities.map(item => item.symbol), ["600000"]);
  assert.equal(result.diagnostics.incomplete, true);
  assert.match(result.diagnostics.warnings.join(), /1\/2/);
  assert.match(result.snapshot.breadthLabel, /样本/);
  assert.match(result.snapshot.liquidity, /样本/);
  assert.equal(parseCNListResponse(JSON.stringify([null, quote])).length, 1);
});

test("only an explicit complete dated limit pool proves absence, and unavailable counts differ from zero", async t => {
  const data = source(t);
  const current = await scan();
  assert.equal(current.opportunities[0].limitStatus.state, "not-listed");
  assert.equal(current.snapshot.event, "涨停 0 · 跌停 0");
  assert.equal(current.structure.stats.find(item => item.label === "首板").value, "0");
  data.down = null;
  for (const limit of [
    null, { qdate: zeroPool.qdate }, { qdate: zeroPool.qdate, tc: null, pool: [] },
    { ...zeroPool, qdate: "20261224" }, { ...zeroPool, tc: 1 }, { ...zeroPool, tc: 2, pool: [{ c: "600002" }, { c: "600002" }] },
  ]) {
    data.limit = limit;
    const result = await scan();
    assert.equal(result.opportunities[0].limitStatus.state, "unknown", JSON.stringify(limit));
    assert.doesNotMatch(result.snapshot.event, /涨停 0|跌停 0/);
    assert.equal(result.structure.stats.find(item => item.label === "首板").value, "—");
    assert.equal(result.structure.stats.find(item => item.label === "炸板次数").value, "—");
  }
  data.limit = { ...zeroPool, tc: 2, pool: [{ c: quote.code, p: 12000, ztp: 12000, lbc: 1, zbc: 0, zdp: 1 }] };
  assert.equal((await scan()).opportunities[0].limitStatus.state, "sealed");
});

test("an absent benchmark never becomes 0%, grants relative points or passes an A-share phase gate", async t => {
  const data = source(t);
  const [flat] = (await scan()).opportunities;
  assert.equal(flat.benchmarkReturn20, 0);
  assert.equal(flat.relativeStrength20, 0);
  for (const benchmark of [null, rows.slice(-20)]) {
    data.benchmark = benchmark;
    const [unavailable] = (await scan()).opportunities;
    assert.equal(unavailable.benchmarkReturn20, null);
    assert.equal(unavailable.relativeStrength20, null);
    assert.equal(unavailable.score, flat.score);
    for (const phase of Object.values(unavailable.phaseAnalysis)) {
      assert.equal(phase.actionable, false);
      assert.match(phase.gateReason, /基准.*不足|基准.*缺失/);
    }
    assert.ok(unavailable.phaseAnalysis.mainUptrend.rawScore < flat.phaseAnalysis.mainUptrend.rawScore);
  }
});

test("a mismatched 20-session sample or an undated A-share list quote cannot claim excess performance", async t => {
  const data = source(t);
  data.benchmark = rows.map((bar, index) => index === rows.length - 5 ? { ...bar, day: rows[index - 1].day } : bar);
  const [mismatched] = (await scan()).opportunities;
  assert.equal(mismatched.audit.benchmarkWindow, undefined);
  assert.equal(mismatched.relativeStrength20, null);
  data.benchmark = rows;
  data.quotes = [{ ...quote, day: undefined }];
  const [undated] = (await scan()).opportunities;
  assert.equal(undated.quoteEvidence.tradeDate, "");
  assert.equal(undated.relativeStrength20, null);
});

test("impossible OHLC, dates and absent volume history cannot produce a price score", async t => {
  const data = source(t);
  for (const invalid of [{ high: 10 }, { low: 13 }, { day: "2026-11-31" }, { volume: null }]) {
    data.history = rows.map((bar, i) => i === rows.length - 3 ? { ...bar, ...invalid } : bar);
    const result = await scan();
    assert.equal(result.opportunities.length, 0, JSON.stringify(invalid));
    assert.equal(result.diagnostics.incomplete, true);
    assert.deepEqual(result.diagnostics.sampling.basisExcluded, [quote.code]);
  }
  data.history = rows.map(bar => ({ ...bar, volume: 0 }));
  assert.equal((await scan()).opportunities.length, 0);
});

test("heavy volume does not turn a negative quote into a rising signal", async t => {
  const data = source(t);
  data.quotes = [{ ...quote, settlement: 12.25, changepercent: -2, volume: 2e7, amount: 2.4e8 }];
  const [stock] = (await scan()).opportunities;
  assert.equal(stock.signal, "放量下跌");
  assert.equal(stock.strategies.includes("放量上涨"), false);
});

test("an unknown US venue is never labeled NASDAQ and partial invalid input preserves the other symbols", () => {
  const us = { symbol: "AAPL", name: "Apple", price: 100, chg: 4, volume: 1e7, mktcap: 1e10 };
  const page = parseUSListResponse('var x=(' + JSON.stringify({ count: 3, data: [null, us, { ...us, symbol: "XYZ", market: "NASDAQ" }] }) + ')');
  assert.equal(page.quotes[0].exchange, "交易所待核验");
  assert.equal(page.quotes[1].exchange, "NASDAQ");
});

test("a newly fetched stale auction quote or malformed trades cannot authorize a candidate", async () => {
  const { checkCandidate } = await import("../app/lib/candidateQuote.ts");
  const now = new Date(day + "T01:31:10Z");
  const fetchedAt = now.toISOString();
  const stock = {
    market: "CN", symbol: quote.code, quoteEvidence: { tradeDate: day, capturedAt: fetchedAt },
    limitStatus: { state: "not-listed", date: day }, audit: { lastBarDate: day }, plan: {},
  };
  const snapshot = {
    code: stock.symbol, date: day, time: "09:31:08", fetchedAt, marketStatus: "交易中", minuteStatus: "ready",
    minuteCandles: [{ time: "09:31", close: 12, volume: 100 }], price: 12, volume: 100, amount: 1200,
    asks: [{ price: 12.01, volume: 300 }],
  };
  assert.equal(checkCandidate(stock, snapshot, now).ready, true);
  for (const patch of [{ time: "09:25:00" }, { volume: undefined }, { amount: NaN }, { asks: [{ price: Infinity, volume: 100 }] }])
    assert.equal(checkCandidate(stock, { ...snapshot, ...patch }, now).ready, false);
});

test("a Beijing listing uses its own financial report and never accepts a different issuer or future disclosure", async t => {
  const data = source(t);
  data.quotes = [{ ...quote, symbol: "bj920001", code: "920001" }];
  const priorFetch = globalThis.fetch;
  const filters = [];
  const report = {
    SECURITY_CODE: "920001", SECUCODE: "920001.BJ", SECURITY_NAME_ABBR: "样本", REPORT_DATE: "2026-09-30",
    NOTICE_DATE: "2026-10-30", TOTALOPERATEREVE: 3e9, PARENTNETPROFIT: 5e8, TOTAL_SHARE: 1e8, BPS: 5,
  };
  let item = { ...report, SECURITY_CODE: "600000", SECUCODE: "600000.SH" };
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.hostname !== "datacenter-web.eastmoney.com") return priorFetch(input, init);
    filters.push(url.searchParams.get("filter"));
    return Response.json({ result: { data: [item] } });
  });
  assert.equal((await scan()).opportunities[0].researchScore, undefined);
  assert.deepEqual(filters, ['(SECUCODE="920001.BJ")']);
  item = { ...report, NOTICE_DATE: "2026-12-28" };
  assert.equal((await scan()).opportunities[0].researchScore, undefined);
  item = report;
  assert.ok((await scan()).opportunities[0].researchScore);
  assert.equal(filters.length, 3, "invalid evidence must not populate the financial cache");
});

test("CN scans reject corrupted active quotes and remove ST names with corporate-action prefixes from the standard pool", async t => {
  const data = source(t);
  data.quotes = [quote, ...[{ name: "XDST样本" }, { name: "DRSST样本" }, { high: 11 }, { day: "2026-11-31" },
    { settlement: null }, { volume: null }, { amount: "" }, { turnoverratio: null }, { changepercent: null }]
    .map((patch, i) => ({ ...quote, ...patch, code: String(600001 + i), symbol: "sh" + (600001 + i) }))];
  const feed = await scan();
  assert.equal(feed.diagnostics.scannedCount, 3);
  assert.deepEqual(data.symbols, ["sh600000"]);
  assert.equal(feed.diagnostics.qualityCount, 1);
  assert.equal(feed.diagnostics.incomplete, true);
  assert.equal(feed.diagnostics.sampling.excluded.find(group => group.label.includes("ST")).count, 2);
});

test("US scans retain valid movers but disclose invalid records on otherwise successful pages", async t => {
  const us = { symbol: "XYZ", market: "NYSE", name: "Sample", price: 12, chg: 1, volume: 1e7, mktcap: 1e10 };
  const daily = rows.map(r => ({ d: r.day, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume }));
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      const data = url.searchParams.get("page") === "1" ? [null, us] : [];
      return new Response('var x=(' + JSON.stringify({ count: 2, data }) + ')');
    }
    if (url.pathname.includes("US_MinKService.getDailyK"))
      return new Response('var x=(' + JSON.stringify(daily) + ')');
    return offline();
  });
  const feed = await fetchScreenerFeed("US", undefined, true);
  assert.equal(feed.diagnostics.scannedCount, 1);
  assert.equal(feed.diagnostics.failedPageCount, 0);
  assert.equal(feed.diagnostics.incomplete, true);
  assert.match(feed.diagnostics.quoteWarnings.join(), /1 条.*无效/);
  assert.equal(feed.opportunities[0].symbol, us.symbol);
});

test("exchange agreement still rejects index and B-share identifiers in the A-share universe", () => {
  const input = ["sz399001", "sz399006", "bj900901", "sh000001", "sz600000",
    "sh600000", "sh688001", "sh689001", "sz000001", "sz301001", "bj920001", "bj830001"];
  const parsed = parseCNListResponse(JSON.stringify(input.map(symbol => ({ ...quote, code: symbol.slice(2), symbol }))));
  assert.deepEqual(parsed.map(item => item.symbol), input.slice(5));
});

test("screening never coerces array tickers, bad times or missing prices into quote facts", () => {
  for (const patch of [{ symbol: [quote.symbol] }, { code: [quote.code] }, { ticktime: "25:80:00" }, { day: [quote.day] }]) {
    assert.deepEqual(parseCNListResponse(JSON.stringify([{ ...quote, ...patch }])), []);
  }
  const raw = { symbol: "XYZ", price: 12, chg: 1, volume: 200, mktcap: ["400000000"] };
  const { quotes, invalidCount } = parseUSListResponse("x(" + JSON.stringify({ count: 2, data: [raw, { ...raw, symbol: ["XYZ"] }] }) + ")");
  assert.equal(invalidCount, 1);
  for (const field of ["open", "high", "low", "previousClose"]) assert.equal(quotes[0][field], null);
  assert.equal(quotes[0].marketCap, 0);
});

test("daily history shortage and transport failure are distinct screening outcomes", async t => {
  const data = source(t);
  data.history = rows.slice(-10);
  const short = (await scan()).diagnostics;
  assert.deepEqual(short.sampling.shortHistory, [quote.code]);
  assert.deepEqual(short.sampling.failedHistory, []);
  assert.match(short.warnings.join(), /日 K 历史不足/);
  assert.doesNotMatch(short.warnings.join(), /日 K 历史数据获取或校验失败/);
  data.history = { error: "unavailable" };
  const failed = (await scan()).diagnostics;
  assert.deepEqual(failed.sampling.failedHistory, [quote.code]);
  assert.match(failed.warnings.join(), /日 K 历史数据获取或校验失败/);
});

test("the weekend CN scan must not use a disclosure later than the quote session", async t => {
  const data = source(t);
  Date.now.mock.mockImplementation(() => Date.parse("2026-12-26T05:00:00Z"));
  data.quotes = [{ ...quote, code: "600888", symbol: "sh600888" }];
  const prior = globalThis.fetch;
  const record = { SECURITY_CODE: "600888", SECUCODE: "600888.SH", SECURITY_NAME_ABBR: "样本",
    REPORT_DATE: "2026-09-30", NOTICE_DATE: "2026-12-26", TOTALOPERATEREVE: 3e9, PARENTNETPROFIT: 5e8, TOTAL_SHARE: 1e8, BPS: 5 };
  t.mock.method(globalThis, "fetch", async (input, init) => new URL(input).hostname === "datacenter-web.eastmoney.com"
    ? Response.json({ result: { data: [record] } }) : prior(input, init));
  const before = (await scan()).opportunities[0];
  assert.equal(before.quoteEvidence.tradeDate, day);
  assert.equal(before.researchScore, undefined);
  record.NOTICE_DATE = day;
  assert.ok((await scan()).opportunities[0].researchScore);
});
