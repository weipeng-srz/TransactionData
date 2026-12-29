import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { GET } from "../app/api/screener/route.ts";
import { monitorRankingResponse } from "../app/api/screener/monitorRanking.ts";
import { candidateEvidence, captureCandidates } from "../app/lib/monitorStore.ts";
import { advanceScan } from "../app/lib/monitorScan.ts";
import { monitorService } from "../app/lib/monitorService.ts";
import { refreshFinalists } from "../app/lib/candidateRefresh.ts";
import { readScan, writeScan } from "../app/lib/scanPersistence.ts";
import { scoringCoverage } from "../app/lib/scanRanking.ts";
import { scoreScreenerOpportunity, screenerModelVersion } from "../app/lib/screenerData.ts";
import { cachedScan, isValidScreenerFeed, evidenceSnapshot } from "../app/features/screener/scanRecovery.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { roundStatus } from "../app/lib/candidateValidation.ts";

const start = "2026-12-28T02:05:00.000Z";
const date = start.slice(0, 10);
const signal = new AbortController().signal;
const url = "https://local.test/api/screener?market=CN&source=monitor";
const preferred = () => new Request("https://local.test/api/screener?market=CN", { headers: {
  Accept: "application/x-ndjson", "X-TrendSight-Round": "new", "X-TrendSight-Prefer": "monitor",
} });
const scope = "monitor/" + createHash("sha256").update("monitor/alice").digest("hex") + "/CN/";
const expires = Date.parse(start) + 6 * 3600_000;

function database(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(start) });
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const dir = new URL("../drizzle/", import.meta.url);
  for (const file of readdirSync(dir).filter(name => name.endsWith(".sql")).sort())
    sql.exec(readFileSync(new URL(file, dir), "utf8"));
  for (const name of ["alice", "bob"]) sql.prepare(
    "INSERT INTO users(id,email,display_name,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)"
  ).run(name, name + "@test.invalid", name, "-", start, start);
  const db = {
    prepare(query) {
      return { bind(...values) {
        const statement = sql.prepare(query);
        return { run: () => statement.run(...values), first: () => statement.get(...values) };
      } };
    },
    async batch(statements) { return statements.map(statement => statement.run()); },
  };
  const get = (request = url, user = "alice") => monitorRankingResponse(
    typeof request === "string" ? new Request(request) : request, "CN", {
      identifyUser: async () => user, database: async () => db,
    });
  return { db, get, sql };
}

function sample(market = "CN") {
  const seed = {
    market, symbol: market === "CN" ? "600000" : "TEST", name: "测试样本", exchange: "TEST", price: 13.3, change: 3.1,
    previousClose: 12.9, open: 13, high: 13.4, low: 12.95, volume: 2_000_000, amount: 26_600_000,
    marketCap: 10_000_000_000, turnover: 3.2, sector: "测试板块", themes: ["测试板块"], streak: 0,
    securityType: "股票", qualityTier: "standard", wasYesterdayLimit: false, isCurrentLimit: false,
  };
  return scoreScreenerOpportunity(seed, previousEquitySessions(market, date, 30).reverse().map((date, i) => ({
    date, open: 10 + i * .1, high: 10.3 + i * .1, low: 9.9 + i * .1, close: 10.2 + i * .1, volume: 1000000,
  })), 2);
}

function feedFor(symbols, { market = "CN", model = screenerModelVersion } = {}) {
  const stock = sample(market);
  const tradeDate = market === "US" ? "2026-12-24" : date;
  const round = { token: crypto.randomUUID(), startedAt: start, totalPages: 56, completedPages: 56,
    freshUntil: new Date(Date.parse(start) + 300000).toISOString(), expiresAt: new Date(Date.parse(start) + 7200000).toISOString() };
  const cap = market === "CN" ? 36 : 32;
  return (requested, missing = []) => {
    const selected = requested ?? symbols.slice(0, cap);
    const excluded = requested ? [] : symbols.slice(cap);
    const scored = selected.filter(code => !missing.includes(code));
    const strategy = market === "CN" ? "趋势突破" : "Momentum";
    return {
      market, tradeDate, fetchedAt: start, source: "测试", sourceLinks: [], brief: {}, snapshot: { moodScore: 50 },
      themes: [], structure: { rows: [], stats: [] },
      opportunities: scored.map((symbol, i) => ({ ...stock, symbol, score: i + 50, strategies: [strategy] })),
      strategyEvidence: [], strategySamples: { [strategy]: scored.map(security => ({
        security, date: tradeDate, return1: 1, return3: 2, mfe3: 4, mae3: -2,
      })) },
      diagnostics: { round, modelVersion: model, analyzedCount: scored.length, scannedCount: symbols.length,
        qualityCount: symbols.length, expandedQualityCount: symbols.length, universeCount: symbols.length, warnings: [],
        requestedPageCount: round.totalPages, failedPageCount: 0, incomplete: !!missing.length,
        failedHistoryCount: missing.length, prefilterCount: selected.length,
        sampling: { requested, failedHistory: [], shortHistory: missing, basisExcluded: [], cap,
          excluded: excluded.length ? [{ symbols: excluded, count: excluded.length, eligible: true }] : [],
          groups: [{ label: "首批", count: selected.length }] } },
    };
  };
}

