import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const format = "trendsight.bs-portfolio.v1";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const checksum = record => digest(JSON.stringify(record));

// Fingerprint the implementation, including uncommitted changes, without copying code or local paths.
async function engineHashes() {
  const files = [
    "./backtest-bs-portfolio.mjs", "./portfolio-backtest-version.mjs", "../app/lib/market.ts",
    "../app/lib/research.ts", "../app/lib/screenerData.ts", "../app/lib/screenerAssessment.ts",
    "../app/lib/cnMarketValidation.ts", "../app/lib/equitySessions.ts",
    "../app/lib/signalGuideV3.ts", "../app/lib/dailySignalInputs.ts", "../app/lib/usDailyAmount.ts",
    "../app/lib/guideExecution.ts", "../app/lib/signalAudit.ts", "../app/lib/v3SellRisk.ts",
    "../app/lib/usActionReview.ts", "../app/lib/corporateActions.ts",
  ];
  return Object.fromEntries(await Promise.all(files.map(async file =>
    [file, digest(await readFile(new URL(file, import.meta.url)))])));
}

export async function openPortfolioVersion(flags) {
  const offline = "replay-version" in flags;
  const save = "save-version" in flags;
  if (!offline && !save) return null;
  const dir = offline ? flags["replay-version"] : flags["save-version"];
  if (save && offline) throw new Error("保存和离线复算不能同时指定");
  if (typeof dir !== "string" || !dir.trim()) throw new Error("请指定版本目录");
  if (offline && Object.keys(flags).some(k => !["replay-version", "output"].includes(k))) {
    throw new Error("离线复算沿用原参数，只能另指定 --output");
  }
  const manifest = join(dir, "manifest.json");
  const engine = await engineHashes();
  let original;
  if (offline) {
    const { id, ...record } = JSON.parse(await readFile(manifest, "utf8"));
    if (record.format !== format || id !== checksum(record)) throw new Error("版本清单格式或摘要不符");
    if (checksum(record.engine) !== checksum(engine)) throw new Error("计算代码已变化，请切换至归档对应的源码再复算");
    if (!isTimestamp(record.runAt) || !Array.isArray(record.inputs) ||
      new Set(record.inputs.map(row => row?.key)).size !== record.inputs.length) throw new Error("版本时点或输入清单异常");
    original = record;
  } else {
    await mkdir(dirname(dir), { recursive: true });
    // Existing research runs are immutable. Publish the manifest only after all inputs and results are ready.
    await mkdir(dir);
  }
  const inputs = new Map();
  const expected = new Map(original?.inputs.map(row => [row.key, row]));
  let fatal;
  function fail(message) {
    // A missing archive file must not be treated as a bad individual stock.
    fatal ??= new Error(message);
    throw fatal;
  }
  async function input(key, url, maxBytes, acquire) {
    if (!/^[a-zA-Z0-9_-]+$/.test(key) || inputs.has(key)) fail("版本输入标识异常或重复");
    const path = join(dir, key + ".txt");
    const row = { key, url };
    inputs.set(key, row);
    if (offline) {
      const stored = expected.get(key);
      if (!stored || stored.url !== url) fail("缺少原请求或地址不符 " + key);
      inputs.set(key, stored);
      if (stored.error !== undefined) {
        if (!isTimestamp(stored.failedAt) || !/^(?:HTTP \d{3}|上游输入未取得)$/.test(stored.error) || stored.sha256 !== undefined) {
          fail("版本失败记录异常 " + key);
        }
        throw new Error(stored.error);
      }
      if (!isTimestamp(stored.savedAt) || !["cache", "fetch"].includes(stored.source)) fail("版本采集信息异常 " + key);
      const size = await stat(path).catch(() => null);
      if (!size?.isFile() || size.size !== stored.bytes || size.size > maxBytes * 4) fail("版本文件缺失或长度异常 " + key);
      const body = await readFile(path).catch(() => null);
      if (!body || digest(body) !== stored.sha256) fail("版本输入摘要不符 " + key);
      const text = body.toString("utf8");
      if (text.length > maxBytes || digest(text) !== stored.sha256) fail("版本文本长度或编码异常 " + key);
      return text;
    }
    let value;
    try {
      value = await acquire();
    } catch (error) {
      // Only persist known public failure categories; OS errors can contain local paths.
      row.error = /^HTTP \d{3}$/.test(error.message) ? error.message : "上游输入未取得";
      row.failedAt = new Date().toISOString();
      throw new Error(row.error);
    }
    const { body, source, savedAt } = value;
    if (body.length > maxBytes || !Number.isSafeInteger(savedAt) || savedAt < 0 || savedAt > Date.now()) fail("原始输入或采集时刻异常 " + key);
    Object.assign(row, { source, savedAt: new Date(savedAt).toISOString(), bytes: Buffer.byteLength(body), sha256: digest(body) });
    await writeFile(path, body, { flag: "wx" }).catch(() => fail("版本写入失败 " + key));
    return body;
  }
  function checkInputs() {
    if (fatal) throw fatal;
  }
  async function finish(details) {
    checkInputs();
    const record = {
      format, engine, ...details, benchmark: "sh000300",
      adjustment: "新浪前复权，原始 OHLC 除以当日适用的 qfq 因子，仅在有效明细为空或早于首个因子日期时按 1，响应损坏拒用",
      inputs: [...inputs.values()].sort((a, b) => a.key.localeCompare(b.key, "en")),
    };
    const id = checksum(record);
    if (offline) {
      if (id !== checksum(original)) throw new Error("离线复算结果、样本或实际输入集与原版本不符");
    } else {
      await writeFile(manifest, JSON.stringify({ id, ...record }, null, 2) + "\n", { flag: "wx" });
    }
    return { id, format, inputs: record.inputs.length };
  }
  return { input, finish, checkInputs, offline, parameters: original?.parameters, runAt: original?.runAt };
}

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
