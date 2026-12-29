import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { createAccountDataHandlers } from "../app/api/account-data/route.ts";
import { createAccountStorageClient } from "../app/lib/accountStorage.ts";
import { mergeRecentStocks, recentStocksStorageKey } from "../app/lib/recentStocks.ts";
import { accountDataMaxBytes } from "../app/lib/accountData.ts";
import { JOURNAL_STORAGE_KEY, createReviewEntry, emptyJournal } from "../app/lib/tradingJournal.ts";

const watchlist = "ticklens.watchlist.v1";
const holdings = "ticklens.holdings.v1";
const position = { code: "000001", shares: 10, cost: 12, updatedAt: "2026-12-18T02:00:00Z" };
const book = (shares) => JSON.stringify([{ ...position, shares }]);
function service() {
  const sqlite = new DatabaseSync(":memory:");
  const directory = new URL("../drizzle/", import.meta.url);
  for (const name of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, directory), "utf8"));
  const db = drizzle(async (sql, params, method) => {
    const statement = sqlite.prepare(sql);
    if (method === "run") { statement.run(...params); return { rows: [] }; }
    return { rows: statement.all(...params).map((row) => Object.values(row)) };
  });
  let identity = "alice";
  const handlers = createAccountDataHandlers({ getDatabase: async () => db, identifyUser: async () => identity });
  const fetcher = async (path, init = {}) => {
    const request = new Request(`https://example.test${path}`, { ...init, headers: { Origin: "https://example.test", ...init.headers } });
    return handlers[init.method ?? "GET"](request);
  };
  return { sqlite, handlers, fetcher, setIdentity(value) { identity = value; } };
}
function write(overrides = {}) { return { userId: "alice", key: watchlist, value: '["600519"]', revision: 0, mutationId: crypto.randomUUID(), ...overrides }; }
const put = (fetcher, body) => fetcher("/api/account-data", { method: "PUT", body: JSON.stringify(body) });

test("stores each key by authenticated owner, detects concurrent changes and preserves deletion revisions", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const initial = write();
  assert.equal((await put(api.fetcher, initial)).status, 200);
  assert.equal((await put(api.fetcher, initial)).status, 200, "lost response retries are idempotent");
  assert.equal((await put(api.fetcher, write({ value: '[]' }))).status, 409, "stale writes cannot overwrite");
  assert.equal((await put(api.fetcher, write({ key: holdings, value: book(10) }))).status, 200, "different keys do not conflict");
  const removed = await put(api.fetcher, write({ value: null, revision: 1 }));
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).entry.revision, 2);
  assert.equal((await put(api.fetcher, write())).status, 409, "deletion must not allow an old revision-zero insert");
  api.setIdentity("bob");
  assert.equal((await put(api.fetcher, write())).status, 401, "changed cookies cannot redirect pending writes to Bob");
  assert.deepEqual((await (await api.fetcher("/api/account-data?userId=bob")).json()).entries, []);
  assert.equal((await api.fetcher("/api/account-data?userId=alice")).status, 401);
  assert.equal((await put(api.fetcher, write({ userId: "bob" }))).status, 200);
  assert.equal(api.sqlite.prepare("select count(*) as count from account_data where user_key='alice'").get().count, 2);
});

test("requires authentication and same-origin requests and validates keys and size", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const anonymous = new Request("https://example.test/api/account-data", { method: "PUT", body: JSON.stringify(write()) });
  assert.equal((await api.handlers.PUT(anonymous)).status, 403);
  const crossSite = new Request("https://example.test/api/account-data", { method: "PUT", headers: { Origin: "https://evil.test" }, body: JSON.stringify(write()) });
  assert.equal((await api.handlers.PUT(crossSite)).status, 403);
  assert.equal((await put(api.fetcher, write({ key: "unauthorized.key" }))).status, 400);
  assert.equal((await put(api.fetcher, write({ value: 42 }))).status, 400);
  assert.equal((await put(api.fetcher, write({ revision: -1 }))).status, 400);
  assert.equal((await put(api.fetcher, write({ value: "x".repeat(2 * 1024 * 1024 + 1) }))).status, 413);
  api.setIdentity(null);
  assert.equal((await api.fetcher("/api/account-data")).status, 401);
  assert.equal((await put(api.fetcher, write())).status, 401);
});

