import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as portfolioFormatting from "../app/features/portfolio/formatting.ts";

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

function harness({ query = "?stock=US:AAPL&tab=overview", fetchImpl, cacheRead = async () => null, cacheWrite = never, realtimeFeed, timers, account, user = { id: "user-a" } } = {}) {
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
    ...timers,
    requestAnimationFrame(callback) { callback(); return 1; }, cancelAnimationFrame() {},
  };
  const imports = {
    react,
    "./features/portfolio/formatting": portfolioFormatting,
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    "next/dynamic": { default: () => component("dynamic") },
    "./components/AppSelect": { AppSelect: component("AppSelect"), SelectOption: component("SelectOption") },
    "./components/AuthProvider": { useAuth: () => ({ user }) },
    "./components/AppearanceProvider": { useAppearance: () => ({ appearance: "dark", toggleAppearance() {} }) },
    "./hooks/useWorkspaceView": { useWorkspaceView: (...args) => [libraries["./lib/workspaceNavigation"].workspaceView(url, ...args), () => {}] },
    "./hooks/useResearchPrint": { useResearchPrint: () => [false, () => {}] },
    "./hooks/useHoldingsSync": { useHoldingsSync: () => ({ holdings: {}, commit() {} }) },
    "./lib/accountStorage": { accountStorage: account ?? { getItem: () => null, removeItem() {}, setItem(key, value) { assert.equal(rendering, false, "account writes must happen after render, including React updater evaluation"); writes.push({ key, value }); } } },
    "./lib/browserCache": { readCachedText: cacheRead, writeCachedText: cacheWrite },
    ...(realtimeFeed ? { "./lib/realtimeFeed": { realtimeFeed } } : {}),
    "./lib/telemetry": { reportTelemetry() {} },
  };
  const exports = {};
  let download, title = "";
  class DownloadURL extends URL {
    static createObjectURL(blob) { download = blob; return "blob:download"; }
    static revokeObjectURL() {}
  }
  vm.runInNewContext(compiled, {
    exports, window, document: {
      createElement: () => ({ click() {} }),
      set title(value) { title = value; }, hidden: false, addEventListener() {}, removeEventListener() {},
      getElementById: () => ({ focus() {}, scrollIntoView() {} }),
    },
    URL: DownloadURL, Blob, URLSearchParams, AbortController, DOMException, Error, Number, Date, performance,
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
    try { output = exports.StockAnalysisPage({ initialStockCode: url.searchParams.get("stock"), layers: null, setLayers() {}, onBackHome() {}, onOpenStock() {} }); }
    finally { rendering = false; }
    while (queuedEffects.length) { const effect = queuedEffects.shift(); effect.cleanup?.(); effect.cleanup = effect.callback(); }
  };
  const settle = async () => { for (let attempt = 0; attempt < 10; attempt++) { await flush(); if (dirty) render(); } return output; };
  const replayEffects = () => { for (const slot of slots) if (slot?.callback) slot.cleanup?.(); for (const slot of slots) if (slot?.callback) slot.cleanup = slot.callback(); };
  const unmount = () => { for (const slot of slots) if (slot?.callback) slot.cleanup?.(); };
  const nodes = (node) => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
  const find = (name) => nodes(output).find((node) => (node.type?.displayName ?? node.type?.name) === name);
  const exportCsv = () => {
    download = undefined;
    nodes(output).find(node => node.props?.["aria-label"] === "导出当前周期K线").props.onClick();
    return download?.text();
  };
  const text = () => JSON.stringify(output, (key, value) => typeof value === "function" ? undefined : value);
  render();
  return { settle, replayEffects, unmount, requests, writes, find, nodes, text, exportCsv, title: () => title };
}

test("daily export marks estimates and never uses a filtered or nonexistent previous close", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T05:00:00Z") });
  const dates = ["2026-12-18", "2026-12-20", "2026-12-21", "2026-12-22"];
  const history = [
    "#META,股票代码=600000,价格口径=前复权,成交数据级别=HTTPS日K聚合行情,成交金额口径=典型价格×成交量代理,采集时间=2026-12-25T12:01:00Z",
    ...dates.map(date => `#DAY,交易日期=${date},前复权因子=1`),
    "交易日期,成交时间,股票代码,成交价格(元),成交量(股),成交金额估算(元),数据级别",
    ...dates.flatMap((date, index) => ["09:30:00", "10:30:00", "14:00:00", "15:00:00"].map(time => {
      const volume = index === 3 ? 0 : 100;
      const price = [10, 20, 11, 12][index];
      return [date, time, "600000", price, volume, price * volume, "HTTPS日K聚合行情"].join(",");
    })),
  ].join("\n");
  const page = harness({ query: "?stock=600000&tab=market", fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: "600000", name: "样本", market: "CN" });
    if (endpoint.includes("financials")) return jsonResponse({ error: "missing" });
    return textResponse(endpoint.includes("news") ? "股票代码,情绪倾向,新闻标题,原文链接,情绪得分" : history);
  } });
  context.after(page.unmount);
  await page.settle();
  const [header, first, next, last, extra] = (await page.exportCsv()).split("\n").map(line => line.split(","));
  assert.equal(header.at(-1), "成交额口径");
  assert.equal(first.at(-1), "估算");
  assert.equal(next[0], "2026-12-21");
  for (const row of [first, next]) assert.deepEqual(row.slice(6, 8), ["", ""]);
  assert.deepEqual(last.slice(5, 8), ["", "1.000", "9.091"]);
  assert.equal(extra, undefined);
  assert.match(page.text(), /元 · 估算/);
});

test("stock header offers the resolved market identity and a public guest return path without auto-adding", async context => {
  for (const user of [null, { id: "signed-in" }]) {
    const page = harness({ user, query: "?stock=US:AAPL&tab=financials&finance=details&private=omit" });
    context.after(page.unmount);
    assert.equal(page.find("./components/StockWorkspaceHeader"), undefined);
    await page.settle();
    const target = page.find("./components/StockWorkspaceHeader").props.watchlist;
    assert.equal(target.stock.code, "AAPL");
    assert.equal(target.stock.market, "US");
    assert.equal(target.stock.currency, "USD");
    assert.equal(target.stock.name, "Apple");
    if (user) assert.equal(target.loginHref, undefined);
    else {
      const url = new URL(target.loginHref, "https://example.test/");
      assert.equal(url.pathname, "/login");
      assert.equal(url.searchParams.get("next"), "/?stock=US%3AAAPL&tab=financials&finance=details");
    }
    assert.equal(page.writes.some(item => item.key === "ticklens.watchlist.v1"), false);
  }
});

