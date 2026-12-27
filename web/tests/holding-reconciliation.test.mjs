import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import * as client from "../app/lib/accountStorage.ts";
import * as positions from "../app/lib/holdings.ts";
import * as security from "../app/lib/security.ts";
import { confirmCsvCoverage, defaultSelection, previewSelection, reconcileHoldings, submitHoldingChanges } from "../app/lib/holdingReconciliation.ts";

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
  service.records.set(watchKey, { key: watchKey, value: '[{"code":"invalid"}]', revision: 1, mutationId: "fixture-watch" });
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

test("name-only imports keep the actual balance date through preview, submission and server acknowledgement", async t => {
  const trade = { date: "2026-12-18", side: "buy", shares: 20, price: 4.225, before: 0, priorCost: 0 };
  const holdings = { ...before, "US:ABC": { ...before["US:ABC"], trades: [trade] } };
  const service = await demoAccount(t, holdings);
  const csv = positions.parseHoldingsCsv(header + "\n000001,甲更名,100,10\nABC,乙更名,20,4.225", "2026-12-24T06:00:00Z");
  const { changes } = reconcileHoldings(csv, holdings, []);
  for (const key of ["000001", "US:ABC"]) assert.equal(changes.updates[key].updatedAt, stamp);
  await submitHoldingChanges(changes, { ...base, holdings }, assert.fail, getCommit());
  await client.flushAccountStorageKey(holdKey);
  const saved = positions.parseHoldings(JSON.parse(service.records.get(holdKey).value));
  assert.deepEqual(saved["US:ABC"].trades, [trade]);
  for (const key of ["000001", "US:ABC"]) {
    assert.equal(saved[key].name, csv.holdings[key].name);
    assert.equal(saved[key].updatedAt, stamp);
    assert.equal(saved[key].recordRevision, 5);
  }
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

test("22 to 24 mixed positions require individual changes and exact coverage, even when the counts already match", async t => {
  const cn = Array.from({ length: 12 }, (_, i) => `${600010 + i},测试${i},10,3.4`);
  const us = Array.from({ length: 8 }, (_, i) => `TEST${i},Sample${i},50,7`);
  const holdings = parse(...cn, "600030,旧记录,2,1", ...us, "OLD,旧记录,8,1").holdings;
  const csv = parse("600010,测试0,11,3.4", ...cn.slice(1), "TEST0,Sample0,50,7.05", ...us.slice(1),
    "NEW1,新增1,1,1", "NEW2,新增2,1,1", "NEW3,新增3,1,1", "NEW4,新增4,1,1");
  const untouched = reconcileHoldings(csv, holdings, [], previewSelection(csv, holdings));
  assert.equal(untouched.changeCount, 0);
  assert.deepEqual(untouched.coverage.markets, [
    { market: "CN", before: 13, file: 12, after: 13, matched: 11 },
    { market: "US", before: 9, file: 12, after: 9, matched: 7 },
  ]);
  assert.equal(untouched.coverage.complete, false);
  assert.equal(untouched.coverage.unmatched.length, 6);
  assert.deepEqual(untouched.coverage.retained, ["600030", "US:OLD"]);
  const sameSize = reconcileHoldings(csv, holdings, [], { ...defaultSelection, skipped: ["US:NEW1", "US:NEW2"] });
  assert.equal(sameSize.after, 24);
  assert.equal(sameSize.coverage.complete, false);
  const closeOnly = ["600030", "US:OLD"];
  const sameKeys = reconcileHoldings(csv, holdings, [], { ...defaultSelection, closeOnly, skipped: ["US:TEST0"] });
  assert.equal(sameKeys.after, 24);
  assert.deepEqual(sameKeys.coverage.unmatched, ["US:TEST0"]);
  assert.equal(sameKeys.coverage.complete, false);
  const full = reconcileHoldings(csv, holdings, [], { ...defaultSelection, closeOnly });
  assert.equal(full.coverage.complete, true);
  assert.deepEqual(full.coverage.markets.map(row => row.matched), [12, 12]);
  const service = await demoAccount(t, holdings);
  await submitHoldingChanges(full.changes, { ...base, holdings }, assert.fail, getCommit());
  assert.deepEqual(await confirmCsvCoverage(csv, base.userId), {
    userId: "demo", revision: 5, matched: 24, total: 24, extra: 0, rejected: 0, complete: true,
  });
  assert.deepEqual(service.writes, [holdKey]);
});

test("a rejected row prevents a full-match claim and discarded local drafts cannot authorize a later import", async t => {
  const invalid = parse("000001,甲,100,10", "ABC,乙,20,4.225", "XYZ,丙,8,12", "XYZ,重复,1,1");
  assert.equal(reconcileHoldings(invalid, before, []).coverage.complete, false);
  const service = await demoAccount(t);
  const receipt = await confirmCsvCoverage(invalid, base.userId);
  assert.equal(receipt.matched, 3);
  assert.equal(receipt.rejected, 1);
  assert.equal(receipt.complete, false);
  await assert.rejects(confirmCsvCoverage(file, "other"), /账户已变更/);
  const draft = { ...before, "000001": { ...before["000001"], cost: 123 } };
  const plan = reconcileHoldings(file, draft, [], transfer);
  await assert.rejects(submitHoldingChanges(plan.changes, { ...base, holdings: draft }, assert.fail, assert.fail), /预览余额/);
  assert.deepEqual(service.writes, []);
});

test("the CSV receipt never treats an unconfirmed account write as a complete match", async t => {
  const service = await demoAccount(t);
  service.failHolding = true;
  const aligned = reconcileHoldings(file, before, [], { ...defaultSelection, closeOnly: ["US:XYZ"] });
  assert.equal(aligned.coverage.complete, true);
  await submitHoldingChanges(aligned.changes, { ...base, holdings: before }, assert.fail, getCommit());
  await assert.rejects(confirmCsvCoverage(file, "demo"), /版本冲突/);
  assert.equal(client.getConfirmedAccountEntry(holdKey).revision, 4);
});

test("CSV preview requires opt-in changes, resets a partial acknowledgement and blocks stale drafts", () => {
  const code = ts.transpileModule(readFileSync(new URL("../app/features/portfolio/HoldingImportPreview.tsx", import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const slots = [];
  let cursor;
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], value => { slots[i] = value; }];
    },
    useMemo: fn => fn(), useEffect() {}, useRef: current => ({ current }),
  };
  const imports = {
    react, "react/jsx-runtime": jsx, "../../lib/security": security, "../../lib/holdings": positions,
    "../../lib/holdingReconciliation": { reconcileHoldings, previewSelection },
  };
  const exports = {};
  vm.runInNewContext(code, { exports, require: name => name.endsWith(".css") ? { default: {} } : imports[name] });
  const commits = [];
  const props = {
    csv: file, filename: "fixture.csv", holdings: before, watchlist: [], revision: 4, pending: false, busy: false,
    onCancel: assert.fail, onCommit: async changes => { commits.push(changes); },
  };
  const render = () => { cursor = 0; return exports.default(props); };
  const find = (node, type) => Array.isArray(node) ? node.flatMap(child => find(child, type))
    : !node?.props ? [] : node.type === type ? [node] : find(node.props.children, type);
  const submit = () => find(render(), "button")[0].props;
  const checkbox = text => {
    const label = find(render(), "label").find(item => renderToStaticMarkup(item).includes(text));
    return find(label, "input")[0].props;
  };
  assert.equal(submit().disabled, true);
  assert.equal(checkbox("更新 · 000001").checked, false);
  assert.equal(checkbox("新增 · 600000").checked, false);
  checkbox("新增 · 600000").onChange();
  assert.equal(submit().disabled, true);
  checkbox("确认仅提交已选项").onChange({ target: { checked: true } });
  assert.equal(submit().disabled, false);
  checkbox("更新 · 000001").onChange();
  assert.equal(submit().disabled, true);
  props.revision++;
  assert.equal(submit().children, "重新预览");
  submit().onClick();
  assert.equal(checkbox("更新 · 000001").checked, false);
  assert.equal(checkbox("新增 · 600000").checked, false);
  assert.equal(commits.length, 0);
  checkbox("新增 · 600000").onChange();
  checkbox("确认仅提交已选项").onChange({ target: { checked: true } });
  submit().onClick();
  assert.deepEqual(Object.keys(commits[0].updates), ["600000"]);
  assert.deepEqual(commits[0].closeOnly, []);
});

// Keep the actual hook's undo state between renders and use the same mock
// account transport as the import and acknowledgement tests above.
function holdingSyncRenderer() {
  const state = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], value => { state[index] = typeof value === "function" ? value(state[index]) : value; }];
    },
    useRef: current => state[cursor++] ??= { current }, useMemo: fn => fn(), useCallback: fn => fn,
    useEffect() {}, useSyncExternalStore: (_, read) => read(),
  };
  const modules = { react, "../lib/accountStorage": client, "../lib/holdings": positions, "../lib/security": security };
  const exports = {};
  vm.runInNewContext(hook, { exports, require: path => modules[path] });
  return () => { cursor = 0; return exports.useHoldingsSync(true); };
}

