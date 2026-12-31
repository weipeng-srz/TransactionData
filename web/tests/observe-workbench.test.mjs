import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { observationStatus, probeWorkbench } from "../scripts/observe-workbench.mjs";

async function loopback(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server;
}

test("the passive probe distinguishes refusal, a stalled body, HTTP failures and invalid sessions", async t => {
  let serve;
  const requests = [];
  const server = await loopback(t, (request, response) => {
    requests.push([request.method, request.url, request.headers.cookie]);
    serve(response);
  });
  const port = server.address().port;
  const cases = [
    [res => res.writeHead(503).end("private-body"), "http", 503],
    [res => res.writeHead(302, { Location: "/private" }).end(), "http", 302],
    [res => res.end("{"), "invalid", 200],
    [res => res.end('{"user":"private-body"}'), "invalid", 200],
    [res => res.end("x".repeat(1025)), "oversize", 200],
    [res => res.write('{"user":'), "http-timeout", undefined],
    [res => res.end('{"user":null}'), "ok", 200],
  ];
  for (const [reply, reason, status] of cases) {
    serve = reply;
    const result = await probeWorkbench(port, reason === "http-timeout" ? 500 : 5000);
    assert.equal(result.connected, true);
    assert.equal(result.reason, reason);
    assert.equal(result.status, status);
    assert.equal(result.ok, reason === "ok");
    assert.doesNotMatch(JSON.stringify(result), /private-body|ts_session|cookie/i);
  }
  assert.deepEqual(requests, cases.map(() => ["GET", "/api/auth/me", "ts_session=" + "0".repeat(64)]));
  await new Promise(resolve => server.close(resolve));
  const refused = await probeWorkbench(port, 5000);
  assert.equal(refused.ok, false);
  assert.equal(refused.connected, false);
  assert.equal(refused.reason, "ECONNREFUSED");
});

test("a completed window reports missing coverage separately from outages and listener changes", () => {
  const config = { start: 0, end: 30_000, interval: 3000, port: 12345 };
  const at = second => new Date(second * 1000).toISOString();
  const samples = [
    { at: at(-3), ok: false, reason: "http" },
    { at: at(0), ok: true, ms: 6, pid: 100 },
    { at: at(3), ok: false, reason: "ECONNREFUSED", ms: 900 },
    { at: at(6), ok: false, reason: "http-timeout", ms: 2500 },
    { at: at(9), ok: true, ms: 11, pid: 200 },
    { at: at(21), ok: true, ms: 4, pid: 200 },
    { at: at(24), ok: false, reason: "http" },
    { at: at(30), ok: true, ms: 27, pid: 300 },
  ];
  const report = observationStatus(config, samples, 32_000);
  assert.equal(report.complete, true);
  assert.equal(report.probes, 6);
  assert.equal(report.lastSample, at(24));
  assert.equal(observationStatus(config, samples, 9500).lastSample, at(9));
  assert.equal(report.failures, 3);
  assert.deepEqual(report.errors, { ECONNREFUSED: 1, "http-timeout": 1, http: 1 });
  assert.deepEqual(report.outages, [
    { at: at(3), reason: "ECONNREFUSED", count: 2, lastFailedAt: at(6), recoveredAt: at(9) },
    { at: at(24), reason: "http", count: 1, lastFailedAt: at(24) },
  ]);
  assert.deepEqual(report.gaps, [
    { after: at(9), until: at(21), seconds: 12 },
    { after: at(24), until: at(30), seconds: 6 },
  ]);
  assert.deepEqual(report.listeners, [{ at: at(0), pid: 100 }, { at: at(9), pid: 200 }]);
  assert.equal(report.maxMs, 11);
  assert.equal(report.p95Ms, 11);
  const empty = observationStatus(config, [], 9000);
  assert.equal(empty.complete, false);
  assert.equal(empty.probes, 0);
  assert.equal(empty.p95Ms, null);
  assert.deepEqual(empty.gaps, [{ after: at(0), until: at(9), seconds: 9 }]);
});

test("relaunching a finished observation preserves its private files and original deadline", async t => {
  const directory = mkdtempSync(join(tmpdir(), "trendsight-observe-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const server = await loopback(t, (_, res) => res.end('{"user":"sensitive-response"}'));
  const script = fileURLToPath(new URL("../scripts/observe-workbench.mjs", import.meta.url));
  const run = duration => promisify(execFile)(process.execPath,
    [script, directory, String(server.address().port), String(duration), "3000"], { timeout: 10000 });
  const read = name => readFileSync(join(directory, name), "utf8");
  await run(700);
  const first = JSON.parse(read("status.json"));
  assert.equal(first.complete, true);
  assert.equal(Date.parse(first.endsAt) - Date.parse(first.startedAt), 700);
  assert.equal(first.errors.invalid, 1);
  const samples = read("samples.jsonl");
  assert.equal(JSON.parse(samples).reason, "invalid");
  await run(86400000);
  assert.equal(read("samples.jsonl"), samples);
  assert.equal(JSON.parse(read("status.json")).endsAt, first.endsAt);
  for (const name of ["samples.jsonl", "window.json", "status.json"]) {
    assert.doesNotMatch(read(name), /sensitive-response|ts_session|cookie/i);
    if (process.platform !== "win32") assert.equal(statSync(join(directory, name)).mode & 0o077, 0);
  }
});