test("recent queries persist after render and ordinary stock links do not announce shared restoration", async (context) => {
  const page = harness(); context.after(page.unmount);
  await page.settle();
  assert.ok(page.find("./components/StockWorkspaceHeader"));
  assert.ok(page.writes.some(({ key, value }) => key === "ticklens.recent-stocks.v1" && value.includes("AAPL")));
  assert.doesNotMatch(page.text(), /已从分享链接恢复/);
});

test("the heading and document title recover a verified name when daily data only supplies the code", async context => {
  for (const origin of ["watchlist", "financials", "wrong-market", "missing"]) {
    const code = "600519";
    const account = {
      getItem(key) {
        return origin === "watchlist" && key === "ticklens.watchlist.v1"
          ? JSON.stringify([{ code, name: "贵州茅台", addedAt: "2026-12-01T00:00:00.000Z" }]) : null;
      },
      setItem() {}, removeItem() {},
    };
    const page = harness({ query: "?stock=600519&tab=financials", account, fetchImpl(endpoint) {
      if (endpoint.includes("financials")) return jsonResponse({
        ...libraries["./lib/financials"].emptyFinancialDataset(), code,
        name: ["financials", "wrong-market"].includes(origin) ? "贵州茅台" : code,
        valuationEvidence: { code, market: origin === "wrong-market" ? "US" : "CN" },
        reports: [{ reportDate: "2026-06-30", revenue: 42 }],
      });
      if (endpoint.includes("news")) return textResponse("股票代码,情绪倾向,新闻标题,原文链接,情绪得分");
      return textResponse(csv.replaceAll("AAPL", code).replaceAll("Apple", code));
    } });
    context.after(page.unmount);
    await page.settle();
    const named = origin === "financials" || origin === "watchlist";
    assert.equal(page.find("./components/StockWorkspaceHeader").props.name, named ? "贵州茅台" : code);
    assert.equal(page.title(), named ? "贵州茅台 · 600519 · TrendSight" : "600519 · TrendSight");
    assert.equal(page.find("./components/SiteBanner").props.currentStockTab, "financials");
  }
});

test("the overlay selector can follow or override the shared calculation benchmark independently", async context => {
  const page = harness({ query: "?stock=US:AAPL&tab=market&mode=pro&benchmark=QQQ" });
  context.after(page.unmount);
  const selector = async label => page.nodes(await page.settle())
    .find(node => node.type?.displayName === "AppSelect" && node.props["aria-label"] === label).props;
  const overlay = await selector("仅叠图基准");
  const options = page.nodes(overlay.children).filter(node => node.type?.displayName === "SelectOption");
  assert.deepEqual(Array.from(options, node => node.props.value), ["", "SPY", "QQQ", "DIA"]);
  assert.equal(overlay.value, "");
  overlay.onChange({ target: { value: "DIA" } });
  const custom = await selector("仅叠图基准");
  assert.equal((await selector("相对表现比较基准")).value, "QQQ");
  assert.equal(custom.value, "DIA");
  custom.onChange({ target: { value: "" } });
  assert.equal((await selector("仅叠图基准")).value, "");
});

test("restoring a shared view does not save its preferences, delete unreadable data or repeat the recent query per source", async (context) => {
  const writes = [];
  const unreadable = new Set(["ticklens.annotations.v1", "ticklens.saved-workspace.v1"]);
  const page = harness({
    query: "?stock=US:AAPL&mode=pro&benchmark=QQQ",
    account: {
      getItem(key) { return unreadable.has(key) ? "{" : null; },
      setItem(key, value) { writes.push({ key, value }); },
      removeItem(key) { writes.push({ key, value: null }); },
    },
  });
  context.after(page.unmount);
  await page.settle();
  const header = page.find("./components/StockWorkspaceHeader");
  assert.equal(header.props.viewMode, "pro");
  assert.deepEqual(writes.map((item) => item.key), ["ticklens.recent-stocks.v1"]);
  header.props.onViewModeChange("basic");
  await page.settle();
  assert.deepEqual(writes.slice(1), [{ key: "ticklens.view-mode.v1", value: "basic" }]);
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

test("failed stock refresh retains portfolio quote for display only, then retries without a click", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-20T18:01:15Z") });
  const stock = { code: "AAPL", market: "US" };
  const snapshots = [209, null, 211, null];
  const realtimeFeed = libraries["./lib/realtimeFeed"].createRealtimeFeed(async () => {
    const price = snapshots.shift();
    if (price == null) throw new Error("上游故障");
    return jsonResponse({
      ...stock, price, open: 205, high: 212, low: 202, volume: 1000, amount: 210000,
      date: "2026-10-20", time: price === 209 ? "14:00:00" : "14:01:00", marketStatus: "交易中",
      fetchedAt: "2026-10-20T18:01:10Z", previousClose: 200, change: price - 200,
      changePct: (price - 200) / 2, bids: [], asks: [], minuteCandles: [], source: "行情夹具",
    });
  });
  await realtimeFeed.request(stock, new AbortController().signal);
  const intervals = new Map();
  const page = harness({ realtimeFeed, timers: {
    setTimeout(callback, ms) { if (ms === 0) queueMicrotask(callback); return 1; },
    setInterval(callback, ms) { intervals.set(ms, callback); return ms; },
    clearInterval(ms) { intervals.delete(ms); },
  } });
  context.after(page.unmount);
  await page.settle();
  const header = () => page.find("./components/StockWorkspaceHeader").props;
  assert.match(header().price, /209/);
  assert.match(header().status, /过期快照/);
  assert.equal(header().dayRange, null);
  assert.match(page.text(), /"realtimeSnapshot":null/);
  intervals.get(3000)();
  await page.settle();
  assert.match(header().price, /211/);
  assert.doesNotMatch(header().status, /过期快照/);
  assert.equal(intervals.has(3000), false);
  intervals.get(10_000)();
  await page.settle();
  assert.match(header().price, /211/);
  assert.match(header().status, /过期快照/);
  assert.equal(header().dayRange, null);
  assert.equal(intervals.has(3000), true);
});

test("美股页头区分常规盘报价的采集时段和当前扩展时段，不把旧夜盘价带入盘前", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-31T09:20:00Z") });
  const realtimeFeed = libraries["./lib/realtimeFeed"].createRealtimeFeed(async () => jsonResponse({
    code: "AAPL", market: "US", price: 339.98, open: 331, high: 341, low: 330, volume: 10000, amount: 3399800,
    date: "2026-12-30", time: "16:00:00", marketStatus: "夜盘时段", fetchedAt: "2026-12-31T08:40:00Z",
    previousClose: 338, change: 1.98, changePct: 0.59, bids: [], asks: [], minuteCandles: [], source: "常规收盘夹具",
    usExtended: { session: "夜盘时段", date: "2026-12-31", time: "03:35:00", price: 338.33, volumeVerified: false },
  }));
  const page = harness({ realtimeFeed });
  context.after(page.unmount);
  await page.settle();
  await realtimeFeed.request({ market: "US", code: "AAPL" }, new AbortController().signal);
  await page.settle();
  const header = page.find("./components/StockWorkspaceHeader").props;
  assert.match(header.status, /常规盘报价 · 采集时为夜盘时段/);
  assert.doesNotMatch(header.status, /当前夜盘/);
  assert.match(header.price, /339\.98/);
  assert.equal(header.extended.session, "盘前");
  assert.equal(header.extended.price, null);
  assert.equal(header.extended.note, "本时段暂无可核验报价");
});

