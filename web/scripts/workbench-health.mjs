// Optional Node preload for the local Wrangler LaunchAgent. The listener and
// the application are separate workerd children. KeepAlive sees only Node.
import { subscribe } from "node:diagnostics_channel";
import { execFileSync } from "node:child_process";
import { appendFileSync, renameSync, statSync } from "node:fs";
import { basename } from "node:path";
import { freemem } from "node:os";

export function recordMetric(file, data) {
  try {
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 4 * 1024 * 1024) renameSync(file, file + ".1");
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...data }) + "\n", { mode: 0o600 });
  } catch { /* A full disk must not bring down the listener. */ }
}

export async function probeWorkbench(origin, timeout = 3000) {
  const start = Date.now();
  let status;
  try {
    const response = await fetch(origin + "/api/auth/me", { redirect: "error", signal: AbortSignal.timeout(timeout),
      headers: { Cookie: "ts_session=" + "0".repeat(64) } });
    status = response.status;
    const body = await response.json();
    if (status === 200 && body?.user === null) return { status, ms: Date.now() - start, ok: true };
    return { status, ms: Date.now() - start, ok: false, reason: "unexpected-response" };
  } catch (error) {
    return { status, ms: Date.now() - start, ok: false, reason: error.cause?.code || error.name };
  }
}

// Require both an exited child and a sustained transport failure for the
// silent application case. Never restart on HTTP errors or slowness alone.
export function recoveryState(previous, result, { started, missing, elapsed }) {
  if (result.ok || (!started && elapsed < 30_000)) return { failures: 0 };
  const reason = result.reason === "ECONNREFUSED" ? "listener-lost"
    : missing && !result.status && ["TimeoutError", "ECONNRESET", "UND_ERR_SOCKET"].includes(result.reason)
      ? "worker-lost" : undefined;
  const failures = !reason ? 0 : reason === previous.reason ? previous.failures + 1 : 1;
  return { reason, failures };
}

export function supervise(file, port) {
  const children = new Set();
  const origin = "http://127.0.0.1:" + port;
  let healthy = false, degraded = false, lastSample = 0, probing = false, stopping = false;
  let recovery = { failures: 0 }, expected = 0;
  function sample(event, fields) {
    let processes;
    try {
      const ids = [process.pid, ...children].join(",");
      const lines = execFileSync("/bin/ps", ["-p", ids, "-o", "pid=,%cpu=,rss=,etime="],
        { encoding: "utf8", timeout: 1000 }).trim().split("\n");
      processes = lines.map(line => {
        const [pid, cpu, rss, elapsed] = line.trim().split(/\s+/);
        return { pid: Number(pid), cpu: Number(cpu), rssKiB: Number(rss), elapsed };
      });
    } catch { /* Child exited during sampling. */ }
    recordMetric(file, { event, ...fields, processes, freeBytes: freemem(), heapBytes: process.memoryUsage().heapUsed });
    lastSample = Date.now();
  }
  subscribe("child_process", ({ process: child }) => {
    child.once("spawn", () => {
      if (basename(child.spawnfile || "") !== "workerd") return;
      children.add(child.pid);
      const role = child.spawnargs.includes("--socket-addr=entry=127.0.0.1:" + port) ? "listener" : "application";
      sample("workerd-start", { child: child.pid, role });
      child.once("exit", (code, signal) => {
        children.delete(child.pid);
        sample("workerd-exit", { child: child.pid, role, code, signal, stopping });
        void check();
      });
    });
  });
  async function check() {
    if (probing || stopping) return;
    probing = true;
    const result = await probeWorkbench(origin);
    probing = false;
    if (stopping) return;
    recovery = recoveryState(recovery, result, {
      started: healthy, missing: children.size < expected, elapsed: process.uptime() * 1000,
    });
    if (result.ok) {
      if (!healthy || degraded) sample("ready", result);
      else if (Date.now() - lastSample >= 60_000 || result.ms > 1000) sample("sample", result);
      if (!healthy) expected = children.size;
      healthy = true;
      degraded = false;
    } else if (healthy || process.uptime() >= 30) {
      degraded = true;
      sample("degraded", { ...result, failures: recovery.failures });
      if (recovery.failures >= 3) {
        sample(recovery.reason, result);
        stopping = true;
        process.kill(process.pid, "SIGTERM");
      }
    }
  }
  const timer = setInterval(() => void check(), 3000).unref();
  process.on("exit", code => recordMetric(file, { event: "parent-exit", code }));
  return () => { stopping = true; clearInterval(timer); };
}

const file = process.env.TRENDSIGHT_WORKBENCH_METRICS;
if (file && process.argv.includes("dev")) supervise(file, Number(process.env.MONITOR_PORT ?? 3000));
