import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { dailyResponse } from "../app/lib/dailyTransport.ts";
import { archivedUSGapEvidence } from "../app/lib/usGapArchive.ts";
import { supplementUSHistory } from "../app/lib/usDailySupplement.ts";
import { fetchUSHistory } from "../app/lib/usStockMarket.ts";

test("a stalled connection is aborted before a single retry and only the new response can contribute", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = [];
  let late;
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    requests.push(signal);
    if (requests.length === 1) return new Promise(resolve => { late = resolve; });
    assert.equal(requests[0].aborted, true);
    return Response.json([{ d: "2026-12-14", o: "12", c: "10", h: "13", l: "9", v: 50 }]);
  });
  const pending = fetchUSHistory("ABC", 20);
  await flush();
  t.mock.timers.tick(5_999);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(requests.length, 2);
  late(new Response("unusable"));
  assert.equal((await pending).rows[0].close, 10);
});

test("status, invalid payload, immediate failures and caller cancellation never start a second connection", async t => {
  const control = new AbortController();
  const load = () => dailyResponse("https://data.invalid", { signal: control.signal });
  let answer = () => new Response("not a price", { status: 429 });
  const requests = t.mock.method(globalThis, "fetch", async () => answer());
  assert.equal((await load()).status, 429);
  answer = () => new Response("wrong symbol");
  assert.equal(await (await load()).text(), "wrong symbol");
  answer = () => { throw new TypeError("network"); };
  await assert.rejects(load(), /network/);
  answer = () => new Promise(() => {});
  const pending = load();
  await flush();
  control.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(requests.mock.callCount(), 4);
});

test("a supplemental header timeout leaves room for dated gap evidence and never masks a caller abort", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const listing = Object.assign(Array(36).fill(""), { 0: "200", 2: "SOXL.AM", 35: "USD" });
  const stamp = new Date("2026-12-29T05:21:50Z");
  const rows = [...archivedUSGapEvidence("107.SOXL", stamp).raw.values()];
  const controls = [];
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    if (new URL(url).hostname === "qt.gtimg.cn") return new Response('v_usSOXL="' + listing.join("~") + '";');
    assert.equal(new URL(url).hostname, "push2his.eastmoney.com");
    controls.push(signal);
    return new Promise(() => {});
  });
  const run = signal => supplementUSHistory("SOXL", 20, rows, [], new Set(), signal, [], stamp);
  const first = run();
  await flush();
  t.mock.timers.tick(1500);
  const result = await first;
  assert.equal(controls.length, 1);
  assert.ok(controls[0].aborted);
  assert.equal(result.evidence.archivedAt, stamp.toISOString());
  assert.deepEqual(result.rows, rows);
  assert.equal(result.closing, undefined);
  const c = new AbortController();
  const cancelled = run(c.signal);
  await flush();
  c.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
});

test("unconsumed 503 responses are closed before consulting the historical proof", async t => {
  const stamp = new Date("2026-12-29T05:21:50Z");
  const rows = [...archivedUSGapEvidence("107.SOXL", stamp).raw.values()];
  const listing = Object.assign(Array(36).fill(""), { 0: "200", 2: "SOXL.AM", 35: "USD" });
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async url => new URL(url).hostname === "qt.gtimg.cn"
    ? new Response('v_usSOXL="' + listing.join("~") + '";')
    : new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 }));
  const result = await supplementUSHistory("SOXL", 20, rows, [], new Set(), undefined, [], stamp);
  assert.ok(cancelled);
  assert.equal(result.evidence.archivedAt, stamp.toISOString());
});
