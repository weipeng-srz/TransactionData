import assert from "node:assert/strict";
import test from "node:test";
import { GET } from "../app/api/screener/route.ts";
import { readScanStream } from "../app/lib/screenerScan.ts";
import { openQuoteScan } from "../app/lib/screenerCheckpoint.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";

const history = previousEquitySessions("CN", "2026-10-09", 35).reverse().map(day => ({
  day,
  open: 12, high: 12.5, low: 11, close: 12.1, volume: 1e7,
}));
const daily = history.map(r => ({ d: r.day, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume }));
const quote = { name: "Technology", market: "NASDAQ", category: "Technology", price: 12, chg: 1.1, preclose: 12, volume: 1e7, mktcap: 2e9 };
const usPage = symbol => new Response(`var x=(${JSON.stringify({ count: 280, data: [{ ...quote, symbol }] })})`);
const usDaily = () => new Response(`var x=(${JSON.stringify(daily)})`);
const unavailable = () => new Response("offline", { status: 404 });
const hung = () => new Promise(() => {});

function request(market, { token, account = "test", refresh = true, stream = true, batch } = {}) {
  return new Request(`https://quotes.test/api/screener?market=${market}&refresh=${Number(refresh)}`, {
    headers: {
      Cookie: "ts_session=" + account,
      ...(token ? { "X-TrendSight-Resume": token } : {}),
      ...(stream ? { Accept: "application/x-ndjson" } : {}),
      ...(batch ? { "X-TrendSight-Sample": batch } : {}),
    },
  });
}

async function scan(req, events = []) {
  const response = await GET(req);
  assert.match(response.headers.get("cache-control"), /no-store/);
  return readScanStream(response, req.signal, event => events.push(event));
}

// Fire only the requested stage deadline after all selected fixtures have
// settled. Do not race real machine speed or the 25-second outer deadline.
function triggerStage(t, matches) {
  const original = setTimeout;
  let fire;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (matches(ms) && !fire) fire = () => setImmediate(callback);
    return original(callback, ms, ...args);
  });
  return () => { assert.ok(fire); fire(); };
}

test("CN 37/56 interrupted scan returns scored samples, then refetches just 19 missing pages and re-scores", async t => {
  const timeout = triggerStage(t, ms => ms === 12_000);
  let stalled = true, counts = 0, histories = 0;
  const pages = [], aborted = [];
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = new URL(input);
    if (url.pathname.endsWith("getHQNodeStockCount")) { counts++; return new Response("5600"); }
    if (url.pathname.endsWith("getHQNodeData")) {
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      if (stalled && page > 37) {
        aborted.push(signal);
        if (page === 41) timeout();
        return hung();
      }
      return Response.json(Array.from({ length: 100 }, (_, i) => {
        const code = String(600000 + (page - 1) * 100 + i);
        return { symbol: "sh" + code, code, name: "测试", trade: 12, settlement: 11.9,
          changepercent: 1, open: 11.9, high: 12.2, low: 11.7, amount: 1.2e8, volume: 1e7, turnoverratio: 1 };
      }));
    }
    if (url.pathname.endsWith("getKLineData")) { histories++; return Response.json(history); }
    return unavailable();
  });
  const events = [];
  const first = await scan(request("CN"), events);
  const d = first.diagnostics;
  assert.equal(d.scannedCount, 3700);
  assert.equal(d.analyzedCount, 36);
  assert.equal(d.incomplete, true);
  assert.equal(d.failedPageCount, 19);
  assert.match(d.warnings.join(), /超时或未完成/);
  assert.equal(d.checkpoint.completedPages, 37);
  assert.equal(d.checkpoint.totalPages, 56);
  assert.ok(events.some(e => e.stage === "行情分页" && e.completed === 37 && e.checkpoint?.token === d.checkpoint.token));
  assert.equal(aborted.length, 4);
  assert.ok(aborted.every(signal => signal.aborted));
  const cached = await scan(request("CN", { refresh: false }));
  assert.deepEqual(cached.diagnostics.checkpoint, d.checkpoint);
  assert.equal(counts, 1);
  stalled = false;
  histories = 0;
  pages.length = 0;
  const resumed = await scan(request("CN", { token: d.checkpoint.token }));
  assert.deepEqual(pages, Array.from({ length: 19 }, (_, i) => i + 38));
  assert.equal(counts, 1);
  assert.equal(histories, 37);
  assert.equal(resumed.diagnostics.resumedFrom, d.checkpoint.startedAt);
  assert.equal(resumed.diagnostics.checkpoint, undefined);
  assert.equal(resumed.diagnostics.scannedCount, 5600);
  assert.equal(resumed.diagnostics.incomplete, false);
  assert.match(resumed.quoteStatus, /跨时点/);
});