function failedSourceRetry(tree) {
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props
    ? [node, ...elements(node.props.children)] : [];
  return elements(tree).find(node => node.type === "button" && node.props.children === "重试失败项");
}

test("an open US chart rechecks its pre-close day feed on early close without resetting news or requiring a click", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T17:59:55Z") });
  const timers = new Map();
  const realtimeFeed = libraries["./lib/realtimeFeed"].createRealtimeFeed(async () => jsonResponse({
    code: "AAPL", market: "US", price: 84, open: 80, high: 85, low: 75, volume: 10000, amount: 840000,
    date: "2026-12-24", time: "13:00:00", marketStatus: "盘后", fetchedAt: "2026-12-24T18:00:04Z",
    previousClose: 83, change: 1, changePct: 1.2, bids: [], asks: [], minuteCandles: [], source: "常规收盘夹具",
  }));
  const fixture = (time) => [
    "#META,价格口径=新浪美股日K,成交数据级别=日K聚合,采集时间=2026-12-24 " + time,
    "交易日期,成交时间,股票代码,成交价格(元),成交量(股),成交金额(元),数据级别",
    ...["09:30:00", "11:00:00", "14:00:00", "16:00:00"].map((stamp, i) =>
      ["2026-12-24", stamp, "AAPL", [80, 75, 85, 84][i], 2500, 200000, "日K聚合"].join(",")),
  ].join("\n");
  let dailyReads = 0;
  const page = harness({
    realtimeFeed,
    timers: {
      setInterval(callback, ms) { timers.set(callback, ms); return callback; },
      clearInterval(callback) { timers.delete(callback); },
    },
    fetchImpl(endpoint, options) {
      if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
      if (endpoint.includes("news")) return textResponse(articlesFor("AAPL").replaceAll("2026-10-20", "2026-12-24"));
      if (endpoint.includes("financials")) return textResponse("{}");
      if (JSON.parse(options.body).code !== "AAPL") return textResponse(csv);
      dailyReads++;
      if (dailyReads === 2) throw new Error("短暂断线");
      return textResponse(fixture(dailyReads === 1 ? "12:59:50" : "13:01:01"));
    },
  });
  context.after(page.unmount);
  await page.settle();
  const tick = async (ms) => {
    context.mock.timers.tick(ms);
    await Promise.all([...timers.keys()].map((callback) => callback()));
    await page.settle();
  };
  failedSourceRetry(await page.settle()).props.onClick();
  await page.settle();
  assert.equal(dailyReads, 1, "a financial retry must leave the pre-close history and its poller alone");
  assert.match(page.text(), /日 K 未定稿/);
  await tick(15_000);
  assert.equal(dailyReads, 2);
  assert.match(page.find("./components/StockWorkspaceHeader").props.status, /常规收盘报价已到/);
  assert.match(page.text(), /上次复核失败/);
  assert.doesNotMatch(page.text(), /日 K 已定稿/);
  await tick(60_000);
  assert.equal(dailyReads, 3);
  assert.match(page.text(), /日 K 已定稿/);
  assert.doesNotMatch(page.text(), /上次复核失败/);
  await tick(60_000);
  assert.equal(dailyReads, 3, "verified sessions must stop polling historical candles");
  assert.equal(page.requests.filter(request => request.endpoint.includes("news")).length, 1);
});

test("a known leveraged ETF shows its objective and omits the corporate financials request", async context => {
  const page = harness({ query: "?stock=US:LNOK", fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: "LNOK", name: "LNOK", market: "US" });
    if (endpoint.includes("news")) return textResponse("code,title,publishedAt\nLNOK,News,2026-10-20");
    return textResponse(csv.replaceAll("AAPL", "LNOK"));
  } });
  context.after(page.unmount);
  await page.settle();
  assert.ok(page.requests.some(({ endpoint }) => endpoint.includes("us-stock-data")));
  assert.equal(page.requests.some(({ endpoint }) => endpoint.includes("financials")), false);
  assert.match(page.text(), /NOK · Nokia ADR/);
  assert.match(page.text(), /defianceetfs.com\/lnok/);
});

test("a post-close price conflict blocks the stock workbench and a failed refresh cannot silently clear it", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-22T21:05:00Z") });
  let fail = false;
  const ticker = "MSOX";
  const realtimeFeed = libraries["./lib/realtimeFeed"].createRealtimeFeed(async () => {
    if (fail) throw new Error("行情断线");
    return jsonResponse({ code: ticker, market: "US", quoteKind: "delayed", price: .4778, previousClose: .5901,
      open: .591, high: .6112, low: .476, change: -.1123, changePct: -19.03, volume: 3739788, amount: 1957448,
      date: "2026-12-22", time: "16:00:00", fetchedAt: "2026-12-22T21:03:00Z", marketStatus: "盘后",
      source: "fixture", minuteStatus: "error", minuteCandles: [], bids: [], asks: [] });
  });
  const fixture = [
    "#META,价格口径=新浪美股日K,成交数据级别=日K聚合,采集时间=2026-12-22 16:03:00",
    "交易日期,成交时间,股票代码,成交价格(元),成交量(股),成交金额(元),数据级别",
    ...["09:30:00", "11:00:00", "14:00:00", "16:00:00"].map((stamp, i) =>
      ["2026-12-22", stamp, ticker, [.59, .48, .61, .48][i], 2500, 1250, "日K聚合"].join(",")),
  ].join("\n");
  const page = harness({ query: "?stock=US:MSOX", realtimeFeed, fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: ticker, name: ticker, market: "US" });
    if (endpoint.includes("news")) return textResponse("code,title,publishedAt\nMSOX,News,2026-12-22");
    if (endpoint.includes("financials")) return textResponse("{}");
    return textResponse(fixture);
  } });
  context.after(page.unmount);
  await page.settle();
  const verify = () => {
    const header = page.find("./components/StockWorkspaceHeader").props;
    assert.match(header.status, /收盘价冲突/);
    assert.equal(header.price, "—");
    assert.match(page.text(), /0\.4778.*0\.4800.*NYSE Arca 官方收盘价待核验/);
    assert.match(page.text(), /"signalPauseReason":"收盘价冲突"/);
    assert.doesNotMatch(page.text(), /日 K 已定稿/);
    assert.equal(page.find("./components/HoldingProfitCard").props.currentPrice, null);
    assert.equal(page.find("./components/HoldingRiskSummary").props.plan, null);
    assert.equal(page.find("./components/StockScoreCard"), undefined);
  };
  await realtimeFeed.request({ market: "US", code: ticker }, new AbortController().signal);
  await page.settle();
  verify();
  fail = true;
  await assert.rejects(realtimeFeed.request({ market: "US", code: ticker }, new AbortController().signal));
  await page.settle();
  verify();
});

