import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { GET } from "../app/api/screener/route.ts";
import { fetchText } from "../app/lib/screenerData.ts";
import { fetchUSDailyRows } from "../app/lib/usStockMarket.ts";
import { fetchUSFinancials } from "../app/lib/usStockFinancials.ts";
import { fetchGlobalIndexFeed } from "../app/lib/globalIndexes.ts";

const rows = Array.from({ length: 30 }, (_, index) => ({
  d: new Date(Date.UTC(2026, 8, 1 + index)).toISOString().slice(0, 10),
  o: 98 + index * .1, h: 101 + index * .1, l: 97 + index * .1, c: 100 + index * .1, v: 1_000_000,
}));
const quote = { symbol: "AAPL", name: "Apple", market: "NASDAQ", category: "Technology", price: 100, chg: 4, preclose: 96, open: 97, high: 101, low: 96, volume: 10_000_000, mktcap: 100_000_000_000 };

function fixture(input, { failedPage = false, failedHistory = false } = {}) {
  const url = new URL(input);
  if (url.pathname.includes("US_CategoryService.getList")) {
    if (failedPage && url.searchParams.get("page") === "2") return new Response("unavailable", { status: 404 });
    return new Response(`var x=(${JSON.stringify({ count: 280, data: [quote] })})`);
  }
  if (url.pathname.includes("US_MinKService.getDailyK")) {
    if (failedHistory && url.searchParams.get("symbol") === "AAPL") return new Response("unavailable", { status: 404 });
    return new Response(`var x=(${JSON.stringify(rows)})`);
  }
  return new Response("optional upstream unavailable", { status: 404 });
}

test("route cancellation stops queued pages, does not poison a simultaneous request or later cache", async (context) => {
  const controller = new AbortController();
  const abandonedSignals = [];
  let abandon = true;
  context.mock.method(globalThis, "fetch", async (input, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    if (abandon) {
      abandonedSignals.push({ signal: init.signal, list: String(input).includes("US_CategoryService.getList") });
      return new Promise(() => {}); // Simulates a provider ignoring AbortSignal.
    }
    return fixture(input);
  });
  const abandoned = GET(new Request("http://localhost/api/screener?market=US", { signal: controller.signal }));
  await setImmediate();
  assert.equal(abandonedSignals.filter((entry) => entry.list).length, 5);
  abandon = false;
  const healthy = GET(new Request("http://localhost/api/screener?market=US"));
  controller.abort();
  assert.equal((await abandoned).status, 499);
  const response = await healthy;
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.opportunities.length, 1);
  assert.equal(payload.diagnostics.incomplete, false);
  assert.ok(abandonedSignals.every((entry) => entry.signal.aborted));
  assert.equal(abandonedSignals.filter((entry) => entry.list).length, 5, "remaining nine pages must not start after cancellation");
  context.mock.method(globalThis, "fetch", async () => { throw new Error("successful snapshot should be cached"); });
  assert.equal((await GET(new Request("http://localhost/api/screener?market=US"))).status, 200);
});

test("route has a whole-request deadline even when all fetch promises ignore abort", async (context) => {
  const signals = [];
  const originalTimer = globalThis.setTimeout;
  context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => originalTimer(callback, ms === 25_000 ? 10 : ms, ...args));
  context.mock.method(globalThis, "fetch", async (_input, init) => { signals.push(init.signal); return new Promise(() => {}); });
  const response = await GET(new Request("http://localhost/api/screener?market=CN"));
  assert.equal(response.status, 504);
  assert.equal((await response.json()).code, "SCREENER_TIMEOUT");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.ok(signals.length > 0 && signals.every((signal) => signal.aborted));
});

