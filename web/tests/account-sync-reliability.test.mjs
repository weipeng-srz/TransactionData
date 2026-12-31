import assert from "node:assert/strict";
import test from "node:test";
import { compareAccountData, differingFields } from "../app/lib/accountComparison.ts";
import { createAccountStorageClient } from "../app/lib/accountStorage.ts";

const key = "trendsight.review-draft.v1";
const other = "ticklens.watchlist.v1";
const userId = "demo";
const rows = (...entries) => Response.json({ userId, entries });
const acknowledged = (input) => Response.json({ userId, entry: { ...input, revision: input.revision + 1 } });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("matching appearance values show no differences without acknowledging or retrying a 409", async () => {
  const appearance = "ticklens.appearance.v1";
  const initial = { key: appearance, value: "dark", revision: 1, mutationId: "base" };
  let latest = { ...initial, value: "light", revision: 2, mutationId: "other-window" };
  let writes = 0;
  const client = createAccountStorageClient(async (path, init) => {
    if (init?.method !== "PUT") return rows(path.includes("key=") ? latest : initial);
    writes++;
    return Response.json({ code: "ACCOUNT_DATA_CONFLICT", error: "版本冲突" }, { status: 409 });
  });
  await client.hydrate(userId);
  client.storage.setItem(appearance, "light");
  await assert.rejects(client.flushKey(appearance), /版本冲突/);
  const same = await client.compareKey(appearance);
  assert.deepEqual(compareAccountData(same), { changes: [], overlaps: 0, combined: null });
  assert.deepEqual(differingFields("light", "light"), []);
  assert.equal(client.getStatus().pending, 1);
  assert.equal(client.listKeys()[0].conflict, true);
  assert.deepEqual(client.getConfirmedEntry(appearance), initial);

  latest = { ...initial, revision: 3, mutationId: "newer" };
  assert.deepEqual(compareAccountData(await client.compareKey(appearance)).changes, [
    { label: "外观", local: "light", server: "dark" },
  ]);
  assert.equal(client.storage.getItem(appearance), "light");
  assert.equal(writes, 1);
});

test("preview ignores object key order but preserves list order, deletion and changed fields", () => {
  const diff = (local, server) => compareAccountData({ key: other, local: { value: local }, server: { value: server } }).changes;
  const stock = '[{"code":"AAPL","market":"US"}]';
  assert.deepEqual(diff(stock, '[{"market":"US","code":"AAPL"}]'), []);
  assert.deepEqual(diff(null, null), []);
  assert.equal(diff(null, "[]").length, 1);
  assert.equal(diff('["AAPL","MSFT"]', '["MSFT","AAPL"]').length, 1);
  assert.deepEqual(differingFields({ code: "AAPL", name: "旧名" }, { name: "新名", code: "AAPL" }),
    [{ name: "名称", local: "旧名", server: "新名" }]);
});

test("a rejected value cannot trap a corrected draft behind an unsaveable mutation", async () => {
  for (const [status, code] of [[400, "INVALID_JOURNAL_DATA"], [413, "PAYLOAD_TOO_LARGE"]]) {
    const writes = [];
    const client = createAccountStorageClient(async (_path, init) => {
      if (init?.method !== "PUT") return rows();
      const input = JSON.parse(init.body);
      writes.push(input);
      if (input.value === "old") return Response.json({ code, error: "已拒绝" }, { status });
      return acknowledged(input);
    });
    await client.hydrate(userId);
    client.storage.setItem(key, "old");
    await assert.rejects(client.flush(), /已拒绝/);
    assert.equal(JSON.parse(client.exportPending()).entries[0].value, "old");
    client.storage.setItem(key, "corrected");
    await client.flush();
    assert.deepEqual(writes.map((item) => [item.value, item.revision]), [["old", 0], ["corrected", 0]]);
    assert.notEqual(writes[0].mutationId, writes[1].mutationId);
    assert.equal(client.getConfirmedEntry(key).value, "corrected");
  }
});