test("a rounded MSOX day remains priced while a historical gap pauses minute signals without a fast retry", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-22T21:05:00Z") });
  const { usMinuteSources } = await import("../app/lib/usMinuteSession.ts");
  const realtimeFeed = libraries["./lib/realtimeFeed"].createRealtimeFeed(async () => jsonResponse({
    code: "MSOX", market: "US", quoteKind: "delayed", price: .4778, previousClose: .5901,
    open: .591, high: .6112, low: .476, change: -.1123, changePct: -19.03, volume: 3739788, amount: 1957448,
    date: "2026-12-22", time: "16:00:00", fetchedAt: "2026-12-22T21:03:00Z", marketStatus: "盘后",
    source: "fixture", minuteStatus: "ready", minuteSource: usMinuteSources.sina, minuteFetchedAt: "2026-12-22T21:02:00Z",
    minuteCandles: [{ time: "16:00", open: .481, high: .4848, low: .476, close: .4774, volume: 57102, amount: 27441 }],
    bids: [], asks: [],
  }));
  const fixture = [
    "#META,价格口径=新浪美股日K,成交数据级别=日K聚合,采集时间=2026-12-22 16:03:00",
    "#DAY,交易日期=2026-12-22,原始OHLC小数位=2/2/2/2,前复权因子=1",
    "交易日期,成交时间,股票代码,成交价格(元),原始成交价格(元),成交量(股),成交金额(元),数据级别",
    ...["09:30:00", "11:00:00", "14:00:00", "16:00:00"].map((stamp, i) => {
      const value = [.59, .48, .61, .48][i].toFixed(4);
      return ["2026-12-22", stamp, "MSOX", value, value, 2500, 1250, "日K聚合"].join(",");
    }),
  ].join("\n");
  const intervals = new Map();
  const page = harness({ query: "?stock=US:MSOX", realtimeFeed, timers: {
    setInterval(callback, ms) { intervals.set(callback, ms); return callback; },
    clearInterval(callback) { intervals.delete(callback); },
  }, fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: "MSOX", name: "MSOX", market: "US" });
    if (endpoint.includes("news")) return textResponse("code,title,publishedAt\nMSOX,News,2026-12-22");
    if (endpoint.includes("financials")) return textResponse("{}");
    return textResponse(fixture);
  } });
  context.after(page.unmount);
  await page.settle();
  await realtimeFeed.request({ market: "US", code: "MSOX" }, new AbortController().signal);
  await page.settle();
  assert.match(page.text(), /日 K 已定稿.*来源精度/);
  assert.match(page.text(), /"minuteIssue":"gap"/);
  assert.doesNotMatch(page.text(), /收盘价冲突/);
  assert.equal(page.find("./components/HoldingProfitCard").props.currentPrice, .4778);
  assert.ok([...intervals.values()].includes(15_000));
  assert.equal([...intervals.values()].includes(3_000), false);
});

test("fresh corrected minute data invalidates a previously confirmed closing bar in stock view", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-20T20:05:00Z") });
  const { usMinuteSources } = await import("../app/lib/usMinuteSession.ts");
  let close = 201;
  const realtimeFeed = libraries["./lib/realtimeFeed"].createRealtimeFeed(async () => jsonResponse({
    code: "AAPL", market: "US", quoteKind: "delayed", price: 201, previousClose: 200,
    open: 201, high: 202, low: 200, change: 1, changePct: .5, volume: 50000, amount: 10050000,
    date: "2026-10-20", time: "16:00:00", fetchedAt: new Date().toISOString(), marketStatus: "盘后",
    source: "fixture", minuteSource: usMinuteSources.sina, minuteFetchedAt: new Date().toISOString(),
    minuteStatus: "ready", bids: [], asks: [], minuteCandles: Array.from({ length: 390 }, (_, i) => {
      const minute = 571 + i;
      const time = String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");
      return { time, open: 201, high: 202, low: 200, close: i === 389 ? close : 201, volume: 100, amount: 20100 };
    }),
  }));
  const page = harness({ realtimeFeed });
  context.after(page.unmount);
  await page.settle();
  for (const price of [201, 200.95, 201]) {
    context.mock.timers.tick(1000);
    close = price;
    await realtimeFeed.request({ market: "US", code: "AAPL" }, new AbortController().signal);
    await page.settle();
    let minutes;
    JSON.parse(page.text(), (key, value) => {
      if (key === "minuteSignals") minutes = value;
      return value;
    });
    assert.equal(minutes.closed, price === 201);
    assert.equal(minutes.candles.at(-1).close, price);
  }
});

test("the stock banner retains only security and active tab across authentication, even during loading", async (context) => {
  const page = harness({ query: "?stock=US:AAPL&tab=overview&mode=pro&next=other&note=private" });
  context.after(page.unmount);
  const returnPath = () => page.find("./components/SiteBanner").props.authReturnPath;
  assert.equal(returnPath(), "/?stock=US%3AAAPL&tab=overview");
  await page.settle();
  assert.equal(returnPath(), "/?stock=US%3AAAPL&tab=overview");
});

test("guest banner preserves financial subtabs and the minute anchor, dropping unrelated URL data", async (context) => {
  for (const [input, expected] of [
    ["tab=news&note=private#unknown", "tab=news"],
    ["tab=financials&finance=details&mode=pro", "tab=financials&finance=details"],
    ["tab=market&finance=summary#finance-income", "tab=financials&finance=trends"],
    ["tab=financials&finance=bogus", "tab=financials&finance=summary"],
    ["tab=news&finance=details#realtime-trading", "tab=market#realtime-trading"],
  ]) {
    const page = harness({ query: "?stock=US:AAPL&" + input, user: null, timers: { matchMedia: () => ({ matches: true }) } });
    context.after(page.unmount);
    const destination = "/?stock=US%3AAAPL&" + expected;
    assert.equal(page.find("./components/SiteBanner").props.authReturnPath, destination);
    await page.settle();
    assert.equal(page.find("./components/SiteBanner").props.authReturnPath, destination);
  }
});