test("read-only same-account ranking rejects bearer, foreign account, mixed scan controls and model drift", async t => {
  const { db, get } = database(t);
  assert.equal((await GET(new Request(url, { headers: { Authorization: "Bearer service" } }))).status, 401);
  assert.equal((await get(new Request(url, { headers: { "X-TrendSight-Account": "bob" } }))).status, 401);
  assert.equal((await get(new Request(url, { headers: { Origin: "https://other.test" } }))).status, 403);
  for (const extra of ["&refresh=1", "&user=other", "&version=bad", "&snapshot=old"])
    assert.equal((await get(url + extra)).status, 400);
  assert.equal(await get(preferred()), null, "an absent monitor can continue to the original scan");
  const old = feedFor(["600000"], { model: "old" });
  await captureCandidates(db, "alice", "CN", signal, (...args) => advanceScan(...args, async () => old()));
  assert.equal((await get()).status, 404);
});

test("a new background round keeps the prior completed ranking by default and allows selecting latest", async t => {
  const { db, get } = database(t);
  const step = async feed => captureCandidates(db, "alice", "CN", signal,
    (...args) => advanceScan(...args, async (_market, _signal, _force, _report, requested) => feed(requested)));
  await step(feedFor(["600000", "600001"]));
  const previous = await (await get()).json();
  assert.equal(previous.diagnostics.monitor.finished, true);
  t.mock.timers.tick(1000);
  const next = feedFor(Array.from({ length: 40 }, (_, i) => String(600010 + i)));
  await step(next);
  assert.deepEqual((await (await get()).json()).opportunities, previous.opportunities);
  const latest = await (await get(url + "&snapshot=latest")).json();
  assert.equal(latest.diagnostics.monitor.finished, false);
  assert.equal(latest.diagnostics.incomplete, true);
  assert.equal(latest.opportunities.length, 36);
  assert.equal(latest.diagnostics.monitor.finishedVersion, previous.diagnostics.monitor.version);
  t.mock.timers.tick(1000);
  await step(next);
  assert.equal((await (await get()).json()).opportunities.length, 40);
  t.mock.timers.tick(1000);
  await captureCandidates(db, "alice", "CN", signal, async () => { throw new Error("offline"); });
  const stale = await (await get()).json();
  assert.equal(stale.opportunities.length, 40);
  assert.equal(stale.diagnostics.roundUnavailable, true);
  assert.match(stale.diagnostics.warnings.join(" "), /更新失败/);
});

test("US scores only reuse the same closed regular session, including an early close", async t => {
  const { db } = database(t);
  const load = feedFor(["TEST"], { market: "US" });
  await captureCandidates(db, "alice", "US", signal, (...args) => advanceScan(...args, async () => load()));
  const get = () => monitorRankingResponse(new Request(url.replace("CN", "US")), "US",
    { identifyUser: async () => "alice", database: async () => db });
  assert.equal((await (await get()).json()).tradeDate, "2026-12-24");
  t.mock.timers.tick(19 * 3600000);
  assert.equal((await get()).status, 404);
});

