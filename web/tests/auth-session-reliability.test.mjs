import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as auth from "../app/lib/authClient.ts";
import * as access from "../app/lib/accessPolicy.ts";
import * as account from "../app/lib/accountStorage.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const key = "ticklens.watchlist.v1";
const edit = '[{"code":"600519","name":"测试"}]';
const person = (id) => ({ id, email: id + "@example.test", displayName: id, bio: "", createdAt: "2026-12-01", updatedAt: "2026-12-01" });
const session = (id) => Response.json({ user: id ? person(id) : null });
const compiled = ts.transpileModule(readFileSync(new URL("../app/components/AuthProvider.tsx", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

// Exercise the actual provider, auth client and in-memory account storage. Only
// hook scheduling, the window, router, broadcast channel and transport are fake.
async function openWorkspace(t, transport, hydrate) {
  account.clearAccountStorage();
  let cursor = 0, interval;
  const channel = { postMessage() {}, close() {} };
  const hooks = [], effects = [];
  const changed = (previous, deps) => !previous || deps.some((value, i) => !Object.is(value, previous.deps[i]));
  const react = {
    createContext: () => ({ Provider: "Context" }),
    Fragment: jsx.Fragment,
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = initial;
      return [hooks[index], (next) => { hooks[index] = typeof next === "function" ? next(hooks[index]) : next; }];
    },
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useMemo(fn, deps) {
      const index = cursor++;
      if (changed(hooks[index], deps)) hooks[index] = { deps, value: fn() };
      return hooks[index].value;
    },
    useEffect(fn, deps) {
      const index = cursor++;
      const previous = hooks[index];
      if (!changed(previous, deps)) return;
      hooks[index] = { deps };
      effects.push(() => { previous?.cleanup?.(); hooks[index].cleanup = fn(); });
    },
  };
  const router = { replace() {} };
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const window = Object.assign(new EventTarget(), {
    setInterval(callback) { interval = callback; }, clearInterval() {}, location: { pathname: "/account", search: "" },
  });
  globalThis.window = window;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith("/api/account-data?")) {
      const userId = new URL(url, "https://example.test").searchParams.get("userId");
      return hydrate ? hydrate(userId) : Response.json({ userId, entries: [] });
    }
    return transport(url, init);
  });
  t.after(() => {
    hooks.forEach((hook) => hook?.cleanup?.());
    account.clearAccountStorage();
    delete globalThis.window;
  });
  const imports = {
    "react/jsx-runtime": jsx, react,
    "next/navigation": { useRouter: () => router, usePathname: () => "/account" },
    "../lib/authClient": auth, "../lib/accountStorage": account, "../lib/accessPolicy": access,
    "./AccountSync": {}, "./Auth.module.css": { default: {} },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, require: (name) => imports[name], window, document, Error, Event, AbortController,
    BroadcastChannel: class { constructor() { return channel; } },
  });
  const render = () => {
    cursor = 0;
    const result = exports.default({ children: "private" });
    effects.splice(0).forEach((effect) => effect());
    return result.props;
  };
  render();
  await settle();
  return {
    current: () => render().value,
    hasBackup: () => JSON.stringify(render().children).includes("下载备份"),
    broadcast: () => channel.onmessage({ data: "session-changed" }),
    check: () => interval(),
    document,
  };
}

for (const stage of ["headers", "body"]) {
  test(`a stalled auth ${stage} times out even when fetch ignores abort, then a new check can succeed`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stalled = Promise.withResolvers();
    let signal, calls = 0;
    const ui = await openWorkspace(t, async (url, init) => {
      assert.equal(url, "/api/auth/me");
      if (++calls > 1) return session("B");
      signal = init.signal;
      return stage === "headers" ? stalled.promise : { ok: true, json: () => stalled.promise };
    });
    t.mock.timers.tick(20_000);
    await settle();
    assert.equal(ui.current().status, "error");
    assert.match(ui.current().error, /超时/);
    assert.equal(signal.aborted, true);
    await ui.current().refresh();
    stalled.resolve(stage === "headers" ? Response.json({}, { status: 401 }) : { user: person("A") });
    await settle();
    assert.equal(calls, 2);
    assert.equal(ui.current().user.id, "B");
  });
}

test("an interrupted save cannot sign out the replacement account and the backup stays with its owner", async (t) => {
  const save = Promise.withResolvers();
  let active = "A", logouts = 0;
  const ui = await openWorkspace(t, async (url) => {
    if (url === "/api/auth/me") return session(active);
    if (url === "/api/account-data") return save.promise;
    logouts++;
    return Response.json({ ok: true });
  });
  account.accountStorage.setItem(key, edit);
  const attempt = assert.rejects(ui.current().logout(), /变化|失效/);
  await settle();
  active = "B";
  save.resolve(Response.json({ code: "ACCOUNT_CHANGED" }, { status: 401 }));
  await attempt;
  await settle();
  assert.equal(logouts, 0);
  assert.equal(ui.current().user.id, "B");
  assert.equal(ui.hasBackup(), false);
  active = "A";
  await ui.current().refresh(true);
  assert.equal(ui.hasBackup(), true);
});