test("premarket quote is separate from the regular stock price and cannot leak to a later session", () => {
  const { currentExtendedQuote } = libraries["./lib/usMinuteSession"];
  const now = new Date("2026-12-23T12:10:00Z");
  const snapshot = {
    code: "NVDA", price: 101, date: "2026-12-22", time: "16:00:00", fetchedAt: now.toISOString(),
    usExtended: { session: "盘前", price: 103, date: "2026-12-23", time: "07:09:00", volumeVerified: false },
  };
  const extended = currentExtendedQuote(snapshot, false, now);
  assert.equal(snapshot.price, 101);
  assert.equal(extended.price, 103);
  assert.equal(extended.session, "盘前");
  assert.match(extended.stamp, /07:09:00 美东/);
  assert.match(extended.note, /成交量待核验.*仅供观察/);
  assert.match(currentExtendedQuote(snapshot, true, now).note, /旧快照/);
  assert.equal(currentExtendedQuote(snapshot, false, new Date("2026-12-23T14:30:00Z")), null);
  assert.equal(currentExtendedQuote(snapshot, false, new Date("2026-12-24T12:10:00Z")).price, null);
  assert.equal(currentExtendedQuote(snapshot, false, new Date("2026-12-23T12:00:00Z")).price, null);
  assert.equal(currentExtendedQuote({ ...snapshot, usExtended: undefined }, false, now).price, null);
  for (const patch of [{ price: NaN }, { price: 0 }, { time: "01:00:00" }]) {
    assert.equal(currentExtendedQuote({ ...snapshot, usExtended: { ...snapshot.usExtended, ...patch } }, false, now).price, null);
  }
  assert.equal(currentExtendedQuote({ ...snapshot, fetchedAt: "2026-12-23T12:08:59Z" }, false, now).price, null);
  const night = { ...snapshot, fetchedAt: "2026-12-23T05:03:00Z",
    usExtended: { ...snapshot.usExtended, session: "夜盘时段", date: "2026-12-22", time: "23:59:00" } };
  assert.equal(currentExtendedQuote(night, false, new Date(night.fetchedAt)).price, 103);
});

test("AXTC and a named ETF without a registered profile both skip company facts and shareholder diagnosis", async context => {
  for (const [code, name] of [["AXTC", "AXTC"], ["TESTX", "Example Long ETF"]]) {
    const page = harness({ query: `?stock=US:${code}&tab=financials`, fetchImpl(endpoint) {
      if (endpoint.includes("lookup")) return jsonResponse({ code, name, market: "US" });
      if (endpoint.includes("news")) return textResponse([
        "股票代码,股票名称,检索入口,频道,媒体来源,发布时间,相关性得分,情绪倾向,情绪得分,正向词,负向词,新闻标题,新闻摘要,原文链接,采集时间",
        `${code},${name},门户,财经,媒体,2026-10-20,1,中性,0,,,测试,摘要,https://example.test/article,2026-10-20`,
      ].join("\n"));
      return textResponse(csv.replaceAll("AAPL", code).replaceAll("Apple", code));
    } });
    context.after(page.unmount);
    await page.settle();
    assert.equal(page.requests.some(({ endpoint }) => endpoint.includes("financials")), false, "initial company request is skipped");
    assert.equal(page.find("HolderMix"), undefined);
    assert.match(page.text(), /2\/2 项数据已就绪/);
    const panel = page.find("./components/USFundPanel");
    assert.equal(panel.props.code, code);
    assert.equal(panel.props.active, true);
    if (code === "AXTC") {
      assert.equal(panel.props.profile.issuer, "Corgi Asset Management");
      assert.match(panel.props.profile.underlying, /AXTI/);
      assert.equal(panel.props.profile.dailyMultiple, 2);
      assert.equal(panel.props.profile.expensePct, 0.45);
    } else {
      assert.equal(panel.props.profile, undefined);
      assert.match(page.text(), /ETF 资料待核验/);
    }
  }
});

const articlesFor = (code) => [
  "股票代码,股票名称,检索入口,频道,媒体来源,发布时间,相关性得分,情绪倾向,情绪得分,正向词,负向词,新闻标题,新闻摘要,原文链接,采集时间",
  code + ",Test,入口,财经,来源,2026-10-20 14:00:00,1,中性,0,,,产品公告,报道,https://example.test/news,2026-10-20",
].join("\n");

test("近期新闻按篇检索、按事件计分，筛选不改变来源、最新时间或评分窗口", async context => {
  const code = "600519";
  const newsCsv = [
    "股票代码,检索入口,情绪倾向,新闻标题,原文链接,发布时间",
    "600519,新浪搜索,中性,年度报告发布,https://example.test/news1,2026-10-20 09:01:00",
    "600519,新浪搜索,中性,年度报告发布,https://example.test/copy,2026-10-20 10:15:00",
    "600519,新浪搜索,中性,渠道调研,https://example.test/news2,2026-10-05",
  ].join("\n");
  const page = harness({
    query: "?stock=600519&tab=news", user: null,
    fetchImpl(endpoint) {
      if (endpoint.includes("financials")) return jsonResponse({ ...libraries["./lib/financials"].emptyFinancialDataset(), code });
      return textResponse(endpoint.includes("news") ? newsCsv : csv.replaceAll("AAPL", code));
    },
  });
  context.after(page.unmount);
  const tree = await page.settle();
  const heading = /检索 3 篇，归并 2 个事件，日线评分窗口内 1 个事件/;
  assert.match(page.text(), heading);
  assert.match(page.text(), /近期 · .*新浪搜索.*最多 .*30.*篇.*最新发布 .*2026-10-20 10:15:00 北京时间.*2026-10-06 至 2026-10-20/);
  assert.match(page.text(), /登录后核验巨潮公告原文/);
  const search = page.nodes(tree).find(node => node.props?.["aria-label"] === "搜索新闻标题或来源");
  search.props.onChange({ target: { value: "无匹配样本" } });
  await page.settle();
  assert.match(page.text(), heading);
  assert.match(page.text(), /当前筛选条件下没有新闻/);
  assert.equal(page.requests.filter(request => request.endpoint.includes("news")).length, 1);
});