test("facade loads account data, saves edits and drafts to the database, and clears on identity changes", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const client = createAccountStorageClient(api.fetcher);
  client.storage.setItem(watchlist, "guest");
  assert.equal(client.storage.getItem(watchlist), null);
  await client.hydrate("alice");
  client.storage.setItem(watchlist, '["AAPL"]');
  client.storage.setItem("trendsight.review-draft.v1", '{"entry":{"lesson":"draft"}}');
  assert.equal(client.getStatus().pending, 2);
  await client.flush();
  assert.equal(client.getStatus().phase, "ready");
  assert.equal(client.getStatus().pending, 0);
  const reload = createAccountStorageClient(api.fetcher);
  await reload.hydrate("alice");
  assert.equal(reload.storage.getItem(watchlist), '["AAPL"]');
  assert.equal(reload.storage.getItem("trendsight.review-draft.v1"), '{"entry":{"lesson":"draft"}}');
  api.setIdentity("bob");
  await client.hydrate("bob");
  assert.equal(client.storage.getItem(watchlist), null);
  assert.equal(client.storage.getItem("trendsight.review-draft.v1"), null);
  client.clear();
  assert.equal(client.getStatus().userId, null);
});

test("facade retains and exports failed saves, retries lost responses before saving newer edits", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  let fail = true;
  let release;
  const client = createAccountStorageClient(async (url, init) => {
    const response = await api.fetcher(url, init);
    if (init?.method === "PUT" && fail) { fail = false; await new Promise((resolve) => { release = resolve; }); throw new Error("network lost"); }
    return response;
  });
  await client.hydrate("alice");
  client.storage.setItem(watchlist, "first");
  const saving = client.flush();
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  client.storage.setItem(watchlist, "newer");
  release();
  await assert.rejects(saving, /network lost/);
  assert.equal(client.getStatus().phase, "error");
  assert.equal(client.getStatus().pending, 1);
  assert.equal(JSON.parse(client.exportPending()).entries[0].value, "newer");
  await client.flush();
  const reload = createAccountStorageClient(api.fetcher); await reload.hydrate("alice");
  assert.equal(reload.storage.getItem(watchlist), "newer");
  assert.equal(client.getStatus().pending, 0);
});

test("two tabs cannot silently overwrite a personal data key", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const a = createAccountStorageClient(api.fetcher); const b = createAccountStorageClient(api.fetcher);
  await a.hydrate("alice"); await b.hydrate("alice");
  a.storage.setItem(watchlist, "a"); await a.flush();
  b.storage.setItem(watchlist, "b"); await assert.rejects(b.flush(), /其他窗口/);
  assert.equal(b.storage.getItem(watchlist), "b", "unsaved edits remain available for backup");
  assert.equal(b.getStatus().pending, 1);
  const reload = createAccountStorageClient(api.fetcher); await reload.hydrate("alice");
  assert.equal(reload.storage.getItem(watchlist), "a");
});

test("two browsing windows reconcile recent queries without suppressing a real simultaneous portfolio conflict", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const writes = [];
  const first = createAccountStorageClient(api.fetcher);
  const second = createAccountStorageClient(async (path, init) => {
    if (init?.method === "PUT") writes.push(JSON.parse(init.body));
    return api.fetcher(path, init);
  });
  await Promise.all([first.hydrate("alice"), second.hydrate("alice")]);
  const key = recentStocksStorageKey;
  const visit = (code, queriedAt, market = "US") => ({ market, code, name: code, queriedAt });
  const add = (tab, ...rows) =>
    tab.storage.setItem(key, mergeRecentStocks(tab.storage.getItem(key) ?? "[]", JSON.stringify(rows)), mergeRecentStocks);
  add(first, visit("AAPL", 30), visit("000001", 10, "CN"));
  first.storage.setItem(holdings, book(10));
  await first.flush();
  add(second, visit("AAPL", 20), visit("MSFT", 40));
  second.storage.setItem(holdings, book(20));
  await assert.rejects(second.flush(), /其他窗口/);
  assert.equal(second.isPending(key), false);
  assert.equal(second.getKeyError(key), null);
  const [attempt, merged] = writes.filter((item) => item.key === key);
  assert.equal(attempt.revision, 0);
  assert.equal(merged.revision, 1);
  assert.notEqual(merged.mutationId, attempt.mutationId, "new conditional write after a definitive conflict");
  await first.refreshKey(key);
  const visits = JSON.parse(first.storage.getItem(key));
  assert.deepEqual(visits.map((row) => [row.code, row.queriedAt]), [["MSFT", 40], ["AAPL", 30], ["000001", 10]]);
  assert.equal(first.getConfirmedEntry(key).revision, 2);
  assert.deepEqual(second.listKeys().filter((row) => row.conflict).map((row) => row.key), [holdings]);
  assert.deepEqual(JSON.parse(second.exportPending()).entries, [{ key: holdings, value: book(20) }]);
  const comparison = await second.compareKey(holdings);
  assert.equal(comparison.server.value, book(10));
  assert.equal(comparison.local.value, book(20));
  assert.throws(() => second.storage.setItem(holdings, "invalid", mergeRecentStocks), /不能自动合并/);
  assert.equal(first.storage.getItem(holdings), book(10));
});

