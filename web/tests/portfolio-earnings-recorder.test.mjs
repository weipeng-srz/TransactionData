import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { earningsStorageKey, observePortfolioEarnings, recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";
import { earningsCapacityWarning, earningsStorageWarning, readEarningsHistory, serializeEarningsHistory } from "../app/lib/earningsStorage.ts";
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
function recorder({ initialHistory = null, hydrated = true, blockedStorage = false, storage = {}, navigator = {}, account, closed, environment } = {}) {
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
    earningsStorageKey, holdingsStorageKey: "holdings", observePortfolioEarnings, recordPortfolioEarnings,
    earningsCapacityWarning, earningsStorageWarning, readEarningsHistory, serializeEarningsHistory,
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
    useRef(current) {
      const index = cursor++;
      return slots[index] ??= { current };
    },
    useMemo(calculate, dependencies) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || !dependencies.every((value, i) => Object.is(value, previous.dependencies[i]))) {
        slots[index] = { dependencies, value: calculate() };
      }
      return slots[index].value;
    },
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
    ...environment,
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

test("visible minute ticks and page activation read remote finalization and withdrawal without a local quote or a write", async () => {
  const now = new Date("2026-10-09T07:00:00Z");
  const initialHistory = recordPortfolioEarnings({ version: 1, days: [] }, holdings, quotes, now, 1);
  const final = { ...quotes["000001"], verifiedCloseDate: "2026-10-09", fetchedAt: now.toISOString() };
  const close = recordPortfolioEarnings(initialHistory, holdings, { "000001": final }, now, 1);
  const revoked = recordPortfolioEarnings(close, holdings, { "000001": { ...final, crossCheck: { status: "conflict" } } }, now, 1);
  const doc = new EventTarget();
  let remote = close;
  let reads = 0;
  let blocked = false;
  const client = recorder({ initialHistory, environment: { document: doc }, storage: {
    isAccountStorageKeyPending: key => blocked && key === "holdings",
    async refreshAccountStorageKey(key) {
      reads++;
      assert.equal(key, earningsStorageKey);
      client.stored.set(key, serializeEarningsHistory(remote));
      return true;
    },
  } });
  await client.flush();
  await client.update(holdings, {});
  doc.hidden = true;
  await client.tick();
  doc.hidden = false;
  blocked = true;
  await client.tick();
  assert.equal(reads, 0);
  blocked = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.dispatchEvent(new Event("visibilitychange"));
  await client.flush();
  assert.equal(reads, 1);
  assert.deepEqual(client.state.history, close);
  remote = revoked;
  await client.tick();
  assert.deepEqual(client.state.history, revoked);
  assert.equal(reads, 2);
  assert.equal(client.writes.length, 0);
  client.unmount();
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(reads, 2);
});

test("a focus read cannot overwrite a pending edit or publish another account's history", async () => {
  const events = new EventTarget();
  const initialHistory = recordPortfolioEarnings({ version: 1, days: [] }, holdings, quotes, new Date("2026-10-09T07:00:00Z"));
  let release;
  let userId = "first";
  let pending = false;
  const client = recorder({ initialHistory, storage: {
    isAccountStorageKeyPending: key => pending && key === "holdings",
    getAccountStorageStatus: () => ({ userId }),
    refreshAccountStorageKey: () => new Promise(resolve => { release = resolve; }),
  }, environment: { window: Object.assign(events, { setInterval: () => 1, clearInterval() {} }) } });
  await client.flush();
  await client.update(holdings, {});
  client.stored.set(earningsStorageKey, JSON.stringify({ version: 1, days: [] }));
  events.dispatchEvent(new Event("focus"));
  pending = true;
  release(true);
  await client.flush();
  assert.deepEqual(client.state.history, initialHistory);
  pending = false;
  events.dispatchEvent(new Event("focus"));
  userId = "second";
  release(true);
  await client.flush();
  assert.deepEqual(client.state.history, initialHistory);
  assert.deepEqual(client.writes, []);
  client.unmount();
});