function initialScreen(page) {
  const shell = page.find("StockInitialLoading");
  assert.ok(shell);
  const tree = shell.type(shell.props);
  const text = node => {
    if (Array.isArray(node)) return node.map(text).join("");
    if (typeof node?.type === "function") return text(node.type(node.props));
    if (node?.props) return text(node.props.children);
    return typeof node === "string" || typeof node === "number" ? String(node) : "";
  };
  return { ...shell.props, text: text(tree), retry: failedSourceRetry(tree) };
}

test("首开日 K 失败时保留同一证券的财报与新闻，重试日 K 不重拉已完成的分支", async context => {
  for (const code of ["600519", "AAPL"]) {
    const us = code === "AAPL";
    let recovered = false;
    const page = harness({
      query: "?stock=" + (us ? "US:" : "") + code + "&tab=models",
      fetchImpl(endpoint) {
        if (endpoint.includes("lookup")) return jsonResponse({ code, name: "Apple", market: "US" });
        if (endpoint.includes("news")) return textResponse(articlesFor(code));
        if (endpoint.includes("financials")) return jsonResponse({
          ...libraries["./lib/financials"].emptyFinancialDataset(), code,
          fetchedAt: "2026-10-20T12:23:00Z", source: "公开报表",
          snapshot: { ...libraries["./lib/financials"].emptyFundamentalSnapshot(), closePrice: 958.96 },
          reports: [{ reportDate: "2026-06-30", revenue: 7654321, netProfit: 1234 }],
        });
        if (!recovered) return { ok: false, status: 500, text: async () => '{"error":"上游行情中断"}' };
        return textResponse(csv.replaceAll("AAPL", code));
      },
    });
    context.after(page.unmount);
    await page.settle();
    const first = initialScreen(page);
    assert.match(first.text, /日 K 加载失败.*上游行情中断/);
    assert.match(first.text, /基本面.*已就绪.*舆情资讯.*已就绪/);
    assert.equal(first.sessionCode, us ? "AAPL" : undefined);
    assert.match(first.text, us ? /暂停日线分析、估值、B\/S 信号和模型。分时段 K 线可单独查看/ : /暂停行情图表、估值、B\/S 信号和模型/);
    assert.match(first.text, us ? /单季度 · USD/ : /报告期累计 · CNY/);
    assert.match(first.text, /7,654,321\.00.*1,234\.00.*产品公告/);
    assert.doesNotMatch(first.text, /958\.96|演示|上一份|未完成/);
    assert.equal(page.find("./components/StockWorkspaceHeader"), undefined);
    assert.equal(first.retry.props.disabled, false);
    const before = page.requests.length;
    recovered = true;
    first.retry.props.onClick();
    await page.settle();
    assert.deepEqual(page.requests.slice(before).map(item => item.endpoint), [us ? "/api/us-stock-data" : "/api/local-stock-data"]);
    assert.ok(page.find("./components/StockWorkspaceHeader"));
    assert.match(page.text(), /3\/3 项数据已就绪/);
    assert.match(page.text(), /产品公告/);
    assert.doesNotMatch(page.text(), /上游行情中断/);
  }
});

test("财务快照缺字段时不让图表事件计算中断首屏，成功的新闻仍可读", async context => {
  const page = harness({ fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
    if (endpoint.includes("news")) return textResponse(articlesFor("AAPL"));
    if (endpoint.includes("financials")) return jsonResponse({
      ...libraries["./lib/financials"].emptyFinancialDataset(), code: "AAPL",
      reports: [{ reportDate: "2026-06-30" }], snapshot: {},
    });
    return textResponse("unavailable");
  } });
  context.after(page.unmount);
  await page.settle();
  assert.match(initialScreen(page).text, /基本面服务未返回可用数据.*产品公告/);
});

test("首开日 K 失败不会中止仍在采集的新闻，也不会刷新缓存时间或展示其他股票的财务", async context => {
  let finish;
  const page = harness({
    cacheRead: async () => ({ text: articlesFor("AAPL"), cachedAt: "2026-10-20T20:11:22.000Z" }),
    fetchImpl(endpoint) {
      if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
      if (endpoint.includes("news")) return new Promise((_, reject) => { finish = reject; });
      if (endpoint.includes("financials")) return jsonResponse({ code: "MSFT", name: "Microsoft" });
      return textResponse(csv.replaceAll("AAPL", "MSFT"));
    },
  });
  context.after(page.unmount);
  await page.settle();
  const pending = initialScreen(page);
  assert.match(pending.text, /日 K 证券与请求不匹配.*基本面证券与请求不匹配.*舆情资讯.*加载中/);
  assert.equal(pending.busy, true);
  assert.doesNotMatch(pending.text, /Microsoft|MSFT/);
  const before = page.requests.length;
  pending.onRetry();
  await page.settle();
  assert.equal(page.requests.length, before);
  finish(new Error("offline"));
  await page.settle();
  const loaded = initialScreen(page);
  assert.match(loaded.text, /只读缓存.*16:11:22.*产品公告/);
  loaded.retry.props.onClick();
  await page.settle();
  assert.deepEqual(page.requests.slice(before).map(item => item.endpoint).sort(), ["/api/us-stock-data", "/api/us-stock-financials"]);
  const retried = initialScreen(page);
  assert.equal(retried.freshness.news, loaded.freshness.news);
  assert.match(retried.text, /只读缓存.*16:11:22.*产品公告/);
  assert.doesNotMatch(retried.text, /Microsoft|MSFT/);
});

test("首次按名称识别的 ETF 在日 K 重试后仍不请求公司财报", async context => {
  let recovered = false;
  const page = harness({ query: "?stock=US:ZZZZ", fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: "ZZZZ", name: "Test ETF", market: "US" });
    if (endpoint.includes("news")) return textResponse(articlesFor("ZZZZ"));
    return textResponse(recovered ? csv.replaceAll("AAPL", "ZZZZ") : "unavailable");
  } });
  context.after(page.unmount);
  await page.settle();
  const shell = initialScreen(page);
  assert.match(shell.text, /公司财报不适用/);
  recovered = true;
  shell.retry.props.onClick();
  await page.settle();
  assert.equal(page.requests.filter(row => row.endpoint.includes("lookup")).length, 1);
  assert.equal(page.requests.some(row => row.endpoint.includes("financials")), false);
  assert.equal(page.find("./components/USFundPanel").props.code, "ZZZZ");
});