test("an observation recheck cannot carry an old account into a newly signed in account", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const key = recentStocksStorageKey;
  let release;
  const delayed = createAccountStorageClient(async (path, init) => {
    const response = await api.fetcher(path, init);
    if (path.includes("key=")) await new Promise((resolve) => { release = resolve; });
    return response;
  });
  await delayed.hydrate("alice");
  await put(api.fetcher, write({ key, value: "[]" }));
  delayed.storage.setItem(key, '[{"code":"000001","name":"One","queriedAt":1}]', mergeRecentStocks);
  const saving = delayed.flush();
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  api.setIdentity("bob");
  await delayed.hydrate("bob");
  release();
  await saving;
  assert.equal(delayed.storage.getItem(key), null);
  assert.equal(delayed.getStatus().phase, "ready");
  assert.equal(delayed.getStatus().pending, 0);
  assert.equal(api.sqlite.prepare("select count(*) as count from account_data where user_key='bob'").get().count, 0);
});

test("losing an automatic merge acknowledgement retries the exact rebased mutation", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const key = recentStocksStorageKey;
  const attempts = [];
  const client = createAccountStorageClient(async (path, init) => {
    const response = await api.fetcher(path, init);
    if (init?.method === "PUT") {
      attempts.push(JSON.parse(init.body));
      if (response.ok && attempts.length === 2) throw new Error("connection lost");
    }
    return response;
  });
  await client.hydrate("alice");
  const server = '[{"code":"000001","name":"One","queriedAt":1}]';
  const local = '[{"code":"000002","name":"Two","queriedAt":2}]';
  await put(api.fetcher, write({ key, value: server }));
  client.storage.setItem(key, local, mergeRecentStocks);
  await assert.rejects(client.flush(), /connection lost/);
  assert.equal(client.storage.getItem(key), mergeRecentStocks(server, local));
  assert.equal(client.listKeys()[0].conflict, false);
  await client.flush();
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts[2], attempts[1]);
  assert.equal(client.getConfirmedEntry(key).revision, 2);
});

test("a stale hydration response cannot expose a previous account's data", async () => {
  let release;
  const client = createAccountStorageClient(async () => new Promise((resolve) => { release = resolve; }));
  const loading = client.hydrate("alice");
  client.clear();
  release(Response.json({ userId: "alice", entries: [{ key: watchlist, value: "private", revision: 1, mutationId: "previous" }] }));
  await loading;
  assert.equal(client.storage.getItem(watchlist), null);
  assert.equal(client.getStatus().userId, null);
});


test("a synchronous transport failure does not prevent an explicit retry", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  let failed = false;
  const client = createAccountStorageClient((path, init) => {
    if (init?.method === "PUT" && !failed) { failed = true; throw new Error("transport unavailable"); }
    return api.fetcher(path, init);
  });
  await client.hydrate("alice");
  client.storage.setItem(watchlist, "recovered");
  await assert.rejects(client.flush(), /transport unavailable/);
  await client.flush();
  assert.equal(client.getStatus().phase, "ready");
  assert.equal(client.getStatus().pending, 0);
});

