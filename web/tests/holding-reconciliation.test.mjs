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
import { recordTrade, positionDayEvidence } from "../app/lib/holdingTrades.ts";
import { buildSessionProfits, sessionHoldingProfit } from "../app/lib/quoteEvidence.ts";
import { recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";
import { calculatePortfolioTotals } from "../app/lib/watchlist.ts";
import { confirmCsvCoverage, defaultSelection, previewSelection, reconcileHoldings, reviewHoldingCsv, submitHoldingChanges } from "../app/lib/holdingReconciliation.ts";

const stamp = "2026-12-20T05:00:00Z";
const header = "code,name,shares,cost";
const parse = (...lines) => positions.parseHoldingsCsv([header, ...lines].join("\n"), stamp, true);
const before = parse("000001,甲,100,10", "ABC,乙,20,4.225", "XYZ,丙,8,12").holdings;
const file = parse("000001,甲,200,10.75", "ABC,乙,20,4.225", "600000,丁,5,1.323");
const transfer = { ...defaultSelection, transfers: ["US:XYZ"] };
const watchKey = "ticklens.watchlist.v1";
const holdKey = positions.holdingsStorageKey;
const base = { revision: 4, userId: "demo", watchlist: [] };

const day = "2026-12-29", at = new Date(day + "T06:00:00.000Z"), cmb = "600036";
const price = { code: cmb, date: day, price: 44.75, previousClose: 44.22, change: .53,
  status: "ready", time: "14:00:00", fetchedAt: at.toISOString(), source: "test" };
const importBalance = (shares, cost, previous, date = at) => {
  const csv = positions.parseHoldingsCsv(`${header}\n${cmb},招商银行,${shares},${cost}`, date.toISOString());
  return reconcileHoldings(csv, previous ? { [cmb]: previous } : {}, []).changes;
};
const opening = shares => ({ code: cmb, name: "招商银行", shares, cost: 42, updatedAt: "2026-12-28T04:00:00Z" });
const bought = shares => ({ ...opening(shares), ...recordTrade(opening(shares),
  { mode: "buy", date: day }, 200, 44.77, "CN", at), updatedAt: at.toISOString() });

function checkProfit(holding, expected) {
  const holdings = { [cmb]: holding }, quotes = { [cmb]: price };
  const [entry] = recordPortfolioEarnings({ version: 1, days: [] }, holdings, quotes, at).days;
  const session = buildSessionProfits(holdings, quotes, { CN: day, US: "" }).CN;
  const totals = calculatePortfolioTotals([], holdings, quotes);
  assert.equal(totals.byCurrency.CNY.priced, 1);
  assert.equal(session.priced, Number(expected !== null));
  assert.equal(entry.status, expected === null ? "holdings_changed" : "estimated");
  for (const n of [entry.profit, session.profit, totals.dayProfit, sessionHoldingProfit(holding, price)])
    assert.equal(n === null ? null : Number(n.toFixed(2)), expected);
}

test("balance-only imports cannot claim 424 CNY, an explicit 600 overnight + 200 at 44.77 explains 314 CNY", () => {
  const imported = importBalance(800, 42.7).updates[cmb];
  checkProfit(imported, null);
  checkProfit({ ...imported, origin: "manual" }, null);
  checkProfit({ ...imported, origin: undefined }, null);
  const draft = { mode: "included", date: day, openingShares: "600", openingCost: "42" };
  for (const wrong of [{ ...draft, openingShares: "" }, { ...draft, openingCost: "" },
    { ...draft, date: "2026-12-28" }, { ...draft, openingShares: "700" }]) {
    assert.throws(() => recordTrade(imported, wrong, 200, 44.77, "CN", at));
  }
  const resolved = positions.normalizeHolding({ ...imported, ...recordTrade(imported, draft, 200, 44.77, "CN", at) });
  assert.equal(resolved.shares, 800);
  assert.equal(resolved.cost, 42.7);
  assert.equal(resolved.trades[0].before, 600);
  checkProfit(resolved, 314);
  assert.throws(() => recordTrade(resolved, draft, 200, 44.77, "CN", at));
});

test("reconciliation preserves confirmed fills through actual account submission, separates a remaining gap and rejects forged entries", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: at.getTime() });
  const traded = bought(500);
  const service = await demoAccount(t, { [cmb]: traded });
  const changes = importBalance(800, 42.7, traded);
  const preview = changes.updates[cmb];
  assert.deepEqual(preview.trades, traded.trades);
  checkProfit(preview, null);
  await submitHoldingChanges(changes, base, assert.fail, getCommit());
  await client.flushAccountStorageKey(holdKey);
  const saved = positions.readPositionBook(service.records.get(holdKey).value).active[0];
  assert.deepEqual(saved.trades, traded.trades);
  assert.equal(saved.balanceChanges.length, 1);
  assert.equal(saved.recordRevision, 5);
  const evidence = positionDayEvidence(saved, day);
  assert.equal(evidence.unexplainedShares, 100);
  assert.equal(evidence.bought, 200);
  checkProfit(saved, null);
  const gap = saved.balanceChanges[0];
  for (const invalid of [undefined, [], null, [null], [{ ...gap, shares: 810 }], [{ ...gap, before: 701 }],
    [{ ...gap, date: "2026-12-30" }], [{ ...gap, priorCost: 1 }], [{ ...gap, afterTrades: 2 }]]) {
    assert.equal(positions.normalizeHolding({ ...saved, balanceChanges: invalid }), null);
  }
  const draft = { mode: "included", date: day };
  assert.throws(() => recordTrade(saved, draft, 200, 44.77, "CN", at));
  const resolved = positions.normalizeHolding({ ...saved, ...recordTrade(saved, draft, 100, 44.7, "CN", at) });
  assert.equal(resolved.shares, 800);
  assert.equal(resolved.trades.length, 2);
  checkProfit(resolved, 266);
  const afterBuy = positions.normalizeHolding({ ...saved, ...recordTrade(saved, { mode: "buy", date: day }, 50, 44, "CN", at) });
  assert.equal(afterBuy.shares, 850);
  assert.equal(afterBuy.trades[1].before, 800);
  checkProfit(afterBuy, null);
  assert.equal(sessionHoldingProfit(afterBuy, { ...price, date: "2026-12-30", price: 45, previousClose: 44 }), 850);
});

