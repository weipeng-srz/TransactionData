import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { GLOBAL_INDEXES, parseGlobalIndexResponse, summarizeIndexBreadth } from "../app/lib/globalIndexes.ts";
import { formatPublication } from "../app/lib/stockNewsFallback.ts";

// Fixed inputs, no network or storage. Compare runs on the same machine and
// Node version. Keep timing out of correctness tests and CI pass criteria.
const at = new Date("2026-12-28T02:00:00Z");
const input = GLOBAL_INDEXES.map(({ symbol }) => 'var hq_str_' + symbol + '="sample,101,1,1";').join("\n");

function measure(name, run, expected) {
  const timings = [];
  for (let trial = 0; trial < 7; trial++) {
    const start = performance.now();
    const result = run();
    timings.push(performance.now() - start);
    assert.equal(result, expected);
  }
  timings.sort((a, b) => a - b);
  console.log(name, { medianMs: +timings[3].toFixed(2), trials: timings.length });
}

console.log(process.version, process.platform, process.arch);
measure("Index parsing and breadth, 20 batches of " + GLOBAL_INDEXES.length, () => {
  let count = 0;
  for (let i = 0; i < 20; i++) {
    const quotes = parseGlobalIndexResponse(input, at);
    count += summarizeIndexBreadth(quotes, [], at).snapshot.available;
  }
  return count;
}, 20 * GLOBAL_INDEXES.length);

measure("Shanghai publication time, 1000 timestamps", () => {
  let length = 0;
  for (let i = 0; i < 20; i++) {
    for (let k = 0; k < 50; k++) length += formatPublication(+at + k, "Asia/Shanghai").length;
  }
  return length;
}, 20 * (19 + 49 * 23));
