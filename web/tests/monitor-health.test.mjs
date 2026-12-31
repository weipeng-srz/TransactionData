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

test("quality CLI is reader-only, reports an outage and recovery, and never prints private diagnostic fields", async t => {
  const directory = home(t);
  const run = async (port, ...flags) => {
    const proc = spawn(process.execPath, [fileURLToPath(new URL("../scripts/monitor.mjs", import.meta.url)), "--quality", ...flags],
      { env: { MONITOR_HOME: directory, MONITOR_PORT: String(port) } });
    let text = "";
    for (const stream of [proc.stdout, proc.stderr]) stream.on("data", data => { text += data; });
    const [code] = await once(proc, "close");
    assert.doesNotMatch(text, /PRIVATE|private-test-token|reader-secret|Bearer/);
    return { code, text };
  };
  assert.match((await run(3000)).text, /只读凭据未配置/);
  writeFileSync(join(directory, "reader"), "reader-secret");
  writeFileSync(join(directory, "writer"), "private-test-token");
  const health = monitorHealth(directory);
  health.degraded(Object.assign(new Error("PRIVATE"), { name: "PRIVATE" }));
  let requested = 0;
  const server = createServer((request, response) => {
    requested++;
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/api/ai/brief?quality=1");
    assert.equal(request.headers.authorization, "Bearer reader-secret");
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(requested === 1 ? { holdings: ["PRIVATE"] } :
      { format: "trendsight-monitor-quality-v1", markets: [], scope: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  assert.equal((await run(port, "--once")).code, 1);
  assert.equal(requested, 0);
  const outage = await run(port);
  assert.equal(outage.code, 1);
  const unavailable = JSON.parse(outage.text);
  assert.equal(unavailable.markets, null);
  assert.equal(unavailable.scheduler.state, "degraded");
  health.recovering(1);
  health.capture({ stored: true, dailyMissing: true, quoteMissing: true, valuationBlocked: true });
  health.ready();
  const current = await run(port);
  assert.equal(current.code, 0);
  const result = JSON.parse(current.text);
  assert.equal(result.scheduler.state, "running");
  assert.ok(result.scheduler.lastSuccess);
  assert.ok(result.scheduler.lastRecovery.through);
  assert.equal(result.scheduler.lastInterval.quoteMissing, 1);
  assert.equal(result.scheduler.lastInterval.failed, 0);
  assert.equal(requested, 2);
});

test("version compares the running scheduler, CLI and Worker without starting collection or trusting an old response", async t => {
  const directory = home(t);
  writeFileSync(join(directory,"reader"),"reader-secret");
  monitorHealth(directory).ready();
  const scheduler = readMonitorHealth(directory).scheduler;
  assert.match(scheduler,/^[0-9a-f]{16}$/);
  let reported = scheduler;
  const server = createServer((request,response) => {
    assert.equal(request.method,"GET");
    assert.equal(request.url,"/api/ai/brief?version=1");
    assert.equal(request.headers.authorization,"Bearer reader-secret");
    response.end(JSON.stringify(reported ? {schema:"trendsight.version.v1",
      release:{scheduler:reported,schemas:{brief:"trendsight.brief.v2",quality:"trendsight-monitor-quality-v1"}}}
      : {holdings:["private"]}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  for(const value of [scheduler,"different",null]) {
    reported=value;
    const proc=spawn(process.execPath,[fileURLToPath(new URL("../scripts/monitor.mjs",import.meta.url)),"--version"],
      {env:{MONITOR_HOME:directory,MONITOR_PORT:String(server.address().port)}});
    let text="";
    proc.stdout.on("data",data=>{text+=data;});
    const [code]=await once(proc,"close");
    const output=JSON.parse(text);
    assert.equal(code,value===scheduler?0:1);
    assert.doesNotMatch(text,/private|reader-secret/);
    if(value) {
      assert.equal(output.cliMatches,value===scheduler);
      assert.equal(output.schedulerMatches,value===scheduler);
    } else assert.equal(output.release,null);
  }
});