test("refreshes a confirmed holdings key in a second window and preserves pending edits", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const first = createAccountStorageClient(api.fetcher);
  const second = createAccountStorageClient(api.fetcher);
  await Promise.all([first.hydrate("alice"), second.hydrate("alice")]);
  first.storage.setItem(holdings, book(10));
  await first.flush();
  const savedAt = first.getConfirmedEntry(holdings).updatedAt;
  assert.ok(Number.isFinite(Date.parse(savedAt)), "the save acknowledgement supplies the server timestamp immediately");
  assert.equal(second.getConfirmedEntry(holdings), null);
  await second.refreshKey(holdings);
  assert.equal(second.getConfirmedEntry(holdings).revision, 1);
  assert.equal(second.getConfirmedEntry(holdings).updatedAt, savedAt);
  assert.equal(second.storage.getItem(holdings), first.storage.getItem(holdings));

  first.storage.setItem(holdings, book(20));
  await first.flush();
  second.storage.setItem(holdings, book(30));
  await assert.rejects(second.flush(), /其他窗口/);
  assert.equal(await second.refreshKey(holdings), undefined);
  assert.equal(second.storage.getItem(holdings), book(30));
  assert.equal(second.getConfirmedEntry(holdings).revision, 1);
  assert.equal(second.isPending(holdings), true);
});

test("a one-key server refresh fills a missing acknowledgement timestamp at the same revision", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const client = createAccountStorageClient(async (url, init) => {
    const response = await api.fetcher(url, init);
    if (init?.method !== "PUT") return response;
    const data = await response.json();
    delete data.entry.updatedAt;
    return Response.json(data);
  });
  await client.hydrate("alice");
  client.storage.setItem(holdings, "[]");
  await client.flush();
  assert.equal(client.getConfirmedEntry(holdings).updatedAt, undefined);
  await client.refreshKey(holdings);
  assert.ok(Number.isFinite(Date.parse(client.getConfirmedEntry(holdings).updatedAt)));
  assert.equal(client.getConfirmedEntry(holdings).revision, 1);
});

test("an unrelated tab conflict does not prevent a pending holding save from being confirmed", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const first = createAccountStorageClient(api.fetcher);
  const second = createAccountStorageClient(api.fetcher);
  await Promise.all([first.hydrate("alice"), second.hydrate("alice")]);
  first.storage.setItem(watchlist, "first");
  await first.flush();
  second.storage.setItem(watchlist, "conflict");
  second.storage.setItem(holdings, book(20));
  await assert.rejects(second.flush(), /其他窗口/);
  assert.equal(second.isPending(watchlist), true);
  assert.match(second.getKeyError(watchlist), /其他窗口/);
  assert.equal(second.isPending(holdings), false);
  assert.equal(second.getKeyError(holdings), null);
  assert.equal(second.getConfirmedEntry(holdings).value, book(20));
});

test("a rejected journal or oversized request envelope can be corrected against the same stored revision", async (t) => {
  const api = service();
  t.after(() => api.sqlite.close());
  const client = createAccountStorageClient((path, init) => {
    if (init?.method !== "PUT") return api.fetcher(path, init);
    const input = JSON.parse(init.body);
    if (input.value === "bad envelope") input.extra = "x".repeat(4096);
    return api.fetcher(path, { ...init, body: JSON.stringify(input) });
  });
  await client.hydrate("alice");
  const original = JSON.stringify({ version: 1, entries: [], rules: [], strategies: [] });
  const draft = "trendsight.review-draft.v1";
  const journal = "trendsight.trading-journal.v1";
  for (const [key, initial, rejected, corrected] of [
    [draft, "before", "bad envelope", "after"],
    [holdings, book(10), JSON.stringify([position, { ...position, cost: 13 }]), book(20)],
    [journal, original, JSON.stringify({ version: 2 }), JSON.stringify(JSON.parse(original), null, 2)],
  ]) {
    client.storage.setItem(key, initial);
    await client.flushKey(key);
    client.storage.setItem(key, rejected);
    await assert.rejects(client.flushKey(key), /上限|复盘数据格式无效|持仓有无效或重复记录/);
    assert.equal(client.getConfirmedEntry(key).value, initial);
    assert.ok(client.isPending(key));
    client.storage.setItem(key, corrected);
    await client.flushKey(key);
    const stored = await (await api.fetcher(`/api/account-data?key=${key}`)).json();
    assert.equal(stored.entries[0].revision, 2);
    assert.equal(stored.entries[0].value, corrected);
  }
});