test("matching quantities preserve confirmed attribution despite broker cost differences, sales and later reimports", () => {
  const prior = bought(600);
  const corrected = positions.normalizeHolding(importBalance(800, 42.7, prior).updates[cmb]);
  assert.deepEqual(corrected.trades, prior.trades);
  checkProfit(corrected, 314);
  const reduced = positions.normalizeHolding(importBalance(700, 42.7, corrected).updates[cmb]);
  assert.equal(positionDayEvidence(reduced, day).unexplainedShares, -100);
  checkProfit(reduced, null);
  const sold = positions.normalizeHolding({ ...reduced,
    ...recordTrade(reduced, { mode: "included", date: day }, 100, 44.8, "CN", at) });
  assert.equal(sold.trades[1].side, "sell");
  checkProfit(sold, 319);
  const legacy = { code: "USX", market: "US", shares: 5, cost: 10, updatedAt: "2026-12-29T00:05:00Z", origin: "csv" };
  assert.equal(sessionHoldingProfit(legacy, { ...price, date: "2026-12-28" }), null);
  assert.equal(sessionHoldingProfit(legacy, { ...price, price: 45, previousClose: 44 }), 5);
});

test("no-ledger confirmation explains one actual gap, preserving previous days and later same-day imports", () => {
  const prior = importBalance(600, 42, opening(500), new Date("2026-12-28T06:00:00Z")).updates[cmb];
  const first = importBalance(800, 42.7, prior).updates[cmb];
  const second = importBalance(900, 42.8, first).updates[cmb];
  const final = importBalance(900, 42.85, second).updates[cmb];
  const draft = { mode: "included", date: day, openingShares: "600", openingCost: "42" };
  assert.throws(() => recordTrade(final, draft, 300, 44.77, "CN", at));
  assert.throws(() => recordTrade(final, { ...draft, openingShares: "700" }, 200, 44.77, "CN", at));
  const partial = positions.normalizeHolding({ ...final, ...recordTrade(final, draft, 200, 44.77, "CN", at) });
  assert.deepEqual(partial.balanceChanges[0], prior.balanceChanges[0]);
  assert.equal(positionDayEvidence(partial, day).unexplainedShares, 100);
  checkProfit(partial, null);
  const complete = positions.normalizeHolding({ ...partial,
    ...recordTrade(partial, { mode: "included", date: day }, 100, 44.8, "CN", at) });
  assert.equal(complete.cost, 42.85);
  assert.equal(complete.trades.length, 2);
  assert.deepEqual(complete.balanceChanges[0], prior.balanceChanges[0]);
  checkProfit(complete, 309);
});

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
    "../../lib/holdingReconciliation": { reconcileHoldings, previewSelection, reviewHoldingCsv },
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

