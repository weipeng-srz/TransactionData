import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { monitorHealth, readMonitorHealth } from "../scripts/monitor-health.mjs";
import { probeWorkbench } from "../scripts/workbench-health.mjs";

function home(t) {
  const directory = mkdtempSync(join(tmpdir(), "trendsight-monitor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("scheduler preserves degradation across restarts and expires a stale status", t => {
  const directory = home(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T06:00:00Z") });
  const health = monitorHealth(directory);
  assert.equal(readMonitorHealth(directory).state, "unknown");
  health.degraded(new Error("private message"));
  const restarted = monitorHealth(directory);
  assert.ok(restarted.retry);
  restarted.recovering(3);
  restarted.ready(1);
  assert.equal(readMonitorHealth(directory).state, "recovering");
  restarted.ready();
  assert.equal(readMonitorHealth(directory).state, "running");
  t.mock.timers.tick(91_000);
  assert.equal(readMonitorHealth(directory).state, "stale");
  assert.doesNotMatch(readFileSync(join(directory, "requests.jsonl"), "utf8"), /private message/);
});

test("loopback outage triggers fresh planning, bounded catch-up and redacted metrics", async t => {
  const directory = home(t);
  const token = "private-test-token";
  writeFileSync(join(directory, "writer"), token);
  let plans = 0, recoveries = 0, inFlight = 0, peak = 0;
  const due = Array.from({ length: 9 }, (_, i) => "US:PRIVATE" + i);
  const captured = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/auth/me") return response.end('{"user":null}');
    assert.equal(request.headers.authorization, "Bearer " + token);
    if (url.searchParams.has("stock")) {
      peak = Math.max(peak, ++inFlight);
      await sleep(50);
      inFlight--;
      captured.push(url.searchParams.get("stock"));
      return response.end('{"ok":true}');
    }
    if (++plans === 1) {
      response.statusCode = 503;
      return response.end("{}");
    }
    const recover = url.searchParams.get("recover") === "1";
    if (recover) recoveries++;
    response.end(JSON.stringify({ due: recover ? due : [], scans: [], notices: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const origin = "http://127.0.0.1:" + port;
  const proc = spawn(process.execPath, [fileURLToPath(new URL("../scripts/monitor.mjs", import.meta.url))],
    { env: { MONITOR_HOME: directory, MONITOR_PORT: String(port) }, stdio: "ignore" });
  try {
    assert.equal((await probeWorkbench(origin)).ok, true);
    const states = new Set();
    for (let i = 0; i < 160; i++) {
      const status = readMonitorHealth(directory);
      states.add(status.state);
      if (status.lastRecovery && status.state === "running") break;
      await sleep(100);
    }
    assert.ok(states.has("degraded") && states.has("recovering") && states.has("running"));
    assert.deepEqual(captured.sort(), due);
    assert.equal(peak, 6);
    assert.equal(recoveries, 1);
    const log = readFileSync(join(directory, "requests.jsonl"), "utf8");
    assert.match(log, /"status":503/);
    assert.doesNotMatch(log, /PRIVATE|Bearer|private-test-token/);
  } finally {
    proc.kill();
    server.close();
    server.closeAllConnections();
  }
  assert.equal((await probeWorkbench(origin)).ok, false);
});

test("capture metrics only count accepted feed failures and never store untrusted payloads", t => {
  const directory = home(t);
  const health = monitorHealth(directory);
  health.capture({ stored: false, dailyMissing: true });
  health.capture({ stored: true, quoteMissing: true, valuationBlocked: true, note: "PRIVATE", dailyMissing: "PRIVATE" });
  health.capture({ stored: true, dailyMissing: true });
  health.capture();
  health.ready();
  const counters = readMonitorHealth(directory).captures;
  assert.deepEqual(counters, { stored: 2, superseded: 1, quoteMissing: 1, valuationBlocked: 1, dailyMissing: 1 });
  assert.doesNotMatch(readFileSync(join(directory, "requests.jsonl"), "utf8"), /PRIVATE/);
});
