import { schedulerFingerprint } from "./monitor-build.mjs";
import { pipeline } from "node:stream/promises";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { monitorHealth, readMonitorHealth } from "./monitor-health.mjs";
import { createStockQueue } from "./monitor-stock-queue.mjs";

const directory = process.env.MONITOR_HOME || join(homedir(), ".config", "trendsight");
const port = Number(process.env.MONITOR_PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("MONITOR_PORT 无效");
const origin = "http://127.0.0.1:" + port;
const flags = process.argv.slice(2);
if (flags.length === 1 && flags[0] === "--health") {
  console.log(JSON.stringify(readMonitorHealth(directory)));
  process.exit(0);
}
const archive = flags.includes("--archive");
const history = flags.includes("--history") || archive;
const research = flags.includes("--research");
const quality = flags.includes("--quality");
const version = flags.includes("--version");
if (version && flags.length !== 1) throw new Error("版本查询请单独运行 --version");
if (quality && flags.length !== 1) throw new Error("盯盘质量概览请单独运行 --quality");
const reader = version || quality || research || history || flags.includes("--brief");
// A misspelled read command must never drop into the long-running writer.
if (!reader && flags.some(flag => !["--init", "--install", "--notify", "--once"].includes(flag))
  || reader && flags.some(flag => ["--init", "--install", "--notify", "--once"].includes(flag))) {
  throw new Error("盯盘参数无效，读取与采集请分别运行");
}

function init() {
  const user = process.env.MONITOR_ACCOUNT;
  if (!user || !/^[a-zA-Z0-9_-]{1,128}$/.test(user)) throw new Error("请先设置 MONITOR_ACCOUNT 为本地账户 ID");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const values = ["MONITOR_ACCOUNT=" + user];
  for (const role of ["reader", "writer"]) {
    const token = randomBytes(32).toString("hex");
    writeFileSync(join(directory, role), token, { mode: 0o600, flag: "wx" });
    values.push("MONITOR_" + role.toUpperCase() + "_SHA256=" + createHash("sha256").update(token).digest("hex"));
  }
  writeFileSync(join(directory, "monitor.env"), values.join("\n") + "\n", { mode: 0o600, flag: "wx" });
}

function install() {
  if (process.platform !== "darwin") throw new Error("常驻安装仅适用于 macOS");
  const folder = join(homedir(), "Library", "LaunchAgents");
  mkdirSync(folder, { recursive: true });
  const label = "local.trendsight.monitor";
  const file = join(folder, label + ".plist");
  const plist = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
    input: JSON.stringify({
      Label: label, RunAtLoad: true, KeepAlive: true, ThrottleInterval: 15,
      ProgramArguments: [process.execPath, process.argv[1], ...(flags.includes("--notify") ? ["--notify"] : [])],
      EnvironmentVariables: { MONITOR_HOME: directory, MONITOR_PORT: String(port) },
      StandardErrorPath: join(directory, "monitor.log"), Umask: 63,
    }),
  });
  writeFileSync(file, plist, { mode: 0o600, flag: "wx" });
  execFileSync("/bin/launchctl", ["bootstrap", "gui/" + process.getuid(), file]);
}

const health = !reader && flags.every(flag => flag === "--notify") ? monitorHealth(directory, true) : null;
async function call(params, delivered) {
  const start = Date.now();
  let status, failure;
  try {
    const token = readFileSync(join(directory, reader ? "reader" : "writer"), "utf8").trim();
    const url = new URL(research ? "/api/ai/research" : history ? "/api/ai/history" : reader ? "/api/ai/brief" : "/api/monitor/tick", origin);
    url.search = new URLSearchParams(params).toString();
    const response = await fetch(url, {
      method: reader ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(35_000),
      headers: { Authorization: "Bearer " + token, ...(delivered ? { "X-Notice-Time": delivered } : {}) },
    });
    status = response.status;
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error("HTTP " + response.status);
    }
    if (archive) return pipeline(response.body, process.stdout);
    return await response.json();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    health?.request(Object.keys(params)[0] || "plan", start, status, failure);
  }
}