import { previewExecutions, executionHeader } from "../app/lib/executionReconciliation.ts";
import { submitExecutions } from "../app/lib/holdingReconciliation.ts";
import { readEarningsHistory, serializeEarningsHistory } from "../app/lib/earningsStorage.ts";
import { summarizeEarnings } from "../app/lib/portfolioEarnings.ts";

const statement = (...lines) => [executionHeader, ...lines].join("\n");
const statementDay = "2026-12-30";
const brokerNow = new Date("2026-12-31T03:00:00Z");
const fill = statementDay + ",CN,000001,ID-1,买入,200,12,300,11.25";

test("execution preview preserves the original book and requires a matching account, version and server receipt", async t => {
  const service = await demoAccount(t);
  const [item] = previewExecutions(statement(fill), before, [], brokerNow);
  assert.equal(item.caution, true);
  assert.equal(item.next.shares, 300);
  assert.equal(item.next.cost, 11.25);
  assert.equal(item.next.trades[0].executionId, "ID-1");
  assert.equal(item.next.balanceChanges[0].before, 300);
  assert.equal(item.next.balanceChanges[0].shares, 300);
  const base = JSON.stringify([before, []]);
  const put = (user, rev, book = base) => submitExecutions({ [item.key]: item.next }, user, rev, book, getCommit());
  await assert.rejects(put("other", 4), /账户/);
  await assert.rejects(put("demo", 3), /版本/);
  await assert.rejects(put("demo", 4, "[]"), /不一致/);
  assert.equal(before[item.key].shares, 100);
  assert.deepEqual(service.writes, []);
  assert.equal(await put("demo", 4), 5);
  assert.deepEqual(service.writes, [holdKey]);
  const saved = positions.parseHoldings(positions.readPositionBook(service.records.get(holdKey).value).active);
  assert.equal(saved[item.key].cost, 11.25);
  assert.equal(saved["US:ABC"].cost, before["US:ABC"].cost);
  assert.throws(() => previewExecutions(statement(fill), saved, [], brokerNow), /重复/);
  await assert.rejects(put("demo", 4), /版本/);
});

test("reconciliation refuses stale preflight, over-sale, order errors, duplicates, mismatched shares and ambiguous input", async t => {
  const service = await demoAccount(t);
  const preview = (...rows) => previewExecutions(statement(...rows), before, [], brokerNow);
  for (const rows of [[fill, fill], [fill.replace("300,", "500,")], [fill.replace("买入", "卖出")],
    [fill.replace(statementDay, "2027-01-02")], [fill.replace("CN", "US")], [fill.replace("12,", "-5,")],
    [fill.replace("ID-1", '"bad')], [fill, "2026-12-29,CN,000001,B,买入,100,11,400,11"]]) {
    assert.throws(() => preview(...rows));
  }
  const [item] = preview(fill);
  service.records.get(holdKey).revision++;
  await assert.rejects(submitExecutions({ [item.key]: item.next }, "demo", 4, JSON.stringify([before, []]), getCommit()), /版本/);
  assert.equal(service.writes.length, 0);
});

test("a broker fill from yesterday changes overnight inventory, today's fills contribute only from execution price", () => {
  const today = "2026-12-31", key = "000001";
  const [yesterday] = previewExecutions(statement(fill), before, [], brokerNow);
  const [todayItem] = previewExecutions(statement(today + ",CN,000001,2,买入,100,11,400,11.1875",
    today + ",CN,000001,3,卖出,50,12,350,11.1875"), { [key]: yesterday.next }, [], brokerNow);
  const quote = { code: key, date: today, time: "11:00:00", price: 13, previousClose: 10, status: "ready" };
  const record = (h, q, dt = brokerNow) => recordPortfolioEarnings({ version: 1, days: [] }, { [key]: h }, { [key]: q }, dt, 5);
  assert.equal(record(yesterday.next, quote).days[0].profit, 900);
  const intraday = record(todayItem.next, quote);
  const row = intraday.days[0];
  assert.equal(row.profit, 1050);
  assert.deepEqual(row.attribution, { bought: 100, sold: 50, fills: 2, tradeProfit: 150 });
  assert.deepEqual(readEarningsHistory(serializeEarningsHistory(intraday)), intraday);
  assert.equal(summarizeEarnings(intraday.days, "CNY").closeProfit, null);
  const confirmed = record(todayItem.next, { ...quote, time: "15:00:00", verifiedCloseDate: today }, new Date(today + "T07:12:00Z"));
  assert.equal(summarizeEarnings(confirmed.days, "CNY").closeProfit, 1050);
  assert.equal(summarizeEarnings(confirmed.days, "CNY").estimateProfit, null);
  for (const missing of ["holdingsRevision", "attribution"]) {
    const old = { ...confirmed.days[0], [missing]: undefined };
    assert.equal(summarizeEarnings([old], "CNY").closeProfit, null);
  }
  assert.throws(() => readEarningsHistory(JSON.stringify({ version: 1, days: [{ ...row, attribution: { ...row.attribution, bought: -1 } }] })));
});