// Cold isolate, real gzip D1 parts and real scoring shape. No upstream requests.
test("a 155-part 5568/5575 ranking retains 3186 main-board targets, versioned detail and historical-only expiry", async t => {
  const { db, get, sql } = database(t);
  const symbols = Array.from({ length: 5575 }, (_, i) => i < 3186
    ? String(600000 + i + (i >= 2000 ? 1000 : 0) + (i >= 3000 ? 1000 : 0))
    : String(i < 4186 ? 300000 + i - 3186 : i < 5186 ? 688000 + i - 4186 : 920000 + i - 5186));
  const load = feedFor(symbols);
  const first = load();
  const parts = [];
  for (let offset = 0; offset < symbols.length; offset += 36) {
    const part = crypto.randomUUID();
    const batch = offset === 0 ? first : load(symbols.slice(offset, offset + 36), offset + 36 >= symbols.length ? symbols.slice(-7) : []);
    assert.ok(await writeScan(scope + part, batch, expires, signal, db));
    parts.push(part);
  }
  const version = parts.at(-1);
  assert.ok(await writeScan(scope + version + "/parts", parts, expires, signal, db));
  const meta = { status: "partial", parts, batch: { ...candidateEvidence(first), version, pending: 0, scored: 5568 } };
  sql.prepare("INSERT INTO monitor_snapshots(user_key,key,revision,captured_at,payload) VALUES (?,?,?,?,?)")
    .run("alice", "scan-CN", 0, start, JSON.stringify(meta));
  t.mock.timers.tick(300001);
  const started = performance.now();
  const response = await get(preferred());
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /private, no-store/);
  const text = await response.text();
  t.diagnostic("cold read " + Math.round(performance.now() - started) + " ms, " + Buffer.byteLength(text) + " bytes before HTTP compression");
  assert.ok(!text.includes(first.diagnostics.round.token));
  const feed = JSON.parse(text);
  assert.ok(isValidScreenerFeed(feed, "CN"));
  assert.equal(cachedScan(text, "CN", true), null);
  assert.equal(feed.diagnostics.monitor.finished, true);
  assert.equal(roundStatus(feed.diagnostics.round).stale, true);
  assert.equal(evidenceSnapshot(feed).strategyEvidence[0].sampleSize, 5568);
  assert.equal(scoringCoverage(feed, false).coverage, "99.9%");
  assert.equal(scoringCoverage(feed, false).total, 5575);
  assert.equal(scoringCoverage(feed, true).total, 3186);
  assert.equal(scoringCoverage(feed, true).scored, 3186);
  assert.equal(feed.opportunities.filter(item => item.strategies.includes("今日精选")).length, 12);
  const detail = url + "&version=" + version + "&symbol=600000";
  assert.equal((await get(detail, "bob")).status, 404);
  const result = await (await get(detail)).json();
  assert.equal(result.stock.symbol, "600000");
  assert.equal(result.stock.chart.prices.length, first.opportunities[0].chart.prices.length);
  assert.ok(result.stock.chart.prices.length > 21);
  assert.ok(await readScan(scope + parts[0], db));
  t.mock.timers.tick(6 * 3600000);
  assert.equal((await get(detail)).status, 404, "a warm cache cannot extend persistence");
});

const frozen = date + "T06:45:00.000Z";
const live = date + "T06:56:10.000Z";
const bars = Array.from({ length: 237 }, (_, i) => {
  const minute = 571 + i + (i >= 120 ? 90 : 0);
  return { time: String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0"),
    open: 14, high: 14, low: 14, close: 14, volume: 100, amount: 1400 };
});
const quote = { code: "600000", date, time: "14:56:06", fetchedAt: live, marketStatus: "交易中", price: 14,
  open: 13, low: 13, high: 14, amount: 27000000, volume: 2000000, minuteStatus: "ready", minuteCandles: bars };
const finalist = { ...sample(), audit: { evaluationDate: date },
  quoteEvidence: { tradeDate: date, capturedAt: frozen }, plan: { breakoutPrice: 13.8, reference: { through: "2026-12-25" } } };

