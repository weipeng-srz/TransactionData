import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { GET } from "../app/api/screener/route.ts";
import { candidateStage, hasTradingBarrier, isSpecialTreatment, isStarBoard } from "../app/lib/screenerAssessment.ts";
import { parseScanBatch, readScanStream } from "../app/lib/screenerScan.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";

const history = previousEquitySessions("CN", "2026-10-09", 35).reverse().map(day => ({
  day,
  open: 12, high: 12.5, low: 11, close: 12.1, volume: 1e7,
}));
const quotes = Array.from({ length: 100 }, (_, index) => {
  const code = String(600000 + index);
  return {
    symbol: "sh" + code, code, name: index === 1 ? "*ST测试" : "测试", trade: 12,
    settlement: index === 2 ? 13.04 : 11.9, changepercent: index === 2 ? -8 : 1, open: 11.9, high: 12.2,
    low: 11.7, amount: index === 0 ? 1.2e6 : 1.2e8, volume: index === 0 ? 1e5 : 1e7, turnoverratio: 1,
  };
});

function cnFeed(input, { source = quotes, missing = false } = {}) {
  const url = new URL(input);
  if (url.pathname.endsWith("getHQNodeStockCount")) return new Response("100");
  if (url.pathname.endsWith("getHQNodeData")) return Response.json(source);
  if (url.pathname.endsWith("getKLineData")) {
    const ticker = url.searchParams.get("symbol");
    if (missing && ticker === "sh600004") return new Response("offline", { status: 404 });
    if (missing && ticker === "sh600005") return Response.json(history.slice(0, 19));
    return Response.json(history);
  }
  return new Response("optional upstream", { status: 404 });
}

const request = (symbols) => new Request("https://example.org/api/screener?market=CN&refresh=1", {
  headers: { Accept: "application/x-ndjson", ...(symbols ? { "X-TrendSight-Sample": symbols.join(",") } : {}) },
});

async function scan(symbols, onProgress = () => {}) {
  const response = await GET(request(symbols));
  assert.match(response.headers.get("cache-control"), /no-store/);
  return readScanStream(response, new AbortController().signal, onProgress);
}

test("CN progress counts completed jobs, including failures, and all unscored symbols reconcile", async (t) => {
  t.mock.method(globalThis, "fetch", async (input) => cnFeed(input, { missing: true }));
  const events = [];
  const feed = await scan(null, (event) => events.push(event));
  const { sampling, scannedCount, analyzedCount, failedHistoryCount, prefilterCount, incomplete } = feed.diagnostics;
  assert.deepEqual([scannedCount, prefilterCount, analyzedCount, failedHistoryCount, incomplete], [100, 36, 34, 2, true]);
  assert.deepEqual(sampling.shortHistory, ["600005"]);
  assert.deepEqual(sampling.failedHistory, ["600004"]);
  assert.equal(sampling.excluded.find((group) => group.eligible).count, 61);
  const all = [...sampling.excluded.flatMap((group) => group.symbols), ...sampling.shortHistory,
    ...sampling.failedHistory, ...feed.opportunities.map((stock) => stock.symbol)];
  assert.deepEqual(all.sort(), quotes.map((quote) => quote.code));
  assert.equal(sampling.groups.reduce((total, group) => total + group.count, 0), prefilterCount);
  assert.deepEqual(events.filter(({ stage }) => stage === "日 K 评分").map((event) => event.completed),
    Array.from({ length: 37 }, (_, index) => index));
  assert.ok(events.some((event) => event.stage === "行情分页" && event.completed === 1));
  assert.equal(events.at(-1).stage, "汇总候选");
});

test("supplementary batches hold the symbol list fixed, recheck eligibility and never use or replace the main snapshot", async (t) => {
  let source = quotes;
  let offline = false;
  t.mock.method(globalThis, "fetch", async (input) => offline ? new Response("offline", { status: 404 }) : cnFeed(input, { source }));
  const first = await scan();
  const remaining = first.diagnostics.sampling.excluded.find((group) => group.eligible).symbols;
  const requested = remaining.slice(0, 36);
  const changed = requested[0];
  source = [...quotes].reverse().map((row) => row.code === changed ? { ...row, amount: 0 } : row);
  const second = await scan(requested);
  assert.deepEqual(second.diagnostics.sampling.requested, requested);
  assert.equal(second.diagnostics.prefilterCount, 35);
  assert.deepEqual(second.opportunities.map((item) => item.symbol).sort(), requested.slice(1).sort());
  assert.equal(second.diagnostics.sampling.excluded.find((group) => group.symbols.includes(changed)).label, "成交额不足 5000 万元");
  const last = await scan(remaining.slice(36));
  assert.equal(last.opportunities.length, 25);
  offline = true;
  await assert.rejects(scan(requested), /上游行情请求失败/);
  const cached = await GET(new Request("https://example.org/api/screener?market=CN"));
  assert.deepEqual(await cached.json(), first);
  const fallback = await scan();
  assert.equal(fallback.delivery, "fallback");
  assert.equal(fallback.diagnostics.failedStage, "准备报价");
  assert.equal(fallback.tradeDate, first.tradeDate);
});