test("US resumption is bound to session and market, deduplicates moving pages and cannot mix supplementary lists", async t => {
  const pages = [];
  let retry = false;
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      if (page === 8) return retry ? usPage("STK1") : unavailable();
      return usPage("STK" + page);
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) return usDaily();
    return unavailable();
  });
  const first = await scan(request("US"));
  const token = first.diagnostics.checkpoint.token;
  assert.equal(first.diagnostics.failedPageCount, 1);
  pages.length = 0;
  await assert.rejects(scan(request("CN", { token })), /断点已过期/);
  await assert.rejects(scan(request("US", { token, account: "other" })), /断点已过期/);
  assert.equal((await GET(request("US", { token, batch: "STK1" }))).status, 400);
  assert.equal((await GET(request("US", { token: "invalid", stream: false }))).status, 410);
  assert.deepEqual(pages, []);
  retry = true;
  const resumed = await scan(request("US", { token }));
  assert.deepEqual(pages, [8]);
  assert.equal(resumed.diagnostics.scannedCount, 13);
  assert.equal(resumed.diagnostics.failedPageCount, 0);
  assert.equal(new Set(resumed.opportunities.map(item => item.symbol)).size, 13);
});

test("stalled US daily reads release completed candidates, and repeated failures can resume without quote refetch", async t => {
  const timeout = triggerStage(t, ms => ms > 19_000 && ms <= 20_000);
  let pages = 0, attempt = 0;
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      pages++;
      return usPage(Number(url.searchParams.get("page")) === 1 ? "ALFA" : "BETA");
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) {
      if (url.searchParams.get("symbol") === "BETA") {
        if (!attempt) { timeout(); return hung(); }
        if (attempt === 1) return unavailable();
      }
      return usDaily();
    }
    return unavailable();
  });
  const first = await scan(request("US"));
  assert.deepEqual(first.opportunities.map(item => item.symbol), ["ALFA"]);
  assert.deepEqual(first.diagnostics.sampling.failedHistory, ["BETA"]);
  assert.equal(first.diagnostics.checkpoint.completedPages, 14);
  attempt++;
  const second = await scan(request("US", { token: first.diagnostics.checkpoint.token }));
  assert.equal(second.diagnostics.checkpoint.expiresAt, first.diagnostics.checkpoint.expiresAt);
  attempt++;
  const last = await scan(request("US", { token: second.diagnostics.checkpoint.token }));
  assert.equal(last.diagnostics.analyzedCount, 2);
  assert.equal(last.diagnostics.checkpoint, undefined);
  assert.equal(pages, 14);
});

