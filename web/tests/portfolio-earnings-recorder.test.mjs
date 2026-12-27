import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { earningsStorageKey, observePortfolioEarnings, parseEarningsHistory, recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";
import { createAccountStorageClient } from "../app/lib/accountStorage.ts";
import { holdingsStorageKey } from "../app/lib/holdings.ts";

const source = ts.createSourceFile("usePortfolioEarningsRecorder.ts", readFileSync(new URL("../app/hooks/usePortfolioEarningsRecorder.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const hook = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "usePortfolioEarningsRecorder");
const code = ts.transpileModule(`${hook.getText(source).replace(/^export /, "")}\nglobalThis.record = usePortfolioEarningsRecorder;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

const holdings = { "000001": { code: "000001", shares: 100, cost: 8, updatedAt: "2026-09-28T02:00:00Z" } };
const quotes = { "000001": { status: "ready", partial: false, price: 12, previousClose: 10, date: "2026-10-09", time: "15:00:00" } };

// Run the actual recorder with controlled React hooks and browser I/O. No calendar
// component is mounted: observations must belong to the workspace lifecycle.
function recorder({ initialHistory = null, hydrated = true, blockedStorage = false, storage = {}, navigator = {}, account, closed } = {}) {
  const slots = [];
  const frames = new Map();
  const timers = new Map();
  const writes = [];
  const stored = new Map(initialHistory ? [[earningsStorageKey, JSON.stringify(initialHistory)]] : []);
  let nextId = 0;
  let cursor = 0;
  let effects = [];
  let args = [holdings, quotes, hydrated, closed];
  let state;
  const sandbox = {
    earningsStorageKey, holdingsStorageKey: "holdings", observePortfolioEarnings, parseEarningsHistory, recordPortfolioEarnings,
    getConfirmedAccountEntry: () => undefined,
    navigator, getAccountStorageStatus: () => ({ userId: "test-user" }),
    isAccountStorageKeyPending: () => false, flushAccountStorageKey: async () => {},
    refreshAccountStorageKey: async () => true, ...storage,
    Date: class extends Date { constructor(...values) { super(...(values.length ? values : ["2026-10-09T07:00:00Z"])); } },
    useState(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: initial };
      return [slots[index].value, (value) => { slots[index].value = typeof value === "function" ? value(slots[index].value) : value; }];
    },
    useMemo(calculate) { cursor++; return calculate(); },
    useEffect(effect, dependencies) {
      const index = cursor++;
      const previous = slots[index];
      if (previous && dependencies.every((value, offset) => Object.is(value, previous.dependencies[offset]))) return;
      effects.push(() => {
        previous?.cleanup?.();
        slots[index] = { dependencies, cleanup: effect() };
      });
    },
    requestAnimationFrame(callback) { const id = ++nextId; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    accountStorage: account ?? {
      getItem(key) { if (blockedStorage) throw new Error("storage denied"); return stored.get(key) ?? null; },
      setItem(key, value) { if (blockedStorage) throw new Error("storage denied"); stored.set(key, value); writes.push({ key, value }); },
    },
    window: {
      setInterval(callback, delay) { const id = ++nextId; timers.set(id, { callback, delay }); return id; },
      clearInterval(id) { timers.delete(id); },
    },
  };
  vm.runInNewContext(code, sandbox);
  const render = () => {
    cursor = 0;
    effects = [];
    state = sandbox.record(...args);
    for (const effect of effects) effect();
  };
  const flush = async () => {
    for (let cycle = 0; frames.size; cycle++) {
      assert.ok(cycle < 10, "recorder must settle without a render loop");
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback();
      render();
    }
    await new Promise((resolve) => setImmediate(resolve));
    render();
  };
  render();
  return {
    stored, writes, timers,
    get state() { return state; },
    flush,
    update(nextHoldings, nextQuotes, nextHydrated = true) { args = [nextHoldings, nextQuotes, nextHydrated, closed]; render(); return flush(); },
    tick() { for (const timer of timers.values()) timer.callback(); render(); return flush(); },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

test("a same-day exit before opening the workspace blocks both the estimate and its persisted snapshot", async () => {
  const closed = [{ position: { ...holdings["000001"], code: "600000" }, closedAt: "2026-10-09T06:00:00Z" }];
  const client = recorder({ closed });
  await client.flush();
  for (const day of [client.state.current.CNY, JSON.parse(client.stored.get(earningsStorageKey)).days[0]]) {
    assert.equal(day.unrecordedExit, true);
    assert.equal(day.profit, null);
    assert.equal(day.status, "holdings_changed");
  }
  client.unmount();
});

test("records and updates observations without mounting the earnings calendar", async () => {
  const client = recorder();
  assert.equal(client.writes.length, 0, "wait for stored history before writing");
  await client.flush();
  assert.equal(client.state.history.days[0].profit, 200);
  assert.equal(JSON.parse(client.stored.get(earningsStorageKey)).days[0].profit, 200);
  await client.update(holdings, { "000001": { ...quotes["000001"], price: 13 } });
  assert.equal(JSON.parse(client.stored.get(earningsStorageKey)).days[0].profit, 300);
  assert.equal(client.timers.size, 1, "rerenders must not duplicate the clock");
  assert.equal([...client.timers.values()][0].delay, 60_000);
  const count = client.writes.length;
  await client.tick();
  assert.equal(client.writes.length, count, "identical observations do not rewrite history");
  client.unmount();
  assert.equal(client.timers.size, 0);
});

test("loads prior history before recording and waits for workspace holdings hydration", async () => {
  const previousQuotes = { "000001": { ...quotes["000001"], date: "2026-10-08" } };
  const initialHistory = recordPortfolioEarnings({ version: 1, days: [] }, holdings, previousQuotes, new Date("2026-10-08T07:00:00Z"));
  const client = recorder({ initialHistory, hydrated: false });
  await client.flush();
  assert.equal(client.state.history.days.length, 1);
  assert.equal(client.writes.length, 0);
  await client.update(holdings, quotes);
  assert.deepEqual(client.state.history.days.map((day) => day.date), ["2026-10-08", "2026-10-09"]);
  await client.update({}, {});
  assert.equal(client.state.history.days[0].profit, 200, "clearing positions preserves previous days");
  assert.equal(client.state.history.days[1].status, "holdings_changed");
  client.unmount();
});

test("keeps the in-memory estimate and reports a storage failure", async () => {
  const client = recorder({ blockedStorage: true });
  await client.flush();
  assert.equal(client.state.history.days[0].profit, 200);
  assert.equal(client.state.storageError, true);
  assert.equal(client.writes.length, 0);
  client.unmount();
});

test("the calendar keeps the confirmed holdings revision and still exposes a failed round without a new write", async () => {
  let revision = 21;
  const client = recorder({ storage: {
    getConfirmedAccountEntry: () => ({ revision }),
    async refreshAccountStorageKey(key) {
      if (key === "holdings") revision = 22;
      return true;
    },
  } });
  await client.flush();
  assert.equal(JSON.parse(client.stored.get(earningsStorageKey)).days[0].holdingsRevision, 22);
  revision = 23;
  await client.update(holdings, { "000001": { ...quotes["000001"], dailyFetch: "error" } });
  assert.equal(client.state.holdingsRevision, 23);
  assert.equal(client.state.history.days[0].holdingsRevision, 22);
  assert.equal(client.state.current.CNY.priced, 0);
  assert.equal(client.state.history.days[0].priced, 1);
  assert.equal(client.writes.length, 1);
  client.unmount();
});

test("automatic recording never replaces a damaged account history with its readable subset", async () => {
  const initialHistory = { version: 1, days: [{ date: "invalid" }] };
  const client = recorder({ initialHistory });
  await client.flush();
  assert.equal(client.state.storageError, true);
  assert.deepEqual(client.writes, []);
  assert.equal(client.stored.get(earningsStorageKey), JSON.stringify(initialHistory));
  client.unmount();
});


test("locks account recording until the earnings write is confirmed and refreshes before saving", async () => {
  const sequence = [];
  const client = recorder({
    navigator: { locks: { async request(name, task) {
      sequence.push(name);
      await task();
      sequence.push("released");
    } } },
    storage: {
      async refreshAccountStorageKey(key) { sequence.push(key); return true; },
      async flushAccountStorageKey(key) { await Promise.resolve(); sequence.push("confirmed " + key); },
    },
  });
  await client.flush();
  assert.deepEqual(sequence, [earningsStorageKey + ":test-user", "holdings", earningsStorageKey, "confirmed " + earningsStorageKey, "released"]);
  assert.equal(client.writes.length, 1);
  client.unmount();
});

test("without Web Locks, a remote holdings change or pending revision prevents a stale earnings write", async () => {
  const client = recorder({ storage: {
    async refreshAccountStorageKey(key) {
      if (key === "holdings") client.stored.set("holdings", "updated in another window");
      return true;
    },
  } });
  await client.flush();
  assert.equal(client.writes.length, 0);
  client.unmount();
  const pending = recorder({ storage: { isAccountStorageKeyPending: (key) => key === earningsStorageKey } });
  await pending.flush();
  assert.equal(pending.writes.length, 0);
  pending.unmount();
});

test("a newer server observation is preserved when a slower window reloads", async () => {
  const newer = recordPortfolioEarnings({ version: 1, days: [] }, holdings, quotes, new Date("2026-10-09T07:00:00Z"));
  const client = recorder({ storage: {
    async refreshAccountStorageKey(key) {
      if (key === earningsStorageKey) client.stored.set(key, JSON.stringify(newer));
      return true;
    },
  } });
  await client.flush();
  await client.update(holdings, { "000001": { ...quotes["000001"], time: "14:58:00", price: 11 } });
  assert.equal(client.writes.length, 0);
  assert.equal(client.state.history.days[0].profit, 200);
  client.unmount();
});

test("a concurrent automatic earnings write rereads the server and verifies holdings again before recomputing", async () => {
  const earlier = recordPortfolioEarnings({ version: 1, days: [] }, holdings,
    { "000001": { ...quotes["000001"], time: "14:59:00", price: 11 } }, new Date("2026-10-09T06:59:00Z"));
  const sequence = [];
  let entry;
  const account = createAccountStorageClient(async (path, init) => {
    const key = new URL(path, "https://example.test").searchParams.get("key");
    if (init?.method === "PUT") {
      const body = JSON.parse(init.body);
      sequence.push("PUT " + body.revision);
      if (!entry) {
        entry = { key: earningsStorageKey, value: JSON.stringify(earlier), revision: 1, mutationId: "other-window" };
        return Response.json({ error: "其他窗口已更新" }, { status: 409 });
      }
      entry = { ...body, revision: body.revision + 1 };
      return Response.json({ userId: "test-user", entry });
    }
    if (key) sequence.push(key);
    return Response.json({ userId: "test-user", entries: entry && key === earningsStorageKey ? [entry] : [] });
  });
  await account.hydrate("test-user");
  const client = recorder({ account: account.storage, storage: {
    holdingsStorageKey,
    refreshAccountStorageKey: account.refreshKey, flushAccountStorageKey: account.flushKey,
    isAccountStorageKeyPending: account.isPending, getAccountStorageStatus: account.getStatus,
  } });
  await client.flush();
  await client.flush();
  assert.deepEqual(sequence, [holdingsStorageKey, earningsStorageKey, "PUT 0", earningsStorageKey, holdingsStorageKey, earningsStorageKey, "PUT 1"]);
  assert.equal(client.state.storageError, false);
  assert.equal(JSON.parse(entry.value).days[0].profit, 200);
  assert.equal(account.getStatus().pending, 0);
  assert.equal(account.listKeys()[0].conflict, false);
  client.unmount();
});