test("non-standard or oversized batch headers fail before requesting quotes", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", () => { calls++; });
  for (const batch of [["AAPL"], ["600001", "600001"], quotes.slice(0, 37).map((item) => item.code)]) {
    assert.equal((await GET(request(batch))).status, 400);
  }
  assert.equal(calls, 0);
  assert.deepEqual(parseScanBatch("BRK.B,MSFT", "US"), ["BRK.B", "MSFT"]);
  assert.equal(parseScanBatch("AAPL,,MSFT", "US"), null);
  assert.equal(parseScanBatch(null, "CN"), undefined);
});

test("a cancelled stream aborts in-flight I/O and a timed out scan identifies its stage", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (_, { signal }) => {
    seen.push(signal);
    return new Promise(() => {});
  });
  const response = await GET(request());
  await setImmediate();
  assert.ok(seen.length > 0);
  await response.body.cancel();
  await setImmediate();
  assert.ok(seen.every((signal) => signal.aborted));
  const timer = setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms === 25_000 ? 10 : ms, ...args));
  const events = [];
  await assert.rejects(scan(null, (event) => events.push(event)), /加载超时/);
  assert.equal(events.at(-1).stage, "准备报价");
});

test("a stalled research source leaves completed price scores available, with an explicit partial result", async (t) => {
  const timer = setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms === 8_000 ? 10 : ms, ...args));
  const signals = [];
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    if (String(input).includes("datacenter-web.eastmoney.com")) {
      signals.push(signal);
      return new Promise(() => {});
    }
    return cnFeed(input);
  });
  const feed = await scan();
  assert.equal(feed.diagnostics.analyzedCount, 36);
  assert.equal(feed.diagnostics.incomplete, true);
  assert.ok(feed.diagnostics.sampling.researchTimedOut);
  assert.match(feed.diagnostics.warnings.join(), /八维研究超时/);
  assert.equal(signals.length, 6);
  assert.ok(signals.every((signal) => signal.aborted));
});

test("progress reader handles split UTF-8, missing terminal result and cancellation", async () => {
  const body = new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode('{"progress":{"stage":"行情分页"}}\n{"result":{"market":"US"}}\n');
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const events = [];
  const result = await readScanStream(new Response(body), new AbortController().signal, (event) => events.push(event));
  assert.equal(result.market, "US");
  assert.equal(events[0].stage, "行情分页");
  await assert.rejects(readScanStream(new Response(""), new AbortController().signal, () => {}), /扫描中断/);
  const controller = new AbortController();
  const pending = readScanStream(new Response(new ReadableStream()), controller.signal, () => {});
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("US list with no valid quotes never claims a successful empty scan", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response('var x=({"count":1000,"data":[]})'));
  const response = await GET(new Request("https://example.org/api/screener?market=US&refresh=1"));
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /没有可用报价/);
});

test("board, ST and execution filters are independent of the follow-up label and score", () => {
  const quote = {
    market: "CN", symbol: "688001", name: "*ST测试", price: 11, amountValue: 100, score: 99,
    plan: { watchHigh: 12 }, strategies: [], phaseAnalysis: { mainUptrend: { overheat: false }, accumulation: {} },
  };
  assert.ok(isStarBoard(quote));
  assert.ok(isSpecialTreatment(quote));
  assert.equal(isSpecialTreatment({ ...quote, market: "US" }), false);
  assert.equal(candidateStage(quote), "待分时核验");
  assert.equal(candidateStage({ ...quote, strategies: ["趋势突破"] }), "待分时核验");
  const date = "2026-12-25";
  const now = new Date(date + "T02:00:00Z");
  quote.check = { ready: true, reason: "", date, validUntil: now.getTime() + 120000 };
  quote.limitStatus = { state: "not-listed", date };
  quote.quoteEvidence = { capturedAt: now.toISOString() };
  assert.equal(candidateStage(quote, now), "关注");
  assert.equal(candidateStage({ ...quote, strategies: ["趋势突破"] }, now), "待突破确认");
  assert.equal(candidateStage({ ...quote, price: 13, strategies: ["趋势突破"] }, now), "等待回踩");
  assert.equal(candidateStage(quote, new Date(quote.check.validUntil)), "待分时核验");
  assert.equal(candidateStage({ ...quote, limitStatus: { state: "sealed" } }), "涨停不可追");
  assert.equal(candidateStage({ ...quote, quoteEvidence: { session: "停牌" } }), "停牌或无成交");
  assert.ok(hasTradingBarrier({ ...quote, amountValue: 0 }));
  assert.equal(hasTradingBarrier(quote), false);
});