test("unchanged balances retain their date, wait for acknowledgement and distinguish undo from reopening", async t => {
  await demoAccount(t);
  const render = holdingSyncRenderer();
  const key = "000001";
  render().commit({ [key]: { ...before[key], updatedAt: new Date().toISOString() } });
  assert.equal(render().rows[0].status, "saving");
  await client.flushAccountStorageKey(holdKey);
  assert.equal(render().rows[0].status, "confirmed");
  assert.equal(render().holdings[key].updatedAt, stamp);
  render().commit({ [key]: null });
  await client.flushAccountStorageKey(holdKey);
  await render().undoRemoval();
  await client.flushAccountStorageKey(holdKey);
  assert.equal(render().holdings[key].priorClosedAt, undefined);
  assert.equal(render().holdings[key].updatedAt, stamp);
  render().commit({ [key]: null });
  await client.flushAccountStorageKey(holdKey);
  const closedAt = render().closed[0].closedAt;
  for (const shares of [101, 102]) {
    render().commit({ [key]: { ...before[key], shares, updatedAt: new Date().toISOString() } });
    await client.flushAccountStorageKey(holdKey);
    assert.equal(render().holdings[key].priorClosedAt, closedAt);
  }
});

test("undo cannot overwrite a later archive for the same security even after repeated confirmation", async t => {
  const service = await demoAccount(t);
  const render = holdingSyncRenderer();
  const key = "000001";
  render().commit({ [key]: null });
  await client.flushAccountStorageKey(holdKey);
  const latest = service.records.get(holdKey);
  const replacement = { ...render().closed[0], position: { ...before[key], cost: 11, shares: 200 } };
  service.records.set(holdKey, { ...latest, revision: 7, mutationId: "reclosed",
    value: JSON.stringify([...Object.values(render().holdings), replacement]) });
  for (let i = 0; i < 2; i++) {
    await render().undoRemoval();
    assert.match(render().undoMessage, /归档已变化/);
    assert.equal(render().holdings[key], undefined);
    assert.equal(render().closed[0].position.shares, 200);
  }
  assert.deepEqual(service.writes, [holdKey]);
});