test("Worker cache restores a cold isolate without persisting session data, and rejects stale and cross-day pages", async t => {
  const entries = new Map();
  const originalCaches = globalThis.caches;
  globalThis.caches = { open: async () => ({
    put: async (id, value) => entries.set(id, await value.text()),
    match: async id => entries.has(id) ? new Response(entries.get(id)) : undefined,
  }) };
  t.after(() => { if (originalCaches) globalThis.caches = originalCaches; else delete globalThis.caches; });
  let now = Date.parse("2026-12-22T15:59:00Z");
  t.mock.method(Date, "now", () => now);
  const req = request("CN", { account: "private-mock-session" });
  const initial = await openQuoteScan("CN", req, req.signal);
  initial.save(2, 10, 1000, { quotes: [{ code: "600000" }], count: 1000 });
  const checkpoint = await initial.persist();
  assert.equal(entries.size, 1);
  assert.equal(checkpoint.expiresAt, "2026-12-22T16:00:00.000Z");
  assert.doesNotMatch(JSON.stringify([...entries]), /private-mock-session/);
  const { openQuoteScan: coldStart } = await import("../app/lib/screenerCheckpoint.ts?cold");
  const retry = request("CN", { account: "private-mock-session", token: checkpoint.token });
  const recovered = await coldStart("CN", retry, retry.signal);
  assert.equal(recovered.read(2).quotes[0].code, "600000");
  // The resumed response can be disconnected before its first new page.
  assert.equal(recovered.describe().token, checkpoint.token);
  const again = request("CN", { account: "private-mock-session", token: recovered.describe().token });
  const secondRetry = await coldStart("CN", again, again.signal);
  assert.equal(secondRetry.read(2).quotes[0].code, "600000");
  now += 61_000;
  await assert.rejects(coldStart("CN", retry, retry.signal), /断点已过期/);
  now = Date.parse("2026-12-22T15:53:00Z");
  const old = await openQuoteScan("CN", req, req.signal);
  old.save(1, 2, 200, { count: 200, quotes: [] });
  const stale = request("CN", { account: "private-mock-session", token: old.describe().token });
  now += 300_000;
  await assert.rejects(openQuoteScan("CN", stale, stale.signal), /断点已过期/);
});

test("a blocked first wave of US pages frees slots for later pages and cache never discloses another session's token", async t => {
  const timer = setTimeout;
  let count = 0;
  const signals = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms === 4_000 ? 30 : ms, ...args));
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      count++;
      if (Number(url.searchParams.get("page")) <= 5) {
        signals.push(signal);
        return hung();
      }
      return usPage("OTHER");
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) return usDaily();
    return unavailable();
  });
  const first = await scan(request("US"));
  assert.equal(first.diagnostics.failedPageCount, 5);
  assert.equal(first.diagnostics.checkpoint.completedPages, 9);
  assert.equal(first.diagnostics.analyzedCount, 1);
  assert.ok(signals.every(signal => signal.aborted));
  const second = await scan(request("US", { account: "another", refresh: false }));
  assert.notEqual(first.diagnostics.checkpoint.token, second.diagnostics.checkpoint.token);
  assert.equal(count, 28);
});

test("disconnecting a live stream after one page leaves that page usable without sharing live I/O", async t => {
  let blocked = true;
  const pages = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      if (blocked && page !== 3) return hung();
      return usPage("STK" + page);
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) return usDaily();
    return unavailable();
  });
  const reader = (await GET(request("US"))).body.getReader();
  const decoder = new TextDecoder();
  let token;
  while (!token) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    token = JSON.parse(decoder.decode(value)).progress?.checkpoint?.token;
  }
  await reader.cancel();
  await new Promise(resolve => setImmediate(resolve));
  pages.length = 0;
  blocked = false;
  const resumed = await scan(request("US", { token }));
  assert.equal(resumed.diagnostics.scannedCount, 14);
  assert.equal(pages.length, 13);
  assert.ok(!pages.includes(3));
});

test("an upstream US error envelope never counts as a successfully empty tail page", async t => {
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      const page = Number(url.searchParams.get("page"));
      if (page === 1) return usPage("STOCK");
      if (page === 2) return new Response('var x=({"count":1,"error":"upstream"})');
      if (page === 3) return new Response('var x=({"data":[]})');
      return new Response('var x=({"error":"upstream failed"})');
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) return usDaily();
    return unavailable();
  });
  const feed = await scan(request("US"));
  assert.equal(feed.diagnostics.incomplete, true);
  assert.equal(feed.diagnostics.failedPageCount, 13);
  assert.equal(feed.diagnostics.checkpoint.completedPages, 1);
  assert.equal(feed.diagnostics.analyzedCount, 1);
});
