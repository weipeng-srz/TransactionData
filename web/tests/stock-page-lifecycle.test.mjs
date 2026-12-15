import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source.replace("function StockAnalysisPage(", "export function StockAnalysisPage("), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const libraries = Object.fromEntries(await Promise.all([...new Set([...compiled.matchAll(/require\("(\.\/lib\/[^"]+)"\)/g)].map((match) => match[1]))]
  .map(async (name) => [name, await import(new URL(`../app/${name.slice(2)}.ts`, import.meta.url))])));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const never = () => new Promise(() => {});
const csv = "股票代码,交易日期,成交时间,成交价格(元),成交量(股),成交金额(元),股票名称\nAAPL,2026-10-19,15:00:00,200,100,20000,Apple\nAAPL,2026-10-20,15:00:00,201,100,20100,Apple";
const jsonResponse = (body) => ({ ok: true, text: async () => JSON.stringify(body), json: async () => body });
const textResponse = (body) => ({ ok: true, text: async () => body });

function harness({ query = "?stock=US:AAPL&tab=overview", fetchImpl, cacheRead = async () => null } = {}) {
  const slots = [];
  const queuedEffects = [];
  const writes = [];
  const requests = [];
  const components = new Map();
  let index = 0;
  let rendering = false;
  let dirty = false;
  let output;
  const same = (left, right) => left && right && left.length === right.length && left.every((item, position) => Object.is(item, right[position]));
  const component = (name) => {
    if (!components.has(name)) { const value = () => null; value.displayName = name; components.set(name, value); }
    return components.get(name);
  };
  const react = {
    useState(initial) {
      const position = index++;
      slots[position] ??= { value: typeof initial === "function" ? initial() : initial, updates: [] };
      const slot = slots[position];
      for (const update of slot.updates.splice(0)) slot.value = typeof update === "function" ? update(slot.value) : update;
      return [slot.value, (update) => { slot.updates.push(update); dirty = true; }];
    },
    useRef(initial) { const position = index++; slots[position] ??= { current: initial }; return slots[position]; },
    useMemo(callback, deps) { const position = index++; if (!same(slots[position]?.deps, deps)) slots[position] = { value: callback(), deps }; return slots[position].value; },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps); },
    useEffect(callback, deps) { const position = index++; const previous = slots[position]; if (!same(previous?.deps, deps)) { slots[position] = { deps, callback, cleanup: previous?.cleanup }; queuedEffects.push(slots[position]); } },
  };
  const url = new URL(`https://example.test/${query}`);
  const window = {
    location: url, addEventListener() {}, removeEventListener() {},
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame(callback) { callback(); return 1; }, cancelAnimationFrame() {},
  };
  const imports = {
    react,
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    "next/dynamic": { default: () => component("dynamic") },
    "./components/AuthProvider": { useAuth: () => ({ user: { id: "user-a" } }) },
    "./components/AppearanceProvider": { useAppearance: () => ({ appearance: "dark", toggleAppearance() {} }) },
    "./hooks/useWorkspaceView": { useWorkspaceView: () => ["overview", () => {}] },
    "./hooks/useResearchPrint": { useResearchPrint: () => [false, () => {}] },
    "./hooks/useHoldingsSync": { useHoldingsSync: () => ({ holdings: {}, commit() {} }) },
    "./lib/accountStorage": { accountStorage: { getItem: () => null, removeItem() {}, setItem(key, value) { assert.equal(rendering, false, "account writes must happen after render, including React updater evaluation"); writes.push({ key, value }); } } },
    "./lib/browserCache": { readCachedText: cacheRead, writeCachedText: never },
    "./lib/telemetry": { reportTelemetry() {} },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, window, document: { title: "", hidden: false, addEventListener() {}, removeEventListener() {} },
    URL, URLSearchParams, AbortController, DOMException, Error, Number, Date, performance,
    requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame() {},
    fetch: async (endpoint, options) => {
      requests.push({ endpoint, options });
      if (fetchImpl) return fetchImpl(endpoint, options);
      if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
      if (endpoint.includes("financials")) return jsonResponse({ error: "财务不可用" });
      if (endpoint.includes("news")) return textResponse("code,title,publishedAt\nAAPL,News,2026-10-20");
      return textResponse(csv);
    },
    require(name) { return imports[name] ?? libraries[name] ?? { default: component(name), WorkspaceTabs: component("WorkspaceTabs"), WorkspacePanel: component("WorkspacePanel") }; },
  });
  const render = () => {
    dirty = false; index = 0; rendering = true;
    try { output = exports.StockAnalysisPage({ initialStockCode: "US:AAPL", layers: null, setLayers() {}, onBackHome() {}, onOpenStock() {} }); }
    finally { rendering = false; }
    while (queuedEffects.length) { const effect = queuedEffects.shift(); effect.cleanup?.(); effect.cleanup = effect.callback(); }
  };
  const settle = async () => { for (let attempt = 0; attempt < 10; attempt++) { await flush(); if (dirty) render(); } return output; };
  const replayEffects = () => { for (const slot of slots) if (slot?.callback) slot.cleanup?.(); for (const slot of slots) if (slot?.callback) slot.cleanup = slot.callback(); };
  const unmount = () => { for (const slot of slots) if (slot?.callback) slot.cleanup?.(); };
  const nodes = (node) => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
  const find = (name) => nodes(output).find((node) => (node.type?.displayName ?? node.type?.name) === name);
  const text = () => JSON.stringify(output, (key, value) => typeof value === "function" ? undefined : value);
  render();
  return { settle, replayEffects, unmount, requests, writes, find, text };
}

