import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { readSignalPages } from "../app/features/portfolio/useHoldingSignalTimeline.ts";
import { auditSignalObservation, describeSignalCoverage } from "../app/lib/holdingSignalCoverage.ts";
import { parseSignalObservations } from "../app/lib/holdingSignalStore.ts";
import { buildSignalObservation } from "../app/lib/holdingSignalTimeline.ts";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { createSignalOutbox } from "../app/lib/signalOutbox.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";

const date = "2026-12-24";
const observedAt = date + "T07:05:01.000Z";
const label = minute => [Math.floor(minute / 60), minute % 60].map(part => String(part).padStart(2, "0")).join(":");
const regular = Array.from({ length: 237 }, (_, i) => label(i < 120 ? 571 + i : 661 + i));

function coverage(observation, events = [], earlier = {}) {
  const audit = auditSignalObservation(observation);
  const { spans } = describeSignalCoverage({
    stock_key: observation.stockKey, period: "1m", trade_date: audit.date, observed_at: observation.observedAt,
    evaluated: JSON.stringify({ ...earlier, ...audit.evaluated }), verified_through: audit.verifiedThrough, events: JSON.stringify(events),
  }, new Date(observation.observedAt));
  return { ...audit, spans };
}

test("a verified 14:57 to 15:00 auction jump retains the closing event without inventing intervening minutes", () => {
  const minuteCandles = [...regular, "15:00"].map((time, i) => {
    const close = 10 + i * 0.001;
    return { time, open: close - 0.001, close, high: close + 0.002, low: close - 0.002, volume: 1000, amount: close * 1000 };
  });
  const series = inspectMinuteSignals({
    code: "600000", date, time: "15:00:00", source: "fixture", minuteSource: "新浪分钟 K", minuteStatus: "ready",
    fetchedAt: observedAt, price: minuteCandles.at(-1).close, minuteCandles,
  }, "CN");
  const [observation] = parseSignalObservations([buildSignalObservation("600000", "1m", series)], observedAt);
  assert.equal(observation.bars.at(-1).signal.state, "confirmed");
  const { spans, verifiedThrough, evaluated } = coverage(observation, observation.bars.filter(bar => bar.signal).map(bar => bar.time));
  assert.equal(verifiedThrough, "15:00");
  assert.equal(Object.keys(evaluated).length, 238);
  assert.equal(spans.at(-2).through, "14:57");
  assert.deepEqual(spans.at(-1), { from: "15:00", through: "15:00", state: "evaluated" });
  assert.ok(spans.every(span => span.state !== "missing"));
});

test("auction coverage preserves real rows and provisional evidence and still requires 14:57 and 15:00", () => {
  const snapshot = (times, provisional) => ({
    stockKey: "600000", period: "1m", audit: true, observedAt,
    bars: times.map(time => ({ date, time, provisional: time === provisional, signal: null })),
  });
  const sparse = coverage(snapshot([...regular, "14:59", "15:00"]));
  assert.equal(sparse.verifiedThrough, "15:00");
  assert.equal(sparse.spans.at(-2).through, "14:57");
  assert.deepEqual(sparse.spans.at(-1), { from: "14:59", through: "15:00", state: "no-signal" });
  const full = coverage(snapshot([...regular, "14:58", "14:59", "15:00"]), ["14:58"]);
  assert.deepEqual(full.spans.at(-2), { from: "14:58", through: "14:58", state: "evaluated" });
  const merged = coverage(snapshot([...regular, "15:00"]), [], { "14:58": false });
  assert.deepEqual(merged.spans.at(-2), { from: "14:58", through: "14:58", state: "unknown" });
  const forming = coverage(snapshot([...regular, "15:00"], "15:00"));
  assert.equal(forming.verifiedThrough, "14:57");
  assert.equal(forming.spans.at(-1).state, "unknown");
  const gap = coverage(snapshot([...regular.slice(0, -1), "15:00"]));
  assert.equal(gap.verifiedThrough, "14:56");
  assert.deepEqual(gap.spans.at(-2), { from: "14:57", through: "14:57", state: "missing" });
  assert.equal(gap.spans.at(-1).state, "unknown");
  assert.deepEqual(coverage(snapshot(regular)).spans.at(-1), { from: "15:00", through: "15:00", state: "missing" });
});

