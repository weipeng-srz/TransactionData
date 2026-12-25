import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as client from "../app/lib/accountStorage.ts";
import * as positions from "../app/lib/holdings.ts";
import * as security from "../app/lib/security.ts";
import { defaultSelection, reconcileHoldings, submitHoldingChanges } from "../app/lib/holdingReconciliation.ts";

const stamp = "2026-12-20T05:00:00Z";
const header = "code,name,shares,cost";
const parse = (...lines) => positions.parseHoldingsCsv([header, ...lines].join("\n"), stamp, true);
const before = parse("000001,甲,100,10", "ABC,乙,20,4.225", "XYZ,丙,8,12").holdings;
const file = parse("000001,甲,200,10.75", "ABC,乙,20,4.225", "600000,丁,5,1.323");
const transfer = { ...defaultSelection, transfers: ["US:XYZ"] };
const watchKey = "ticklens.watchlist.v1";
const holdKey = positions.holdingsStorageKey;
const base = { revision: 4, userId: "demo", watchlist: [] };

test("reconciliation preserves absent and unchanged holdings, distinguishes updated and new rows, and supports exclusions", () => {
  const plan = reconcileHoldings(file, before, []);
  assert.equal(plan.before, 3);
  assert.equal(plan.after, 4);
  assert.deepEqual(plan.rows.map(({ action }) => action), ["更新", "一致", "新增"]);
  assert.equal(plan.rows[0].previous.cost, 10);
  assert.equal(plan.rows[0].holding.cost, 10.75);
  assert.equal(plan.changes.updates["600000"].cost, 1.323);
  assert.equal(plan.changes.updates["US:ABC"], undefined);
  assert.deepEqual(plan.absent.map(({ key }) => key), ["US:XYZ"]);
  assert.deepEqual(plan.changes.transfers, []);
  assert.deepEqual(plan.changes.watch, []);
  const skipped = reconcileHoldings(file, before, [], { ...transfer, skipped: ["000001", "600000"], transfers: ["000001", "UNKNOWN"] });
  assert.equal(skipped.after, 3);
  assert.equal(skipped.changeCount, 0);
  assert.deepEqual(skipped.changes.transfers, []);
  assert.deepEqual(skipped.absent.map(({ key }) => key), ["US:XYZ"], "unchecked rows are never eligible for removal");
});

test("partial imports and zero rows cannot imply liquidation; explicit transfers reserve watch capacity first", () => {
  const partial = reconcileHoldings(parse("000001,甲,200,10.75", "XYZ,丙,0,12"), before, [], transfer);
  assert.equal(partial.canTransfer, false);
  assert.equal(partial.rejected.length, 1);
  assert.deepEqual(partial.changes.transfers, []);
  assert.equal(partial.changes.updates["000001"].shares, 200);
  const full = Array.from({ length: 50 }, (_, i) => ({ code: String(610000 + i), name: "自选", addedAt: stamp }));
  assert.equal(reconcileHoldings(file, before, full, transfer).overCapacity, true);
  const plan = reconcileHoldings(file, before, full.slice(0, -1), { ...transfer, alsoWatch: true });
  assert.equal(plan.after, 3);
  assert.equal(plan.overCapacity, false);
  assert.equal(plan.available, 0);
  assert.deepEqual(plan.changes.watch.map(security.stockStorageKey), ["US:XYZ"]);
  assert.deepEqual(plan.skipped.map(({ key }) => key), ["000001", "US:ABC", "600000"]);
  const retained = reconcileHoldings(file, before, [...full.slice(0, -1), ...plan.changes.watch], transfer);
  assert.equal(retained.overCapacity, false);
  assert.deepEqual(retained.changes.watch, []);
  assert.deepEqual(retained.changes.transfers, ["US:XYZ"]);
  assert.equal(full.at(-1).code, "610049");
});