test("a 14:45 frozen ranking has separate price, VWAP and completed 5m evidence through the close", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(live) });
  const one = async (overrides = {}, stock = finalist) => (await refreshFinalists([stock], date, signal,
    async () => ({ ...quote, ...overrides })))[0];
  const result = await one();
  assert.equal(result.status, "live");
  assert.equal(result.scorePrice, 13.3);
  assert.equal(result.quote.vwap, 13.5);
  assert.deepEqual(result.quote.closes, [{ time: "14:50", price: 14 }, { time: "14:55", price: 14 }]);
  assert.equal(result.quote.confirmed, true);
  assert.equal(result.quote.validUntil, date + "T06:57:00.000Z", "do not carry continuous-session quotes into the closing auction");
  assert.equal((await one({ price: 13.7 })).quote.confirmed, false);
  assert.equal((await one({ amount: 0 })).quote.vwap, null);
  assert.equal((await one({ amount: 5000000 })).quote.vwap, null);
  for (const change of [{ code: "600888" }, { date: "2026-12-25" }, { time: "14:54:10" }, { volume: 0 },
    { crossCheck: { status: "conflict" } }, { quoteKind: "daily-bar" }]) assert.equal((await one(change)).quote, null);
  for (const change of [{ minuteCandles: bars.slice(1) }, { minuteCandles: bars.slice(0, 235) },
    { sharedMinuteIssue: "regressed" }, { minuteFetchedAt: frozen }]) {
    const partial = await one(change);
    assert.equal(partial.quote.price, 14);
    assert.equal(partial.quote.confirmed, null, "missing minutes or a provisional 14:55 cannot confirm");
  }
  assert.equal((await one({}, { ...finalist, quoteEvidence: { capturedAt: live } })).quote.confirmed, null);
  t.mock.timers.tick(3 * 3600000);
  assert.equal((await one()).quote, null, "a late poll cannot turn 14:56 into the closing trade");
  const closed = await one({ time: "15:00:00", fetchedAt: new Date().toISOString(),
    minuteCandles: bars.concat({ ...bars[0], time: "15:00" }) });
  assert.equal(closed.status, "close");
  assert.equal(closed.quote.closes.at(-1).time, "14:55");
  t.mock.timers.tick(24 * 3600000);
  let calls = 0;
  const nextDay = await refreshFinalists([finalist], date, signal, async () => { calls++; return quote; });
  assert.equal(calls, 0);
  assert.equal(nextDay[0].status, "unavailable");
});

test("reader explicitly refreshes only the first 12, never rescoring or rewriting the supplied version", async t => {
  const { db, sql } = database(t);
  const symbols = Array.from({ length: 30 }, (_, i) => String(600000 + i));
  const feed = feedFor(symbols)();
  feed.fetchedAt = frozen;
  Object.assign(feed.diagnostics.round, { startedAt: frozen, freshUntil: date + "T06:50:00Z", expiresAt: date + "T08:45:00Z" });
  feed.opportunities = feed.opportunities.map(stock => ({ ...stock, audit: { ...stock.audit, evaluationDate: date },
    quoteEvidence: finalist.quoteEvidence, plan: { ...stock.plan, ...finalist.plan } }));
  t.mock.timers.tick(Date.parse(live) - Date.parse(start));
  await captureCandidates(db, "alice", "CN", signal, (...args) => advanceScan(...args, async () => feed));
  const stored = () => sql.prepare("SELECT payload FROM monitor_snapshots WHERE key='scan-CN'").get().payload;
  const before = stored();
  const version = JSON.parse(before).batch.version;
  const requested = new Set(), other = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "hq.sinajs.cn") {
      const symbol = url.pathname.split("=")[1];
      requested.add(symbol.slice(2));
      const fields = ["ABC", 13, 12.9, 14, 14, 13, 0, 0, 2000000, 27000000, ...Array(20).fill(0), date, quote.time];
      return new Response('var hq_str_' + symbol + '="' + fields.join(",") + '";');
    }
    if (url.pathname.includes("CN_MarketDataService.getKLineData"))
      return Response.json(bars.map(bar => ({ ...bar, day: date + " " + bar.time + ":00" })));
    if (url.hostname !== "qt.gtimg.cn") other.push(String(input));
    return new Response("", { status: 404 });
  });
  const token = "f".repeat(64);
  const env = { DB: db, MONITOR_ACCOUNT: "alice", MONITOR_READER_SHA256: createHash("sha256").update(token).digest("hex") };
  const read = query => monitorService(new Request("http://127.0.0.1/api/ai/candidates?" + query,
    { headers: { Authorization: "Bearer " + token } }), env);
  const query = "market=CN&cursor=" + version + ":0";
  const original = await (await read(query)).json();
  assert.equal(original.finalists, undefined);
  assert.match(original.quoteIssue, /过期/);
  for (const invalid of ["market=US&refresh=1", query + "&refresh=0", query + "&refresh=1&refresh=1",
    "market=CN&cursor=" + version + ":36&refresh=1"]) assert.equal((await read(invalid)).status, 400);
  assert.equal(requested.size, 0);
  const response = await read(query + "&refresh=1");
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.version, version);
  assert.deepEqual(result.rows, original.rows);
  assert.equal(result.total, 30);
  assert.deepEqual(result.finalists.map(item => item.symbol), symbols.slice(0, 12));
  assert.deepEqual([...requested].sort(), symbols.slice(0, 12));
  assert.deepEqual(other, []);
  assert.ok(result.finalists.every(item => item.quote?.vwap === 13.5 && item.quote.confirmed));
  assert.equal(stored(), before);
});