test("US intraday 14:58 and 14:59 remain mandatory minutes", () => {
  const result = coverage({
    stockKey: "US:AAPL", period: "1m", audit: true, observedAt: "2026-12-23T21:01:00.000Z",
    bars: Array.from({ length: 390 }, (_, i) => ({ date: "2026-12-23", time: label(571 + i), provisional: false }))
      .filter(bar => !["14:58", "14:59"].includes(bar.time)),
  });
  assert.equal(result.verifiedThrough, "14:57");
  assert.deepEqual(result.spans.at(-2), { from: "14:58", through: "14:59", state: "missing" });
});

const settle = () => new Promise(resolve => setImmediate(resolve));

test("stalled overview and write bodies release the queue while preserving the original delivery time on retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse(observedAt) });
  const source = readFileSync(new URL("../app/features/portfolio/useHoldingSignalTimeline.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const window = Object.assign(new EventTarget(), { setInterval, clearInterval });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const states = [], calls = [], exports = {};
  const hooks = {
    useState(initial) {
      const index = states.push(initial) - 1;
      return [initial, value => { states[index] = value; }];
    },
    useRef: current => ({ current }),
    useEffect(effect) { const cleanup = effect(); if (cleanup) t.after(cleanup); },
  };
  const stalled = Promise.withResolvers();
  vm.runInNewContext(code, {
    exports, require: name => name === "react" ? hooks : { createRequestDeadline, createSignalOutbox },
    AbortController, TextEncoder, window, document, setTimeout, clearTimeout, Date,
    async fetch(url, options) {
      calls.push(options);
      const input = options.body && JSON.parse(options.body);
      return { ok: true, status: 200, json: calls.length <= 2 ? () => stalled.promise : async () => input
        ? { ok: true, userId: input.userId, deliveryId: input.deliveryId, receivedAt: new Date().toISOString() }
        : { version: 8 } };
    },
  });
  const sync = exports.useHoldingSignalTimeline("alice", [{
    stockKey: "600000", period: "1m", source: "fixture", observedAt, bars: [{ date, time: "15:00", provisional: false, signal: null }],
  }]);
  await settle();
  for (let index = 0; index < 2; index++) {
    t.mock.timers.tick(15_000);
    await settle();
    assert.equal(calls[index].signal.aborted, true);
    assert.equal(states[1].failed, true);
    if (!index) {
      window.dispatchEvent(new Event("online"));
      await settle();
    }
  }
  await sync.act("retry");
  assert.deepEqual(calls.map(options => options.method || "GET"), ["GET", "POST", "GET", "POST", "GET"]);
  const writes = calls.filter(options => options.method === "POST").map(options => JSON.parse(options.body));
  assert.equal(writes[0].deliveryId, writes[1].deliveryId);
  const [initial, retry] = writes.map(input => input.observations[0]);
  assert.equal(initial.availableAt, observedAt);
  assert.deepEqual(retry, { ...initial, retried: true });
  stalled.resolve({ version: 1 });
  await settle();
  assert.equal(states[0].data.version, 8);
  assert.equal(states[1].failed, false);
});

test("page cancellation or an ignored fetch deadline settles without publishing a late response", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(options.signal);
    return new Promise(() => {});
  });
  for (const cancel of [false, true]) {
    const parent = new AbortController();
    const pending = readSignalPages("alice", {}, parent.signal, 1);
    const check = assert.rejects(pending, { name: cancel ? "AbortError" : "TimeoutError" });
    await settle();
    if (cancel) parent.abort();
    else t.mock.timers.tick(15_000);
    assert.equal(calls.at(-1).aborted, true);
    await check;
    assert.equal(parent.signal.aborted, cancel);
  }
});