// Run the production hook's commit with a minimal synchronous React adapter.
// Account writes and preflight use the real in-memory facade and mock transport.
const hook = ts.transpileModule(readFileSync(new URL("../app/hooks/useHoldingsSync.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
function getCommit() {
  const react = {
    useState: (value) => [value, () => {}], useRef: (current) => ({ current }), useMemo: (fn) => fn(),
    useCallback: (fn) => fn, useEffect: () => {}, useSyncExternalStore: (_, read) => read(),
  };
  const modules = { react, "../lib/accountStorage": client, "../lib/holdings": positions, "../lib/security": security };
  const exports = {};
  vm.runInNewContext(hook, { exports, require: (path) => modules[path] });
  return exports.useHoldingsSync(true).commit;
}

async function demoAccount(t, holdings = before) {
  const records = new Map([[holdKey, { key: holdKey, value: JSON.stringify(Object.values(holdings)), revision: 4, mutationId: "init" }]]);
  const service = { writes: [], records, failWatch: false, failHolding: false };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init?.method === "PUT") {
      const entry = JSON.parse(init.body);
      service.writes.push(entry.key);
      if ((entry.key === watchKey && service.failWatch) || (entry.key === holdKey && service.failHolding)
        || entry.revision !== (records.get(entry.key)?.revision ?? 0)) {
        return Response.json({ error: "版本冲突" }, { status: 409 });
      }
      entry.revision++;
      records.set(entry.key, entry);
      return Response.json({ userId: "demo", entry });
    }
    const key = new URL(url, "https://example.test").searchParams.get("key");
    return Response.json({ userId: "demo", entries: [...records.values()].filter((row) => !key || row.key === key) });
  });
  t.after(() => client.clearAccountStorage());
  await client.hydrateAccountStorage("demo");
  return service;
}

test("server revision and identity changes block submission before either write", async (t) => {
  const service = await demoAccount(t);
  const { changes } = reconcileHoldings(file, before, [], transfer);
  await assert.rejects(submitHoldingChanges(changes, { ...base, userId: "other" }, assert.fail, assert.fail), /账户已变更/);
  service.records.get(holdKey).revision++;
  await assert.rejects(submitHoldingChanges(changes, base, assert.fail, assert.fail), /持仓版本已变化/);
  assert.equal(client.getConfirmedAccountEntry(holdKey).revision, 5);
  assert.deepEqual(service.writes, []);
});

test("malformed or duplicate account rows cannot be silently dropped by a fresh import", async (t) => {
  const service = await demoAccount(t);
  const { changes } = reconcileHoldings(file, before, [], transfer);
  const original = service.records.get(holdKey);
  service.records.set(holdKey, { ...original, revision: 5, value: JSON.stringify([...Object.values(before), before["US:XYZ"]]) });
  await client.refreshAccountStorageKey(holdKey);
  await assert.rejects(submitHoldingChanges(changes, { ...base, revision: 5 }, assert.fail, assert.fail), /服务器持仓/);
  service.records.set(holdKey, { ...original, revision: 6 });
  service.records.set(watchKey, { key: watchKey, value: '[{"code":"invalid"}]', revision: 1 });
  await client.refreshAccountStorageKey(holdKey);
  await assert.rejects(submitHoldingChanges(changes, { ...base, revision: 6 }, assert.fail, assert.fail), /服务器自选/);
  assert.deepEqual(service.writes, []);
});

test("a changed server watchlist triggers review; a rejected watch save cannot clear holdings", async (t) => {
  const service = await demoAccount(t);
  const { changes } = reconcileHoldings(file, before, [], transfer);
  const other = [{ code: "000002", name: "自选", addedAt: stamp }];
  service.records.set(watchKey, { key: watchKey, value: JSON.stringify(other), revision: 3, mutationId: "remote" });
  let displayed;
  await assert.rejects(submitHoldingChanges(changes, base, (next) => { displayed = next; }, assert.fail), /自选已变化/);
  assert.deepEqual(displayed, other);
  assert.deepEqual(service.writes, []);
  service.failWatch = true;
  await assert.rejects(submitHoldingChanges(changes, { ...base, watchlist: other }, assert.fail, assert.fail), /版本冲突/);
  assert.deepEqual(service.writes, [watchKey]);
  assert.equal(client.isAccountStorageKeyPending(watchKey), true);
  assert.equal(client.getConfirmedAccountEntry(holdKey).revision, 4);
});

test("the watch server acknowledgement precedes a single holdings write and unchanged rows retain their timestamp", async (t) => {
  const service = await demoAccount(t);
  const { changes } = reconcileHoldings(file, before, [], transfer);
  const commit = getCommit();
  await submitHoldingChanges(changes, base, () => {}, (writes, rejected) => {
    assert.equal(client.getConfirmedAccountEntry(watchKey).revision, 1);
    return commit(writes, rejected);
  });
  await client.flushAccountStorageKey(holdKey);
  assert.deepEqual(service.writes, [watchKey, holdKey]);
  const result = positions.parseHoldings(JSON.parse(service.records.get(holdKey).value));
  assert.equal(result["US:XYZ"], undefined);
  assert.equal(result["US:ABC"].updatedAt, stamp);
  assert.equal(result["000001"].shares, 200);
  assert.equal(result["600000"].cost, 1.323);
  assert.equal(client.getConfirmedAccountEntry(holdKey).revision, 5);
});

