import assert from "node:assert/strict";
import test from "node:test";
import { createSignalOutbox } from "../app/lib/signalOutbox.ts";

// Only the IndexedDB transport is mocked. Use actual Web Crypto and the same
// structured cloning, auto-increment order and per-account key scan as the page.
function storage(t) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, "indexedDB", prior);
    else delete globalThis.indexedDB;
  });
  const rows = new Map();
  let sequence = 0;
  const idb = {
    blocked: false, full: false,
    open() {
      if (idb.blocked) throw new Error("storage unavailable");
      const store = {
        index: () => ({ getAllKeys: account => ({ result: [...rows.values()].filter(row => row.account === account).map(row => row.seq) }) }),
        get: seq => ({ result: structuredClone(rows.get(seq)) }),
        add(row) {
          if (idb.full) throw new Error("quota");
          rows.set(++sequence, { ...structuredClone(row), seq: sequence });
          return { result: sequence };
        },
        put(row) { rows.set(row.seq, structuredClone(row)); return {}; },
        delete(seq) { rows.delete(seq); return {}; },
      };
      const request = { result: { close() {}, transaction() {
        const tx = { objectStore: () => store };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      } } };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  globalThis.indexedDB = idb;
  return { rows, idb };
}

const at = "2026-12-21T01:32:12.000Z";
const sample = (stockKey, period = "1m", observedAt = at) => ({
  stockKey, period, observedAt, availableAt: observedAt, source: "测试",
  bars: [{ date: "2026-12-21", time: "09:32", provisional: false, signal: null }],
});
function client(account, reply) {
  const controller = new AbortController();
  const calls = [];
  const post = async body => {
    if (body.transportKey) return { userId: account, secret: btoa(account[0].repeat(32)) };
    calls.push(structuredClone(body));
    const ack = { ok: true, userId: account, deliveryId: body.deliveryId, receivedAt: at };
    return reply ? reply(body, ack) : ack;
  };
  return { ...createSignalOutbox(account, post, controller.signal), controller, calls };
}

test("permanent refusal survives restart, preserves series order and allows unrelated packets and periods", async t => {
  const { rows } = storage(t);
  const alice = client("alice", (body, ack) => {
    if (body.observations[0].stockKey === "000001" && body.observations[0].period === "1m") {
      throw Object.assign(new Error("rejected"), { status: 400 });
    }
    return ack;
  });
  await alice.enqueue([sample("000001")]);
  await alice.enqueue([sample("600519")]);
  await alice.enqueue([sample("000001", "1d")]);
  await alice.enqueue([sample("000001", "1m", "2026-12-21T01:33:12.000Z")]);
  const status = await alice.drain();
  assert.deepEqual([status.pending, status.rejected, status.temporary, status.oldest, status.stocks], [2, 1, false, at, ["000001"]]);
  assert.deepEqual(alice.calls.map(call => call.observations[0].stockKey), ["000001", "600519", "000001"]);
  assert.equal(alice.calls.at(-1).observations[0].period, "1d");
  assert.equal(rows.size, 2);
  assert.doesNotMatch(JSON.stringify([...rows.values()]), /000001|observations|availableAt/);
  await alice.enqueue([sample("000001", "1m", "2026-12-21T01:34:12.000Z"), sample("600000")]);
  assert.equal((await alice.drain()).pending, 3);
  assert.equal(alice.calls.length, 4);
  assert.equal(alice.calls.at(-1).observations[0].stockKey, "600000");
  const restarted = client("alice");
  assert.equal((await restarted.drain()).rejected, 1);
  assert.equal(restarted.calls.length, 0);
  assert.equal((await restarted.drain(true)).pending, 0);
  assert.equal(restarted.calls[0].deliveryId, alice.calls[0].deliveryId);
  assert.equal(restarted.calls[0].observations[0].retried, true);
  assert.deepEqual(restarted.calls.map(call => call.observations[0].availableAt), [at, "2026-12-21T01:33:12.000Z", "2026-12-21T01:34:12.000Z"]);
  assert.equal(rows.size, 0);
});

test("bad receipts and network failures retain the original IDs and only real acknowledgements delete rows", async t => {
  const { rows } = storage(t);
  const alice = client("alice", (body, ack) => body.observations[0].stockKey === "000001" ? { ...ack, deliveryId: "wrong" } : ack);
  await alice.enqueue([sample("000001")]);
  await alice.enqueue([sample("600519")]);
  const status = await alice.drain();
  assert.equal(status.unconfirmed, 1);
  assert.equal(status.temporary, true);
  assert.equal(alice.calls.length, 2);
  assert.equal(rows.size, 1);
  const offline = client("alice", () => { throw new TypeError("offline"); });
  await offline.enqueue([sample("600000")]);
  assert.equal((await offline.drain()).pending, 2);
  assert.equal(offline.calls.length, 1);
  const online = client("alice");
  assert.equal((await online.drain()).pending, 0);
  assert.equal(online.calls[0].deliveryId, alice.calls[0].deliveryId);
  assert.deepEqual(online.calls[0].observations[0], { ...sample("000001"), retried: true });
  assert.equal(rows.size, 0);
});

test("a disabled store accepts online receipts, while quota failure cannot bypass an earlier encrypted batch", async t => {
  const { rows, idb } = storage(t);
  idb.blocked = true;
  const alice = client("alice");
  await alice.enqueue([sample("600000")]);
  const result = await alice.drain();
  assert.deepEqual([result.pending, result.temporary, result.storageUnavailable], [0, false, true]);
  await alice.drain();
  assert.equal(alice.calls.length, 1);
  idb.blocked = false;
  const limited = client("bob", () => { throw Object.assign(new Error("too large"), { status: 413 }); });
  await limited.enqueue([sample("600000")]);
  idb.full = true;
  await limited.enqueue([sample("600000")]);
  const pending = await limited.drain();
  assert.deepEqual([pending.pending, pending.rejected, pending.storageUnavailable], [2, 1, true]);
  assert.equal(limited.calls.length, 1);
  assert.equal(rows.size, 1);
});

test("account switch and mismatched account receipts cannot consume another user's encrypted batch", async t => {
  const { rows } = storage(t);
  const alice = client("alice", (_, ack) => ({ ...ack, userId: "bob" }));
  await alice.enqueue([sample("000001")]);
  await alice.enqueue([sample("600519")]);
  assert.equal((await alice.drain()).sessionChanged, true);
  assert.equal(alice.calls.length, 1);
  const bob = client("bob");
  await bob.enqueue([sample("600000")]);
  await bob.drain();
  assert.deepEqual(bob.calls.map(call => call.observations[0].stockKey), ["600000"]);
  assert.equal(rows.size, 2);
  const cancelling = client("alice", (_, ack) => { cancelling.controller.abort(); return ack; });
  await assert.rejects(cancelling.drain(), { name: "AbortError" });
  assert.equal(rows.size, 2);
  const returned = client("alice");
  await returned.drain();
  assert.equal(returned.calls.length, 2);
  assert.equal(rows.size, 0);
});

test("unrelated observations stay deliverable when enqueued with another update for a still pending series", async t => {
  storage(t);
  const alice = client("alice", (body, ack) => {
    if (body.observations.some(entry => entry.stockKey === "000001")) throw Object.assign(new Error("rejected"), { status: 400 });
    return ack;
  });
  await alice.enqueue([sample("000001")]);
  await alice.enqueue([sample("600000"), sample("000001"), sample("600519")]);
  const status = await alice.drain();
  assert.deepEqual([status.pending, status.rejected, status.stocks], [2, 1, ["000001"]]);
  assert.deepEqual(alice.calls.map(call => call.observations[0].stockKey), ["000001", "600000", "600519"]);
});

test("key acquisition failure reports unsaved observations, then recovers without changing the local timestamp", async t => {
  const { rows } = storage(t);
  let offline = true;
  const seen = [];
  const outbox = createSignalOutbox("alice", async request => {
    if (offline) throw new TypeError("offline");
    if (request.transportKey) return { userId: "alice", secret: btoa("s".repeat(32)) };
    seen.push(request);
    return { ok: true, userId: "alice", deliveryId: request.deliveryId, receivedAt: at };
  }, new AbortController().signal);
  await assert.rejects(outbox.enqueue([sample("000001")]), /offline/);
  const failed = await outbox.drain();
  assert.deepEqual([failed.storageUnavailable, failed.pending, failed.temporary], [true, 1, true]);
  assert.equal(rows.size, 0);
  offline = false;
  assert.equal((await outbox.drain()).pending, 0);
  assert.equal(seen[0].observations[0].availableAt, at);
});

test("unreadable ciphertext stays in storage and is never interpreted as a receipt", async t => {
  const { rows } = storage(t);
  const alice = client("alice");
  await alice.enqueue([sample("000001")]);
  await alice.enqueue([sample("600519")]);
  rows.get(1).data = new ArrayBuffer(1);
  const status = await alice.drain();
  assert.equal(status.unreadable, 1);
  assert.equal(rows.size, 1);
  assert.deepEqual(alice.calls.map(call => call.observations[0].stockKey), ["600519"]);
});

test("collapsed signal summary distinguishes a failed delivery from an acknowledged online fallback", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const { default: ts } = await import("typescript");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const modules = {
    react: await import("react"),
    "react/jsx-runtime": await import("react/jsx-runtime"),
    "../../components/AppSelect": { AppSelect: "app-select", SelectOption: "select-option" },
    "../../lib/holdingSignalTimeline": await import("../app/lib/holdingSignalTimeline.ts"),
    "../../lib/quoteEvidence": await import("../app/lib/quoteEvidence.ts"),
    "../../lib/security": await import("../app/lib/security.ts"),
    "../../lib/monitorContract": await import("../app/lib/monitorContract.ts"),
    "./useHoldingSignalTimeline": await import("../app/features/portfolio/useHoldingSignalTimeline.ts"),
  };
  const source = readFileSync(new URL("../app/features/portfolio/HoldingSignals.tsx", import.meta.url), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  runInNewContext(output.outputText, { exports, require: name => modules[name] ?? { default: {} } });
  const render = sync => renderToStaticMarkup(createElement(exports.default, { userId: "alice", active: true, stocks: [], quotes: {}, sync }));
  const markup = render({ syncError: true, delivery: { pending: 2, rejected: 1, stocks: ["000001"], oldest: at } });
  const summary = markup.match(/<summary>(.*?)<\/summary>/s)?.[1];
  assert.match(summary, /采集同步失败，2 批待确认/);
  assert.match(markup, /最早入队 2026-12-21 09:32:12 北京时间，涉及 000001/);
  assert.match(markup, /重试同步/);
  assert.match(markup, /trendsight.brief.v2.*trendsight-monitor-quality-v1/);
  const fallback = render({ syncError: false, delivery: { pending: 0, storageUnavailable: true } });
  assert.match(fallback, /本地暂存不可用/);
  assert.doesNotMatch(fallback, /采集同步失败|重试同步/);
});