// Fixed program with argv data. A successful process exit alone is not proof
// of delivery. Check the exact identifier and the OS delivery clock.
const program = `
ObjC.import("Foundation")
function run(argv) {
  const center = $.NSUserNotificationCenter.defaultUserNotificationCenter
  function receipt() {
    const list = center.deliveredNotifications
    for (let i = 0; i < list.count; i++) {
      const n = list.objectAtIndex(i)
      if (ObjC.unwrap(n.identifier) === argv[0] && n.actualDeliveryDate)
        return String(n.actualDeliveryDate.timeIntervalSince1970)
    }
  }
  const prior = receipt()
  if (prior) return prior
  const item = $.NSUserNotification.alloc.init
  item.identifier = argv[0]
  item.title = "TrendSight · 分钟信号确认"
  item.informativeText = argv[1]
  center.deliverNotification(item)
  for (let i = 0; i < 10; i++) {
    delay(0.15)
    const date = receipt()
    if (date) return date
  }
  return ""
}`;
const acknowledged = new Map();
async function notify(item) {
  let time = acknowledged.get(item.id);
  if (!time) {
    const { stdout } = await promisify(execFile)("/usr/bin/osascript",
      ["-l", "JavaScript", "-e", program, "trendsight:" + item.id, [item.stock, item.time, item.label].join(" · ")],
      { timeout: 5_000 });
    if (!stdout.trim()) throw new Error("macOS 未返回通知回执");
    time = new Date(Number(stdout) * 1000).toISOString();
    acknowledged.set(item.id, time);
  }
  await call({ notified: item.id }, time);
  acknowledged.delete(item.id);
}

const running = new Map();
const backfill = new Set();
let recoveryGeneration = 0;
const stocks = createStockQueue(stock => start("stock/" + stock, async () => {
  const generation = recoveryGeneration;
  try {
    const { capture } = await call({ stock });
    health?.capture(capture);
    // A concurrency guard can reject the snapshot even on a successful HTTP
    // request. Keep that entry pending in this recovery until the next plan.
    if (capture?.stored !== false && generation === recoveryGeneration) backfill.delete(stock);
  } catch (error) {
    if (health && error.cause?.code === "ECONNREFUSED" && !health.retry) health.degraded(error);
    throw error;
  }
}));
function start(key, work) {
  if (running.has(key)) return running.get(key);
  const task = work().catch(() => {
    console.error(new Date().toISOString(), "盯盘子任务未完成，将重新核对", key.split("/")[0]);
    process.exitCode = 1;
  }).finally(() => running.delete(key));
  running.set(key, task);
  return task;
}

// Independent of the six quote slots. An individual failure must not prevent
// the rest of the portfolio from attempting the same five-minute cutoff.
async function warmTurnovers(turnovers) {
  let cursor = 0;
  let failed = false;
  async function run() {
    while (cursor < turnovers.length) {
      try { await call({ turnover: turnovers[cursor++] }); }
      catch { failed = true; }
    }
  }
  await Promise.all([run(), run()]);
  if (failed) throw new Error("部分同刻量能未更新");
}

async function cycle() {
  const recover = health?.retry;
  const { scans, notices, turnovers = [], closes = [] } = await stocks.plan(async () => {
    const plan = await call(recover ? { recover: 1 } : {});
    if (recover) {
      recoveryGeneration++;
      backfill.clear();
      for (const key of plan.due) backfill.add(key);
      health.recovering(backfill.size);
    }
    return { ...plan, due: [...backfill, ...plan.due] };
  });
  if (flags.includes("--notify") && process.platform === "darwin") {
    for (const notice of notices) start("notice/" + notice.id, () => notify(notice));
  }
  if (flags.includes("--once")) await stocks.drain();
  for (const scan of scans) start("scan/" + scan, () => call({ scan }));
  if (turnovers.length) start("turnover/batch", () => warmTurnovers(turnovers));
  for (const close of closes) start("close/" + close, () => call({ close }));
}