test("a pending logout suspends editing and a late response cannot clear a newer session", async (t) => {
  const out = Promise.withResolvers();
  const writes = [], logouts = [];
  let active = "A";
  const ui = await openWorkspace(t, async (url, init) => {
    if (url === "/api/auth/me") return session(active);
    if (url === "/api/auth/logout") {
      logouts.push(JSON.parse(init.body));
      return out.promise;
    }
    writes.push(init.body);
    return Response.json({});
  });
  const attempt = assert.rejects(ui.current().logout(), /变化|失效/);
  await settle();
  assert.equal(ui.current().status, "loading");
  assert.deepEqual(logouts, [{ userId: "A" }]);
  account.accountStorage.setItem(key, edit);
  ui.check();
  await settle();
  assert.equal(ui.current().status, "loading");
  assert.equal(account.getAccountStorageStatus().pending, 0);
  assert.equal(writes.length, 0);
  active = "B";
  ui.broadcast();
  await settle();
  out.resolve(Response.json({ ok: true }));
  await attempt;
  assert.equal(ui.current().user.id, "B");
  assert.equal(account.getAccountStorageStatus().userId, "B");
});

test("a hidden tab rechecks a session broadcast even while an old identity request is still pending", async (t) => {
  const old = Promise.withResolvers();
  let checks = 0;
  const ui = await openWorkspace(t, async () => {
    if (++checks === 2) return old.promise;
    return session(checks === 1 ? "A" : null);
  });
  ui.check();
  await settle();
  ui.document.visibilityState = "hidden";
  ui.broadcast();
  await settle();
  old.resolve(session("A"));
  await settle();
  assert.equal(checks, 3);
  assert.equal(ui.current().status, "guest");
  assert.equal(account.getAccountStorageStatus().userId, null);
});

test("repeated 401s during account hydration allow one immediate recheck and leave manual retry available", async (t) => {
  let checks = 0, loads = 0, rejected = true;
  const ui = await openWorkspace(t, async () => {
    if (++checks > 3) throw new Error("too many session checks");
    return session("A");
  }, (userId) => {
    loads++;
    return rejected ? Response.json({}, { status: 401 }) : Response.json({ userId, entries: [] });
  });
  assert.equal(checks, 2);
  assert.equal(loads, 2);
  assert.equal(ui.current().status, "error");
  assert.match(ui.current().error, /重新加载/);
  rejected = false;
  await ui.current().refresh();
  assert.equal(ui.current().user.id, "A");
  assert.equal(account.getAccountStorageStatus().phase, "ready");
});

test("a cookie change during hydration can recover the new account on the first recheck", async (t) => {
  let checks = 0;
  const ui = await openWorkspace(t, async () => session(++checks === 1 ? "A" : "B"),
    (userId) => userId === "A" ? Response.json({}, { status: 401 }) : Response.json({ userId, entries: [] }));
  assert.equal(checks, 2);
  assert.equal(ui.current().user.id, "B");
  assert.equal(account.getAccountStorageStatus().userId, "B");
});

test("a malformed session check is an error, not a logout, while a 401 ends the session without looping", async (t) => {
  let checks = 0;
  const ui = await openWorkspace(t, async () => {
    const check = ++checks;
    if (check === 1) return Response.json({});
    if (check === 2) return session("A");
    if (check === 3) return Response.json({ user: {} });
    if (check === 4) return Response.json({}, { status: 401 });
    throw new Error("unexpected session check");
  });
  assert.equal(ui.current().status, "error");
  await ui.current().refresh();
  await assert.rejects(ui.current().refresh(), /无效响应/);
  assert.equal(ui.current().user.id, "A");
  assert.equal(account.getAccountStorageStatus().userId, "A");
  await ui.current().refresh();
  await settle();
  assert.equal(checks, 4);
  assert.equal(ui.current().status, "guest");
});

test("a conflicting save keeps the current workspace editable and prevents logout", async (t) => {
  const paths = [];
  const ui = await openWorkspace(t, async (url) => {
    paths.push(url);
    if (url === "/api/auth/me") return session("A");
    return Response.json({ error: "版本冲突" }, { status: 409 });
  });
  account.accountStorage.setItem(key, edit);
  await assert.rejects(ui.current().logout(), /冲突/);
  assert.deepEqual(paths, ["/api/auth/me", "/api/account-data"]);
  assert.equal(ui.current().status, "authenticated");
  assert.equal(account.getAccountStorageStatus().pending, 1);
  assert.equal(account.accountStorage.getItem(key), edit);
});

test("a lost logout acknowledgement triggers a fresh identity check before editing resumes", async (t) => {
  const paths = [];
  const ui = await openWorkspace(t, async (url) => {
    paths.push(url);
    if (url === "/api/auth/me") return session("A");
    return Response.json({});
  });
  await assert.rejects(ui.current().logout(), /无效响应/);
  assert.deepEqual(paths, ["/api/auth/me", "/api/auth/logout", "/api/auth/me"]);
  assert.equal(ui.current().status, "authenticated");
  assert.equal(account.getAccountStorageStatus().phase, "ready");
  assert.equal(account.getAccountStorageStatus().userId, "A");
});

test("a confirmed save precedes logout and releases the private workspace", async (t) => {
  const paths = [];
  const ui = await openWorkspace(t, async (url, init) => {
    paths.push(url);
    if (url === "/api/auth/me") return session("A");
    if (url === "/api/account-data") {
      const input = JSON.parse(init.body);
      return Response.json({ userId: input.userId, entry: { ...input, revision: input.revision + 1 } });
    }
    return Response.json({ ok: true });
  });
  account.accountStorage.setItem(key, edit);
  await ui.current().logout();
  assert.deepEqual(paths, ["/api/auth/me", "/api/account-data", "/api/auth/logout"]);
  assert.equal(ui.current().status, "guest");
  assert.equal(account.getAccountStorageStatus().userId, null);
});