test("if rejection arrives after another edit, the pending replacement is sent without replaying invalid data", async () => {
  let rejectOld;
  const client = createAccountStorageClient(async (_path, init) => {
    if (init?.method !== "PUT") return rows();
    const input = JSON.parse(init.body);
    if (input.value !== "old") return acknowledged(input);
    return new Promise((resolve) => {
      rejectOld = () => resolve(Response.json({ code: "PAYLOAD_TOO_LARGE", error: "已拒绝" }, { status: 413 }));
    });
  });
  await client.hydrate(userId);
  client.storage.setItem(key, "old");
  const saving = client.flush();
  await settle();
  client.storage.setItem(key, "corrected");
  rejectOld();
  await saving;
  assert.equal(client.getConfirmedEntry(key).value, "corrected");
  assert.equal(client.getStatus().pending, 0);
});

test("an unresponsive PUT body times out, other keys continue and a retry reuses the exact lost mutation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes = [];
  let release, signal;
  const client = createAccountStorageClient(async (_path, init) => {
    if (init?.method !== "PUT") return rows();
    const input = JSON.parse(init.body);
    writes.push(input);
    if (writes.length > 1) return acknowledged(input);
    signal = init.signal;
    return { status: 200, ok: true, json: () => new Promise((resolve) => { release = resolve; }) };
  });
  await client.hydrate(userId);
  client.storage.setItem(key, "sent");
  client.storage.setItem(other, "unrelated");
  const saving = client.flush();
  const check = assert.rejects(saving, /超时/);
  await settle();
  client.storage.setItem(key, "edited");
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(signal?.aborted, true);
  await check;
  assert.equal(client.getConfirmedEntry(other).value, "unrelated");
  assert.equal(client.getConfirmedEntry(key), null);
  assert.equal(JSON.parse(client.exportPending()).entries[0].value, "edited");
  await client.flush();
  assert.deepEqual(writes[2], writes[0]);
  assert.deepEqual(writes.map(({ value, revision }) => [value, revision]),
    [["sent", 0], ["unrelated", 0], ["sent", 0], ["edited", 1]]);
  release(await acknowledged(writes[0]).json());
  await settle();
  assert.equal(client.getConfirmedEntry(key).value, "edited");
  assert.equal(client.getConfirmedEntry(key).revision, 2);
});

test("initial sync and one-key refresh settle even if the transport ignores cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = { key, value: "saved", revision: 4, mutationId: "initial" };
  let blocked = true;
  const client = createAccountStorageClient(() => blocked ? new Promise(() => {}) : Promise.resolve(rows(original)));
  const loading = assert.rejects(client.hydrate(userId), /超时/);
  await settle();
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(client.getStatus().phase, "error");
  await loading;
  blocked = false;
  await client.hydrate(userId);
  blocked = true;
  const reading = assert.rejects(client.refreshKey(key), /超时/);
  await settle();
  t.mock.timers.tick(10_000);
  await reading;
  assert.deepEqual(client.getConfirmedEntry(key), original);
});

test("a missing, regressed or conflicting read cannot be recorded as a fresh confirmation", async () => {
  const original = { key, value: "saved", revision: 4, mutationId: "initial" };
  let loaded = [original];
  const client = createAccountStorageClient(async () => rows(...loaded));
  await client.hydrate(userId);
  for (const candidate of [[], [{ ...original, revision: 3 }], [{ ...original, mutationId: "other" }],
    [{ ...original, value: "corrupted", updatedAt: "2026-12-10T12:00:00Z" }]]) {
    loaded = candidate;
    await assert.rejects(client.refreshKey(key), /核验/);
    assert.deepEqual(client.getConfirmedEntry(key), original);
  }
  loaded = [{ ...original, revision: 5, mutationId: "deleted", value: null }];
  assert.equal(await client.refreshKey(key), true);
  assert.deepEqual(client.getConfirmedEntry(key), loaded[0]);
});

test("a save acknowledgement skipping revisions does not mark a pending edit as saved", async () => {
  const client = createAccountStorageClient(async (_path, init) => init?.method === "PUT"
    ? Response.json({ userId, entry: { ...JSON.parse(init.body), revision: 3 } }) : rows());
  await client.hydrate(userId);
  client.storage.setItem(key, "edit");
  await assert.rejects(client.flush(), /保存结果无效/);
  assert.equal(client.getConfirmedEntry(key), null);
  assert.equal(client.isPending(key), true);
});