test("a slow failed request cannot replace a newer completed snapshot with stale fallback", async (context) => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?concurrent=${Date.now()}`);
  let failing = true;
  const release = [];
  context.mock.method(globalThis, "fetch", async (input) => {
    if (failing && String(input).includes("US_CategoryService.getList")) {
      return new Promise((resolve) => release.push(() => resolve(new Response("unavailable", { status: 404 }))));
    }
    return fixture(input);
  });
  const older = fetchScreenerFeed("US");
  await setImmediate();
  failing = false;
  const newer = await fetchScreenerFeed("US");
  // Fail every remaining page after the five original workers are released.
  context.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 404 }));
  release.forEach((resolve) => resolve());
  assert.equal(await older, newer);
  assert.equal(await fetchScreenerFeed("US"), newer);
  assert.doesNotMatch(newer.quoteStatus, /缓存快照/);
});

test("incomplete pages and zero analyzed candidates are explicit and use a short retry cache", async (context) => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?incomplete=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async (input) => fixture(input, { failedPage: true, failedHistory: true }));
  const partial = await fetchScreenerFeed("US");
  assert.equal(partial.opportunities.length, 0);
  assert.equal(partial.diagnostics.qualityCount, 1);
  assert.equal(partial.diagnostics.failedPageCount, 1);
  assert.equal(partial.diagnostics.requestedPageCount, 14);
  assert.equal(partial.diagnostics.failedHistoryCount, 1);
  assert.equal(partial.diagnostics.incomplete, true);
  assert.match(partial.diagnostics.warnings.join("；"), /分页 1\/14.*历史数据/);
  const now = Date.now();
  context.mock.method(Date, "now", () => now + 21_000);
  context.mock.method(globalThis, "fetch", async (input) => fixture(input));
  const recovered = await fetchScreenerFeed("US");
  assert.equal(recovered.opportunities.length, 1);
  assert.equal(recovered.diagnostics.incomplete, false);
});

test("cancelling a refresh never converts it into a successful stale-cache response", async (context) => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?cancel-stale=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async (input) => fixture(input));
  const snapshot = await fetchScreenerFeed("US");
  const now = Date.now();
  context.mock.method(Date, "now", () => now + 121_000);
  context.mock.method(globalThis, "fetch", async () => new Promise(() => {}));
  const controller = new AbortController();
  const refresh = fetchScreenerFeed("US", controller.signal);
  await setImmediate();
  controller.abort();
  await assert.rejects(refresh, { name: "AbortError" });
  context.mock.method(Date, "now", () => now);
  assert.equal(await fetchScreenerFeed("US"), snapshot);
  assert.doesNotMatch(snapshot.quoteStatus, /缓存快照/);
});

test("upstream body reads are bounded and retrying stops immediately on parent cancellation", async (context) => {
  const originalTimer = globalThis.setTimeout;
  context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => originalTimer(callback, ms === 9_000 ? 5 : ms, ...args));
  let calls = 0;
  const signals = [];
  context.mock.method(globalThis, "fetch", async (_input, init) => {
    calls += 1;
    signals.push(init.signal);
    return { ok: true, text: () => new Promise(() => {}) };
  });
  await assert.rejects(fetchText("https://example.com/stalled-body", 1024), { name: "TimeoutError" });
  assert.equal(calls, 2);
  assert.ok(signals.every((signal) => signal.aborted));
  const controller = new AbortController();
  const pending = fetchText("https://example.com/cancel", 1024, controller.signal);
  await setImmediate();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(calls, 3, "cancelled requests must not retry");
});

test("US history, SEC financials and global index requests honor caller cancellation", async (context) => {
  const signals = [];
  context.mock.method(globalThis, "fetch", async (_input, init) => { signals.push(init.signal); return new Promise(() => {}); });
  for (const load of [
    (signal) => fetchUSDailyRows("AAPL", 30, signal),
    (signal) => fetchUSFinancials("AAPL", signal),
    (signal) => fetchGlobalIndexFeed(new Date(), signal),
  ]) {
    const controller = new AbortController();
    const request = load(controller.signal);
    await setImmediate();
    controller.abort();
    await assert.rejects(request, { name: "AbortError" });
  }
  assert.ok(signals.length >= 5 && signals.every((signal) => signal.aborted));
});

function pageHarness() {
  const source = readFileSync(new URL("../app/screener/page.tsx", import.meta.url), "utf8");
  const names = [...source.matchAll(/const \[(\w+), \w+\] = useState/g)].map((match) => match[1]);
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const states = [];
  const refs = [];
  let stateIndex = 0;
  let refIndex = 0;
  let effects = [];
  const exports = {};
  vm.runInNewContext(code, {
    exports, AbortController, DOMException, Error, Promise, Date,
    fetch: (...args) => globalThis.fetch(...args),
    require(name) {
      if (name === "react") return {
        useState(initial) {
          const index = stateIndex++;
          if (!(index in states)) states[index] = initial;
          return [states[index], (value) => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
        },
        useRef(initial) { const index = refIndex++; refs[index] ??= { current: initial }; return refs[index]; },
        useMemo(compute) { return compute(); },
        useEffect(effect) { effects.push(effect); },
      };
      if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
      if (name.includes("requestDeadline")) return { createRequestDeadline };
      if (name.includes("browserCache")) return { readCachedText: async () => null, writeCachedText: async () => {} };
      if (name.includes("AppearanceProvider")) return { useAppearance: () => ({ appearance: "light", toggleAppearance() {} }) };
      if (name.includes("useWorkspaceView")) return { useWorkspaceView: () => ["candidates", () => {}] };
      if (name.endsWith("security")) return { stockRouteKey: (stock) => stock.symbol, stockStorageKey: (stock) => stock.symbol };
      return { default: {}, accountStorage: { getItem: () => null } };
    },
  });
  return {
    render() { stateIndex = 0; refIndex = 0; effects = []; return exports.default(); },
    startRequest() { return effects[1](); },
    get(name) { assert.ok(names.includes(name)); return states[names.indexOf(name)]; },
    set(name, value) { assert.ok(names.includes(name)); states[names.indexOf(name)] = value; },
  };
}

function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  for (const child of [node.props?.children].flat(Infinity)) {
    const match = findElement(child, predicate);
    if (match) return match;
  }
  return null;
}

function elementText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return [node?.props?.children].flat(Infinity).map((child) => child == null ? "" : elementText(child)).join("");
}

test("first screen distinguishes quotes read, completed scores and the filtered list", async (context) => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?coverage-page=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async (input) => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const first = { ...feed.opportunities[0], score: 72 };
  assert.equal(first.quoteEvidence.source, "新浪美股日 K（评分参考价）");
  assert.equal(first.quoteEvidence.finality, "日 K 定稿待核验");
  assert.doesNotMatch(first.reasons.join(" "), /收盘承接/);
  const page = pageHarness();
  page.set("market", "US");
  page.set("feeds", { US: { ...feed, opportunities: [first], diagnostics: { ...feed.diagnostics, scannedCount: 5579, analyzedCount: 36 } } });
  const tree = page.render();
  const coverage = findElement(tree, (item) => item.props?.["aria-label"] === "选股覆盖");
  assert.ok(coverage);
  assert.match(elementText(coverage), /读取报价 5,579 → 实际日 K 评分 36 → 当前筛后候选 1/);
  assert.match(elementText(coverage), /涨幅榜.*分钟信号未覆盖.*样本限额.*快照采集.*页面刷新/);
});

test("category badges use the same default 60-point filter as their lists", async (context) => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?tab-page=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async (input) => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const stock = { ...feed.opportunities[0], strategies: ["建仓观察"], score: 59 };
  const page = pageHarness();
  page.set("market", "US");
  page.set("feeds", { US: { ...feed, opportunities: [stock] } });
  const findTab = (tree) => findElement(tree, (item) => item.type === "button" && elementText(item).startsWith("建仓观察"));
  const tab = findTab(page.render());
  assert.equal(elementText(tab), "建仓观察0");
  tab.props.onClick();
  assert.equal(page.get("minimumScore"), 60);
  assert.match(elementText(page.render()), /当前快照筛选无候选/);
  page.set("minimumScore", 50);
  assert.equal(elementText(findTab(page.render())), "建仓观察1");
});

test("failed, partial, and successful empty scans keep their own dates and previous results per market", async (context) => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?retry-status=${Date.now()}`);
  let stage = "complete";
  context.mock.method(globalThis, "fetch", async (input) => stage === "failed"
    ? new Response("offline", { status: 404 }) : fixture(input, { failedPage: stage === "partial", failedHistory: stage === "partial" }));
  const success = await fetchScreenerFeed("US");
  stage = "partial";
  const partial = await fetchScreenerFeed("US", undefined, true);
  assert.equal(partial.diagnostics.incomplete, true);
  stage = "failed";
  const fallback = await fetchScreenerFeed("US", undefined, true);
  assert.equal(fallback.delivery, "fallback");
  assert.equal(fallback.fetchedAt, success.fetchedAt);
  assert.equal(fallback.tradeDate, success.tradeDate);
  assert.equal(fallback.session, success.session);
  await assert.rejects(fetchScreenerFeed("CN", undefined, true));
  const page = pageHarness();
  page.set("market", "US");
  page.set("lastSuccess", { US: success });
  page.set("feeds", { US: partial });
  let tree = page.render();
  assert.match(elementText(tree), /报价已读取 · 日 K 评分全部失败/);
  findElement(tree, (item) => item.type === "button" && elementText(item) === "看上次成功结果").props.onClick();
  tree = page.render();
  assert.match(elementText(tree), /显示上次成功结果.*交易日.*采集时段.*快照采集/);
  assert.doesNotMatch(elementText(tree), /今日精选/);
  page.set("previousMarket", null);
  page.set("feeds", { US: { ...success, opportunities: [] } });
  assert.match(elementText(page.render()), /当前快照筛选无候选/);
});