test("a documented cost-only correction preserves overnight shares and does not invent cash flows", () => {
  const prior = opening(600);
  const first = importBalance(600, 43, prior).updates[cmb];
  const corrected = positions.normalizeHolding(importBalance(600, 42.7, first).updates[cmb]);
  const original = recordPortfolioEarnings({ version: 1, days: [] }, { [cmb]: prior }, { [cmb]: price }, at, 1);
  checkProfit(corrected, 318);
  const revised = recordPortfolioEarnings(original, { [cmb]: corrected }, { [cmb]: price }, at, 2).days[0];
  assert.equal(revised.attribution, "balance");
  assert.equal(revised.profit, original.days[0].profit);
  assert.equal(revised.openingValue, original.days[0].openingValue);
  assert.equal(revised.holdingsRevision, 2);
  const added = positions.normalizeHolding({ ...corrected,
    ...recordTrade(corrected, { mode: "buy", date: day }, 200, 44.77, "CN", at) });
  assert.equal(added.trades[0].priorBalanceDate, "2026-12-28");
  checkProfit(added, 314);
  const changed = importBalance(700, 42.7, corrected).updates[cmb];
  checkProfit(importBalance(700, 41, changed).updates[cmb], null);
  const legacy = JSON.parse(JSON.stringify(corrected));
  delete legacy.balanceChanges[0].priorBalanceDate;
  checkProfit(legacy, null);
  const fresh = importBalance(600, 43).updates[cmb];
  checkProfit(importBalance(600, 42.7, fresh).updates[cmb], null);
  for (const date of ["2026-12-30", "2026-11-31", "invalid", null]) {
    const copy = structuredClone(corrected);
    copy.balanceChanges[0].priorBalanceDate = date;
    assert.equal(positions.normalizeHolding(copy), null);
  }
});

test("US overnight inventory follows its New York balance date across a Shanghai midnight", () => {
  const old = { code: "AA", market: "US", shares: 100, cost: 9, updatedAt: "2026-12-29T01:12:00Z" };
  const now = new Date("2026-12-29T19:00:00Z");
  const corrected = positions.normalizeHolding({ ...old, ...recordTrade(old, { mode: "balance", date: day }, 100, 10, "US", now),
    updatedAt: now.toISOString() });
  assert.equal(corrected.balanceChanges[0].priorBalanceDate, "2026-12-28");
  const quotes = { "US:AA": { ...price, code: "AA", time: "14:00:00", quoteKind: "delayed", price: 10, previousClose: 9 } };
  const result = recordPortfolioEarnings({ version: 1, days: [] }, { "US:AA": corrected }, quotes, now, 5);
  assert.equal(result.days[0].profit, 100);
});

test("cost-only reconciliation after an earlier manual add preserves documented shares across calendar revisions", () => {
  const old = { ...opening(400), updatedAt: "2026-12-25T04:00:00Z" };
  const prior = { ...opening(400), ...recordTrade(old, { mode: "buy", date: "2026-12-28" }, 200, 45, "CN", at) };
  const corrected = positions.normalizeHolding(importBalance(600, 42.7, prior).updates[cmb]);
  const record = (before, after) => {
    const original = recordPortfolioEarnings({ version: 1, days: [] }, { [cmb]: before }, { [cmb]: price }, at, 1);
    return recordPortfolioEarnings(original, { [cmb]: after }, { [cmb]: price }, at, 2).days[0];
  };
  checkProfit(corrected, 318);
  const row = record(prior, corrected);
  assert.equal(row.holdingsRevision, 2);
  assert.equal(row.attribution, "balance");
  assert.equal(Math.round(row.profit), 318);
  assert.equal(record(opening(400), corrected).status, "holdings_changed");
  const changed = importBalance(700, 42.7, prior).updates[cmb];
  const recosted = importBalance(700, 41, changed).updates[cmb];
  checkProfit(recosted, null);
  assert.equal(record(prior, recosted).status, "holdings_changed");
});
