import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
    writeFileSync(join(dir, key + ".txt"), JSON.stringify(data));
    writeFileSync(join(dir, key + ".txt.meta"), JSON.stringify({ savedAt: Date.parse(cacheDay) - 60_000 }));
  };
  save("universe-count", 1);
  save("universe-1", [{
    code: "600000", symbol: "sh600000", name: "合成个股", trade: 10, settlement: 10,
    open: 10, high: 11, low: 9, volume: 10_000_000, amount: 100_000_000, turnoverratio: 1, changepercent: 0,
  }]);
  const bars = Array.from({ length: 600 }, (_, i) => {
    const price = 10 + Math.sin(i / 8);
    return {
      day: new Date(Date.parse(cacheDay) - (599 - i) * 86400000).toISOString().slice(0, 10),
      open: price, close: price, high: price + 0.1, low: price - 0.1, volume: 20_000_000,
    };
  });
  for (const symbol of ["sh600000", "sh000300"]) {
    save("kline-" + symbol + "-600", bars);
    save("factor-" + symbol + "-2025-07-01", { data: [{ d: bars[0].day, f: 2 }, { d: bars[300].day, f: 1 }] });
  }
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