test("recent queries persist after render and ordinary stock links do not announce shared restoration", async (context) => {
  const page = harness(); context.after(page.unmount);
  await page.settle();
  assert.ok(page.find("./components/StockWorkspaceHeader"));
  assert.ok(page.writes.some(({ key, value }) => key === "ticklens.recent-stocks.v1" && value.includes("AAPL")));
  assert.doesNotMatch(page.text(), /已从分享链接恢复/);
});

test("invalid sharing values do not announce restoration; valid shares restore when market completes even if financials hang", async (context) => {
  const invalid = harness({ query: "?stock=US:AAPL&tf=bad&lower=bad&mode=bad&benchmark=123456" }); context.after(invalid.unmount);
  await invalid.settle(); assert.doesNotMatch(invalid.text(), /已从分享链接恢复/);
  const shared = harness({ query: "?stock=US:AAPL&tf=1d&ov=&lower=MACD&mode=pro", fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
    if (endpoint.includes("financials")) return never();
    return textResponse(endpoint.includes("news") ? "code,title,publishedAt\nAAPL,News,2026-10-20" : csv);
  } }); context.after(shared.unmount);
  await shared.settle();
  assert.match(shared.text(), /已从分享链接恢复/);
  assert.equal(shared.find("./components/StockWorkspaceHeader").props.viewMode, "pro");
});

test("the 15 second deadline includes stock lookup; timeout shows retry and retry succeeds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let stuck = true;
  const page = harness({ fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return stuck ? never() : jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
    return textResponse(endpoint.includes("news") ? "code,title,publishedAt\nAAPL,News,2026-10-20" : endpoint.includes("financials") ? "{}" : csv);
  } }); context.after(page.unmount);
  await page.settle();
  context.mock.timers.tick(15_000); await page.settle();
  const initial = page.find("StockInitialLoading");
  assert.equal(initial.props.phase, "error"); assert.match(initial.props.error, /15 秒/);
  stuck = false; initial.props.onRetry(); await page.settle();
  assert.ok(page.find("./components/StockWorkspaceHeader"));
});

test("response bodies and stalled cache reads cannot leave the initial page loading forever", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const useCache of [false, true]) {
    const page = harness({ cacheRead: never, fetchImpl(endpoint) {
      if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
      if (useCache) throw new Error("offline");
      return { ok: true, text: never };
    } }); context.after(page.unmount);
    await page.settle(); context.mock.timers.tick(15_000); await page.settle();
    assert.equal(page.find("StockInitialLoading").props.phase, "error");
    assert.match(page.find("StockInitialLoading").props.error, /15 秒/);
  }
});

test("StrictMode effect replay restarts the initial request and cancelled late responses never persist", async (context) => {
  let firstLookup;
  let lookups = 0;
  const page = harness({ fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) {
      lookups += 1;
      if (lookups === 1) return new Promise((resolve) => { firstLookup = resolve; });
      return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
    }
    return textResponse(endpoint.includes("news") ? "code,title,publishedAt\nAAPL,News,2026-10-20" : endpoint.includes("financials") ? "{}" : csv);
  } }); context.after(page.unmount);
  await page.settle(); page.replayEffects(); await page.settle();
  assert.equal(lookups, 2); assert.ok(page.find("./components/StockWorkspaceHeader"));
  const count = page.requests.length;
  firstLookup(jsonResponse({ code: "WRONG", name: "Old response", market: "US" }));
  await page.settle();
  assert.equal(page.requests.length, count, "cancelled lookup must not launch old source requests");
  assert.ok(page.writes.every(({ value }) => !value.includes("WRONG")));
});