test("a routed US ticker cannot be reassigned by search suggestions or a contradictory market", async context => {
  for (const lookup of [{ code: "MSFT", market: "US" }, { code: "AAPL", market: "CN" }, { code: "AAPL", currency: "CNY" }]) {
    const page = harness({ fetchImpl(endpoint) {
      if (endpoint.includes("lookup")) return jsonResponse({ ...lookup, name: "Incorrect" });
      return textResponse(csv);
    } });
    context.after(page.unmount);
    await page.settle();
    assert.equal(page.find("StockInitialLoading")?.props.phase, "error");
    assert.equal(page.writes.length, 0);
    assert.equal(page.requests.some(row => row.endpoint.includes("news")), false);
  }
});

test("bad and mixed HTTP 200 responses never replace the valid history cache or visit history", async context => {
  for (const history of [csv + "\nMSFT,2026-10-20,15:00:00,88,100,8800,Microsoft", "<html>busy</html>"]) {
    const cached = [];
    const page = harness({ cacheWrite: async (...args) => cached.push(args), fetchImpl(endpoint) {
      if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
      if (endpoint.includes("news")) return textResponse(articlesFor("MSFT"));
      if (endpoint.includes("financials")) return jsonResponse({ code: "MSFT", name: "Microsoft", reports: [{}] });
      return textResponse(history);
    } });
    context.after(page.unmount);
    await page.settle();
    assert.equal(cached.length, 0);
    assert.equal(page.find("StockInitialLoading")?.props.phase, "error");
    assert.equal(page.writes.length, 0);
  }
});

test("cache recovery marks each source, preserves its own timestamp, and clears on an online refresh", async context => {
  let offline = true;
  const cached = [];
  const page = harness({
    cacheRead: async endpoint => endpoint.includes("news")
      ? { text: articlesFor("AAPL"), cachedAt: "2026-10-20T20:11:22.000Z" }
      : { text: csv, cachedAt: "2026-10-20T19:33:44.000Z" },
    cacheWrite: async (...args) => cached.push(args),
    fetchImpl(endpoint) {
      if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
      if (endpoint.includes("financials")) return jsonResponse({ code: "MSFT", name: "Microsoft", reports: [{}] });
      if (offline) throw new Error("offline");
      return textResponse(endpoint.includes("news") ? articlesFor("AAPL") : csv);
    },
  });
  context.after(page.unmount);
  await page.settle();
  assert.equal(cached.length, 0);
  assert.match(page.text(), /日 K 只读缓存.*15:33:44/);
  assert.match(page.text(), /新闻只读缓存.*16:11:22/);
  assert.match(page.text(), /基本面证券与请求不匹配/);
  assert.doesNotMatch(page.text(), /Microsoft/);
  offline = false;
  await page.find("./components/StockWorkspaceHeader").props.onRefresh();
  await page.settle();
  assert.doesNotMatch(page.text(), /只读缓存/);
  assert.deepEqual(cached.map(row => row[0]).sort(), ["/api/us-stock-data", "/api/us-stock-news"]);
});

test("retrying failed sources keeps successful CN/US history, news and the resolved identity in place", async context => {
  for (const code of ["600519", "AAPL"]) {
    const us = code === "AAPL";
    let recovered = false;
    const quotes = [];
    const page = harness({
      query: "?stock=" + (us ? "US:" : "") + code,
      realtimeFeed: {
        subscribe: () => () => {}, read: () => undefined,
        request: async stock => { quotes.push(stock); },
      },
      fetchImpl(endpoint) {
        if (endpoint.includes("lookup")) return jsonResponse({ code, name: "Apple", market: "US" });
        if (endpoint.includes("financials")) return jsonResponse(recovered ? {
          ...libraries["./lib/financials"].emptyFinancialDataset(), code, name: "Test",
          reports: [{ reportDate: "2026-06-30" }],
        } : { code: "OTHER" });
        if (endpoint.includes("news")) return textResponse(articlesFor(code));
        return textResponse(csv.replaceAll("AAPL", code));
      },
    });
    context.after(page.unmount);
    const tree = await page.settle();
    const retry = failedSourceRetry(tree);
    assert.ok(retry);
    assert.match(page.text(), /基本面证券与请求不匹配/);
    assert.match(page.text(), /2\/3 项数据已就绪/);
    const before = page.requests.length;
    recovered = true;
    retry.props.onClick();
    await page.settle();
    assert.deepEqual(page.requests.slice(before).map(item => item.endpoint), [us ? "/api/us-stock-financials" : "/api/local-stock-financials"]);
    assert.match(page.text(), /3\/3 项数据已就绪/);
    assert.doesNotMatch(page.text(), /基本面证券与请求不匹配/);
    const full = page.requests.length;
    page.find("./components/StockWorkspaceHeader").props.onRefresh();
    await page.settle();
    assert.equal(quotes.at(-1).code, code);
    assert.equal(quotes.at(-1).market, us ? "US" : "CN");
    for (const suffix of ["stock-data", "stock-news", "stock-financials"]) {
      assert.ok(page.requests.slice(full).some(item => item.endpoint.endsWith(suffix)));
    }
  }
});

test("guide retry restores growth evidence without reloading history or news", async context => {
  let ready = false;
  const page = harness({ fetchImpl(endpoint) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
    if (endpoint.includes("news")) return textResponse(articlesFor("AAPL"));
    if (!endpoint.includes("financials")) return textResponse(csv);
    if (!ready) return { ...jsonResponse({ error: "财务超时" }), ok: false };
    const financials = libraries["./lib/financials"].emptyFinancialDataset();
    financials.analysis.periods = [{ reportDate: "2026-06-30", ttm: {}, ttmYoY: { revenue: 30 } }];
    return jsonResponse({ ...financials, code: "AAPL", reports: [{ reportDate: "2026-06-30" }] });
  } });
  context.after(page.unmount);
  await page.settle();
  const guide = () => page.find("./components/BeginnerGuideCard").props;
  const growth = () => guide().report.dimensions.find(item => item.key === "growth");
  assert.equal(guide().financialState, "error");
  assert.equal(growth().coverage, 0);
  const start = page.requests.length;
  ready = true;
  guide().onRetry();
  await page.settle();
  assert.deepEqual(page.requests.slice(start).map(item => item.endpoint), ["/api/us-stock-financials"]);
  assert.equal(guide().financialState, "success");
  assert.equal(growth().coverage, 33);
  assert.match(page.text(), /产品公告/);
});

test("研究评分在财务延迟或失败时注明暂评，取得同一证券财务后去掉提示", async context => {
  for (const fail of [false, true]) {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const page = harness({ fetchImpl(endpoint) {
      if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
      if (endpoint.includes("news")) return textResponse(articlesFor("AAPL"));
      if (endpoint.includes("financials")) return pending;
      return textResponse(csv);
    } });
    context.after(page.unmount);
    await page.settle();
    const notice = () => page.find("./components/StockScoreCard").props.notice;
    assert.equal(notice(), "暂评 · 等待财务");
    release(jsonResponse(fail ? { code: "OTHER" } : {
      ...libraries["./lib/financials"].emptyFinancialDataset(), code: "AAPL",
      reports: [{ reportDate: "2026-06-30" }],
    }));
    await page.settle();
    assert.equal(notice(), fail ? "暂评 · 财务未取得" : "");
  }
});