test("a later holdings conflict keeps both the confirmed transfer and pending holdings without faking a receipt", async (t) => {
  const service = await demoAccount(t);
  service.failHolding = true;
  const { changes } = reconcileHoldings(file, before, [], transfer);
  await submitHoldingChanges(changes, base, () => {}, getCommit());
  await assert.rejects(client.flushAccountStorageKey(holdKey), /版本冲突/);
  assert.equal(client.getConfirmedAccountEntry(watchKey).revision, 1);
  assert.equal(client.getConfirmedAccountEntry(holdKey).revision, 4);
  assert.equal(client.isAccountStorageKeyPending(holdKey), true);
});

test("at the 200-position cap, closing a US holding frees the slot before a numeric CN addition", async (t) => {
  const holdings = { "US:XYZ": before["US:XYZ"] };
  for (let i = 0; i < 199; i++) {
    const code = String(680000 + i);
    holdings[code] = { ...before["000001"], code };
  }
  const service = await demoAccount(t, holdings);
  const plan = reconcileHoldings(parse("600000,丁,5,1.323"), holdings, [], transfer);
  assert.equal(plan.after, 200);
  assert.deepEqual(plan.rejected, []);
  await submitHoldingChanges(plan.changes, base, () => {}, getCommit());
  await client.flushAccountStorageKey(holdKey);
  const result = positions.parseHoldings(JSON.parse(service.records.get(holdKey).value));
  assert.equal(Object.keys(result).length, 200);
  assert.equal(result["US:XYZ"], undefined);
  assert.equal(result["600000"].cost, 1.323);
});

test("confirmed closures share the holdings revision and cannot leak into valuation or disappear in the next import", async t => {
  const service = await demoAccount(t);
  const commit = getCommit();
  await submitHoldingChanges(reconcileHoldings(file, before, [], transfer).changes, base, () => {}, commit);
  await client.flushAccountStorageKey(holdKey);
  const book = positions.readPositionBook(service.records.get(holdKey).value);
  assert.equal(book.closed.get("US:XYZ").position.shares, 8);
  const live = positions.parseHoldings(book.active);
  assert.equal(live["000001"].recordRevision, 5);
  assert.equal(live["000001"].origin, "csv");
  const change = parse("000001,甲,260,14.2");
  await submitHoldingChanges(reconcileHoldings(change, live, []).changes, { ...base, revision: 5 }, () => {}, commit);
  await client.flushAccountStorageKey(holdKey);
  assert.ok(positions.readPositionBook(service.records.get(holdKey).value).closed.has("US:XYZ"));
  commit({ "US:XYZ": before["US:XYZ"] });
  await client.flushAccountStorageKey(holdKey);
  assert.equal(positions.readPositionBook(service.records.get(holdKey).value).closed.size, 0);
  assert.throws(() => positions.readPositionBook(JSON.stringify([before["US:XYZ"], ...book.closed.values()])), /重复/);
});

test("closing without adding to a full watchlist only writes the position book", async t => {
  const service = await demoAccount(t);
  const full = Array.from({ length: 50 }, (_, i) => ({ code: String(610000 + i), name: "自选", addedAt: stamp }));
  const selection = { ...defaultSelection, closeOnly: ["US:XYZ", "000001"] };
  const plan = reconcileHoldings(file, before, full, selection);
  assert.deepEqual(plan.closed, ["US:XYZ"]);
  assert.equal(plan.overCapacity, false);
  assert.equal(plan.after, 3);
  assert.deepEqual(reconcileHoldings(parse("000001,甲,1,1", "XYZ,丙,0,12"), before, full, selection).closed, []);
  await submitHoldingChanges(plan.changes, { ...base, watchlist: full }, assert.fail, getCommit());
  await client.flushAccountStorageKey(holdKey);
  assert.deepEqual(service.writes, [holdKey]);
  assert.ok(positions.readPositionBook(service.records.get(holdKey).value).closed.has("US:XYZ"));
});