test("escaped journal strings fit the 2 MiB value budget independently of the 4096-byte request envelope", async (t) => {
  const api = service();
  t.after(() => api.sqlite.close());
  const entries = Array.from({ length: 60 }, () => ({
    ...createReviewEntry("2026-01-02"), kind: "observation", lesson: '"'.repeat(9_000),
  }));
  const value = JSON.stringify({ ...emptyJournal(), entries });
  const input = write({ key: JOURNAL_STORAGE_KEY, value });
  assert.ok(Buffer.byteLength(value) < accountDataMaxBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(input)) > accountDataMaxBytes + 4096);
  const saved = await put(api.fetcher, input);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).entry.value, value);
  const metadata = write({ value: "a", extra: "" });
  const start = Buffer.byteLength(JSON.stringify(metadata)) - Buffer.byteLength(metadata.value);
  metadata.extra = "x".repeat(4096 - start);
  assert.equal((await put(api.fetcher, { ...metadata, extra: metadata.extra + "x" })).status, 413);
  assert.equal((await put(api.fetcher, metadata)).status, 200);
});

test("the UTF-8 value cap and hard request cap are enforced before saving", async (t) => {
  const api = service();
  t.after(() => api.sqlite.close());
  const value = "中".repeat(Math.floor(accountDataMaxBytes / 3)) + "xy";
  assert.equal(Buffer.byteLength(value), accountDataMaxBytes);
  assert.equal((await put(api.fetcher, write({ value: value + "x" }))).status, 413);
  assert.equal((await put(api.fetcher, write({ value }))).status, 200);
  const request = new Request("https://example.test/api/account-data", {
    method: "PUT", headers: { Origin: "https://example.test", "Content-Length": String(accountDataMaxBytes * 6 + 4097) },
    body: JSON.stringify(write({ key: holdings })),
  });
  assert.equal((await api.handlers.PUT(request)).status, 413);
  assert.equal(api.sqlite.prepare("select count(*) as count from account_data").get().count, 1);
});

test("split UTF-8 remains intact while corrupt bytes cannot overwrite a confirmed draft", async (t) => {
  const api = service();
  t.after(() => api.sqlite.close());
  const key = "trendsight.review-draft.v1";
  const send = (input, corrupt = false) => {
    const bytes = Buffer.from(JSON.stringify(input));
    const split = bytes.indexOf(Buffer.from("中")) + 1;
    if (corrupt) bytes[split] = 0xff;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    });
    return api.fetcher("/api/account-data", { method: "PUT", body, duplex: "half" });
  };
  const first = write({ key, value: "保存中文原稿" });
  assert.equal((await send(first)).status, 200);
  const rejected = await send(write({ key, value: "中文修订", revision: 1 }), true);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).code, "INVALID_ACCOUNT_DATA");
  const brokenStream = new ReadableStream({ pull(controller) { controller.error(new Error("interrupted")); } });
  const interrupted = await api.fetcher("/api/account-data", { method: "PUT", body: brokenStream, duplex: "half" });
  assert.equal(interrupted.status, 503);
  const stored = (await (await api.fetcher("/api/account-data")).json()).entries[0];
  assert.equal(stored.value, first.value);
  assert.equal(stored.revision, 1);
});

test("holdings PUT validates the monitor's whole book before insert and CAS, preserving legacy objects and deletion revisions", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  const save = (value, revision) => put(api.fetcher, write({ key: holdings, value, revision }));
  const invalid = JSON.stringify([position, { ...position, cost: 23, name: "private-row" }]);
  assert.equal((await save(invalid, 0)).status, 400);
  assert.equal(api.sqlite.prepare("select count(*) as n from account_data").get().n, 0);
  const archived = { position: { ...position, code: "600001" }, closedAt: "2026-12-21T03:00:00Z" };
  const legacy = JSON.stringify({ "000001": { ...position, shares: "10", cost: "12.00" }, "600001": archived });
  const original = (await (await save(legacy, 0)).json()).entry;
  assert.equal(original.value, legacy);
  for (const bad of [invalid, "null", "bad", '{"000002":' + JSON.stringify(position) + '}',
    JSON.stringify([position, { ...archived, position }]),
    JSON.stringify([{ ...position, trades: [] }]), JSON.stringify([{ ...position, currency: "USD" }]),
    JSON.stringify(Array.from({ length: 201 }, (_, i) => ({ ...position, code: String(600000 + i) })))]) {
    const rejected = await save(bad, 1);
    assert.equal(rejected.status, 400);
    const data = await rejected.json();
    assert.equal(data.code, "INVALID_ACCOUNT_DATA");
    assert.doesNotMatch(data.error, /private-row|000001|600001/);
    const current = await (await api.fetcher("/api/account-data")).json();
    assert.deepEqual(current.entries, [original], "rejection cannot advance revision, mutation or timestamp");
  }
  const removed = await save(null, 1);
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).entry.revision, 2);
  assert.equal((await save(book(20), 1)).status, 409);
});

