import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import * as security from "../app/lib/security.ts";
import * as watchlist from "../app/lib/watchlist.ts";
import * as lookupError from "../app/lib/stockLookupError.ts";
import * as mobileNavigation from "../app/lib/mobileNavigation.ts";
import * as requestDeadline from "../app/lib/requestDeadline.ts";
import * as cnMarketValidation from "../app/lib/cnMarketValidation.ts";
import * as usFundProfiles from "../app/lib/usFundProfiles.ts";
import * as workspaceNavigation from "../app/lib/workspaceNavigation.ts";

const compiled = ts.transpileModule(readFileSync(new URL("../app/components/SiteBanner.tsx", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const watchlistHook = ts.transpileModule(readFileSync(new URL("../app/hooks/useWatchlistPosition.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function bannerHarness({ mobile = true, scrollY = 0, user = { displayName: "测试", email: "test@example.test" }, syncStatus = "ready", fetchStock } = {}) {
  const slots = [];
  const effects = [];
  const frames = new Map();
  const timers = new Map();
  const listeners = new Map();
  const mediaListeners = new Set();
  const nodes = new WeakMap();
  const requests = [];
  const opened = [];
  const storage = new Map();
  const document = { activeElement: null, querySelectorAll: () => [], getElementById: () => null };
  let cursor = 0;
  let nextId = 0;
  let dirty = true;
  let tree;
  let modalOpen = false;
  class FakeNode {
    children = [];
    closest() { return null; }
    focus(options) { document.activeElement = this; this.focusOptions = options; }
    contains(target) { return target === this || this.children.some((child) => child.contains(target)); }
  }
  const addListener = (name, callback) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(callback);
  };
  const removeListener = (name, callback) => listeners.get(name)?.delete(callback);
  const media = {
    matches: mobile,
    addEventListener(_name, callback) { mediaListeners.add(callback); },
    removeEventListener(_name, callback) { mediaListeners.delete(callback); },
  };
  const window = {
    scrollY,
    matchMedia: () => media,
    addEventListener: addListener,
    removeEventListener: removeListener,
    requestAnimationFrame(callback) { frames.set(++nextId, callback); return nextId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(callback) { timers.set(++nextId, callback); return nextId; },
    clearTimeout(id) { timers.delete(id); },
    dispatchEvent(event) { listeners.get(event.type)?.forEach((callback) => callback(event)); },
    location: { pathname: "/", search: "", assign: (url) => opened.push(url) },
  };
  document.addEventListener = addListener;
  document.removeEventListener = removeListener;
  document.querySelectorAll = selector => modalOpen && selector.includes(modalOpen) ? [{ getClientRects: () => [1] }] : [];
  const changed = (previous, deps) => !previous || deps.some((value, index) => !Object.is(value, previous.deps[index]));
  const hooks = {
    useMemo: callback => callback(),
    useSyncExternalStore: (_, snapshot) => snapshot(),
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (update) => {
        const value = typeof update === "function" ? update(slots[index]) : update;
        if (!Object.is(value, slots[index])) { slots[index] = value; dirty = true; }
      }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useCallback(callback, deps) {
      const index = cursor++;
      if (changed(slots[index], deps)) slots[index] = { value: callback, deps: [...deps] };
      return slots[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (changed(previous, deps)) {
        slots[index] = { deps: [...deps], cleanup: previous?.cleanup };
        effects.push(() => { slots[index].cleanup?.(); slots[index].cleanup = effect(); });
      }
    },
  };
  const exports = {};
  const watchlistActions = {};
  const context = {
    exports, window, document, Node: FakeNode, AbortController, Error, Date,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    async fetch(url, options) {
      requests.push({ url, ...options });
      return fetchStock ? fetchStock(url, options) : { ok: true, json: async () => url.includes("us-stock") ? { code: "AAPL", name: "Apple", market: "US" } : { code: "600519", name: "贵州茅台", market: "CN" } };
    },
    require(name) {
      if (name === "./AppSelect") return { AppSelect: "AppSelect", SelectOption: "SelectOption" };
      if (name === "react") return hooks;
      if (name === "react/jsx-runtime") return jsxRuntime;
      if (name === "next/link") return { default: "a" };
      if (name.endsWith(".css")) return { default: new Proxy({}, { get: (_, key) => key }) };
      if (name === "./AuthProvider") return { useAuth: () => ({ user, syncStatus }) };
      if (name === "../lib/accountStorage") return { accountStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) } };
      if (name === "../lib/security") return security;
      if (name === "../lib/watchlist") return watchlist;
      if (name === "../hooks/useWatchlistPosition") return watchlistActions;
      if (name === "../lib/stockLookupError") return lookupError;
      if (name === "../lib/requestDeadline") return requestDeadline;
      if (name === "../lib/cnMarketValidation") return cnMarketValidation;
      if (name === "../lib/usFundProfiles") return usFundProfiles;
      if (name === "../lib/workspaceNavigation") return workspaceNavigation;
      if (name === "../lib/mobileNavigation") return mobileNavigation;
      throw new Error(`Unexpected dependency ${name}`);
    },
  };
  vm.runInNewContext(watchlistHook, { ...context, exports: watchlistActions });
  vm.runInNewContext(compiled, context);
  function elements(root) {
    if (!root || typeof root !== "object") return [];
    if (Array.isArray(root)) return root.flatMap((child) => elements(child));
    return [root, ...elements(root.props?.children)];
  }
  function attach(root) {
    if (!root || typeof root !== "object") return [];
    if (Array.isArray(root)) return root.flatMap(attach);
    const children = attach(root.props?.children);
    const ref = root.props?.ref;
    if (!ref) return children;
    if (!nodes.has(ref)) nodes.set(ref, new FakeNode());
    ref.current = nodes.get(ref);
    ref.current.children = children;
    return [ref.current];
  }
  function settle() {
    let turns = 0;
    while (dirty || effects.length || frames.size) {
      assert.ok(turns++ < 30, "banner hooks must converge");
      if (dirty) {
        dirty = false;
        cursor = 0;
        tree = exports.default({ activePage: "stock", appearance: "light", onToggleAppearance() {}, onOpenStock: (code) => opened.push(code) });
        attach(tree);
      }
      effects.splice(0).forEach((effect) => effect());
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback());
    }
    return tree;
  }
  const find = (predicate) => { const element = elements(tree).find(predicate); assert.ok(element, "expected banner element exists"); return element; };
  const byLabel = (label) => find((element) => element.props?.["aria-label"] === label);
  const input = () => find((element) => element.type === "input");
  const fire = (name, event = {}) => { listeners.get(name)?.forEach((callback) => callback(event)); settle(); };
  settle();
  return {
    document, window, requests, opened, storage, frames, timers, listeners, mediaListeners, elements: () => elements(tree), find, byLabel, input,
    header: () => find((element) => element.type === "header").props,
    click(label) { byLabel(label).props.onClick(); settle(); },
    change(value) { input().props.onChange({ target: { value } }); settle(); },
    scroll(value) { window.scrollY = value; fire("scroll"); },
    resize(isMobile) { media.matches = isMobile; mediaListeners.forEach((callback) => callback()); settle(); },
    setModal(value) { modalOpen = value; },
    key(key, modifiers = {}) {
      const event = { key, preventDefault() { this.defaultPrevented = true; }, ...modifiers };
      fire("keydown", event);
      return event;
    },
    dispatch: fire,
    settle,
    async complete() { await new Promise(setImmediate); settle(); },
    async suggest() { const callbacks = [...timers.values()]; timers.clear(); await Promise.all(callbacks.map((callback) => callback())); settle(); },
    unmount() { slots.forEach((slot) => slot?.cleanup?.()); },
  };
}

test("mobile banner collapses after 96px and returns only at 24px without threshold flicker", () => {
  const harness = bannerHarness();
  assert.equal(harness.header()["data-compact"], false);
  for (const position of [24, 80, 96]) { harness.scroll(position); assert.equal(harness.header()["data-compact"], false); }
  harness.scroll(97);
  assert.equal(harness.header()["data-compact"], true);
  for (const position of [96, 80, 25]) { harness.scroll(position); assert.equal(harness.header()["data-compact"], true); }
  harness.scroll(24);
  assert.equal(harness.header()["data-compact"], false);
  harness.unmount();
});

test("deep mobile entry is compact while desktop scrolling and breakpoint changes preserve desktop mode", () => {
  const harness = bannerHarness({ scrollY: 300 });
  assert.equal(harness.header()["data-compact"], true);
  harness.click("搜索股票");
  assert.equal(harness.header()["data-search-open"], true);
  harness.resize(false);
  assert.equal(harness.header()["data-compact"], false);
  assert.equal(harness.header()["data-search-open"], false);
  harness.scroll(500);
  assert.equal(harness.header()["data-compact"], false);
  harness.resize(true);
  assert.equal(harness.header()["data-compact"], true);
  assert.equal(harness.header()["data-search-open"], false);
  harness.unmount();
});

test("mobile search opens with input focus and closes through button, backdrop and Escape", () => {
  const harness = bannerHarness();
  for (const close of [() => harness.click("关闭股票搜索"), () => harness.click("收起股票搜索"), () => harness.key("Escape")]) {
    harness.click("搜索股票");
    assert.equal(harness.header()["data-search-open"], true);
    assert.equal(harness.byLabel("搜索股票").props["aria-expanded"], true);
    assert.equal(harness.document.activeElement, harness.input().props.ref.current);
    assert.equal(harness.document.activeElement.focusOptions.preventScroll, true);
    close();
    assert.equal(harness.header()["data-search-open"], false);
    assert.equal(harness.document.activeElement, harness.byLabel("搜索股票").props.ref.current);
  }
  harness.unmount();
});

test("search shortcuts respect IME and active modal, and custom open-search focuses the input", () => {
  const harness = bannerHarness();
  harness.key("k", { ctrlKey: true, isComposing: true });
  assert.equal(harness.header()["data-search-open"], false);
  for (const modal of ['[aria-modal="true"]', 'dialog[open]']) {
    harness.setModal(modal);
    harness.key("k", { metaKey: true });
    assert.equal(harness.header()["data-search-open"], false);
  }
  harness.setModal(false);
  assert.equal(harness.key("k", { ctrlKey: true }).defaultPrevented, true);
  assert.equal(harness.header()["data-search-open"], true);
  harness.click("关闭股票搜索");
  harness.dispatch("trendsight:open-search");
  assert.equal(harness.header()["data-search-open"], true);
  harness.input().props.onCompositionStart();
  harness.key("Escape");
  assert.equal(harness.header()["data-search-open"], true);
  harness.input().props.onCompositionEnd();
  harness.key("Escape");
  assert.equal(harness.header()["data-search-open"], false);
  harness.unmount();
});

test("mobile search opens a US stock with its market route key and closes the panel", async () => {
  const harness = bannerHarness();
  harness.click("搜索股票");
  harness.change("AAPL");
  harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  await harness.complete();
  assert.deepEqual(harness.opened, ["US:AAPL"]);
  assert.equal(harness.requests[0].url, "/api/us-stock-lookup");
  assert.equal(harness.header()["data-search-open"], false);
  assert.equal(harness.input().props.value, "");
  harness.unmount();
});

test("search errors keep the mobile panel open with readable feedback and enable retry", async () => {
  const harness = bannerHarness({ fetchStock: async () => ({ ok: false, json: async () => ({ error: "股票查询失败" }) }) });
  harness.click("搜索股票");
  harness.change("AAPL");
  harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  await harness.complete();
  assert.equal(harness.header()["data-search-open"], true);
  assert.equal(harness.input().props.readOnly, false);
  assert.equal(harness.opened.length, 0);
  const status = harness.find((element) => element.props?.role === "status");
  assert.ok(status.props.children.length > 0);
  assert.match(status.props.className, /searchError/);
  harness.unmount();
});

test("closing search aborts pending suggestions and prevents late result reopening", async () => {
  let finish;
  const harness = bannerHarness({ fetchStock: () => new Promise((resolve) => { finish = resolve; }) });
  harness.click("搜索股票");
  harness.change("AAPL");
  const pending = harness.suggest();
  await harness.complete();
  harness.click("关闭股票搜索");
  assert.equal(harness.requests[0].signal.aborted, true);
  finish({ ok: true, json: async () => ({ code: "AAPL", name: "Apple", market: "US" }) });
  await pending;
  assert.equal(harness.header()["data-search-open"], false);
  assert.equal(harness.elements().some((element) => element.props?.role === "dialog"), false);
  harness.unmount();
});

test("authenticated search retains adding a suggestion to account watchlist", async () => {
  const harness = bannerHarness();
  harness.click("搜索股票");
  harness.change("AAPL");
  await harness.suggest();
  const add = harness.find((element) => element.type === "button" && element.props.children?.[0] === "＋ 添加自选");
  add.props.onClick();
  await harness.complete();
  const saved = JSON.parse(harness.storage.get("ticklens.watchlist.v1"));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].code, "AAPL");
  assert.equal(saved[0].market, "US");
  assert.equal(harness.header()["data-search-open"], true);
  harness.unmount();
});

test("both actions show the exact keyboard target and type, Escape preserves input and Enter follows that target", async () => {
  const harness = bannerHarness({ fetchStock: async () => ({ ok: true, json: async () => [
    { code: "AAPL", name: "Apple" }, { code: "AAPLU", name: "Daily AAPL ETF" },
  ] }) });
  const move = key => {
    harness.input().props.onKeyDown({ key, nativeEvent: {}, preventDefault() {} });
    harness.settle();
  };
  const actions = target => {
    for (const text of ["查看个股", "＋ 添加自选"]) {
      const button = harness.find(element => element.type === "button" && element.props.children?.[0] === text);
      assert.equal(button.props.children[1].props.children.trim(), target);
      assert.equal(button.props["aria-label"], undefined, "button name must come from visible text");
    }
  };
  harness.click("搜索股票");
  harness.change("AAPL");
  await harness.suggest();
  actions("AAPL · 证券类型待核验");
  move("ArrowDown");
  actions("AAPLU · ETF");
  move("ArrowUp");
  actions("AAPL · 证券类型待核验");
  harness.key("Escape");
  assert.equal(harness.input().props.value, "AAPL");
  harness.click("搜索股票");
  await harness.suggest();
  move("ArrowDown");
  harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  await harness.complete();
  assert.deepEqual(harness.opened, ["US:AAPLU"]);
  harness.unmount();
});

test("a duplicate lookup is a no-op until an existing candidate is explicitly pinned", async () => {
  const harness = bannerHarness();
  const key = "ticklens.watchlist.v1";
  const addedAt = "2026-01-01T00:00:00.000Z";
  const first = { code: "600519", name: "贵州茅台", addedAt };
  const apple = { code: "AAPL", name: "苹果", market: "US", currency: "USD", addedAt };
  const original = JSON.stringify([first, apple]);
  harness.storage.set(key, original);
  harness.click("搜索股票");
  harness.change("AAPL");
  harness.click("添加自选股");
  await harness.complete();
  assert.equal(harness.storage.get(key), original);
  harness.change("AAPL");
  await harness.suggest();
  harness.find(node => node.props?.children?.[0] === "置顶").props.onClick();
  await harness.complete();
  assert.deepEqual(JSON.parse(harness.storage.get(key)), [apple, first]);
  harness.change("AAPL");
  await harness.suggest();
  assert.equal(harness.find(node => node.props?.children?.[0] === "已在自选首位").props.disabled, true);
  harness.unmount();
});

test("watchlist entry adds any candidate directly or with Shift+Enter, once even on a double click", async () => {
  for (const keyboard of [false, true]) {
    const harness = bannerHarness({ fetchStock: async () => ({ ok: true, json: async () => [
      { code: "AAPL", name: "苹果" }, { code: "AAPLU", name: "Daily AAPL ETF" },
    ] }) });
    harness.dispatch("trendsight:open-search", { detail: { watchlist: true } });
    harness.change("AAPL");
    await harness.suggest();
    const add = harness.byLabel("将 AAPLU · ETF 加入自选");
    if (keyboard) {
      harness.input().props.onKeyDown({ key: "ArrowDown", nativeEvent: {}, preventDefault() {} });
      harness.settle();
      harness.input().props.onKeyDown({ key: "Enter", shiftKey: true, nativeEvent: {}, preventDefault() {} });
    } else {
      add.props.onClick();
      add.props.onClick();
    }
    await harness.complete();
    assert.deepEqual(JSON.parse(harness.storage.get("ticklens.watchlist.v1")).map(security.stockStorageKey), ["US:AAPLU"]);
    assert.deepEqual(harness.opened, []);
    assert.equal(harness.requests.length, 1);
    assert.match(harness.find(element => element.props.role === "status").props.children, /AAPLU.*已加入自选/);
    harness.unmount();
  }
});

test("guest navigation and mobile avatar preserve authentication boundaries", () => {
  const harness = bannerHarness({ user: null });
  assert.equal(harness.byLabel("登录").props.href, "/login");
  const destinations = harness.elements().map((element) => element.props?.href).filter(Boolean);
  assert.ok(destinations.includes("/register"));
  for (const route of ["/account", "/screener", "/review", "/global-markets"]) assert.equal(destinations.includes(route), false);
  assert.equal(harness.elements().some((element) => element.props?.["aria-label"] === "添加自选股"), false);
  harness.unmount();
});

test("unmount cancels scheduled work, aborts lookup and removes banner subscriptions", async () => {
  let finish;
  const harness = bannerHarness({ fetchStock: () => new Promise((resolve) => { finish = resolve; }) });
  harness.change("AAPL");
  const pending = harness.suggest();
  await harness.complete();
  harness.unmount();
  assert.equal(harness.requests[0].signal.aborted, true);
  assert.equal(harness.frames.size, 0);
  assert.equal(harness.timers.size, 0);
  assert.equal(harness.mediaListeners.size, 0);
  for (const callbacks of harness.listeners.values()) assert.equal(callbacks.size, 0);
  finish({ ok: true, json: async () => ({ code: "AAPL", name: "Apple", market: "US" }) });
  await pending;
});

test("closing mobile search or pressing Escape cancels submitted lookups, including late watchlist writes", async () => {
  for (const mode of ["open", "add"]) {
    let finish;
    const harness = bannerHarness({ fetchStock: () => new Promise((resolve) => { finish = resolve; }) });
    harness.click("搜索股票");
    harness.change("AAPL");
    if (mode === "open") harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
    else harness.click("添加自选股");
    await harness.complete();
    assert.equal(harness.input().props.readOnly, true);
    if (mode === "open") harness.click("关闭股票搜索");
    else harness.key("Escape");
    assert.equal(harness.requests[0].signal.aborted, true);
    finish({ ok: true, json: async () => [{ code: "AAPL", name: "Apple" }] });
    await harness.complete();
    assert.equal(harness.opened.length, 0);
    assert.equal(harness.storage.size, 0);
    assert.equal(harness.input().props.readOnly, false);
    assert.equal(harness.header()["data-search-open"], false);
    harness.unmount();
  }
});

test("a lone approximate code cannot silently open a different stock or enter the watchlist", async () => {
  for (const query of ["000001", "US:AAP", "AAP"]) {
    const harness = bannerHarness();
    harness.click("搜索股票");
    harness.change(query);
    await harness.suggest();
    const candidate = () => harness.find((element) => element.props?.["aria-pressed"] !== undefined);
    assert.equal(candidate().props["aria-pressed"], false);
    harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
    await harness.complete();
    assert.deepEqual(harness.opened, []);
    harness.click("添加自选股");
    await harness.complete();
    assert.equal(harness.storage.size, 0);
    assert.equal(harness.requests.length, 1);
    candidate().props.onClick();
    harness.settle();
    assert.equal(candidate().props["aria-pressed"], true);
    harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
    await harness.complete();
    assert.deepEqual(harness.opened, [query === "000001" ? "600519" : "US:AAPL"]);
    harness.unmount();
  }
});

test("unavailable markets are named and partial results require a deliberate selection", async () => {
  const harness = bannerHarness({ fetchStock: async (url) => url.includes("us-stock")
    ? { ok: false, status: 502, json: async () => ({ error: "code lookup failed" }) }
    : { ok: true, json: async () => [{ code: "600519", name: "贵州茅台" }] } });
  harness.click("搜索股票");
  harness.change("茅台");
  harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  await harness.complete();
  assert.deepEqual(harness.opened, []);
  assert.ok(harness.elements().some((item) => /美股.*暂不可用/.test(String(item.props?.children))));
  assert.equal(harness.timers.size, 0, "submitting an ambiguous query must not start a second automatic request");
  harness.find((item) => item.props?.["aria-pressed"] === false).props.onClick();
  harness.settle();
  harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  await harness.complete();
  assert.deepEqual(harness.opened, ["600519"]);
  assert.equal(harness.requests.length, 2);
  harness.unmount();
});

test("search keeps exact mainland code prefixes, suffixes and leading zeros in the A-share lookup", async () => {
  for (const query of ["sz000001", "000001.SZ", "000001"]) {
    const harness = bannerHarness({ fetchStock: async () => ({ ok: true, json: async () => [{ code: "000001", name: "平安银行" }] }) });
    harness.change(query);
    harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
    await harness.complete();
    assert.deepEqual(harness.opened, ["000001"]);
    assert.deepEqual(harness.requests.map(({ url }) => url), ["/api/local-stock-lookup"]);
    assert.deepEqual(JSON.parse(harness.requests[0].body), { query: "000001", multiple: true });
    harness.unmount();
  }
});

test("HTTP outages and invalid payloads do not masquerade as zero matches", async () => {
  for (const response of [
    { ok: false, status: 503, json: async () => ({ error: "Service unavailable" }) },
    { ok: true, json: async () => { throw new SyntaxError("invalid JSON"); } },
    { ok: true, json: async () => [{ code: "AAPL", name: "Apple", market: "CN" }] },
  ]) {
    const harness = bannerHarness({ fetchStock: async () => response });
    harness.change("AAPL");
    await harness.suggest();
    assert.equal(harness.find((item) => item.props?.role === "status").props.children, lookupError.stockLookupUnavailableMessage);
    assert.equal(harness.opened.length, 0);
    harness.unmount();
  }
});

test("an exact ticker remains keyboard navigable while composition and hidden workspaces ignore shortcuts", async () => {
  const harness = bannerHarness({ fetchStock: async () => ({ ok: true, json: async () => [
    { code: "AAPL", name: "Apple" }, { code: "AAPU", name: "Daily AAPL ETF" },
  ] }) });
  const form = harness.byLabel("快速搜索股票").props.ref.current;
  form.closest = () => ({ hidden: true });
  harness.key("k", { ctrlKey: true });
  assert.equal(harness.header()["data-search-open"], false);
  form.closest = () => null;
  harness.click("搜索股票");
  harness.change("aapl");
  await harness.suggest();
  const selected = () => harness.find((item) => item.props?.["aria-pressed"] === true).props.id;
  const down = () => {
    harness.input().props.onKeyDown({ key: "ArrowDown", nativeEvent: {}, preventDefault() {} });
    harness.settle();
  };
  assert.equal(selected(), "site-stock-results-stock-0");
  harness.input().props.onCompositionStart();
  down();
  assert.equal(selected(), "site-stock-results-stock-0");
  harness.input().props.onCompositionEnd();
  down();
  assert.equal(selected(), "site-stock-results-stock-1");
  harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  await harness.complete();
  assert.deepEqual(harness.opened, ["US:AAPU"]);
  assert.equal(harness.requests.length, 1);
  harness.unmount();
});

test("a stalled response body releases search after 15 seconds and allows retry", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let stalled = true;
  const harness = bannerHarness({ fetchStock: async () => ({
    ok: true, json: async () => stalled ? new Promise(() => {}) : [{ code: "AAPL", name: "Apple" }],
  }) });
  harness.change("AAPL");
  const submit = () => harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  submit();
  await harness.complete();
  context.mock.timers.tick(14_999);
  await harness.complete();
  assert.equal(harness.input().props.readOnly, true);
  context.mock.timers.tick(1);
  await harness.complete();
  assert.equal(harness.requests[0].signal.aborted, true);
  assert.equal(harness.input().props.readOnly, false);
  assert.equal(harness.find((item) => item.props?.role === "status").props.children, lookupError.stockLookupUnavailableMessage);
  stalled = false;
  submit();
  await harness.complete();
  assert.deepEqual(harness.opened, ["US:AAPL"]);
  harness.unmount();
});

