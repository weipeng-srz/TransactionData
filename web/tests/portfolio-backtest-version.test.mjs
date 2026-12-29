import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { equitySessionClose } from "../app/lib/equitySessions.ts";
import { readLocalResearchVersion } from "../scripts/monitor-version.mjs";
import { openPortfolioVersion } from "../scripts/portfolio-backtest-version.mjs";

const script = fileURLToPath(new URL("../scripts/backtest-bs-portfolio.mjs", import.meta.url));
const cacheDay = "2025-07-01T03:00:00.000Z";
const run = (args, now = cacheDay) => {
  // Any unplanned network access, including a swallowed request, must fail the subprocess.
  const prelude = `globalThis.fetch = () => process.exit(72);
    const t = Date.parse("${now}");
    globalThis.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [t])); }
      static now() { return t; }
    };`;
  const result = spawnSync(process.execPath, [
    "--experimental-strip-types", "--import", "data:text/javascript," + encodeURIComponent(prelude), script, ...args,
  ], { encoding: "utf8", timeout: 20000 });
  assert.notEqual(result.status, 72, "unexpected network access");
  assert.ifError(result.error);
  return result;
};
function readResult(processResult) {
  assert.equal(processResult.status, 0, processResult.stderr);
  return JSON.parse(processResult.stdout.split("FINAL_RESULT ")[1]);
}

function createCache(dir) {
  mkdirSync(dir);
  const save = (key, data) => {
    writeFileSync(join(dir, key + ".txt"), typeof data === "string" ? data : JSON.stringify(data));
    writeFileSync(join(dir, key + ".txt.meta"), JSON.stringify({ savedAt: Date.parse(cacheDay) - 60_000 }));
  };
  save("universe-count", 1);
  const quote = {
    code: "600000", symbol: "sh600000", name: "合成个股", trade: 10, settlement: 10,
    open: 10, high: 11, low: 9, volume: 10_000_000, amount: 100_000_000, turnoverratio: 1, changepercent: 0,
  };
  save("universe-1", [quote]);
  const dates = [];
  for (let time = Date.parse(cacheDay); dates.length < 600; time -= 86400000) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (![0, 6].includes(new Date(day).getUTCDay()) && equitySessionClose("CN", day) !== null) dates.unshift(day);
  }
  const bars = dates.map((day, i) => {
    const price = 10 + Math.sin(i / 8);
    return { day, open: price, close: price, high: price + 0.1, low: price - 0.1, volume: 20_000_000 };
  });
  for (const symbol of ["sh600000", "sh000300"]) {
    save("kline-" + symbol + "-600", bars);
    save("factor-" + symbol + "-2025-07-01", { data: [{ d: bars[0].day, f: 2 }, { d: bars[300].day, f: 1 }] });
  }
  return { save, bars, quote };
}

test("portfolio archive replays original parameters, cut, universe, raw bars and factors offline, fail-closed on drift", t => {
  const dir = mkdtempSync(join(tmpdir(), "bs-archive-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cache = join(dir, "cache");
  const archive = join(dir, "version");
  createCache(cache);
  const params = ["--sample-size", "1", "--bars", "600", "--base-cost", "0.42", "--exit-rule", "sell-signal",
    "--holding-periods", "7", "--capital", "250000", "--cache-dir", cache];
  const baseline = readResult(run(params));
  const { version, ...captured } = readResult(run([...params, "--save-version", archive]));
  assert.deepEqual(captured, baseline);
  assert.equal(captured.sample.medianBars, 599);
  assert.equal(captured.period.endDate, "2025-06-30");
  assert.ok(captured.eventStudy.fullHistory.optimized.buy.n > 0);
  const manifest = join(archive, "manifest.json");
  const original = readFileSync(manifest, "utf8");
  const { id, ...contents } = JSON.parse(original);
  assert.equal(version.id, id);
  assert.equal(contents.parameters["base-cost"], 0.42);
  assert.deepEqual(contents.symbols, ["sh600000"]);
  assert.equal(contents.inputs.length, 6);
  assert.ok(contents.inputs.every(row => row.source === "cache" && row.savedAt === "2025-07-01T02:59:00.000Z"));
  assert.match(contents.adjustment, /前复权/);
  assert.ok(!original.includes(cache));
  assert.match(run([...params, "--save-version", archive]).stderr, /EEXIST/);
  rmSync(cache, { recursive: true });
  const replay = ["--replay-version", archive];
  const output = join(dir, "out.json");
  assert.deepEqual(readResult(run([...replay, "--output", output], "2026-08-01T03:00:00Z")), { ...baseline, version });
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), { ...baseline, version });
  assert.match(run([...replay, "--base-cost", "0.44"]).stderr, /沿用原参数/);
  assert.match(run([...replay, "--output", manifest]).stderr, /EEXIST/);
  assert.equal(readFileSync(manifest, "utf8"), original);

  contents.report.portfolio.optimized.returnPct = 999;
  writeFileSync(manifest, JSON.stringify({ id, ...contents }));
  assert.match(run(replay).stderr, /清单格式或摘要不符/);
  const changedId = createHash("sha256").update(JSON.stringify(contents)).digest("hex");
  writeFileSync(manifest, JSON.stringify({ id: changedId, ...contents }));
  assert.match(run(replay).stderr, /离线复算结果/);
  writeFileSync(manifest, original);
  const factors = join(archive, "factor-sh600000-2025-07-01.txt");
  writeFileSync(factors, readFileSync(factors, "utf8").replace('"f":2', '"f":3'));
  assert.match(run(replay).stderr, /版本输入摘要不符/);
  rmSync(factors);
  assert.match(run(replay).stderr, /版本文件缺失/);
});

