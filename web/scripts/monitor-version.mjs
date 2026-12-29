import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

function direction({ signalCount, tradable, horizons }) {
  return {
    signalCount, tradable,
    horizons: horizons.map(({ periods, samples, pendingExits, delayedExits, winRate, averageReturn }) => ({
      periods, samples, pendingExits, delayedExits, winRatePct: winRate, averageReturnPct: averageReturn,
    })),
  };
}

async function dailySummary(path) {
  const { readStudy, researchFileLimit } = await import("../app/lib/researchVersions.ts");
  const file = await stat(path);
  if (!file.isFile() || file.size > researchFileLimit) throw new Error("需要不超过 3 MiB 的单股版本文件");
  const { format, id, savedAt, sha256, inputs, result } = await readStudy(await readFile(path, "utf8"), null);
  const { market, code, currency, daily, benchmark, parameters, excludedDate } = inputs;
  const dates = new Set(benchmark.bars.map(row => row.date));
  const matched = daily.bars.filter(row => dates.has(row.date)).length;
  const { buy, sell } = result.backtest.directions;
  return {
    format, id, sha256, savedAt, market, code, currency, parameters,
    verified: "digest-and-replay",
    period: { startDate: daily.bars[0].date, endDate: daily.bars.at(-1).date, excludedDate: excludedDate || null },
    priceBasis: daily.priceBasis, observedAt: daily.observedAt || null, receivedAt: daily.receivedAt,
    coverage: {
      bars: daily.bars.length, factors: daily.bars.filter(row => row.factor !== null).length,
      benchmark: benchmark.code, matchedDates: matched, ratio: matched / daily.bars.length,
    },
    buy: direction(buy), sell: direction(sell),
  };
}

function portfolioSummary({ version, runAt, period, sample, history, universe, portfolio, policy }) {
  const { size, attempted, failures, validUnselected, survivorshipWarning } = sample;
  const strategy = ({ returnPct, maxDrawdownPct, trades, winRate }) => ({
    returnPct, maxDrawdownPct, trades, winRatePct: winRate,
  });
  return {
    ...version, runAt, market: "CN", currency: "CNY", verified: "digest-and-replay", period, policy,
    coverage: { universe, history, size, attempted, failures, validUnselected, ratio: (attempted - failures) / attempted },
    legacy: strategy(portfolio.legacy), optimized: strategy(portfolio.optimized), survivorshipWarning,
  };
}

// Never pass a local path to the Worker. Use the exact same offline engine as
// --replay-version, with no output path, no fresh acquisition and no cache writes.
export async function readLocalResearchVersion(path) {
  if (typeof path !== "string" || !path.trim()) throw new Error("请指定研究版本路径");
  const file = resolve(path);
  try {
    const info = await stat(file);
    if (info.isDirectory()) {
      const script = fileURLToPath(new URL("./backtest-bs-portfolio.mjs", import.meta.url));
      const { stdout } = await run(process.execPath, ["--experimental-strip-types", script, "--replay-version", file],
        { timeout: 300_000, maxBuffer: 2 * 1024 * 1024 });
      const output = stdout.split("\n").find(line => line.startsWith("FINAL_RESULT "));
      return portfolioSummary(JSON.parse(output.slice("FINAL_RESULT ".length)));
    }
    if (process.features.typescript) return await dailySummary(file);
    const { stdout } = await run(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url), file],
      { timeout: 30_000 });
    return JSON.parse(stdout);
  } catch {
    // Child process diagnostics can contain file paths and raw inputs.
    throw new Error("研究版本读取或复算失败，请核对文件完整性和版本对应的计算代码");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await dailySummary(process.argv[2])));
}
