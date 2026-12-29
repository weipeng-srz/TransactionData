import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildDailyTradesCsv } from "../app/lib/dailyTrades.ts";
import { reviewTradeIntegrity } from "../app/lib/tradeIntegrity.ts";
import { readMonitorLevelOne } from "../app/lib/monitorResearch.ts";

const time = new Date("2026-12-21T02:01:00Z");
const signal = new AbortController().signal;
const sample = {
  code: "600000", previousClose: 10, source: "测试", recordKind: "aggregate", granularity: "3 秒",
  tradeCountBasis: "未披露", amountBasis: "上游成交额",
  trades: [
    { time: "09:57:00", price: 10, volumeLots: 3000, amount: 3_000_000, sideCode: "B" },
    { time: "09:58:00", price: 10, volumeLots: 5000, amount: 5_000_000, sideCode: "S" },
    { time: "10:00:00", price: 10, volumeLots: 2000, amount: 2_000_000, sideCode: "M" },
  ],
};
const ref = { date: "2026-12-21", time: "10:00:01", amount: 10_000_000, shares: 1_000_000, after: 0,
  fetchedAt: "2026-12-21T02:00:02.000Z" };

test("AI L1 returns audited nested thresholds, direction coverage and exchange windows without raw rows", async () => {
  const data = await readMonitorLevelOne(sample.code, null, time, signal, async request =>
    buildDailyTradesCsv(request, sample, reviewTradeIntegrity(sample, ref, ref)));
  assert.equal(data.status, "observed");
  assert.equal(data.audit.mode, "仅观察");
  assert.equal(data.tradeDate, ref.date);
  assert.equal(data.lastTime, "10:00:00");
  assert.equal(data.directionCoverage, .8);
  assert.deepEqual(data.totals.map(row => row.net), [-2_000_000, -2_000_000, -5_000_000]);
  assert.equal(data.windows[0].latest[0].coverage, .8);
  assert.deepEqual(data.trend.filter(t => t.end === "10:00").map(t => t.buckets[1].net), [-2_000_000, -2_000_000]);
  assert.equal(data.closingRows, undefined);
});

test("L1 nested thresholds are explicitly non-additive, exclusive ranges partition the actual rows", async () => {
  const report = end => readMonitorLevelOne(sample.code, null, time, signal, async request =>
    buildDailyTradesCsv(request, sample, reviewTradeIntegrity(sample, ref, end)));
  const data = await report(ref);
  assert.equal(data.thresholds.additive, false);
  assert.match(data.note, /不能相加/);
  assert.deepEqual(data.exclusiveTotals.map(row => [row.threshold, row.upperExclusive, row.count, row.net]),
    [[0, 3_000_000, 1, null], [3_000_000, 5_000_000, 1, 3_000_000], [5_000_000, null, 1, -5_000_000]]);
  for (const field of ["count", "buy", "sell", "unknown", "unknownCount"]) {
    assert.equal(data.exclusiveTotals.reduce((sum, row) => sum + row[field], 0), data.totals[0][field]);
  }
  const paused = await report({ ...ref, time: "09:59:59" });
  assert.equal(paused.status, "paused");
  assert.ok(paused.exclusiveTotals.every(row => row.net === null));
});

test("missing or contradictory L1 proof never gives a usable net in AI summaries", async () => {
  const raw = await readMonitorLevelOne(sample.code, null, time, signal, async request => buildDailyTradesCsv(request, sample));
  assert.equal(raw.status, "unavailable");
  assert.equal(raw.totals, undefined);
  const incorrect = { ...ref, amount: 1000 };
  const data = await readMonitorLevelOne(sample.code, null, time, signal, async request =>
    buildDailyTradesCsv(request, sample, reviewTradeIntegrity(sample, incorrect, incorrect)));
  assert.equal(data.status, "paused");
  const buckets = [...data.totals, ...data.trend.flatMap(t => t.buckets), ...data.windows.flatMap(t => [...t.latest, ...t.previous])];
  assert.ok(buckets.length > 20 && buckets.every(bucket => bucket.net === null));
  const preOpen = new Date("2026-12-21T00:10:00Z");
  const result = await readMonitorLevelOne(sample.code, null, preOpen, signal, async request => {
    assert.equal(request.date, "2026-12-18");
    return buildDailyTradesCsv(request, sample);
  });
  assert.equal(result.tradeDate, "2026-12-18");
  const future = await readMonitorLevelOne(sample.code, ref.date, preOpen, signal, async () => assert.fail("future read"));
  assert.equal(future.status, "unavailable");
});

test("research CLI batches only the eligible holdings as reader and isolates failed symbols", async t => {
  const home = await mkdtemp(join(tmpdir(), "trendsight-reader-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const token = "a".repeat(64);
  await writeFile(join(home, "reader"), token, { mode: 0o600 });
  const codes = ["600000", "000001", "600519"];
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization]);
    const stock = new URL(req.url, "http://127.0.0.1").searchParams.get("stock");
    if (stock === "600519") res.statusCode = 503;
    res.end(JSON.stringify({ unavailable: [], l1: stock
      ? { code: stock, status: stock === "600000" ? "observed" : "paused" }
      : { status: "directory", holdings: codes.map(code => ({ code })) } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const cli = (...args) => promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../scripts/monitor.mjs", import.meta.url)), ...args],
    { env: { ...process.env, MONITOR_HOME: home, MONITOR_PORT: String(server.address().port) }, timeout: 10000 });
  const { stdout } = await cli("--research", "--holdings");
  const result = JSON.parse(stdout);
  assert.deepEqual(result.unavailable, ["l1"]);
  assert.deepEqual(result.l1.holdings.map(row => row.code), codes);
  assert.equal(result.l1.observed, 1);
  assert.equal(result.l1.paused, 1);
  assert.equal(result.l1.unavailable, 1);
  await assert.rejects(cli("--research", "--once"), /读取与采集/);
  await assert.rejects(cli("--research", "--section=l1", "--version=anything"), /参数组合/);
  await assert.rejects(cli("--research", "--user=other"), /参数无效/);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(([verb, path, auth]) => verb === "GET" && path.startsWith("/api/ai/research")
    && !path.includes(token) && auth === "Bearer " + token));
});
