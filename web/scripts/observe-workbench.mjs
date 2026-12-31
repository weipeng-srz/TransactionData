// A passive probe. No dependency on the workbench parent or its watchdog.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const iso = ms => new Date(ms).toISOString();

export function probeWorkbench(port, timeout) {
  const start = Date.now();
  return new Promise(resolve => {
    let connected = false;
    const finish = (reason, status) => {
      clearTimeout(timer);
      resolve({ at: iso(start), ms: Date.now() - start, connected, ok: reason === "ok", reason, status });
    };
    const request = get({ hostname: "127.0.0.1", port, path: "/api/auth/me", agent: false,
      headers: { Cookie: "ts_session=" + "0".repeat(64) } }, response => {
      const status = response.statusCode;
      let data = "";
      response.on("error", () => finish("response-error", status));
      response.on("data", chunk => {
        data += chunk;
        if (data.length > 1024) { finish("oversize", status); response.destroy(); }
      });
      response.on("end", () => {
        if (status !== 200) return finish("http", status);
        try {
          if (JSON.parse(data)?.user === null) return finish("ok", status);
        } catch { /* Do not save response bodies. */ }
        finish("invalid", status);
      });
    });
    const timer = setTimeout(() => {
      finish(connected ? "http-timeout" : "connect-timeout");
      request.destroy();
    }, timeout);
    request.on("socket", socket => socket.once("connect", () => { connected = true; }));
    request.on("error", error => finish(error.code || "transport"));
  });
}

export function observationStatus(config, samples, now) {
  const { start, end, interval } = config;
  const outages = [], gaps = [], listeners = [], latencies = [], errors = {};
  let last = start, lastSample, incident, failures = 0;
  function checkGap(at) {
    if (at - last > interval * 1.5) gaps.push({ after: iso(last), until: iso(at), seconds: (at - last) / 1000 });
    last = at;
  }
  for (const row of samples) {
    const time = Date.parse(row.at);
    if (!(time >= start && time < end && time <= now)) continue;
    lastSample = row.at;
    checkGap(time);
    if (row.pid && row.pid !== listeners.at(-1)?.pid) listeners.push({ at: row.at, pid: row.pid });
    if (row.ok) {
      latencies.push(row.ms);
      if (incident) incident.recoveredAt = row.at;
      incident = undefined;
    } else {
      failures++;
      errors[row.reason] = (errors[row.reason] ?? 0) + 1;
      if (!incident) {
        incident = { at: row.at, reason: row.reason, count: 0 };
        outages.push(incident);
      }
      incident.count++;
      incident.lastFailedAt = row.at;
    }
  }
  checkGap(Math.min(end, now));
  latencies.sort((a, b) => a - b);
  return { port: config.port, intervalMs: interval, startedAt: iso(start), endsAt: iso(end), updatedAt: iso(now),
    complete: now >= end, lastSample, probes: latencies.length + failures, failures, errors,
    p95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null, maxMs: latencies.at(-1) ?? null,
    outages, gaps, listeners };
}

async function observe(directory, port = 3000, duration = 86400000, interval = 3000) {
  if (!directory || ![port, duration, interval].every(n => Number.isSafeInteger(n) && n > 0)
    || port > 65535 || interval < 100) throw new Error("Expected directory [port durationMs intervalMs]");
  process.umask(0o077);
  mkdirSync(directory, { recursive: true });
  const path = name => join(directory, name);
  const file = path("samples.jsonl");
  const start = Date.now();
  if (!existsSync(path("window.json"))) {
    writeFileSync(path("window.json"), JSON.stringify({ start, end: start + duration, port, interval }), { flag: "wx" });
  }
  const config = JSON.parse(readFileSync(path("window.json"), "utf8"));
  if (port !== config.port || interval !== config.interval) throw new Error("Use a new directory for a different probe");
  const samples = [];
  if (existsSync(file)) {
    const data = readFileSync(file, "utf8");
    for (const line of data.split("\n")) {
      if (line) { try { samples.push(JSON.parse(line)); } catch { /* incomplete write, leave a gap */ } }
    }
    if (!data.endsWith("\n")) appendFileSync(file, "\n");
  }
  function save() {
    writeFileSync(path("status.tmp"), JSON.stringify(observationStatus(config, samples, Date.now()), null, 2) + "\n");
    renameSync(path("status.tmp"), path("status.json"));
  }
  let next = Date.now(), update = 0;
  while (Date.now() < config.end) {
    const row = await probeWorkbench(port, Math.min(2500, interval * 0.85));
    const refresh = Date.now() >= update || !row.ok || !samples.at(-1)?.ok;
    if (refresh && process.platform === "darwin") {
      try {
        const pid = execFileSync("/usr/sbin/lsof", ["-nP", "-t", "-a", "-iTCP:" + port, "-sTCP:LISTEN"],
          { encoding: "utf8", timeout: 900, stdio: ["ignore", "pipe", "ignore"] });
        row.pid = Number(pid.trim().split("\n")[0]);
      } catch { /* Missing process evidence is not proof of connection failure. */ }
    }
    appendFileSync(file, JSON.stringify(row) + "\n");
    samples.push(row);
    if (refresh) { save(); update = Date.now() + 30000; }
    next = Math.max(next + interval, Date.now());
    await sleep(Math.max(0, Math.min(config.end, next) - Date.now()));
  }
  save();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await observe(process.argv[2], ...process.argv.slice(3).map(Number));
}
