import { schedulerFingerprint } from "./monitor-build.mjs";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { recordMetric } from "./workbench-health.mjs";

export function monitorHealth(directory, catchUp = false) {
  const scheduler = schedulerFingerprint();
  const file = join(directory, "scheduler.json");
  const log = join(directory, "requests.jsonl");
  let since, lastSuccess, lastRecovery, lastWrite = 0, failures = 0, recovering = false;
  const previous = readMonitorHealth(directory);
  if (["degraded", "recovering", "stale"].includes(previous.state)) since = previous.since || previous.at;
  if (catchUp) since ??= new Date().toISOString();
  lastRecovery = previous.lastRecovery;
  let requests = 0, failed = 0, maxMs = 0, totalMs = 0;
  const empty = () => ({ stored: 0, superseded: 0, dailyMissing: 0, quoteMissing: 0, valuationBlocked: 0 });
  let captures = empty();
  function publish(state, fields = {}) {
    const row = { scheduler, state, at: new Date().toISOString(), since, lastSuccess, lastRecovery, failures,
      requests, failed, maxMs, totalMs, captures, rssBytes: process.memoryUsage().rss, ...fields };
    recordMetric(log, row);
    try {
      const tmp = file + "." + process.pid;
      writeFileSync(tmp, JSON.stringify(row), { mode: 0o600 });
      renameSync(tmp, file);
    } catch { /* Do not stop polling on a telemetry error. */ }
    requests = failed = maxMs = totalMs = 0;
    captures = empty();
    lastWrite = Date.now();
  }
  return {
    get retry() { return !!since && !recovering; },
    capture(result) {
      if (result?.stored === false) captures.superseded++;
      if (result?.stored !== true) return;
      captures.stored++;
      for (const key of ["dailyMissing", "quoteMissing", "valuationBlocked"]) {
        if (result[key] === true) captures[key]++;
      }
    },
    request(task, start, status, error) {
      const ms = Date.now() - start;
      requests++;
      totalMs += ms;
      maxMs = Math.max(maxMs, ms);
      if (error) failed++;
      if (error || ms >= 5000) recordMetric(log, { task, status, ms, error: error?.cause?.code ?? error?.name });
    },
    degraded(error) {
      since ??= new Date().toISOString();
      recovering = false;
      failures++;
      publish("degraded", { reason: error.cause?.code ?? error.name });
    },
    recovering(count) {
      recovering = true;
      publish("recovering", { planned: count });
    },
    ready(remaining = 0) {
      lastSuccess = new Date().toISOString();
      if (since && !recovering) return;
      if (remaining) {
        if (Date.now() - lastWrite >= 15_000 || failed) publish("recovering", { remaining });
        return;
      }
      if (recovering) lastRecovery = { since, through: lastSuccess };
      failures = 0;
      since = undefined;
      if (recovering || Date.now() - lastWrite >= 30_000 || failed) publish("running");
      recovering = false;
    },
  };
}

export function readMonitorHealth(directory) {
  try {
    const row = JSON.parse(readFileSync(join(directory, "scheduler.json"), "utf8"));
    const age = Date.now() - Date.parse(row.at);
    return age >= 0 && age <= 90_000 ? row : { ...row, state: "stale" };
  } catch { return { state: "unknown" }; }
}