test("archive distinguishes unavailable inputs from missing files and does not persist local error details", async t => {
  const dir = mkdtempSync(join(tmpdir(), "bs-missing-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "attempt");
  const archive = await openPortfolioVersion({ "save-version": path });
  const query = ["universe-2", "https://example.invalid/page/2", 1000];
  await assert.rejects(archive.input(...query, async () => { throw new Error("cache " + dir); }), /未取得/);
  const info = { runAt: cacheDay, parameters: {}, symbols: [], report: {} };
  const saved = await archive.finish(info);
  assert.ok(!readFileSync(join(path, "manifest.json"), "utf8").includes(dir));
  const offline = await openPortfolioVersion({ "replay-version": path });
  await assert.rejects(offline.input(...query, () => assert.fail("network fallback")), /未取得/);
  assert.deepEqual(await offline.finish(info), saved);
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "bs-integrity-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cache = join(dir, "cache");
  const archive = join(dir, "version");
  const params = ["--cache-dir", cache, "--sample-size=1", "--bars", "600"];
  return { archive, params, ...createCache(cache) };
}

test("portfolio rejects invalid arguments, advertised universe size and incomplete or overlapping pages before sampling", t => {
  const { save, quote, params, archive } = fixture(t);
  assert.match(run(["--capital", "0"]).stderr, /--capital/);
  assert.match(run(["--sample-size"]).stderr, /缺少参数值/);
  save("universe-count", 6001);
  assert.match(run(params).stderr, /股票池总数/);
  save("universe-count", 200);
  save("universe-2", "<html>error</html>");
  const incomplete = run([...params, "--save-version", archive]);
  assert.notEqual(incomplete.status, 0);
  assert.match(incomplete.stderr, /股票池分页不完整/);
  const report = JSON.parse(incomplete.stdout.trim());
  assert.equal(report.expectedPages, 2);
  assert.equal(report.successfulPages, 0);
  assert.deepEqual(report.missingPages, [1, 2]);
  assert.equal(report.received, 1);
  assert.equal(report.selected, 0);
  assert.equal(existsSync(join(archive, "manifest.json")), false);
  save("universe-count", 2);
  save("universe-1", [quote, quote]);
  assert.match(run(params).stderr, /证券重复/);
});

test("portfolio rejects broken benchmark dates or factor responses and never publishes a manifest", t => {
  const { save, bars, params, archive } = fixture(t);
  save("kline-sh000300-600", Array(600).fill(bars[0]));
  const duplicate = run([...params, "--save-version", archive]);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /sh000300 日 K .*日期/);
  assert.equal(existsSync(join(archive, "manifest.json")), false);
  save("kline-sh000300-600", bars);
  save("factor-sh000300-2025-07-01", "<html>error</html>");
  const missing = run(params);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /sh000300 复权因子/);
  assert.doesNotMatch(missing.stdout, /FINAL_RESULT/);
});

test("portfolio isolates bad securities and audits explicit empty factors and valid unadjusted history offline", t => {
  const { save, bars, quote, params, archive } = fixture(t);
  save("kline-sh000300-600", "/* feed */ trendsight=(" + JSON.stringify(bars) + ");");
  save("factor-sh000300-2025-07-01", { data: [{ d: bars[3].day, f: "1.00" }] });
  save("factor-sh600000-2025-07-01", 'var sh600000qfq={"total":0,"data":[]}; /* signature */');
  const broken = [
    { patch: { low: 999 } },
    { patch: { volume: null } },
    { patch: { day: "2024-02-30" } },
    { patch: { day: bars[301].day } },
    { patch: { code: "999999" } },
    { factor: '<html>{"data":[]}</html>' },
    { factor: 'var sh600000qfq={"data":[]};' },
    { factor: { total: 2, data: [] } },
    { factor: { data: [{ d: bars[0].day, f: 0 }] } },
    { factor: { data: Array(2).fill({ d: bars[0].day, f: 1 }) } },
    { factor: { error: "unavailable" } },
  ];
  const quotes = [quote];
  for (const [index, { patch, factor }] of broken.entries()) {
    const code = String(600001 + index);
    const symbol = "sh" + code;
    quotes.push({ ...quote, code, symbol });
    save("kline-" + symbol + "-600", patch ? bars.with(300, { ...bars[300], ...patch }) : bars);
    save("factor-" + symbol + "-2025-07-01", factor ?? { data: [] });
  }
  save("universe-count", JSON.stringify(String(quotes.length)));
  save("universe-1", quotes);
  const result = readResult(run([...params, "--save-version", archive]));
  assert.equal(result.sample.size, 1);
  assert.equal(result.sample.failures, broken.length);
  assert.equal(result.sample.attempted, quotes.length);
  assert.equal(result.history.benchmark.unitFallbackBars, 3);
  assert.equal(result.history.emptyFactorLists, 1);
  assert.equal(result.history.unitFallbackBars, 599);
  assert.equal(result.universe.successfulPages, 1);
  assert.deepEqual(result.universe.missingPages, []);
  assert.equal(result.failureExamples.filter(f => f.error.includes("日 K")).length, 5);
  assert.equal(result.failureExamples.filter(f => f.error.includes("复权因子")).length, 6);
  assert.deepEqual(readResult(run(["--replay-version", archive])), result);
});

test("a rehashed corrupt benchmark cannot bypass the same input checks during offline replay", t => {
  const { archive, params } = fixture(t);
  readResult(run([...params, "--save-version", archive]));
  const manifest = join(archive, "manifest.json");
  const { id, ...contents } = JSON.parse(readFileSync(manifest, "utf8"));
  const digest = text => createHash("sha256").update(text).digest("hex");
  const row = contents.inputs.find(input => input.key === "factor-sh000300-2025-07-01");
  const bad = "<html>error</html>";
  writeFileSync(join(archive, row.key + ".txt"), bad);
  row.sha256 = digest(bad);
  row.bytes = Buffer.byteLength(bad);
  const modified = digest(JSON.stringify(contents));
  assert.notEqual(modified, id);
  writeFileSync(manifest, JSON.stringify({ id: modified, ...contents }));
  const result = run(["--replay-version", archive]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sh000300 复权因子/);
  assert.doesNotMatch(result.stdout, /FINAL_RESULT/);
});

test("AI portfolio summary requires a successful offline replay and leaves the archive intact", async t => {
  const { archive, params } = fixture(t);
  const saved = readResult(run([...params, "--save-version", archive]));
  const manifest = join(archive, "manifest.json");
  const before = readFileSync(manifest, "utf8");
  const version = await readLocalResearchVersion(archive);
  assert.equal(version.id, saved.version.id);
  assert.equal(version.runAt, cacheDay);
  assert.equal(version.period.endDate, saved.period.endDate);
  assert.equal(version.optimized.trades, saved.portfolio.optimized.trades);
  assert.equal(version.coverage.ratio, 1);
  assert.equal(version.coverage.attempted, 1);
  assert.equal(readFileSync(manifest, "utf8"), before);
  assert.doesNotMatch(JSON.stringify(version), /bs-integrity-test|https:|cache-dir/);
  rmSync(join(archive, "kline-sh600000-600.txt"));
  await assert.rejects(readLocalResearchVersion(archive), /复算失败/);
});