test("recovery is conditional on the inspected account, version, monitor rules and all review acknowledgements", async (t) => {
  const { diagnosePositionBook, previewPositionRecovery, savePositionRecovery } = await import("../app/lib/positionRecovery.ts");
  const { monitorKey } = await import("../app/lib/priceMonitor.ts");
  const { readPositionBook } = await import("../app/lib/holdings.ts");
  const api = service(); t.after(() => api.sqlite.close());
  const original = JSON.stringify([position, { ...position, cost: 13 }]);
  api.sqlite.prepare("INSERT INTO account_data VALUES (?, ?, ?, ?, ?, ?)").run("alice", holdings, original, 7, "legacy", position.updatedAt);
  const edits = { 2: null };
  const preview = previewPositionRecovery(diagnosePositionBook(original, null), edits, null);
  const all = new Set([1, 2]);
  const client = createAccountStorageClient(api.fetcher);
  await client.hydrate("alice");
  const base = client.getConfirmedEntry(holdings);
  const save = (userId, checked, rules = null) => savePositionRecovery(userId, base, rules, preview, checked, client);
  await assert.rejects(save("alice", new Set([2])), /逐项确认/);
  await assert.rejects(save("bob", all), /账户/);
  assert.equal((await put(api.fetcher, write({ key: monitorKey, value: "{}" }))).status, 200);
  await assert.rejects(save("alice", all), /盯盘/);
  assert.equal(client.getConfirmedEntry(holdings).revision, 7);
  const rules = client.getConfirmedEntry(monitorKey);
  const receipt = await save("alice", all, rules);
  assert.equal(receipt.revision, 8);
  assert.deepEqual(readPositionBook(receipt.value).active, [position]);
  assert.deepEqual(client.getConfirmedEntry(monitorKey), rules);
  await assert.rejects(save("alice", all, rules), /版本/);
  const latest = await (await api.fetcher("/api/account-data")).json();
  assert.deepEqual(latest.entries.sort((a, b) => a.key.localeCompare(b.key)), [receipt, rules]);
});

test("a second window winning after the recovery's version check cannot be overwritten by its stale preview", async (t) => {
  const { diagnosePositionBook, previewPositionRecovery, savePositionRecovery } = await import("../app/lib/positionRecovery.ts");
  const api = service(); t.after(() => api.sqlite.close());
  const original = JSON.stringify([position, { ...position, cost: 13 }]);
  api.sqlite.prepare("INSERT INTO account_data VALUES (?, ?, ?, ?, ?, ?)").run("alice", holdings, original, 7, "legacy", position.updatedAt);
  const client = createAccountStorageClient(async (path, init) => {
    if (init?.method === "PUT") {
      const winner = await put(api.fetcher, write({ key: holdings, value: book(60), revision: 7 }));
      assert.equal(winner.status, 200);
    }
    return api.fetcher(path, init);
  });
  await client.hydrate("alice");
  const preview = previewPositionRecovery(diagnosePositionBook(original, null), { 2: null }, null);
  await assert.rejects(savePositionRecovery("alice", client.getConfirmedEntry(holdings), null, preview, new Set([1, 2]), client), /其他窗口/);
  assert.equal(client.listKeys()[0].conflict, true);
  assert.equal(client.storage.getItem(holdings), preview.value, "the rejected recovery remains exportable");
  const stored = (await (await api.fetcher("/api/account-data")).json()).entries[0];
  assert.equal(stored.revision, 8);
  assert.equal(stored.value, book(60));
});
