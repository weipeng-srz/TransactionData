import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { recoveryState } from "../scripts/workbench-health.mjs";

test("headless recovery separates missing children and connection refusal from ordinary slowness", () => {
  let previous = { failures: 0 };
  const next = (reason, overrides = {}) => previous = recoveryState(previous, { ok: !reason, reason },
    { started: true, elapsed: 50_000, missing: false, ...overrides });
  for (let i = 0; i < 4; i++) {
    assert.equal(next("TimeoutError").failures, 0);
    assert.equal(next("unexpected-response", { missing: true }).failures, 0);
    assert.equal(next("ECONNREFUSED", { started: false, elapsed: 29_000 }).failures, 0);
  }
  assert.equal(next("ECONNREFUSED").failures, 1);
  assert.equal(next("TimeoutError", { missing: true }).failures, 1);
  assert.equal(next("TimeoutError", { missing: true }).failures, 2);
  assert.deepEqual(next("TimeoutError", { missing: true }), { failures: 3, reason: "worker-lost" });
  assert.equal(next(undefined).failures, 0);
  for (const started of [false, true]) {
    for (const failures of [1, 2, 3]) {
      assert.deepEqual(next("ECONNREFUSED", { started }), { failures, reason: "listener-lost" });
    }
    next(undefined);
  }
});

test("pinned Wrangler runs the local Worker without an inspector and opens the configured D1 store",
  { timeout: 45_000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), "trendsight-headless-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dist = join(root, "dist/server");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "wrangler.json"), JSON.stringify({
      name: "trendsight-local-test", main: "entry.mjs", compatibility_date: "2026-05-15",
      d1_databases: [{ binding: "DB", database_name: "isolated", database_id: "00000000-0000-4000-9000-000000000001" }],
    }));
    writeFileSync(join(dist, "entry.mjs"), `export default { async fetch(request, env) {
      const row = await env.DB.prepare("SELECT 1 AS ok").first();
      return Response.json({ user: row.ok === 1 ? null : "error" });
    }};`);
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    const metrics = join(root, "status.jsonl");
    const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/workbench.mjs", import.meta.url)),
      join(root, "state")], { cwd: root, stdio: "ignore", env: {
      PATH: process.env.PATH, HOME: root, CI: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false",
      MONITOR_PORT: String(port), TRENDSIGHT_WORKBENCH_METRICS: metrics,
    } });
    const done = once(child, "exit");
    t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill(); await done; });
    const events = () => existsSync(metrics)
      ? readFileSync(metrics, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    for (let i = 0; i < 300 && child.exitCode === null && !events().some(e => e.event === "ready"); i++) await sleep(100);
    assert.ok(events().some(e => e.event === "local-worker" && e.port === port && e.inspector === false));
    assert.ok(events().some(e => e.event === "ready" && e.status === 200));
    assert.ok(existsSync(join(root, "state/v3/d1")));
    child.kill("SIGTERM");
    assert.deepEqual(await done, [0, null]);
  });