test("guest examples open both markets directly and the search action uses the shared banner", () => {
  const source = readFileSync(new URL("../app/components/GuestHome.tsx", import.meta.url), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const harness = bannerHarness({ user: null });
  const exports = {};
  const imports = {
    "react/jsx-runtime": jsxRuntime,
    "next/link": { default: "a" },
    "./AppearanceProvider": { useAppearance: () => ({ appearance: "light" }) },
    "./SiteBanner": { default: "header" },
    "./GuestHome.module.css": { default: {} },
  };
  vm.runInNewContext(output, { exports, window: harness.window, Event, require: (name) => imports[name] });
  const routes = [];
  const tree = exports.default({ onOpenStock: (code) => routes.push(code) });
  const nodes = (node) => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  const elements = nodes(tree);
  elements.find((item) => item.props["aria-keyshortcuts"]).props.onClick();
  harness.settle();
  assert.equal(harness.header()["data-search-open"], true);
  const examples = elements.find((item) => item.props["aria-label"] === "股票查询示例");
  for (const item of nodes(examples).filter((item) => item.type === "button")) item.props.onClick();
  assert.deepEqual(routes, ["600519", "000001", "US:AAPL", "US:NVDA"]);
  assert.deepEqual(elements.filter((item) => item.type === "a").map((item) => item.props.href), ["/login", "/register"]);
  harness.unmount();
});

test("account sync changes leave the banner controls in place without a status badge", () => {
  for (const mobile of [false, true]) {
    for (const syncStatus of ["idle", "loading", "ready", "saving", "error"]) {
      const harness = bannerHarness({ mobile, syncStatus });
      const actions = harness.find((item) => item.props?.className === "bannerActions");
      const controls = Array.from(actions.props.children).filter(Boolean);
      assert.deepEqual(controls, [harness.byLabel("个人中心"), harness.byLabel("切换到深色外观")]);
      harness.unmount();
    }
  }
});

test("explicit market conflicts and invalid US identifiers never reach the wrong lookup", async () => {
  for (const [market, query] of [["US", "600519"], ["CN", "US:AAPL"], ["all", "US:000001"]]) {
    const harness = bannerHarness();
    harness.byLabel("搜索市场").props.onChange({ target: { value: market } });
    harness.change(query);
    await harness.suggest();
    assert.equal(harness.requests.length, 0);
    assert.match(harness.find((item) => item.props?.role === "status").props.children, /不符|有效的美股代码/);
    harness.unmount();
  }
});

test("a conflicting CN venue or unsupported Beijing venue is not stripped or routed to a US security", async () => {
  for (const query of ["sh000001", "000001.SH", "600519.SZ", "sz600519", "sh600519.SZ", "bj920001", "920001.BJ", "920001", "430047", "831087", "399001"]) {
    const harness = bannerHarness();
    harness.change(query);
    harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
    await harness.complete();
    assert.equal(harness.requests.length, 0, query);
    assert.equal(harness.opened.length, 0, query);
    assert.match(harness.find((item) => item.props?.role === "status").props.children, /交易所|沪深/);
    harness.unmount();
  }
});

test("candidate security types use the same fund identification as the stock page", async () => {
  const harness = bannerHarness({ fetchStock: async () => ({ ok: true, json: async () => [
    { code: "NFLX", name: "Netflix Inc.", exchange: "Nasdaq" },
    { code: "QQQ", name: "Invesco QQQ Trust", exchange: "Nasdaq" },
    { code: "EXAMPLE", name: "Sample ETF" },
  ] }) });
  harness.change("NFLX");
  await harness.suggest();
  const captions = harness.elements().filter((item) => item.type === "small" && Array.isArray(item.props.children)).map((item) => item.props.children.join(""));
  assert.match(captions[0], /Nasdaq · 证券类型待核验 · USD/);
  assert.match(captions[1], /Nasdaq · ETF · USD/);
  assert.match(captions[2], /交易所未提供 · ETF · USD/);
  harness.unmount();
});

test("a fuzzy name needs confirmation even when the lookup returned a single stock", async () => {
  const harness = bannerHarness({ fetchStock: async (url) => ({ ok: true, json: async () => url.includes("us-stock") ? [] : [{ code: "000001", name: "平安银行" }] }) });
  harness.change("平安");
  await harness.suggest();
  assert.equal(harness.byLabel("添加自选股").props.disabled, true);
  harness.find((item) => item.props?.["aria-pressed"] === false).props.onClick();
  harness.settle();
  assert.equal(harness.byLabel("添加自选股").props.disabled, false);
  harness.change("平安银行");
  await harness.suggest();
  assert.equal(harness.byLabel("添加自选股").props.disabled, false);
  harness.unmount();
});

test("late results from a retained portfolio cannot navigate back or write after a new selection", async () => {
  for (const event of ["trendsight:workspace-navigation", "popstate"]) {
    for (const action of ["open", "add"]) {
      let finish;
      const harness = bannerHarness({ mobile: false, fetchStock: () => new Promise((resolve) => { finish = resolve; }) });
      harness.change("AAPL");
      if (action === "open") harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
      else harness.click("添加自选股");
      await harness.complete();
      harness.window.location.search = "?stock=600519";
      harness.dispatch(event);
      harness.byLabel("快速搜索股票").props.ref.current.closest = () => ({ hidden: true });
      finish({ ok: true, json: async () => [{ code: "AAPL", name: "Apple" }] });
      await harness.complete();
      assert.equal(harness.requests[0].signal.aborted, true);
      assert.deepEqual(harness.opened, []);
      assert.equal(harness.storage.size, 0);
      assert.equal(harness.input().props.readOnly, false);
      harness.unmount();
    }
  }
});

test("guest market shortcuts scope the existing search while the keyboard shortcut keeps the scope", () => {
  const harness = bannerHarness({ user: null });
  const filter = () => harness.find(node => node.props?.["aria-label"] === "搜索市场").props.value;
  for (const market of ["US", "CN"]) {
    harness.window.dispatchEvent({ type: "trendsight:open-search", detail: { market } });
    harness.settle();
    assert.equal(filter(), market);
    assert.equal(harness.header()["data-search-open"], true);
  }
  harness.window.dispatchEvent({ type: "trendsight:open-search", detail: { market: "OTHER" } });
  harness.settle();
  assert.equal(filter(), "CN");
  harness.unmount();
});

test("composition drafts never start ticker searches and final text resumes lookup after the debounce", async () => {
  const harness = bannerHarness();
  harness.click("搜索股票");
  harness.input().props.onCompositionStart();
  harness.change("maotai");
  await harness.suggest();
  assert.equal(harness.requests.length, 0);
  assert.equal(harness.byLabel("添加自选股").props.disabled, true);
  harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  assert.equal(harness.requests.length, 0);
  harness.change("茅台");
  harness.input().props.onCompositionEnd();
  harness.settle();
  await harness.suggest();
  assert.deepEqual(harness.requests.map(r => JSON.parse(r.body).query), ["茅台", "茅台"]);
  assert.deepEqual(harness.opened, []);
  harness.unmount();
});

test("IME key 229 preserves search focus and closing mid-composition releases the keyboard guard", async () => {
  const harness = bannerHarness();
  harness.key("k", { ctrlKey: true, keyCode: 229 });
  assert.equal(harness.header()["data-search-open"], false);
  harness.click("搜索股票");
  harness.key("Escape", { keyCode: 229 });
  assert.equal(harness.header()["data-search-open"], true);
  harness.input().props.onCompositionStart();
  harness.change("maotai");
  harness.click("关闭股票搜索");
  harness.key("k", { ctrlKey: true });
  assert.equal(harness.header()["data-search-open"], true);
  harness.change("AAPL");
  harness.byLabel("快速搜索股票").props.onSubmit({ preventDefault() {} });
  await harness.complete();
  assert.deepEqual(harness.opened, ["US:AAPL"]);
  harness.unmount();
});

test("starting composition cancels the preceding lookup before any draft change arrives", async () => {
  let finish;
  const harness = bannerHarness({ fetchStock: () => new Promise(resolve => { finish = resolve; }) });
  harness.click("搜索股票");
  harness.change("AAPL");
  const pending = harness.suggest();
  await harness.complete();
  harness.input().props.onCompositionStart();
  assert.equal(harness.requests[0].signal.aborted, true);
  finish({ ok: true, json: async () => ({ code: "AAPL", name: "Apple" }) });
  await pending;
  assert.equal(harness.elements().some(element => element.props?.role === "dialog"), false);
  harness.unmount();
});

test("Tab wraps only visible controls in the mobile search panel and Escape restores the toggle", () => {
  const harness = bannerHarness();
  harness.click("搜索股票");
  const input = harness.input().props.ref.current;
  const form = harness.byLabel("快速搜索股票").props.ref.current;
  const close = new input.constructor();
  const hidden = new input.constructor();
  close.getClientRects = input.getClientRects = () => [{}];
  hidden.getClientRects = () => [];
  form.children.push(close, hidden);
  form.querySelectorAll = () => [close, input, hidden];
  const tab = (shiftKey = false) => {
    const event = {
      key: "Tab", shiftKey, currentTarget: form, target: harness.document.activeElement,
      nativeEvent: {}, preventDefault() { this.defaultPrevented = true; },
    };
    harness.byLabel("快速搜索股票").props.onKeyDown(event);
    return Boolean(event.defaultPrevented);
  };
  assert.equal(tab(), true);
  assert.equal(harness.document.activeElement, close);
  assert.equal(tab(), false);
  assert.equal(tab(true), true);
  assert.equal(harness.document.activeElement, input);
  harness.key("Escape");
  assert.equal(harness.document.activeElement, harness.byLabel("搜索股票").props.ref.current);
  harness.resize(false);
  input.focus();
  assert.equal(tab(), false);
  harness.unmount();
});

test("results restore focus before replacing an inline action and leave unrelated focus alone", async () => {
  for (const mobile of [true, false]) {
    const harness = bannerHarness({ mobile });
    if (mobile) harness.click("搜索股票");
    const input = harness.input().props.ref.current;
    const form = harness.byLabel("快速搜索股票").props.ref.current;
    const action = new input.constructor();
    const selector = "[data-inline-search-action]";
    action.closest = (value) => value === selector ? action : null;
    assert.equal(harness.elements().filter(item => item.props?.["data-inline-search-action"] != null).length, 2);
    harness.change("AAPL");
    form.children.push(action);
    action.focus();
    await harness.suggest();
    assert.equal(harness.document.activeElement, input);
    assert.equal(harness.input().props["aria-expanded"], true);
    harness.change("AAPL ");
    action.focus();
    await harness.suggest();
    assert.equal(harness.document.activeElement, action);
    harness.unmount();
  }
});