test("duplicate rows invalidate hydration rather than choosing a winner by array order", async () => {
  const original = { key, value: "one", revision: 5, mutationId: "one" };
  const client = createAccountStorageClient(async () => rows(original, { ...original, value: "other" }));
  await assert.rejects(client.hydrate(userId), /数据格式异常/);
  assert.equal(client.getStatus().phase, "error");
  assert.equal(client.getConfirmedEntry(key), null);
});

test("an ambiguous error never discards the original mutation when a newer edit exists", async () => {
  for (const status of [400, 413, 503]) {
    const writes = [];
    const client = createAccountStorageClient(async (_path, init) => {
      if (init?.method !== "PUT") return rows();
      const input = JSON.parse(init.body);
      writes.push(input);
      return writes.length === 1 ? new Response("no server confirmation", { status }) : acknowledged(input);
    });
    await client.hydrate(userId);
    client.storage.setItem(key, "first");
    await assert.rejects(client.flush(), /请求失败/);
    client.storage.setItem(key, "second");
    await client.flush();
    assert.deepEqual(writes[0], writes[1]);
    assert.equal(writes[2].revision, 1);
    assert.equal(client.getConfirmedEntry(key).value, "second");
  }
});

test("a single-key check cannot cross logout, a user change or rehydration of the same user", async () => {
  const old = { key, value: "previous session", revision: 27, mutationId: "old" };
  // Vary the cutover rather than depending on the microtask count of Response.json.
  // In particular, switch between readKey returning and refreshKey resuming.
  for (const next of [null, "bob", userId]) {
    for (let delay = 0; delay <= 32; delay++) {
      let deliver;
      const client = createAccountStorageClient(async (path) => {
        const params = new URL(path, "https://example.test").searchParams;
        if (params.has("key")) return new Promise((resolve) => { deliver = () => resolve(rows(old)); });
        return Response.json({ userId: params.get("userId"), entries: [] });
      });
      await client.hydrate(userId);
      const checking = client.refreshKey(key);
      deliver();
      for (let i = 0; i < delay; i++) await Promise.resolve();
      const notices = [];
      client.subscribeChanges((name) => notices.push(name));
      const switching = next ? client.hydrate(next) : client.clear();
      await Promise.all([checking, switching]);
      assert.equal(client.getStatus().userId, next);
      assert.equal(client.getConfirmedEntry(key), null, `account ${next}, delay ${delay}`);
      assert.equal(client.storage.getItem(key), null);
      assert.deepEqual(notices, []);
    }
  }
});

test("a correction made while another key saves supersedes an earlier validation error in the same flush", async () => {
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  const writes = [];
  const client = createAccountStorageClient(async (_path, init) => {
    if (init?.method !== "PUT") return rows();
    const input = JSON.parse(init.body);
    writes.push(input.value);
    if (input.value === "oversized") return Response.json({ code: "PAYLOAD_TOO_LARGE", error: "数据超限" }, { status: 413 });
    if (input.key === other) { started.resolve(); await waiting.promise; }
    return acknowledged(input);
  });
  await client.hydrate(userId);
  client.storage.setItem(key, "oversized");
  client.storage.setItem(other, "unrelated");
  const saving = client.flush();
  await started.promise;
  client.storage.setItem(key, "repaired");
  const confirmed = client.flushKey(key);
  waiting.resolve();
  await Promise.all([saving, confirmed]);
  assert.deepEqual(writes, ["oversized", "unrelated", "repaired"]);
  assert.equal(client.getStatus().phase, "ready");
  assert.equal(client.getKeyError(key), null);
  assert.equal(client.getConfirmedEntry(key).value, "repaired");
});