test("US raw history crossing a known correction or uncertain gap never enters ranking, without a second history or action request", async (t) => {
  const dailyRequests = [];
  const tickers = ["LNOK", "GAPX"];
  const stocks = tickers.map((symbol) => ({
    symbol, name: symbol, market: "NASDAQ", category: "Technology", price: 9, chg: 1.1,
    preclose: 8.9, volume: 10_000_000, mktcap: 2e9,
  }));
  let actions = 0;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname.includes("reinstatement")) actions++;
    if (url.pathname.includes("US_CategoryService.getList")) return new Response(`var x=(${JSON.stringify({ count: 5000, data: stocks })})`);
    if (url.pathname.includes("US_MinKService.getDailyK")) {
      const symbol = url.searchParams.get("symbol");
      dailyRequests.push(symbol);
      const rows = Array.from({ length: 30 }, (_, i) => ({
        d: new Date(Date.UTC(2026, 11, 21 - 29 + i)).toISOString().slice(0, 10),
        o: symbol === "GAPX" && i === 29 ? 5 : 9, h: 9.5, l: 4.8, c: 9, v: 1e6,
      }));
      return new Response(`var x=(${JSON.stringify(rows)})`);
    }
    return new Response("optional upstream", { status: 404 });
  });
  const response = await GET(new Request("https://example.org/api/screener?market=US&refresh=1"));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(result.opportunities, []);
  assert.equal(result.diagnostics.incomplete, true);
  assert.equal(result.tradeDate, "2026-12-21");
  assert.equal(result.diagnostics.failedHistoryCount, 2);
  assert.deepEqual(result.diagnostics.sampling.basisExcluded.sort(), tickers.sort());
  assert.deepEqual(result.diagnostics.sampling.failedHistory, []);
  assert.match(result.diagnostics.warnings.join(), /价格口径待核验/);
  assert.deepEqual(dailyRequests.sort(), ["GAPX", "LNOK", "SPY"]);
  assert.equal(actions, 0);
});

test("US reads the movers sample only, discloses a missing page, and handles expanded-only securities in later batches", async (t) => {
  const stocks = Array.from({ length: 60 }, (_, i) => ({
    symbol: "T" + i, name: "Ticker", market: "NASDAQ", category: "Technology",
    price: i >= 40 ? 3 : 100, chg: 1.1, preclose: 3, volume: 1e7, mktcap: 2e9,
  }));
  const rows = history.map((row) => ({ d: row.day, o: 3, h: 3.1, l: 2.9, c: 3, v: row.volume }));
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      const page = Number(url.searchParams.get("page"));
      const data = page === 2 ? [] : stocks.slice((page - 1) * 20, page * 20);
      return new Response(`var x=(${JSON.stringify({ count: 60, data })})`);
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) return new Response(`var x=(${JSON.stringify(rows)})`);
    return new Response("optional upstream", { status: 404 });
  });
  const first = await (await GET(new Request("https://example.org/api/screener?market=US&refresh=1"))).json();
  assert.equal(first.diagnostics.universeCount, 60);
  assert.equal(first.diagnostics.scannedCount, 40);
  assert.equal(first.diagnostics.qualityCount, 20);
  assert.equal(first.diagnostics.expandedQualityCount, 40);
  assert.equal(first.diagnostics.failedPageCount, 1);
  assert.equal(first.diagnostics.analyzedCount, 30);
  const additional = first.diagnostics.sampling.excluded.find((group) => group.eligible).symbols;
  assert.equal(additional.length, 10);
  const second = await readScanStream(await GET(new Request("https://example.org/api/screener?market=US", {
    headers: { Accept: "application/x-ndjson", "X-TrendSight-Sample": additional.join(",") },
  })), new AbortController().signal, () => {});
  assert.deepEqual(second.opportunities.map((item) => item.symbol).sort(), additional.sort());
  assert.ok(second.opportunities.every((item) => item.qualityTier === "expanded"));
});

test("malformed or unbounded scanner events cannot advance progress or deliver a result", async () => {
  for (const raw of [
    '{"progress":{"stage":"行情分页","completed":17,"total":4}}\n',
    '{"result":{"market":"XX"}}\n', '{"progress":{"stage":"?"},"result":{"market":"CN"}}\n', 'null\n', '12\n',
    Uint8Array.from([123, 34, 0xFF, 34, 125, 10]), new Uint8Array(12 * 1024 * 1024 + 1),
  ]) {
    let cancelled = false;
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(typeof raw === "string" ? new TextEncoder().encode(raw) : raw); },
      cancel() { cancelled = true; },
    }));
    const events = [];
    await assert.rejects(readScanStream(response, new AbortController().signal, event => events.push(event)));
    assert.deepEqual(events, []);
    assert.ok(cancelled);
  }
});