test("page timeout exits refreshing, offers retry, and retry accepts fresh data", async (context) => {
  const originalTimer = globalThis.setTimeout;
  context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => originalTimer(callback, ms === 30_000 ? 5 : ms, ...args));
  let calls = 0;
  context.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    return calls === 1 ? new Promise(() => {}) : Response.json({ market: "CN", opportunities: [], fetchedAt: "recovered" });
  });
  const page = pageHarness();
  page.render();
  const cleanup = page.startRequest();
  await new Promise((resolve) => originalTimer(resolve, 20));
  assert.equal(page.get("loadingMarket"), null);
  assert.match(page.get("errors").CN, /加载超时/);
  const tree = page.render();
  const error = findElement(tree, (node) => node.type?.name === "ErrorState");
  assert.ok(error, "timeout must render an actionable error state");
  error.props.onRetry();
  cleanup();
  page.render();
  const retryCleanup = page.startRequest();
  await setImmediate();
  assert.equal(page.get("loadingMarket"), null);
  assert.equal(page.get("errors").CN, "");
  assert.equal(page.get("feeds").CN.fetchedAt, "recovered");
  retryCleanup();
});

test("switching markets aborts the old page request and discards its late response", async (context) => {
  let release;
  const signals = [];
  context.mock.method(globalThis, "fetch", async (url, init) => {
    signals.push(init.signal);
    if (url.endsWith("CN")) return new Promise((resolve) => { release = resolve; });
    return Response.json({ market: "US", opportunities: [], fetchedAt: "new-market" });
  });
  const page = pageHarness();
  page.render();
  const cleanup = page.startRequest();
  await setImmediate();
  cleanup();
  page.set("market", "US");
  page.render();
  const usCleanup = page.startRequest();
  await setImmediate();
  release(Response.json({ market: "CN", opportunities: [], fetchedAt: "abandoned" }));
  await setImmediate();
  assert.equal(signals[0].aborted, true);
  assert.equal(page.get("feeds").CN, undefined);
  assert.equal(page.get("feeds").US.fetchedAt, "new-market");
  assert.equal(page.get("loadingMarket"), null);
  usCleanup();
});