test("malformed timestamps cannot enter the account history via an initial read, verification or save", async () => {
  const original = { key, value: "confirmed", revision: 3, mutationId: "initial" };
  const invalid = { ...original, revision: 4, updatedAt: 1797688800000 };
  let source = invalid;
  const client = createAccountStorageClient(async (_path, init) => init?.method === "PUT"
    ? Response.json({ userId, entry: { ...JSON.parse(init.body), revision: 4, updatedAt: "bad time" } })
    : rows(source));
  await assert.rejects(client.hydrate(userId), /数据格式异常/);
  source = original;
  await client.hydrate(userId);
  source = invalid;
  await assert.rejects(client.refreshKey(key), /格式异常/);
  client.storage.setItem(key, "editing");
  await assert.rejects(client.flush(), /保存结果无效/);
  assert.deepEqual(client.getConfirmedEntry(key), original);
  assert.equal(client.storage.getItem(key), "editing");
  assert.equal(client.isPending(key), true);
});

test("a 409 without a conflict response can be retried and recovered listeners see the confirmed revision", async () => {
  const writes = [];
  const client = createAccountStorageClient(async (_path, init) => {
    if (init?.method !== "PUT") return rows();
    const input = JSON.parse(init.body);
    writes.push(input);
    return writes.length === 1 ? new Response("proxy unavailable", { status: 409 }) : acknowledged(input);
  });
  await client.hydrate(userId);
  client.storage.setItem(key, "pending");
  await assert.rejects(client.flushKey(key));
  assert.equal(client.listKeys()[0].conflict, false);
  const notices = [];
  client.subscribeChanges((changed) => notices.push([changed, client.getConfirmedEntry(changed)?.revision]));
  await client.flushKey(key);
  assert.deepEqual(writes[1], writes[0]);
  assert.deepEqual(notices, [[key, 1]]);
});

test("a missing or empty mutation id cannot confirm a newer deletion", async () => {
  const original = { key, value: "confirmed", revision: 3, mutationId: "initial" };
  for (const mutationId of [undefined, "", " ", 7]) {
    const client = createAccountStorageClient(async (path) => path.includes("key=")
      ? rows({ key, value: null, revision: 4, mutationId }) : rows(original));
    await client.hydrate(userId);
    await assert.rejects(client.refreshKey(key), /格式异常/);
    assert.deepEqual(client.getConfirmedEntry(key), original);
  }
});

test("two tabs selecting the same workbench mode accept the newer verified row without overwriting it", async () => {
  const mode = "ticklens.view-mode.v1";
  const latest = { key: mode, value: "pro", revision: 3, mutationId: "other-tab" };
  const writes = [];
  const client = createAccountStorageClient(async (path, init) => {
    if (init.method !== "PUT") return path.includes("key=") ? rows(latest) : rows();
    const input = JSON.parse(init.body);
    writes.push(input);
    if (writes.length > 1) return acknowledged(input);
    return Response.json({ code: "ACCOUNT_DATA_CONFLICT", error: "版本冲突" }, { status: 409 });
  });
  await client.hydrate(userId);
  client.storage.setItem(mode, "pro");
  await client.flushKey(mode);
  assert.equal(writes.length, 1);
  assert.deepEqual(client.getConfirmedEntry(mode), latest);
  assert.equal(client.isPending(mode), false);
  client.storage.setItem(mode, "basic");
  await client.flushKey(mode);
  assert.equal(writes[1].revision, 3);
});

test("a differing server preference or newer local edit stays pending on conflict", async () => {
  const mode = "ticklens.view-mode.v1";
  for (const edited of [true, false]) {
    let writes = 0;
    const client = createAccountStorageClient(async (path, init) => {
      if (init.method === "PUT") {
        writes++;
        return Response.json({ code: "ACCOUNT_DATA_CONFLICT", error: "版本冲突" }, { status: 409 });
      }
      if (!path.includes("key=")) return rows();
      if (edited) client.storage.setItem(mode, "basic");
      return rows({ key: mode, value: edited ? "pro" : "basic", revision: 2, mutationId: "other" });
    });
    await client.hydrate(userId);
    client.storage.setItem(mode, "pro");
    await assert.rejects(client.flushKey(mode), /版本冲突/);
    assert.equal(client.storage.getItem(mode), edited ? "basic" : "pro");
    assert.equal(client.isPending(mode), true);
    assert.equal(client.listKeys()[0].conflict, true);
    assert.equal(writes, 1);
  }
});
