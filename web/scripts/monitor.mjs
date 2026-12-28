import { pipeline } from "node:stream/promises";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const directory = process.env.MONITOR_HOME || join(homedir(), ".config", "trendsight");
const port = Number(process.env.MONITOR_PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("MONITOR_PORT 无效");
const origin = "http://127.0.0.1:" + port;
const flags = process.argv.slice(2);
const archive = flags.includes("--archive");
const history = flags.includes("--history") || archive;
const reader = history || flags.includes("--brief");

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

async function call(params, delivered) {
  const token = readFileSync(join(directory, reader ? "reader" : "writer"), "utf8").trim();
  const url = new URL(history ? "/api/ai/history" : reader ? "/api/ai/brief" : "/api/monitor/tick", origin);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, {
    method: reader ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(35_000),
    headers: { Authorization: "Bearer " + token, ...(delivered ? { "X-Notice-Time": delivered } : {}) },
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  if (archive) return pipeline(response.body, process.stdout);
  return response.json();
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
const attempted = new Map();
function start(key, work) {
  if (running.has(key)) return;
  const task = work().catch(() => {
    console.error(new Date().toISOString(), "盯盘子任务未完成，将重新核对", key.split("/")[0]);
    process.exitCode = 1;
  }).finally(() => running.delete(key));
  running.set(key, task);
}

async function cycle() {
  const { due, scans, notices } = await call({});
  const queue = due.filter(key => !running.has("stock/" + key))
    .sort((a, b) => (attempted.get(a) ?? 0) - (attempted.get(b) ?? 0));
  // Only schedule the available slots. A hanging provider cannot hold up
  // other symbols, notification checks or the next planning tick.
  const slots = 6 - [...running.keys()].filter(key => key.startsWith("stock/")).length;
  for (const stock of flags.includes("--once") ? queue : queue.slice(0, slots)) {
    attempted.set(stock, Date.now());
    start("stock/" + stock, () => call({ stock }));
    if (flags.includes("--once") && running.size >= 6) await Promise.race(running.values());
  }
  for (const scan of scans) start("scan/" + scan, () => call({ scan }));
  if (flags.includes("--notify") && process.platform === "darwin") {
    for (const notice of notices) start("notice/" + notice.id, () => notify(notice));
  }
}

if (flags.includes("--init")) init();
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
  console.log(JSON.stringify(await call(after ? { after } : {})));
} else if (flags.includes("--once")) {
  await cycle();
  await Promise.all(running.values());
} else {
  for (;;) {
    try { await cycle(); }
    catch { console.error(new Date().toISOString(), "本地盯盘调度失败，等待服务恢复"); }
    await sleep(5_000);
  }
}