// Refresh the head with reader credentials before using any local summaries.
// Its continuation binds the account, filters and revision. Save no raw events.
async function replayWindows(first, params) {
  if (first?.window?.truncated && !first.window.next) throw new Error("回放已截断但缺少续页游标，请核对本机服务版本");
  if (!first?.window?.next) return first;
  const { version, window: head } = first;
  if (!version || head.offset !== 0 || head.through !== head.loaded || !(head.loaded > 0 && head.loaded < head.total)) {
    throw new Error("回放首页缺少有效进度");
  }
  const file = join(directory, "replay-windows.json");
  const token = readFileSync(join(directory, "reader"), "utf8").trim();
  const digest = rows => createHmac("sha256", token).update(JSON.stringify(["replay-v1", origin, head.next, rows])).digest("hex");
  let saved = [];
  try {
    const cache = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(cache.rows) && cache.tag === digest(cache.rows)) saved = cache.rows;
  } catch { /* Missing or damaged local evidence is fetched again. */ }

  const windows = [first];
  let reused = 0;
  let previous = head;
  while (previous.next) {
    const cached = saved[windows.length - 1];
    const part = cached ?? (await call({ ...params, cursor: previous.next })).replay;
    const current = part?.window;
    if (!current || part.version !== version || current.total !== head.total || current.filtered !== head.filtered
      || current.offset !== previous.through || !Number.isSafeInteger(current.loaded) || current.loaded <= 0
      || current.through !== current.offset + current.loaded || current.through > head.total
      || (current.through < head.total ? !current.next : current.next !== null) || part.simulation !== null) {
      throw new Error("回放续页不完整或版本已变化，请重试");
    }
    windows.push(part);
    previous = current;
    if (cached) { reused++; continue; }
    const rows = windows.slice(1);
    const temp = file + "." + randomBytes(12).toString("hex");
    try {
      writeFileSync(temp, JSON.stringify({ rows, tag: digest(rows) }), { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } catch {
      rmSync(temp, { force: true });
      console.error("无法保存分窗回放进度，继续读取。");
    }
  }
  // A block, conflicting book or position may span windows. Never sum fills,
  // eligible counts or performance over separately evaluated windows.
  return { version, windows, reused, simulation: null,
    window: { total: head.total, loaded: previous.through, coverage: previous.through / head.total,
      filtered: head.filtered, truncated: false, next: null, pages: windows.reduce((n, r) => n + r.window.pages, 0) },
    note: "已读完当前筛选范围。证据按窗口单独核对，跨窗持仓和冲突未合并，不能据此推算全量成交或胜率。" };
}

async function researchReport() {
  const seen = new Set();
  const params = {};
  let version;
  for (const flag of flags) {
    const [key] = flag.split("=");
    if (seen.has(key)) throw new Error("研究参数重复");
    seen.add(key);
    if (flag === "--research" || flag === "--holdings" || flag === "--all") continue;
    const value = flag.slice(key.length + 1);
    if (!value || !["--stock", "--date", "--section", "--version", "--rule-version", "--cursor"].includes(key)) throw new Error("研究参数无效");
    if (key === "--version") version = value;
    else if (key === "--rule-version") params.ruleVersion = value;
    else params[key.slice(2)] = value;
  }
  const holdings = seen.has("--holdings");
  if (holdings && (params.stock || params.date || (params.section && params.section !== "l1"))
    || (params.ruleVersion || params.cursor || seen.has("--all")) && params.section !== "replay"
    || params.cursor && seen.has("--all")
    || version && params.section && params.section !== "versions") throw new Error("研究参数组合无效");
  const result = await call(params);
  if (seen.has("--all")) result.replay = await replayWindows(result.replay, params);
  if (version) {
    const { readLocalResearchVersion } = await import("./monitor-version.mjs");
    result.versions.local = await readLocalResearchVersion(version);
  }
  if (holdings && result.l1?.status === "directory") {
    const entries = result.l1.holdings;
    let cursor = 0;
    async function collect() {
      while (cursor < entries.length) {
        const index = cursor++;
        const { code } = entries[index];
        try { entries[index] = (await call({ section: "l1", stock: code })).l1; }
        catch { entries[index] = { code, status: "unavailable", reason: "单股请求失败" }; }
      }
    }
    await Promise.all([collect(), collect()]);
    result.l1.status = "batch";
    result.l1.note = "分证券读取，各自以 asOf 和 lastTime 为准。";
    for (const status of ["observed", "paused", "unavailable"]) {
      result.l1[status] = entries.filter(row => row.status === status).length;
    }
    if (result.l1.unavailable) result.unavailable.push("l1");
  }
  console.log(JSON.stringify(result));
}

async function qualityReport() {
  const health = readMonitorHealth(directory);
  const stamp = value => typeof value === "string" && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value ? value : null;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const scheduler = {
    state: ["running", "degraded", "recovering", "stale"].includes(health.state) ? health.state : "unknown",
    at: stamp(health.at), since: stamp(health.since), lastSuccess: stamp(health.lastSuccess),
    lastRecovery: health.lastRecovery ? { since: stamp(health.lastRecovery.since), through: stamp(health.lastRecovery.through) } : null,
    lastInterval: { requests: count(health.requests), failed: count(health.failed),
      stored: count(health.captures?.stored), dailyMissing: count(health.captures?.dailyMissing),
      quoteMissing: count(health.captures?.quoteMissing), valuationBlocked: count(health.captures?.valuationBlocked) },
    scope: "本机调度状态，跨市场。lastSuccess 为调度成功时间，lastInterval 仅为最近一次记录间隔。null 表示未采集。",
  };
  try {
    const report = await call({ quality: 1 });
    if (report?.format !== "trendsight-monitor-quality-v1") throw new Error("unsupported");
    console.log(JSON.stringify({ ...report, scheduler }, null, 2));
  } catch (error) {
    const status = error.code === "ENOENT" ? "本机只读凭据未配置" : error.message === "HTTP 401" ? "只读凭据无效"
      : error.message === "HTTP 404" ? "本机服务未启用" : error.cause?.code === "ECONNREFUSED" ? "本机服务未连接"
        : "未取得质量概览，请检查本机服务版本和读取状态";
    console.log(JSON.stringify({ status, markets: null, scheduler }, null, 2));
    process.exitCode = 1;
  }
}

if (version) {
  const local = schedulerFingerprint();
  const health = readMonitorHealth(directory);
  const scheduler = /^[0-9a-f]{16}$/.test(health.scheduler) ? health.scheduler : null;
  try {
    const result = await call({ version: 1 });
    if (result?.schema !== "trendsight.version.v1") throw new Error("unsupported");
    const matches = result.release.scheduler === local && result.release.schemas.brief === "trendsight.brief.v2"
      && result.release.schemas.quality === "trendsight-monitor-quality-v1";
    console.log(JSON.stringify({ ...result, local, scheduler, cliMatches: matches,
      schedulerMatches: scheduler ? result.release.scheduler === scheduler : null,
      schedulerState: ["running","degraded","recovering","stale"].includes(health.state) ? health.state : "unknown" }));
    if (!matches || (scheduler && scheduler !== result.release.scheduler)) process.exitCode = 1;
  } catch {
    console.log(JSON.stringify({ local, scheduler, release: null, status: "服务版本未知，请核对运行目录、只读凭据和 Worker" }));
    process.exitCode = 1;
  }
} else if (quality) await qualityReport();
else if (research) await researchReport();
else if (flags.includes("--init")) init();
else if (flags.includes("--install")) {
  await call({});
  install();
}
else if (archive) await call({ download: 1 });
else if (history) {
  const cursor = flags.find(flag => flag.startsWith("--cursor="))?.slice(9);
  console.log(JSON.stringify(await call(cursor ? { cursor } : {})));
} else if (reader) {
  const after = flags.find(flag => flag.startsWith("--after="))?.slice(8);
  const pins = flags.filter(flag => flag.startsWith("--snapshot-id="));
  if (pins.length > 1 || flags.some(flag => flag !== "--brief" && !flag.startsWith("--after=") && !pins.includes(flag)))
    throw new Error("简报参数无效");
  const snapshot_id = pins[0]?.slice("--snapshot-id=".length);
  try {
    const result = await call({ ...(after ? { after } : {}), ...(pins.length ? { snapshot_id } : {}) });
    if (pins.length && (!snapshot_id || result.snapshot_id !== snapshot_id)) throw new Error("HTTP 409");
    console.log(JSON.stringify(result));
  } catch (error) {
    if (error.message !== "HTTP 409") throw error;
    console.log(JSON.stringify({ code: "snapshot_expired", status: 409 }));
    process.exitCode = 1;
  }
} else if (flags.includes("--once")) {
  await cycle();
  await Promise.all(running.values());
} else {
  for (;;) {
    try {
      await cycle();
      health.ready(backfill.size);
    } catch (error) {
      health.degraded(error);
      console.error(new Date().toISOString(), "本地盯盘调度失败，等待服务恢复");
    }
    await sleep(health.retry ? 2_000 : 5_000);
  }
}