test("a failed or malformed refresh keeps the last readable calendar until recovery", async () => {
  const initialHistory = recordPortfolioEarnings({ version: 1, days: [] }, holdings, quotes, new Date("2026-10-09T07:00:00Z"));
  let response;
  const client = recorder({ initialHistory, storage: { async refreshAccountStorageKey(key) {
    if (!response) throw new Error("offline");
    client.stored.set(key, response);
    return true;
  } } });
  await client.flush();
  await client.update(holdings, {});
  await client.tick();
  assert.match(client.state.storageWarning, /暂时无法核对账户收益/);
  response = "{";
  await client.tick();
  assert.match(client.state.storageWarning, /格式异常/);
  assert.deepEqual(client.state.history, initialHistory);
  response = serializeEarningsHistory(initialHistory);
  await client.tick();
  assert.equal(client.state.storageError, false);
  assert.deepEqual(client.writes, []);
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

function priorAccountHistory(count) {
  const day = recordPortfolioEarnings({ version: 1, days: [] }, holdings, quotes, new Date("2026-10-09T07:00:00Z")).days[0];
  return { version: 1, days: Array.from({ length: count }, (_, i) => {
    const observedAt = new Date(Date.UTC(2026, 7, i + 1, 7)).toISOString();
    return { ...day, observedAt, date: observedAt.slice(0, 10) };
  }) };
}

function withAccount(account) {
  return recorder({ account: account.storage, storage: {
    holdingsStorageKey, getConfirmedAccountEntry: account.getConfirmedEntry,
    refreshAccountStorageKey: account.refreshKey, flushAccountStorageKey: account.flushKey,
    isAccountStorageKeyPending: account.isPending, getAccountStorageStatus: account.getStatus,
  } });
}

test("a migrated calendar can revoke a late conflict immediately between minute ticks", async () => {
  let wallClock = "2026-10-09T07:00:00Z";
  const client = recorder({ initialHistory: priorAccountHistory(31), environment: {
    Date: class extends Date { constructor(...values) { super(...(values.length ? values : [wallClock])); } },
  } });
  await client.flush();
  assert.equal(JSON.parse(client.stored.get(earningsStorageKey)).version, 2);
  const final = { ...quotes["000001"], verifiedCloseDate: "2026-10-09", fetchedAt: wallClock };
  await client.update(holdings, { "000001": final });
  wallClock = "2026-10-09T07:00:40Z";
  await client.update(holdings, { "000001": { ...final, fetchedAt: wallClock, crossCheck: { status: "conflict" } } });
  const saved = readEarningsHistory(client.stored.get(earningsStorageKey));
  assert.equal(saved.days.length, 32);
  assert.equal(saved.days.at(-1).priceIssue, true);
  assert.equal(saved.days.at(-1).profit, null);
  assert.equal(saved.days.at(-1).corrections[0].profit, 200);
  assert.equal(saved.days.at(-1).observedAt, new Date(wallClock).toISOString());
  const attempts = client.writes.length;
  await client.update(holdings, { "000001": final });
  assert.equal(client.writes.length, attempts);
  assert.equal(client.state.storageError, false);
  client.unmount();
});

test("a lost compact write receipt is retried with the same mutation before the next observation", async () => {
  const writes = [];
  let entry = { key: earningsStorageKey, value: serializeEarningsHistory(priorAccountHistory(32)), revision: 3, mutationId: "prior" };
  const account = createAccountStorageClient(async (path, init) => {
    const key = new URL(path, "https://example.test").searchParams.get("key");
    if (init?.method !== "PUT") return Response.json({ userId: "demo", entries: !key || key === earningsStorageKey ? [entry] : [] });
    const body = JSON.parse(init.body);
    writes.push(body);
    if (writes.length === 1) {
      entry = { ...body, revision: body.revision + 1 };
      throw new Error("response lost");
    }
    if (writes.length === 3) entry = { ...body, revision: body.revision + 1 };
    return Response.json({ userId: "demo", entry });
  });
  await account.hydrate("demo");
  const client = withAccount(account);
  await client.flush();
  assert.equal(client.state.storageError, true);
  assert.equal(account.isPending(earningsStorageKey), true);
  await client.update(holdings, { "000001": { ...quotes["000001"], price: 13 } });
  assert.equal(writes.length, 3);
  assert.deepEqual(writes[1], writes[0]);
  assert.notEqual(writes[2].mutationId, writes[1].mutationId);
  assert.equal(writes[2].revision, 4);
  assert.equal(readEarningsHistory(entry.value).days.at(-1).profit, 300);
  assert.equal(client.state.storageError, false);
  assert.equal(account.getStatus().pending, 0);
  client.unmount();
});

test("repeated 409s refresh both keys twice, keep the winning compact history, then retry on the next tick", async () => {
  const attempted = [];
  let positionsChecks = 0;
  let entry;
  const account = createAccountStorageClient(async (path, init) => {
    const key = new URL(path, "https://example.test").searchParams.get("key");
    if (key === holdingsStorageKey) positionsChecks++;
    if (init?.method === "PUT") {
      const body = JSON.parse(init.body);
      attempted.push(body.revision);
      if (attempted.length <= 3) {
        entry = { key: earningsStorageKey, revision: attempted.length, mutationId: "other-" + attempted.length,
          value: serializeEarningsHistory(priorAccountHistory(31 + attempted.length)) };
        return Response.json({ code: "ACCOUNT_DATA_CONFLICT" }, { status: 409 });
      }
      entry = { ...body, revision: body.revision + 1 };
      return Response.json({ userId: "demo", entry });
    }
    return Response.json({ userId: "demo", entries: key === earningsStorageKey && entry ? [entry] : [] });
  });
  await account.hydrate("demo");
  const client = withAccount(account);
  await client.flush();
  await client.flush();
  assert.deepEqual(attempted, [0, 1, 2]);
  assert.equal(positionsChecks, 3);
  assert.match(client.state.storageWarning, /其他窗口持续更新/);
  assert.equal(account.getConfirmedEntry(earningsStorageKey).value, entry.value);
  await client.tick();
  assert.deepEqual(attempted, [0, 1, 2, 3]);
  const saved = readEarningsHistory(entry.value);
  assert.deepEqual(saved.days.slice(0, 34), priorAccountHistory(34).days);
  assert.equal(saved.days.at(-1).profit, 200);
  assert.equal(client.state.storageError, false);
  client.unmount();
});

test("a damaged packed day or unavailable revision is never overwritten", async () => {
  const broken = JSON.parse(serializeEarningsHistory(priorAccountHistory(32)));
  broken.days[0].signature = 100;
  const client = recorder({ initialHistory: broken });
  await client.flush();
  assert.match(client.state.storageWarning, /格式异常/);
  assert.deepEqual(client.writes, []);
  assert.equal(client.stored.get(earningsStorageKey), JSON.stringify(broken));
  client.unmount();
  const unavailable = recorder({ storage: { refreshAccountStorageKey: async () => undefined } });
  await unavailable.flush();
  assert.match(unavailable.state.storageWarning, /尚未确认/);
  assert.deepEqual(unavailable.writes, []);
  unavailable.unmount();
});