test("the chart defaults to MACD and retains an explicitly shared lower indicator", async context => {
  for (const [value, expected] of [["", "MACD"], ["bad", "MACD"], ["VOL", "VOL"], ["KDJ", "KDJ"], ["RSI", "RSI"]]) {
    const page = harness({ query: "?stock=US:AAPL&tab=market" + (value ? "&lower=" + value : "") });
    context.after(page.unmount);
    const nodes = page.nodes(await page.settle());
    const active = nodes.filter(node => node.type === "button" && node.props["aria-pressed"] === true
      && ["MACD", "VOL", "KDJ", "RSI"].includes(node.props.children));
    assert.deepEqual(active.map(node => node.props.children), [expected]);
  }
});

test("基准切换隔离迟到响应、错股和跨市场数据，手动补取只刷新本次计算基准", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T18:05:00Z") });
  const indexCsv = (code, market = "US") => [
    `#META,股票代码=${code},市场=${market},价格口径=不复权,成交数据级别=日K聚合,采集时间=2026-12-24 13:02:00`,
    "交易日期,成交时间,股票代码,成交价格(元),成交量(股),成交金额(元),数据级别",
    ...["09:30:00", "11:00:00", "14:00:00", "16:00:00"].map(time =>
      ["2026-12-24", time, code, code === "SPY" ? 200 : 300, 1000, 200000, "日K聚合"].join(",")),
  ].join("\n");
  let late, lateSignal, diaTries = 0;
  const page = harness({ query: "?stock=US:AAPL&tab=models&mode=pro&rule=v3", fetchImpl(endpoint, options) {
    if (endpoint.includes("lookup")) return jsonResponse({ code: "AAPL", name: "Apple", market: "US" });
    if (endpoint.includes("news")) return textResponse(articlesFor("AAPL"));
    if (endpoint.includes("financials")) return textResponse("{}");
    const { code } = JSON.parse(options.body);
    if (code === "AAPL") return textResponse(csv);
    if (code === "QQQ") {
      lateSignal = options.signal;
      return new Promise(resolve => { late = resolve; });
    }
    if (code === "DIA") {
      diaTries++;
      if (diaTries === 1) return textResponse(indexCsv("SPY"));
      if (diaTries === 2) return textResponse(indexCsv("DIA", "CN"));
    }
    return textResponse(indexCsv(code));
  } });
  context.after(page.unmount);
  const card = () => page.find("./components/SignalBacktestCard").props;
  const study = () => card().children.props.study;
  const choose = async code => {
    const selector = page.nodes(await page.settle()).find(node => node.props?.["aria-label"] === "相对表现比较基准");
    selector.props.onChange({ target: { value: code } });
    await page.settle();
  };
  await page.settle();
  assert.equal(study().benchmark[0].close, 200);
  assert.match(card().benchmarkDetail, /定稿至 2026-12-24/);
  await choose("QQQ");
  assert.equal(study().benchmark.length, 0);
  assert.equal(study().benchmarkDataset, null);
  assert.match(card().benchmarkStatus, /QQQ.*加载中/);
  await choose("DIA");
  assert.equal(lateSignal.aborted, true);
  late(textResponse(indexCsv("QQQ")));
  await page.settle();
  const before = page.requests.length;
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(study().benchmark.length, 0);
    assert.match(card().benchmarkStatus, /DIA.*加载失败/);
    const retry = page.nodes(await page.settle()).find(node => node.props?.children === "重新加载计算基准");
    retry.props.onClick();
    await page.settle();
  }
  assert.deepEqual(page.requests.slice(before).map(row => JSON.parse(row.options.body).code), ["DIA", "DIA"]);
  assert.equal(study().benchmarkDataset.codes[0], "DIA");
  assert.equal(study().benchmark[0].close, 300);
  assert.equal(card().trendStudy.props.benchmark, study().benchmark);
  assert.equal(card().trendStudy.props.code, "AAPL");
});

test("panning without a pointer keeps the OHLC ribbon on the last visible candle", async t => {
  const page = harness({ query: "?stock=US:AAPL&tab=market" });
  t.after(page.unmount);
  const screen = async () => page.nodes(await page.settle());
  const chart = (await screen()).find(node => node.props?.onRangeChange && node.props.onHover);
  const date = async () => (await screen()).find(node => node.props?.className === "ohlc-ribbon").props.children[0].props.children;
  assert.equal(await date(), "2026-10-20");
  chart.props.onRangeChange({ from: 0, to: 0 });
  assert.equal(await date(), "2026-10-19");
  chart.props.onRangeChange({ from: 0, to: 1 });
  chart.props.onHover(0);
  assert.equal(await date(), "2026-10-19");
  chart.props.onHover(null);
  assert.equal(await date(), "2026-10-20");
});

test("模型页离线合并连接错误，重试只读取待恢复的分支并留在模型页", async t => {
  let connected = false;
  const page = harness({
    query: "?stock=600519&tab=models",
    fetchImpl(endpoint) {
      if (endpoint.includes("news")) return textResponse(articlesFor("600519"));
      if (!connected) throw new Error("Failed to fetch");
      if (endpoint.includes("financials")) return jsonResponse({
        ...libraries["./lib/financials"].emptyFinancialDataset(), code: "600519", reports: [{ reportDate: "2026-06-30" }],
      });
      return textResponse(csv.replaceAll("AAPL", "600519"));
    },
  });
  t.after(page.unmount);
  await page.settle();
  const first = initialScreen(page);
  assert.doesNotMatch(first.text, /Failed to fetch/);
  assert.equal(first.text.match(/上次网络请求未完成/g)?.length, 1);
  assert.match(first.text, /日 K、基本面需手动重试，实时行情自动重试/);
  assert.match(first.text, /舆情资讯.*已就绪/);
  connected = true;
  const before = page.requests.length;
  first.retry.props.onClick();
  await page.settle();
  assert.deepEqual(page.requests.slice(before).map(row => row.endpoint).sort(), ["/api/local-stock-data", "/api/local-stock-financials"]);
  assert.match(page.text(), /3\/3 项数据已就绪/);
  assert.doesNotMatch(page.text(), /待手动重试|网络请求未完成|Failed to fetch/);
  assert.equal(page.find("WorkspaceTabs").props.value, "models");
});
