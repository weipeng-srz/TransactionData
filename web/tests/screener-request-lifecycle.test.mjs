import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { readScanStream } from "../app/lib/screenerScan.ts";
import { roundStatus } from "../app/lib/candidateValidation.ts";
import * as ranking from "../app/lib/scanRanking.ts";
import * as assessment from "../app/lib/screenerAssessment.ts";
import * as scanRecovery from "../app/features/screener/scanRecovery.ts";
import * as poolEvidence from "../app/features/screener/researchPoolEvidence.ts";
import { GET } from "../app/api/screener/route.ts";
import { fetchText } from "../app/lib/screenerData.ts";
import { fetchUSDailyRows } from "../app/lib/usStockMarket.ts";
import { fetchUSFinancials } from "../app/lib/usStockFinancials.ts";
import { fetchGlobalIndexFeed } from "../app/lib/globalIndexes.ts";
import * as navigation from "../app/lib/workspaceNavigation.ts";

const rows = Array.from({ length: 30 }, (_, index) => ({
  d: new Date(Date.UTC(2026, 8, 1 + index)).toISOString().slice(0, 10),
  o: 98 + index * .1, h: 101 + index * .1, l: 97 + index * .1, c: 100 + index * .1, v: 1_000_000,
}));
const quote = { symbol: "AAPL", name: "Apple", market: "NASDAQ", category: "Technology", price: 100, chg: 4, preclose: 96, open: 97, high: 101, low: 96, volume: 10_000_000, mktcap: 100_000_000_000 };

function fixture(input, { failedPage = false, failedHistory = false } = {}) {
  const url = new URL(input);
  if (url.pathname.includes("US_CategoryService.getList")) {
    if (failedPage && url.searchParams.get("page") === "2") return new Response("unavailable", { status: 404 });
    return new Response(`var x=(${JSON.stringify({ count: 1, data: url.searchParams.get("page") === "1" ? [quote] : [] })})`);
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
    return new Response(new ReadableStream());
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

function pageHarness({ cache, view = "candidates", browser, storage, account } = {}) {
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
    exports, AbortController, DOMException, Error, Promise, Date, URL, URLSearchParams, Event, crypto: globalThis.crypto,
    ResizeObserver: browser?.ResizeObserver,
    window: { location: new URL("http://localhost/screener"), history: { pushState() {} }, dispatchEvent() {}, ...browser }, document: browser,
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
        useEffectEvent(callback) {
          const index = refIndex++;
          refs[index] = callback;
          return (...args) => refs[index](...args);
        },
      };
      if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
      if (name.endsWith("/AppSelect")) return { AppSelect: "AppSelect", SelectOption: "SelectOption" };
      if (name.includes("requestDeadline")) return { createRequestDeadline };
      if (name.includes("browserCache")) return cache ?? { readCachedText: async () => null, writeCachedText: async () => {} };
      if (name.endsWith("useCandidateQuotes")) return { useCandidateQuotes: () => undefined };
      if (name.endsWith("scanRecovery")) return scanRecovery;
      if (name.endsWith("researchPoolEvidence")) return poolEvidence;
      if (name.endsWith("screenerScan")) return { readScanStream };
      if (name.endsWith("scanRanking")) return ranking;
      if (name.endsWith("screenerAssessment")) return assessment;
      if (name.endsWith("ResearchPoolView")) return { default: "ResearchPoolView" };
      if (name.endsWith("workspaceNavigation")) return navigation;
      if (name.endsWith("accountStorage") && account) return account;
      if (name.endsWith("accountStorage") && storage) return { accountStorage: storage, flushAccountStorageKey: async () => {} };
      if (name.endsWith("candidateValidation")) return { roundStatus };
      if (name.endsWith("RoundScan")) return { default: "RoundScan" };
      if (name.endsWith("StrategyEvidenceView")) return { default: "StrategyEvidenceView" };
      if (name.endsWith("CandidateValidation")) return { default: "CandidateValidation" };
      if (name.includes("AppearanceProvider")) return { useAppearance: () => ({ appearance: "light", toggleAppearance() {} }) };
      if (name.includes("useWorkspaceView")) return { useWorkspaceView: () => [view, () => {}] };
      if (name.endsWith("security")) return { stockRouteKey: (stock) => stock.symbol, stockStorageKey: (stock) => stock.symbol };
      return { default: {}, accountStorage: { getItem: () => null } };
    },
  });
  return {
    render() { stateIndex = 0; refIndex = 0; effects = []; return exports.default(); },
    initStorage() { return effects[0](); },
    startRequest() { return effects[1](); },
    readCache() { return effects[2](); },
    watchRound() { return effects[5](); },
    syncLocation() { return effects[6](); },
    positionRow() { return effects[7](); },
    positionChapter() { return effects[8](); },
    savePausedView() { return effects[11](); },
    mountDialog() { return effects.at(-1)(); },
    remount() { states.length = 0; refs.length = 0; },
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

test("price evidence opens in its own row and spans the visible columns in both layouts", async context => {
  const page = pageHarness();
  const feed = await pagePayload(context, "US");
  const first = { ...feed.opportunities[0], score: 85, strategies: ["今日精选"] };
  page.set("feeds", { US: { ...feed, opportunities: [first, { ...first, symbol: "NVDA" }] } });
  page.set("market", "US");
  page.set("loadingMarket", null);
  const toggle = (tree, symbol) => {
    const evidence = findElement(tree, item => item.type?.name === "CandidateEvidence" && item.props.row && item.props.stock.symbol === symbol);
    return findElement(evidence.type(evidence.props), item => item.type === "button");
  };
  const detail = (tree, id) => findElement(tree, item => item.type === "tr" && item.props.id === id);
  const button = toggle(page.render(), "AAPL");
  assert.equal(button.props["aria-expanded"], false);
  button.props.onClick();
  const opened = page.render();
  const control = toggle(opened, "AAPL");
  assert.equal(control.props["aria-expanded"], true);
  const id = control.props["aria-controls"];
  assert.ok(id);
  const row = detail(opened, id);
  assert.equal(findElement(row, item => item.type === "td").props.colSpan, 7);
  assert.equal(row.props["data-candidate-key"], undefined);
  assert.ok(findElement(opened, item => item.props?.["data-candidate-key"] === "US:AAPL"));
  const body = findElement(row, item => item.type?.name === "PriceEvidence");
  assert.match(elementText(body.type(body.props)), /AAPL · 前高与报价/);
  assert.equal(toggle(opened, "NVDA").props["aria-expanded"], false);
  page.set("professionalMode", false);
  const compact = page.render();
  assert.equal(findElement(detail(compact, id), item => item.type === "td").props.colSpan, 5);
  toggle(compact, "AAPL").props.onClick();
  assert.equal(detail(page.render(), id), null);
});

test("candidate lookup keeps the original ranks and full tracking list across markets", async context => {
  const page = pageHarness();
  const feed = await pagePayload(context, "US");
  const first = { ...feed.opportunities[0], name: "Alpha", score: 85, strategies: ["今日精选"] };
  const second = { ...first, symbol: "BETA", name: "模拟设备", score: 80 };
  page.set("feeds", { US: { ...feed, opportunities: [first, second] }, CN: { ...feed, market: "CN", opportunities: [{ ...first, market: "CN", currency: "CNY", symbol: "600000" }] } });
  page.set("market", "US");
  page.set("loadingMarket", null);
  const search = () => findElement(page.render(), item => item.props?.type === "search");
  const button = text => findElement(page.render(), item => item.type === "button" && elementText(item) === text);
  const row = key => findElement(page.render(), item => item.props?.["data-candidate-key"] === key);
  search().props.onChange({ target: { value: "  ｂEtＡ " } });
  assert.equal(row("US:AAPL"), null);
  assert.match(elementText(row("US:BETA")), /^已评样本第 2/);
  const mobile = findElement(page.render(), item => item.type?.name === "MobileOpportunityCard");
  assert.equal(mobile.props.rank, 2);
  const validation = findElement(page.render(), item => item.type === "CandidateValidation" && item.props.feed);
  assert.deepEqual(Array.from(validation.props.stocks, item => item.symbol), ["AAPL", "BETA"]);
  search().props.onChange({ target: { value: "设备" } });
  assert.ok(row("US:BETA"));
  button("A股").props.onClick();
  assert.equal(search().props.value, "");
  button("美股").props.onClick();
  assert.equal(search().props.value, "设备");
  search().props.onChange({ target: { value: "无匹配" } });
  assert.equal(row("US:BETA"), null);
  assert.match(elementText(page.render()), /没有匹配的候选/);
  button("恢复默认").props.onClick();
  assert.equal(search().props.value, "");
  assert.ok(row("US:AAPL"));
});

test("expanding focuses the first new candidate and collapsing restores the original pager position", async context => {
  const feed = await pagePayload(context, "US");
  const opportunities = Array.from({ length: 64 }, (_, index) => ({
    ...feed.opportunities[0], symbol: `A${index}`, score: 85, strategies: ["今日精选"],
  }));
  const calls = [];
  const page = pageHarness({ browser: {
    innerHeight: 840,
    requestAnimationFrame(fn) { fn(); return 1; },
    scrollBy({ top }) { calls.push(top); },
  } });
  page.set("market", "US");
  page.set("loadingMarket", null);
  page.set("feeds", { US: { ...feed, opportunities, diagnostics: { ...feed.diagnostics, monitor: { version: "sample" } } } });
  const focusable = (label, top) => ({
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top, bottom: top + 32 }),
    focus({ preventScroll }) { assert.equal(preventScroll, true); calls.push(label); },
  });
  const pager = {
    isConnected: true,
    previousElementSibling: { querySelectorAll: () => opportunities.map((_, index) => ({ querySelector: () => focusable(index, 450) })) },
    querySelector: () => focusable("more", -610),
  };
  const currentTarget = { closest: () => pager, getBoundingClientRect: () => ({ top: 390 }) };
  for (const [name, initial] of [["desktopRows", 60], ["mobileVisibleStockCount", 4]]) {
    const click = label => {
      const controls = findElement(page.render(), item => item.props?.["data-ranking-pager"]
        && elementText(item).startsWith(initial === 60 ? "表格已显示" : "已显示"));
      findElement(controls, item => item.type === "button" && elementText(item).startsWith(label)).props.onClick({ currentTarget });
    };
    click("再显示");
    assert.equal(page.get(name), initial + 4);
    click("收起");
    assert.equal(page.get(name), initial);
    assert.deepEqual(calls.splice(0), [initial, -1000, "more"]);
  }
});

test("delayed chapter links open the research section once unless the reader has moved on", async context => {
  const feed = await pagePayload(context, "US");
  for (const moved of [false, true]) {
    const events = new EventTarget();
    const details = { open: false };
    const scrolls = [];
    const page = pageHarness({ browser: {
      location: new URL("http://localhost/screener?market=US#phase-scanner-title"),
      innerHeight: 840,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      requestAnimationFrame(fn) { fn(); return 1; },
      cancelAnimationFrame() {},
      getElementById(id) {
        if (id === "screener-tab-candidates") return { closest: () => ({ getBoundingClientRect: () => ({ bottom: 136 }) }) };
        if (id === "phase-scanner-title") return { closest: () => details, getBoundingClientRect: () => ({ top: 1780, bottom: 1810 }) };
        return null;
      },
      scrollBy({ top }) { scrolls.push(top); },
    } });
    page.set("market", "US");
    page.set("loadingMarket", "US");
    page.render();
    const stop = page.positionChapter();
    if (moved) events.dispatchEvent(new Event("wheel"));
    assert.deepEqual(scrolls, []);
    stop();
    page.set("feeds", { US: feed });
    page.set("loadingMarket", null);
    page.render();
    const finish = page.positionChapter();
    events.dispatchEvent(new Event("hashchange"));
    finish();
    assert.equal(details.open, !moved);
    assert.deepEqual(scrolls, moved ? [] : [1780 - 136 - 12]);
  }
});

test("screener dropdowns keep numeric thresholds and market-specific choices through the shared control", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?filters=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const page = pageHarness();
  page.set("market", "US");
  page.set("feeds", { US: feed });
  const dropdown = label => {
    const field = findElement(page.render(), item => item.type === "label" && elementText(item).startsWith(label));
    return findElement(field, item => item.type === "AppSelect");
  };
  const score = dropdown("最低评分");
  assert.ok(findElement(score, item => item.type === "SelectOption" && item.props.value === 70));
  score.props.onChange({ target: { value: "70" } });
  assert.equal(dropdown("最低评分").props.value, 70);
  dropdown("证券类型").props.onChange({ target: { value: "ETF" } });
  assert.equal(dropdown("证券类型").props.value, "ETF");
  assert.doesNotMatch(elementText(dropdown("跟踪状态")), /涨停不可追/);
});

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
  page.set("feeds", { US: { ...feed, opportunities: [first], diagnostics: { ...feed.diagnostics, scannedCount: 5579, analyzedCount: 36, sampling: undefined } } });
  const tree = page.render();
  const coverage = findElement(tree, (item) => item.props?.["aria-label"] === "选股覆盖");
  assert.ok(coverage);
  const summary = findElement(coverage, (item) => item.type === "summary");
  assert.match(elementText(summary), /美股涨幅榜 5,579.*已评分 36.*待评 未知/);
  assert.doesNotMatch(elementText(summary), /5,543/);
  assert.ok(findElement(tree, item => item.type === "button" && elementText(item).includes("查看 1 只候选")));
  assert.equal(findElement(tree, item => item.props?.id === "candidate-results").props.tabIndex, -1);
  assert.match(elementText(coverage), /读取报价 5,579 → 实际日 K 评分 36 → 当前筛后候选 1/);
  assert.match(elementText(coverage), /涨幅榜.*分钟信号未覆盖.*样本限额.*快照采集.*页面刷新/);
  const footer = findElement(tree, item => item.type === "footer" && elementText(item).includes("行情来自"));
  assert.match(elementText(footer), /采集时间 .*美东时间/);
});

test("US coverage counts the five queued symbols, not all 266 quotes without a score", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?pending-page=${Date.now()}`);
  // Four standard quotes, 15 expanded-only (ten fit in the first sample), 261 below the threshold.
  const quotes = Array.from({ length: 280 }, (_, i) => ({
    ...quote, symbol: "Z" + String.fromCharCode(65 + Math.floor(i / 26), 65 + i % 26),
    mktcap: i < 4 ? 800_000_000 : i < 19 ? 200_000_000 : 50_000_000,
  }));
  context.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (!url.pathname.includes("US_CategoryService.getList")) return fixture(input);
    const start = (Number(url.searchParams.get("page")) - 1) * 20;
    return new Response(`var x=(${JSON.stringify({ count: 280, data: quotes.slice(start, start + 20) })})`);
  });
  const sample = await fetchScreenerFeed("US");
  const round = { ...scanPoint(), completedPages: 14, totalPages: 14 };
  const first = { ...sample, diagnostics: { ...sample.diagnostics, round } };
  const page = pageHarness();
  page.set("market", "US");
  page.set("feeds", { US: first });
  const summary = () => elementText(findElement(findElement(page.render(), node => node.props?.["aria-label"] === "选股覆盖"),
    node => node.type === "summary"));
  assert.equal(sample.diagnostics.scannedCount - sample.diagnostics.analyzedCount, 266);
  assert.equal(ranking.scoringCoverage(first, false).pending.length, 5);
  assert.match(summary(), /美股涨幅榜 280.*已评分 14.*待评 5.*门槛排除 261.*有效证券 14\/19/);
  assert.doesNotMatch(summary(), /266/);
  const pending = ranking.scoreQueue(first, false);
  const sampling = { ...first.diagnostics.sampling, requested: pending,
    shortHistory: [pending[1]], failedHistory: [pending[2]], basisExcluded: [pending[3]] };
  const next = { ...first, opportunities: [pending[0], pending[4]].map(symbol => ({ ...first.opportunities[0], symbol })),
    diagnostics: { ...first.diagnostics, sampling } };
  const result = ranking.mergeRound(first, next);
  findElement(page.render(), node => node.type === "RoundScan").props.onResult(result, 1);
  assert.match(summary(), /已评分 16.*待评 0.*门槛排除 261.*有效证券 16\/19/);
  const details = elementText(findElement(page.render(), node => node.props?.["aria-label"] === "选股覆盖"));
  assert.match(details, /失败 1.*样本或口径不足 2/);
  page.set("feeds", { US: scanRecovery.publicSnapshot(first) });
  assert.match(summary(), /快照待评 5/);
  page.set("feeds", { US: { ...first, diagnostics: { ...first.diagnostics, round: { ...round, expiresAt: new Date(0).toISOString() } } } });
  assert.match(summary(), /截止剩余 5/);
  page.set("feeds", { US: { ...first, diagnostics: { ...first.diagnostics, expandedQualityCount: 18 } } });
  assert.match(summary(), /待评 未知/);
  assert.doesNotMatch(summary(), /门槛排除/);
});

test("CN summary follows the round scope even for quotes outside the first prefilter", async context => {
  const sample = await pagePayload(context, "CN");
  const sampling = { cap: 36, groups: [], shortHistory: [], failedHistory: [], basisExcluded: [],
    excluded: [{ symbols: ["600000", "300001"], label: "不符合趋势或平台条件", eligible: false, count: 2 },
      { symbols: ["000001"], label: "样本限额", eligible: true, count: 1 }] };
  const first = { ...sample, diagnostics: { ...sample.diagnostics, scannedCount: 3, sampling, round: scanPoint() } };
  const page = pageHarness();
  page.set("feeds", { CN: first });
  page.set("loadingMarket", null);
  for (const scope of ["all", "main", "close"]) {
    page.set("scope", scope);
    const tree = page.render();
    const scanner = findElement(tree, node => node.type === "RoundScan");
    const pending = ranking.scoreQueue(first, scanner.props.mainOnly);
    const coverage = findElement(tree, node => node.props?.["aria-label"] === "选股覆盖");
    assert.equal(pending.length, scope === "all" ? 3 : 2);
    assert.match(elementText(coverage), scope === "all" ? /待评 3/ : /主板待评 2/);
    assert.deepEqual(findElement(coverage, node => node.props?.pending).props.pending, pending);
  }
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
  assert.equal(elementText(tab), "建仓观察0/1");
  assert.equal(tab.props.title, "策略原始 1 只，筛后 0 只");
  tab.props.onClick();
  assert.equal(page.get("minimumScore"), 60);
  assert.match(elementText(page.render()), /当前快照筛选无候选/);
  assert.ok(findElement(page.render(), item => item.type === "button" && elementText(item).includes("查看无结果原因")));
  page.set("minimumScore", 50);
  assert.equal(elementText(findTab(page.render())), "建仓观察1");
});

test("screener resets board scope and filters out unknown market caps only under an explicit cap range", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?cap-page=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const stock = { ...feed.opportunities[0], market: "CN", symbol: "600001", score: 75, strategies: ["今日精选"] };
  const page = pageHarness();
  page.set("loadingMarket", null);
  page.set("feeds", { CN: { ...feed, market: "CN", opportunities: [
    { ...stock, marketCap: 0 }, { ...stock, symbol: "600002", marketCap: 10_000_000_000 },
  ] } });
  const rows = () => findElement(page.render(), item => item.type === "CandidateValidation" && item.props.feed).props.stocks;
  assert.equal(rows().length, 2);
  page.set("marketCapFilter", "mid");
  assert.deepEqual(Array.from(rows(), row => row.symbol), ["600002"]);
  page.set("scope", "main");
  const tree = page.render();
  const filtering = findElement(tree, item => item.props?.["aria-label"] === "当前筛选条件");
  assert.match(elementText(filtering), /仅沪深主板/);
  assert.match(elementText(filtering), /中盘/);
  assert.ok(!findElement(tree, item => item.type === "details" && findElement(item, child => child === filtering)));
  findElement(tree, item => item.type === "button" && elementText(item) === "恢复默认").props.onClick();
  assert.equal(page.get("scope"), "all");
  assert.equal(page.get("marketCapFilter"), "all");
  assert.equal(rows().length, 2);
});

test("Beijing quotes remain visible while unsupported watchlist and stock-detail actions stay unavailable", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?beijing-page=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const stock = { ...feed.opportunities[0], name: "京股", market: "CN", symbol: "920001", exchange: "北交所", score: 82, strategies: ["今日精选"] };
  const page = pageHarness();
  page.set("feeds", { CN: { ...feed, market: "CN", opportunities: [stock], diagnostics: { ...feed.diagnostics, beijingCount: 7 } } });
  page.set("loadingMarket", null);
  const tree = page.render();
  const coverage = findElement(tree, item => item.props?.["aria-label"] === "选股覆盖");
  assert.match(elementText(coverage), /北交所 · 已读取 7 只 · 已评分 1 只/);
  assert.ok(findElement(tree, item => item.props?.["aria-label"] === "查看京股机会详情"));
  assert.ok(!findElement(tree, item => item.props?.["aria-label"] === "加入京股自选"));
  const component = (tree, name) => findElement(tree, item => item.type?.name === name);
  for (const name of ["MobileOpportunityCard", "CompactCandidateCard"]) {
    const card = component(tree, name);
    assert.doesNotMatch(elementText(card.type(card.props)), /☆|★/);
  }
  component(tree, "CompactCandidateCard").props.onOpen();
  const drawer = component(page.render(), "OpportunityDrawer");
  const details = drawer.type(drawer.props);
  assert.match(elementText(details), /北交所.*暂未覆盖.*加入研究观察池/);
  assert.doesNotMatch(elementText(details), /加入自选|查看完整个股分析|核验中/);
});

test("pool captures the selected score before refresh and preserves its evidence through save, edit, renewal and reload", async context => {
  const key = "ticklens.screener-research-pool.v1";
  const values = new Map();
  const storage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v) };
  const feed = await pagePayload(context, "US");
  feed.quoteStatus = "日 K 滞后 · 最近已收盘交易日 2026-12-30";
  feed.diagnostics.round = { token: "private-token", startedAt: feed.fetchedAt, expiresAt: "2026-12-30T12:00:00Z" };
  const stock = feed.opportunities[0];
  const page = pageHarness({ storage });
  page.set("market", "US");
  page.set("feeds", { US: feed });
  page.set("loadingMarket", null);
  const component = name => findElement(page.render(), item => item.type === name || item.type?.name === name).props;
  component("MobileOpportunityCard").onObserve();
  const later = { ...feed, quoteStatus: "新批次", tradeDate: "2026-12-30", opportunities: [] };
  page.set("feeds", { US: later });
  const editor = component("PoolEditor");
  editor.onSave({ ...editor.entry, hypothesis: "观察成交量" });
  const first = JSON.parse(values.get(key))[0];
  assert.equal(first.score, stock.score);
  assert.equal(first.scoreEvidence.evaluationDate, stock.audit.evaluationDate);
  assert.equal(first.scoreEvidence.modelVersion, stock.audit.modelVersion);
  assert.equal(first.scoreEvidence.quoteStatus, feed.quoteStatus);
  assert.equal(first.scoreEvidence.source, feed.source);
  assert.equal(first.scoreEvidence.fetchedAt, feed.fetchedAt);
  assert.doesNotMatch(values.get(key), /private-token|新批次/);
  component("ResearchPoolView").onEdit(page.get("researchPool")[0]);
  const editing = component("PoolEditor");
  editing.onSave({ ...editing.entry, hypothesis: "复核成交量" });
  component("ResearchPoolView").onRenew(page.get("researchPool")[0]);
  const page2 = pageHarness({ storage, browser: {} });
  page2.render();
  const cleanup = page2.initStorage();
  await setImmediate();
  const [reopened] = page2.get("researchPool");
  assert.ok(reopened.renewedAt);
  assert.equal(reopened.addedAt, first.addedAt);
  assert.equal(reopened.hypothesis, "复核成交量");
  assert.deepEqual(JSON.parse(JSON.stringify(reopened.scoreEvidence)), first.scoreEvidence);
  cleanup?.();
});

test("named presets restore the full selection and new notifications never reuse a pool undo", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?preset-page=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const stored = new Map();
  const page = pageHarness({ storage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) } });
  const button = text => findElement(page.render(), item => item.type === "button" && elementText(item) === text);
  page.set("feeds", { CN: { ...feed, market: "CN", opportunities: [] } });
  page.set("loadingMarket", null);
  page.set("scope", "main");
  page.set("theme", "科技");
  page.set("strategy", "全部评分");
  page.set("sort", "rewardRisk");
  page.set("presetName", "主板方案");
  await button("保存方案").props.onClick();
  const id = page.get("selectedPresetId");
  assert.ok(id);
  button("恢复默认").props.onClick();
  findElement(page.render(), item => item.props?.["aria-label"] === "已保存筛选方案").props.onChange({ target: { value: id } });
  assert.deepEqual(["scope", "theme", "strategy", "sort"].map(key => page.get(key)), ["main", "科技", "全部评分", "rewardRisk"]);
  const entry = { symbol: "600001", market: "CN", name: "观察样本", addedAt: new Date().toISOString(), score: 50, risk: 60 };
  page.set("researchPool", [entry]);
  findElement(page.render(), item => item.type === "ResearchPoolView").props.onRemove(entry);
  assert.ok(button("撤销"));
  button("专业预设").props.onClick();
  assert.equal(button("撤销"), null);
  assert.equal(page.get("researchPool").length, 0);
});

test("a corrupted market preset key cannot hide other markets or be overwritten by a new save", async context => {
  const key = "ticklens.screener-professional-preset.v1.named.";
  const oldUS = { id: "US-1", market: "US", name: "旧方案", minimumScore: 60, maximumRisk: 100, minimumAmount: 0,
    minimumRewardRisk: 0, marketCapFilter: "all", securityType: "全部", qualityGate: true };
  const stored = new Map([[key + "CN", "{broken"], [key + "US", JSON.stringify([oldUS])]]);
  const page = pageHarness({ browser: {}, storage: { getItem: k => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) } });
  page.set("feeds", { CN: await pagePayload(context, "CN"), US: await pagePayload(context, "US") });
  page.set("loadingMarket", null);
  page.render();
  const cleanup = page.initStorage();
  await setImmediate();
  const button = text => findElement(page.render(), item => item.type === "button" && elementText(item) === text);
  assert.match(elementText(page.render()), /方案.*异常/);
  await button("保存方案").props.onClick();
  assert.equal(stored.get(key + "CN"), "{broken");
  button("美股").props.onClick();
  assert.match(elementText(page.render()), /旧方案/);
  page.set("presetName", "新方案");
  await button("保存方案").props.onClick();
  const us = JSON.parse(stored.get(key + "US"));
  assert.deepEqual(us.map(item => item.name), ["旧方案", "新方案"]);
  stored.set(key + "US", JSON.stringify([oldUS]));
  await button("更新/重命名").props.onClick();
  assert.deepEqual(JSON.parse(stored.get(key + "US")), [oldUS]);
  cleanup();
});

test("the no-match action relaxes only one selected gate and leaves other gates intact", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?relax-page=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const first = { ...feed.opportunities[0], score: 80, risk: 65, strategies: ["强势股"] };
  const page = pageHarness();
  page.set("market", "US");
  page.set("strategy", "强势股");
  page.set("minimumScore", 70);
  page.set("maximumRisk", 40);
  page.set("feeds", { US: { ...feed, opportunities: [first, { ...first, symbol: "BOTH", score: 59 }] } });
  const explanation = findElement(page.render(), item => item.type?.name === "FilterExplanation");
  const body = explanation.type(explanation.props);
  assert.match(elementText(body), /机会分 ≥70.*仅撤此项找回 0 只/);
  const relax = findElement(body, item => item.type === "button");
  assert.equal(relax.props["aria-label"], "仅撤销风险 ≤40，找回 1 只");
  relax.props.onClick();
  assert.equal(page.get("strategy"), "强势股");
  assert.equal(page.get("minimumScore"), 70);
  assert.equal(page.get("maximumRisk"), 100);
  const ranked = findElement(page.render(), item => item.type === "CandidateValidation" && item.props.feed).props.stocks;
  assert.deepEqual(Array.from(ranked, row => row.symbol), [first.symbol]);
});

test("relative-strength sorting puts unaligned and missing data after verified losses and keeps the comparison honest", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?relative-page=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const first = feed.opportunities[0];
  const audit = { ...first.audit, benchmarkWindow: { from: first.chart.dates.at(-21), to: first.audit.lastBarDate } };
  const stock = { ...first, score: 75, strategies: ["今日精选"], benchmarkReturn20: 0, relativeStrength20: -1.25, audit };
  const page = pageHarness();
  page.set("market", "US");
  page.set("feeds", { US: { ...feed, fetchedAt: "invalid", opportunities: [
    { ...stock, symbol: "MISS", relativeStrength20: null, benchmarkReturn20: null },
    { ...stock, symbol: "OLD", relativeStrength20: 56, quoteEvidence: { ...stock.quoteEvidence, tradeDate: "" } },
    { ...stock, symbol: "SHORT", return20: 23, relativeStrength20: 23, chart: { ...stock.chart, dates: stock.chart.dates.slice(-20) } },
    { ...stock, symbol: "LOSS", price: 9.3412 },
  ] } });
  page.set("compareKeys", ["US:LOSS", "US:MISS"]);
  page.set("compareVisible", true);
  page.set("sort", "relativeStrength");
  const tree = page.render();
  assert.match(elementText(tree), /采集时间待核验/);
  const ordered = findElement(tree, item => item.type === "CandidateValidation" && item.props.feed).props.stocks;
  assert.deepEqual(Array.from(ordered, row => row.symbol), ["LOSS", "MISS", "OLD", "SHORT"]);
  const table = elementText(findElement(tree, item => item.props?.["aria-label"] === "策略股票池桌面表格"));
  assert.match(table, /\$9\.3412/);
  assert.match(table, /-1\.25 个百分点/);
  assert.match(table, /基准 0\.00%/);
  assert.match(table, /基准 —/);
  assert.doesNotMatch(table, /\+56\.00|\+23\.00|NaN|null|undefined/);
  const compare = findElement(tree, item => item.type?.name === "ComparePanel");
  const comparison = elementText(compare.type(compare.props));
  assert.match(comparison, /\$9\.3412/);
  assert.match(comparison, /未对齐/);
  assert.doesNotMatch(comparison, /-1\.25 个百分点|NaN|null|undefined/);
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

// Successful responses must carry a renderable snapshot, even in request-only tests.
async function pagePayload(context, market) {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?page-payload=${market}-${Date.now()}`);
  const upstream = context.mock.method(globalThis, "fetch", async input => fixture(input));
  try {
    const feed = await fetchScreenerFeed("US");
    return market === "US" ? feed : {
      ...feed, market, opportunities: [], themes: [], strategyEvidence: [],
      diagnostics: { ...feed.diagnostics, sampling: undefined, analyzedCount: 0, prefilterCount: 0 },
    };
  } finally { upstream.mock.restore(); }
}

test("bad result envelopes and mixed-market rows never replace a valid scan or enter cache", async context => {
  const prior = await pagePayload(context, "US");
  const stock = prior.opportunities[0];
  const bad = [
    { market: "US", opportunities: [] },
    { ...prior, opportunities: [null] },
    { ...prior, opportunities: [{ ...stock, market: "CN", symbol: "600001" }] },
    { ...prior, opportunities: [{ ...stock, plan: undefined }] },
  ];
  const writes = [];
  context.mock.method(globalThis, "fetch", async () => stream({ result: bad.shift() }));
  const page = pageHarness({ cache: { writeCachedText: async (...args) => writes.push(args) } });
  page.set("market", "US");
  page.set("feeds", { US: prior });
  page.set("loadingMarket", null);
  while (bad.length) {
    assert.equal(scanRecovery.cachedScan(JSON.stringify(bad[0]), "US", false), null);
    findElement(page.render(), item => item.type === "button" && elementText(item) === "↻ 刷新").props.onClick();
    page.render();
    const cleanup = page.startRequest();
    await setImmediate();
    assert.equal(page.get("feeds").US, prior);
    assert.match(page.get("errors").US, /结构|数据不完整/);
    assert.equal(page.get("loadingMarket"), null);
    cleanup();
  }
  assert.equal(writes.length, 0);
});

test("page timeout exits refreshing, offers retry, and retry accepts fresh data", async (context) => {
  const recovered = await pagePayload(context, "CN");
  const originalTimer = globalThis.setTimeout;
  context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => originalTimer(callback, ms === 30_000 ? 5 : ms, ...args));
  let calls = 0;
  context.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    return calls === 1 ? new Promise(() => {}) : Response.json(recovered);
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
  assert.equal(page.get("feeds").CN.fetchedAt, recovered.fetchedAt);
  retryCleanup();
});

test("switching markets aborts the old page request and discards its late response", async (context) => {
  const current = await pagePayload(context, "US");
  const abandoned = await pagePayload(context, "CN");
  let release;
  const signals = [];
  context.mock.method(globalThis, "fetch", async (url, init) => {
    signals.push(init.signal);
    if (url.endsWith("CN")) return new Promise((resolve) => { release = resolve; });
    return Response.json(current);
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
  release(Response.json(abandoned));
  await setImmediate();
  assert.equal(signals[0].aborted, true);
  assert.equal(page.get("feeds").CN, undefined);
  assert.equal(page.get("feeds").US.fetchedAt, current.fetchedAt);
  assert.equal(page.get("loadingMarket"), null);
  usCleanup();
});

function stream(...events) {
  return new Response(events.map(event => JSON.stringify(event) + "\n").join(""), { headers: { "Content-Type": "application/x-ndjson" } });
}

function scanPoint() {
  return { token: "test-resume-token", startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString(), completedPages: 37, totalPages: 56 };
}

test("interrupted page 37 offers continuation with a header only, expired checkpoints allow a full refresh", async context => {
  const fresh = await pagePayload(context, "CN");
  const checkpoint = scanPoint();
  const calls = [];
  context.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init.headers]);
    if (calls.length === 1) return stream({ progress: { stage: "行情分页", completed: 37, total: 56, checkpoint } });
    if (calls.length === 2) return stream({ error: "断点不可用", code: "SCREENER_CHECKPOINT_EXPIRED" });
    return Response.json(fresh);
  });
  const page = pageHarness();
  page.render();
  const cleanup = page.startRequest();
  await setImmediate();
  const cut = page.render();
  assert.match(elementText(cut), /已保留 37 \/ 56 页报价.*行情分页 37\/56.*扫描中断/);
  findElement(cut, item => item.type === "button" && elementText(item) === "继续扫描").props.onClick();
  cleanup();
  page.render();
  const retryCleanup = page.startRequest();
  await setImmediate();
  assert.equal(calls[1][0], "/api/screener?market=CN");
  assert.equal(calls[1][1]["X-TrendSight-Resume"], checkpoint.token);
  assert.equal(calls[1][1]["X-TrendSight-Sample"], undefined);
  const expired = page.render();
  assert.equal(page.get("checkpoints").CN, undefined);
  assert.doesNotMatch(elementText(expired), /继续扫描/);
  const error = findElement(expired, node => node.type?.name === "ErrorState");
  assert.match(error.props.message, /断点不可用/);
  error.props.onRetry();
  retryCleanup();
  page.render();
  const restartCleanup = page.startRequest();
  await setImmediate();
  assert.equal(calls[2][0], "/api/screener?market=CN&refresh=1");
  assert.equal(calls[2][1]["X-TrendSight-Resume"], undefined);
  assert.equal(page.get("feeds").CN.fetchedAt, fresh.fetchedAt);
  restartCleanup();
});

test("strategy evidence and scoring methods stay reachable without a first quote, loading or offline", async context => {
  const page = pageHarness({ view: "evidence" });
  const evidence = tree => findElement(tree, item => item.type === "StrategyEvidenceView");
  const pending = page.render();
  assert.match(evidence(pending).props.emptyMessage, /正在获取候选日 K/);
  assert.equal(findElement(pending, node => node.type?.name === "LoadingState"), null);
  context.mock.method(globalThis, "fetch", async () => Response.json({ error: "服务暂不可用" }, { status: 503 }));
  const cleanup = page.startRequest();
  await setImmediate();
  const offline = page.render();
  assert.match(elementText(offline), /最新行情未更新.*服务暂不可用.*重新获取.*机会评分说明/);
  assert.equal(findElement(offline, node => node.type?.name === "ErrorState"), null);
  assert.match(evidence(offline).props.emptyMessage, /没有可用的证据快照/);
  assert.equal(evidence(offline).props.items.length, 0);
  cleanup();
});

test("a resumed result clears its checkpoint and cannot be retained as a fresh same-time ranking", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?resumed-ui=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const point = scanPoint();
  const page = pageHarness();
  page.set("market", "US");
  page.set("checkpoints", { US: point });
  findElement(page.render(), node => node.type === "button" && elementText(node) === "继续扫描").props.onClick();
  context.mock.method(globalThis, "fetch", async () => stream({ result: {
    ...feed, diagnostics: { ...feed.diagnostics, resumedFrom: point.startedAt },
  } }));
  page.render();
  const cleanup = page.startRequest();
  await setImmediate();
  const result = page.render();
  assert.match(elementText(result), /断点续扫.*报价跨时点/);
  assert.equal(page.get("checkpoints").US, undefined);
  assert.equal(findElement(result, node => node.type === "CandidateValidation" && node.props.feed).props.previous, true);
  cleanup();
});

test("partial candidates and measured evidence survive separately without leaking continuation tokens across markets", async context => {
  const checkpoint = scanPoint();
  const samples = [{ strategy: "Momentum", sampleSize: 3, securityCount: 1, winRate1D: 66.7, medianReturn1D: 1,
    averageReturn3D: 2, averageMfe3D: 5, averageMae3D: -4, window: "样本窗口", methodology: "历史触发" }];
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?recovery-ui=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const complete = await fetchScreenerFeed("US");
  const partial = { ...complete, strategyEvidence: samples, diagnostics: { ...complete.diagnostics, checkpoint, incomplete: true } };
  const writes = new Map();
  const cache = {
    writeCachedText: async (name, { market }, text) => { writes.set(name + market, text); },
    readCachedText: async (name, { market }, age) => {
      if (name === scanRecovery.partialCache) assert.equal(age, 15 * 60_000);
      const text = writes.get(name + market);
      return text ? { text } : null;
    },
  };
  context.mock.method(globalThis, "fetch", async () => stream({ result: partial }));
  const primary = pageHarness({ cache });
  primary.set("market", "US");
  primary.render();
  const cleanup = primary.startRequest();
  await setImmediate();
  assert.equal(primary.get("checkpoints").US.token, checkpoint.token);
  assert.equal(writes.has(scanRecovery.completedCache + "US"), false);
  const saved = writes.get(scanRecovery.partialCache + "US");
  assert.ok(saved && !saved.includes(checkpoint.token));
  const savedEvidence = writes.get(scanRecovery.evidenceCache + "US");
  assert.ok(savedEvidence && !savedEvidence.includes(checkpoint.token));
  assert.equal(scanRecovery.cachedEvidence(savedEvidence, "CN"), null);
  assert.equal(scanRecovery.cachedScan(saved, "CN", true), null);
  assert.equal(scanRecovery.cachedScan(saved, "US", false), null);
  assert.equal(scanRecovery.cachedEvidence(savedEvidence.replace('"winRate1D":66.7', '"winRate1D":null'), "US"), null);
  cleanup();

  const reload = pageHarness({ cache, view: "evidence" });
  reload.set("market", "US");
  reload.set("errors", { US: "分页失败" });
  reload.render();
  const stopCache = reload.readCache();
  await setImmediate();
  const recovered = reload.render();
  assert.match(elementText(recovered), /显示上次部分结果.*分页失败/);
  assert.doesNotMatch(elementText(recovered), /继续扫描/);
  assert.equal(reload.get("checkpoints").US, undefined);
  assert.equal(reload.get("lastSuccess").US, undefined);
  assert.equal(reload.get("lastPartial").US.opportunities.length, 1);
  stopCache();

  // The candidate cache may have expired while historical signal samples remain available.
  writes.delete(scanRecovery.partialCache + "US");
  const later = pageHarness({ cache, view: "evidence" });
  later.set("market", "US");
  later.set("errors", { US: "分页失败" });
  later.render();
  const stop = later.readCache();
  await setImmediate();
  const historical = findElement(later.render(), item => item.type === "StrategyEvidenceView");
  assert.equal(historical.props.historical, true);
  assert.match(historical.props.source, /美股.*交易日.*美东时间.*部分扫描.*1 只已评分/);
  assert.deepEqual(historical.props.items, samples);
  later.set("market", "CN");
  assert.equal(findElement(later.render(), item => item.type === "StrategyEvidenceView").props.items.length, 0);
  stop();
});

test("cross-time and refreshing snapshots keep the same warning in list, cards, comparison and detail drawer", async context => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?drawer-ui=${Date.now()}`);
  context.mock.method(globalThis, "fetch", async input => fixture(input));
  const feed = await fetchScreenerFeed("US");
  const item = { ...feed.opportunities[0], score: 80, strategies: ["今日精选"] };
  const component = (tree, name) => findElement(tree, node => node.type?.name === name);
  for (const resumed of [true, false]) {
    const page = pageHarness();
    const snapshot = { ...feed, opportunities: [item], diagnostics: { ...feed.diagnostics, resumedFrom: resumed ? feed.fetchedAt : undefined } };
    page.set("market", "US");
    page.set("feeds", { US: snapshot });
    page.set("loadingMarket", resumed ? null : "US");
    page.set("compareKeys", ["US:AAPL"]);
    page.set("compareVisible", true);
    const list = page.render();
    const message = resumed ? /报价跨时点/ : /刷新中/;
    for (const name of ["Gate", "CandidateEvidence"]) assert.equal(component(list, name).props.previous, true);
    for (const name of ["MobileOpportunityCard", "CompactCandidateCard"]) assert.equal(component(list, name).props.showingPrevious, true);
    assert.match(component(list, "ComparePanel").props.quoteScope, message);
    assert.equal(findElement(list, node => node.type === "CandidateValidation" && node.props.feed).props.previous, true);
    component(list, "CompactCandidateCard").props.onOpen();
    const details = component(page.render(), "OpportunityDrawer");
    assert.equal(details.props.previous, true);
    assert.match(details.props.quoteScope, message);
    assert.equal(details.props.snapshot, snapshot);
    page.set("feeds", { US: { ...feed, opportunities: [{ ...item, price: 110 }] } });
    page.set("loadingMarket", null);
    const updated = page.render();
    assert.equal(component(updated, "OpportunityDrawer"), null, "the old price cannot adopt the new timestamp");
    assert.equal(component(updated, "ComparePanel").props.stocks[0].price, 110);
    assert.equal(component(updated, "Gate").props.previous, false);
  }
});

test("a completed intraday version becomes historical while scoring stays open, then closes", async t => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?version-ui=${Date.now()}`);
  t.mock.method(globalThis, "fetch", async input => fixture(input));
  const baseline = await fetchScreenerFeed("US");
  const clock = Date.parse("2026-12-25T05:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: clock });
  const round = { ...scanPoint(), snapshotKind: "versioned", completedPages: 56,
    freshUntil: new Date(clock + 300_000).toISOString(), expiresAt: new Date(clock + 7_200_000).toISOString() };
  const first = { ...baseline, market: "CN", fetchedAt: round.startedAt, tradeDate: "2026-12-25", opportunities: [],
    diagnostics: { ...baseline.diagnostics, round, analyzedCount: 0 } };
  const timers = new Map(), listeners = new Map();
  const page = pageHarness({ browser: {
    setTimeout: (callback, wait) => { timers.set(wait, callback); return wait; },
    clearTimeout: timer => timers.delete(timer),
    addEventListener: (type, callback) => listeners.set(type, callback),
    removeEventListener: type => listeners.delete(type),
  } });
  const validator = tree => findElement(tree, node => node.type === "CandidateValidation" && node.props.feed).props;
  const scanner = tree => findElement(tree, node => node.type === "RoundScan").props;
  page.set("feeds", { CN: first });
  page.set("loadingMarket", null);
  const initial = page.render();
  const stop = page.watchRound();
  assert.equal(validator(initial).previous, false);
  assert.equal(scanner(initial).closed, false);
  assert.equal(timers.size, 2);
  t.mock.timers.setTime(clock + 301_000);
  timers.get(Math.min(...timers.keys()))();
  const historical = page.render();
  assert.match(elementText(historical), /历史版本.*仍可按原报价继续评分/);
  assert.equal(validator(historical).previous, true);
  assert.equal(scanner(historical).closed, false);
  assert.equal(scanner(historical).first, first);
  t.mock.timers.setTime(clock + 7_200_000);
  listeners.get("visibilitychange")();
  const expired = page.render();
  assert.equal(scanner(expired).closed, true);
  assert.match(elementText(expired), /本轮评分已截止/);
  stop();
  assert.equal(timers.size + listeners.size, 0);
});

test("US page requests a round, keeps merged ranks on market switches and isolates the next version", async t => {
  const { fetchScreenerFeed } = await import(`../app/lib/screenerData.ts?round-ui=${Date.now()}`);
  t.mock.method(globalThis, "fetch", async input => fixture(input));
  const baseline = await fetchScreenerFeed("US");
  const round = { ...scanPoint(), completedPages: 14, totalPages: 14 };
  const first = { ...baseline, diagnostics: { ...baseline.diagnostics, round } };
  const page = pageHarness();
  page.set("market", "US");
  page.set("scope", "main");
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, headers: init.headers });
    return stream({ result: first });
  });
  const scanner = tree => findElement(tree, node => node.type === "RoundScan").props;
  page.render();
  const cleanup = page.startRequest();
  await setImmediate();
  assert.equal(requests[0].headers["X-TrendSight-Round"], "new");
  const initial = scanner(page.render());
  assert.equal(initial.mainOnly, false);
  const result = { ...initial.current, opportunities: [...first.opportunities, { ...first.opportunities[0], symbol: "MSFT" }],
    diagnostics: { ...first.diagnostics, scannedCount: 2, analyzedCount: 2, prefilterCount: 2, expandedQualityCount: 2 } };
  initial.onResult(result, 1);
  let tree = page.render();
  assert.equal(scanner(tree).current, result);
  assert.match(elementText(tree), /按本轮已评分证券统一排名.*累计送评 2/);
  assert.doesNotMatch(elementText(tree), /在本批内有效|单独排名/);
  page.set("market", "CN");
  page.render();
  page.set("market", "US");
  assert.equal(scanner(page.render()).current, result);
  page.set("feeds", { US: { ...first, diagnostics: { ...first.diagnostics, round: { ...round, token: "next-round" } } } });
  tree = page.render();
  assert.equal(scanner(tree).page, 0);
  assert.equal(scanner(tree).current.opportunities.length, 1);
  cleanup();
});

test("US next-batch control submits eligible symbols and the same round, then ranks both batches", async context => {
  const sample = await pagePayload(context, "US");
  const code = ts.transpileModule(readFileSync(new URL("../app/features/screener/RoundScan.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const round = { ...scanPoint(), completedPages: 14, totalPages: 14 };
  const scored = { ...sample.opportunities[0], symbol: "AAPL", market: "US", strategies: [], score: 65 };
  const sampling = { cap: 32, groups: [{ label: "首批", count: 3 }], shortHistory: ["SHORT"], failedHistory: ["FAIL"], basisExcluded: [],
    excluded: [{ symbols: ["MSFT"], eligible: true, count: 1 }, { symbols: ["WARRANT"], count: 1 }] };
  const first = { ...sample, market: "US", tradeDate: "2026-12-24", fetchedAt: round.startedAt, opportunities: [scored],
    diagnostics: { ...sample.diagnostics, round, modelVersion: "same", scannedCount: 5, expandedQualityCount: 4, warnings: [], sampling } };
  const next = { ...first, opportunities: [{ ...scored, symbol: "MSFT", score: 82 }],
    diagnostics: { ...first.diagnostics, sampling: { ...sampling, requested: ["MSFT"], shortHistory: [], failedHistory: [] } } };
  const requests = [], results = [];
  const modules = {
    react: { useEffect() {}, useRef: current => ({ current }), useEffectEvent: callback => callback, useState: value => [value, () => {}] },
    "react/jsx-runtime": await import("react/jsx-runtime"),
    "../../lib/requestDeadline": { createRequestDeadline }, "../../lib/scanRanking": ranking,
    "../../lib/screenerScan": { readScanStream }, "./scanRecovery": scanRecovery, "../../screener/screener.module.css": { default: {} },
  };
  const exports = {};
  vm.runInNewContext(code, {
    exports, require: name => modules[name], AbortController, Date, performance,
    fetch: async (url, init) => { requests.push({ url, headers: init.headers }); return stream({ result: next }); },
  });
  const panel = (current, closed = false) => exports.default({ first, current, closed, mainOnly: false, page: results.length,
    onResult: value => results.push(value) });
  const initial = panel(first);
  assert.match(elementText(initial), /涨幅榜去重 5 · 门槛排除 1 · 有效证券 4 · 已评分 1\/4 · 待评 1 · 失败 1 · 样本或口径不足 1/);
  await findElement(initial, item => item.type === "button" && elementText(item) === "评分下一批").props.onClick();
  assert.equal(requests[0].url, "/api/screener?market=US&refresh=1");
  assert.equal(requests[0].headers["X-TrendSight-Round"], round.token);
  assert.equal(requests[0].headers["X-TrendSight-Sample"], "MSFT");
  assert.deepEqual(results[0].opportunities.map(item => item.symbol), ["MSFT", "AAPL"]);
  assert.match(elementText(panel(results[0])), /已评分 2\/4 · 待评 0 · 失败 1/);
  assert.doesNotMatch(elementText(panel(first, true)), /评分下一批|重试失败日 K|连续评分/);
});

test("an oversized screening response cancels the source and never retries", async t => {
  let calls = 0;
  let cancelled = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(1025)); },
      cancel() { cancelled++; },
    }));
  });
  await assert.rejects(fetchText("https://example.com/too-large", 1024), /安全上限/);
  assert.equal(calls, 1);
  assert.equal(cancelled, 1);
});

test("scan recovery reconciles displayed candidates with history failures and the page totals", async context => {
  const feed = await pagePayload(context, "US");
  const d = feed.diagnostics;
  assert.equal(scanRecovery.isValidScreenerFeed(feed, "US"), true);
  const invalid = [
    { analyzedCount: d.analyzedCount + 1 },
    { failedPageCount: d.requestedPageCount + 1 },
    { prefilterCount: d.scannedCount + 1 },
    { failedHistoryCount: -1 },
    { sampling: { ...d.sampling, shortHistory: [feed.opportunities[0].symbol] } },
    { sampling: { ...d.sampling, excluded: [{ symbols: ["TEST"], count: 2 }] } },
  ];
  for (const patch of invalid) {
    const bad = { ...feed, diagnostics: { ...d, ...patch } };
    assert.equal(scanRecovery.isValidScreenerFeed(bad, "US"), false);
    assert.equal(scanRecovery.cachedScan(JSON.stringify(bad), "US", d.incomplete), null);
  }
});

test("monitor ranking renders once, board switches stay local, explicit new scan bypasses the account snapshot", async t => {
  const baseline = await pagePayload(t, "US");
  const point = { ...scanPoint(), token: "", startedAt: new Date(Date.now() - 310000).toISOString(),
    freshUntil: new Date(Date.now() - 10000).toISOString(), completedPages: 56, totalPages: 56 };
  const version = crypto.randomUUID();
  const symbols = ["600000", "300001", "920000", "000001"];
  const monitor = { version, latestVersion: crypto.randomUUID(), startedAt: point.startedAt, freshUntil: point.freshUntil,
    expiresAt: point.expiresAt, completedPages: 56, totalPages: 56, batches: 2, finished: true };
  const snapshot = {
    ...baseline, market: "CN", themes: [], strategySamples: {}, strategyEvidence: [],
    opportunities: symbols.map(symbol => ({ ...baseline.opportunities[0], symbol, market: "CN", currency: "CNY", score: 75 })),
    diagnostics: { ...baseline.diagnostics, monitor, round: point, analyzedCount: 4, prefilterCount: 4,
      scannedCount: 4, qualityCount: 4, expandedQualityCount: 4,
      sampling: { cap: 36, groups: [], excluded: [], failedHistory: [], shortHistory: [], basisExcluded: [] } },
  };
  const writes = [], calls = [];
  const page = pageHarness({ cache: { writeCachedText: async (...args) => writes.push(args) } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, headers: init.headers });
    return Response.json(snapshot);
  });
  page.render();
  const cleanup = page.startRequest();
  await setImmediate();
  assert.equal(calls[0].headers["X-TrendSight-Prefer"], "monitor");
  assert.equal(page.get("feeds").CN.diagnostics.monitor.version, version);
  const tree = page.render();
  assert.match(elementText(tree), /后台榜单 · 本轮已结束.*已评分 4\/4.*报价有效至.*仅供回看/);
  assert.equal(findElement(tree, node => node.type === "RoundScan"), null);
  assert.equal(findElement(tree, node => node.type === "CandidateValidation" && node.props.feed).props.previous, true);
  page.set("scope", "main");
  page.set("strategy", "全部评分");
  const main = page.render();
  assert.match(elementText(main), /沪深主板已评分 2\/2/);
  assert.equal(findElement(main, node => node.type === "RoundScan"), null);
  assert.equal(findElement(main, node => node.type === "CandidateValidation" && node.props.feed).props.stocks.length, 2);
  assert.equal(calls.length, 1);
  findElement(main, node => node.type === "button" && elementText(node) === "查看后台新轮进度").props.onClick();
  cleanup();
  page.render();
  const latest = page.startRequest();
  await setImmediate();
  assert.equal(calls[1].url, "/api/screener?market=CN&source=monitor&snapshot=latest");
  assert.equal(calls[1].headers["X-TrendSight-Round"], undefined);
  assert.equal(writes.length, 0);
  findElement(page.render(), node => node.type === "button" && elementText(node) === "新扫描").props.onClick();
  latest();
  page.render();
  const restart = page.startRequest();
  await setImmediate();
  assert.equal(calls[2].url, "/api/screener?market=CN&refresh=1");
  assert.equal(calls[2].headers["X-TrendSight-Prefer"], undefined);
  restart();
});

test("market history preserves the active chapter and anchor without serializing selections", async () => {
  const location = new URL("http://localhost/screener?view=evidence#evidence-title");
  const events = new EventTarget();
  const entries = [], state = { route: "screener" };
  const page = pageHarness({ view: "evidence", account: { getAccountStorageStatus: () => ({ userId: null }) }, browser: {
    location, history: { state, pushState(next, _, url) { assert.equal(next, state); entries.push(location.href = url.href); } },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
  } });
  const button = label => findElement(page.render(), node => node.type === "button" && elementText(node) === label);
  page.render();
  const stop = page.syncLocation();
  await setImmediate();
  page.set("minimumScore", 70);
  button("美股").props.onClick();
  assert.equal(page.get("market"), "US");
  assert.equal(page.get("minimumScore"), 60);
  page.set("strategy", "放量上涨");
  page.set("compareKeys", ["US:NVDA"]);
  button("A股").props.onClick();
  assert.deepEqual(entries, ["US", "CN"].map(market => `http://localhost/screener?view=evidence&market=${market}#evidence-title`));
  assert.equal(page.get("minimumScore"), 70);
  assert.equal(page.get("compareKeys").length, 0);
  for (const target of ["US", "CN"]) {
    page.render();
    location.href = entries[target === "US" ? 0 : 1];
    events.dispatchEvent(new Event("popstate"));
    assert.equal(page.get("market"), target);
    assert.deepEqual(Array.from(page.get("compareKeys")), target === "US" ? ["US:NVDA"] : []);
    assert.equal(page.get("strategy"), target === "US" ? "放量上涨" : "今日精选");
  }
  assert.equal(entries.length, 2);
  stop();
});

test("returning from research restores only this session's keys, filters and row offset against fresh quotes", async context => {
  const feed = await pagePayload(context, "US");
  const first = { ...feed.opportunities[0], strategies: ["放量上涨"], score: 85 };
  const listeners = new Set();
  let userId = "account-a", top = 265, scrolled = 0;
  const account = {
    getAccountStorageStatus: () => ({ userId }),
    subscribeAccountStorage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const location = new URL("http://localhost/screener?market=US");
  const row = { dataset: { candidateKey: "US:AAPL" }, getBoundingClientRect: () => ({ top, height: 110, bottom: top + 110 }), querySelector: () => null };
  const page = pageHarness({ account, browser: {
    location, innerHeight: 840, addEventListener() {}, removeEventListener() {},
    querySelectorAll: () => [row], requestAnimationFrame(fn) { fn(); }, scrollBy({ top }) { scrolled += top; },
  } });
  async function visit() {
    page.remount();
    page.render();
    page.startRequest(); // The initial US link must not issue a CN request.
    const stop = page.syncLocation();
    await setImmediate();
    assert.equal(page.get("market"), "US");
    assert.equal(Object.keys(page.get("feeds")).length, 0);
    return stop;
  }
  const stop = await visit();
  page.set("strategy", "放量上涨");
  page.set("minimumScore", 70);
  page.set("compareKeys", ["US:AAPL", "US:NVDA"]);
  page.set("feeds", { US: { ...feed, opportunities: [first] } });
  page.set("selected", first);
  findElement(page.render(), item => item.type?.name === "OpportunityDrawer").props.onResearch();
  stop();
  const finish = await visit();
  assert.equal(page.get("minimumScore"), 70);
  assert.equal(page.get("strategy"), "放量上涨");
  assert.deepEqual(Array.from(page.get("compareKeys")), ["US:AAPL", "US:NVDA"]);
  assert.equal(page.get("selected"), null);
  top = 490;
  page.set("loadingMarket", "US");
  page.set("feeds", { US: { ...feed, opportunities: [{ ...first, price: 299 }] } });
  page.render();
  page.positionRow();
  assert.equal(scrolled, 0);
  page.set("loadingMarket", null);
  const returned = page.render();
  assert.match(elementText(returned), /NVDA 未在当前快照中评分/);
  assert.match(elementText(returned), /\$299/);
  page.positionRow();
  page.positionRow();
  assert.equal(scrolled, 225);
  finish();
  for (const next of [null, "account-b", "account-a"]) {
    userId = next;
    for (const listener of listeners) listener();
    const leave = await visit();
    assert.equal(page.get("minimumScore"), 60);
    assert.equal(page.get("compareKeys").length, 0);
    assert.equal(page.get("strategy"), "今日精选");
    leave();
  }
});

test("one candidate opens a preview, two or three compare, and a fourth requires a replacement", async context => {
  const feed = await pagePayload(context, "US");
  const stocks = ["AAPL", "NVDA", "MSFT", "AMZN"].map(symbol => ({
    ...feed.opportunities[0], symbol, score: 87, strategies: ["今日精选"],
  }));
  const page = pageHarness();
  page.set("market", "US");
  page.set("feeds", { US: { ...feed, opportunities: stocks } });
  const button = text => findElement(page.render(), item => item.type === "button" && elementText(item) === text);
  for (const count of [1, 2, 3]) {
    button("对比").props.onClick();
    button(`已选 ${count}/3 · ${count === 1 ? "预览已选" : "去对比"}`).props.onClick();
    const compare = findElement(page.render(), item => item.type?.name === "ComparePanel");
    assert.match(elementText(compare.type(compare.props)), count === 1 ? /已选候选预览/ : /候选横向比较/);
    compare.props.onClose();
  }
  button("对比").props.onClick();
  assert.equal(page.get("compareKeys").length, 3);
  findElement(page.render(), item => item.props?.["aria-label"] === "用AMZN替换NVDA").props.onClick();
  assert.deepEqual(Array.from(page.get("compareKeys")), ["US:AAPL", "US:AMZN", "US:MSFT"]);
});

test("the result header, page gaps and sample rank follow the displayed snapshot", async context => {
  const stock = (await pagePayload(context, "US")).opportunities[0];
  const base = await pagePayload(context, "CN");
  const page = pageHarness();
  page.set("loadingMarket", null);
  for (const [scannedCount, analyzedCount, failedPageCount] of [[199, 34, 54], [5579, 36, 0]]) {
    const opportunities = Array.from({ length: analyzedCount }, (_, i) => ({
      ...stock, symbol: String(600000 + i), market: "CN", currency: "CNY", score: 85, strategies: i < 12 ? ["今日精选"] : [],
    }));
    page.set("feeds", { CN: { ...base, opportunities, diagnostics: { ...base.diagnostics,
      universeCount: failedPageCount ? 5586 : 5579, requestedPageCount: 56, failedPageCount, scannedCount,
      incomplete: Boolean(failedPageCount), analyzedCount, prefilterCount: 36,
    } } });
    const tree = page.render();
    const header = findElement(tree, item => item.props?.["aria-label"] === "候选样本与排序");
    const bar = findElement(header, node => node.type === "progress");
    assert.equal(bar.props.max, scannedCount);
    assert.equal(bar.props.value, analyzedCount);
    if (failedPageCount) assert.match(elementText(header), /部分结果 · 报价 199\/5586 · 已评 34\/199 · 筛后候选 12 · 缺 54 页/);
    else {
      assert.match(elementText(header), /已评 36\/5579.*0\.6%/);
      assert.doesNotMatch(elementText(header), /缺 \d+ 页/);
      assert.match(elementText(tree), /✓ 报价页 56\/56.*✓ 入样后评分 36\/36/);
    }
    const first = findElement(tree, node => node.type?.name === "MobileOpportunityCard");
    assert.match(elementText(first.type(first.props)), /已评样本第 1/);
  }
});

test("ordinary board toggles preserve the strategy and snapshot, only the explicit combined preset opts into scanning", async context => {
  const stock = (await pagePayload(context, "US")).opportunities[0];
  const feed = await pagePayload(context, "CN");
  const opportunities = Array.from({ length: 20 }, (_, i) => ({
    ...stock, market: "CN", symbol: String((i < 8 ? 600000 : 300000) + i), score: 90,
    strategies: [...(i < 3 || (i >= 8 && i < 17) ? ["今日精选"] : []), ...(i < 7 ? ["昨日涨停"] : [])],
  }));
  const page = pageHarness();
  page.set("loadingMarket", null);
  page.set("feeds", { CN: { ...feed, opportunities } });
  const button = name => findElement(page.render(), item => item.type === "button" && elementText(item).startsWith(name));
  const count = () => findElement(page.render(), node => node.type === "CandidateValidation" && node.props.feed).props.stocks.length;
  for (const [strategy, all, main] of [["今日精选", 12, 3], ["昨日涨停", 7, 7]]) {
    page.set("strategy", strategy);
    button("仅沪深主板").props.onClick();
    assert.equal(page.get("strategy"), strategy);
    assert.equal(count(), main);
    assert.equal(findElement(page.render(), node => node.type === "RoundScan").props.autoMain, false);
    button("撤销上次更改").props.onClick();
    assert.equal(page.get("scope"), "all");
    assert.equal(count(), all);
  }
  button("组合预设").props.onClick();
  assert.equal(page.get("strategy"), "全部评分");
  assert.equal(count(), 8);
  assert.equal(findElement(page.render(), node => node.type === "RoundScan").props.autoMain, true);
});

test("each CN denominator reconciles its own scored, pending, failed and skipped symbols", async context => {
  const stock = (await pagePayload(context, "US")).opportunities[0];
  const feed = await pagePayload(context, "CN");
  const page = pageHarness();
  page.set("loadingMarket", null);
  page.set("scope", "main");
  const opportunities = Array.from({ length: 36 }, (_, i) => ({
    ...stock, market: "CN", currency: "CNY", symbol: String((i < 16 ? 600000 : 300000) + i),
  }));
  const pending = Array.from({ length: 5443 }, (_, i) => String((i < 3171 ? 600100 : 300100) + i));
  // Use valid six-digit codes spanning the supported main-board prefixes.
  for (let i = 0; i < 3171; i++) pending[i] = (["600", "601", "603", "605"][Math.floor(i / 900)]) + String(100 + i % 900);
  const setFeed = (failedHistory, shortHistory) => {
    const symbols = pending.slice(failedHistory.length + shortHistory.length);
    const sampling = { cap: 36, groups: [], excluded: [{ symbols, count: symbols.length }], basisExcluded: [], failedHistory, shortHistory };
    page.set("feeds", { CN: { ...feed, opportunities, diagnostics: { ...feed.diagnostics,
      scannedCount: 5479, analyzedCount: 36, failedHistoryCount: failedHistory.length + shortHistory.length,
      sampling, round: scanPoint(),
    } } });
    return elementText(findElement(findElement(page.render(), node => node.props?.["aria-label"] === "选股覆盖"), node => node.type === "summary"));
  };
  const clean = setFeed([], []);
  assert.match(clean, /沪深京行情 5,479 · 已评分 36 · 待评 5,443/);
  assert.match(clean, /沪深主板 3,187 · 已评分 16 · 主板待评 3,171/);
  const failed = setFeed([pending[0]], [pending[1]]);
  assert.match(failed, /沪深京行情 5,479 · 已评分 36 · 待评 5,441 · 失败 1 · 样本或口径不足 1/);
  assert.match(failed, /沪深主板 3,187 · 已评分 16 · 主板待评 3,169 · 失败 1 · 样本或口径不足 1/);
});

test("a saved preset and the comparison selection survive a sort change and undo", async context => {
  const stored = new Map();
  const page = pageHarness({ storage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) } });
  const feed = await pagePayload(context, "US");
  page.set("loadingMarket", null);
  page.set("market", "US");
  page.set("feeds", { US: feed });
  page.set("compareKeys", ["US:AAPL"]);
  page.set("presetName", "设计走查");
  const button = name => findElement(page.render(), node => node.type === "button" && elementText(node) === name);
  const header = () => elementText(findElement(page.render(), node => node.props?.["aria-label"] === "候选样本与排序"));
  await button("保存方案").props.onClick();
  const saved = [...stored];
  const id = page.get("selectedPresetId");
  const select = findElement(page.render(), node => node.type === "AppSelect" && node.props.value === "score");
  select.props.onChange({ target: { value: "mainUptrend" } });
  assert.match(header(), /设计走查.*排序 · 主升迹象.*未保存/);
  button("撤销上次更改").props.onClick();
  assert.match(header(), /设计走查.*排序 · 机会评分/);
  assert.doesNotMatch(header(), /未保存/);
  assert.equal(page.get("selectedPresetId"), id);
  assert.deepEqual(Array.from(page.get("compareKeys")), ["US:AAPL"]);
  assert.deepEqual([...stored], saved);
});

test("stop discards late results, keeps the account's pause through navigation and resumes only on request", async context => {
  const feed = await pagePayload(context, "CN");
  const checkpoint = scanPoint();
  const page = pageHarness({ account: { getAccountStorageStatus: () => ({ userId: "owner" }), subscribeAccountStorage() { return () => {}; } },
    browser: { addEventListener() {}, removeEventListener() {} } });
  let late;
  const calls = [];
  context.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, ...init });
    if (calls.length === 1) return new Promise(resolve => { late = resolve; });
    return Response.json(feed);
  });
  const button = name => findElement(page.render(), node => node.type === "button" && elementText(node) === name);
  page.render();
  const leave = page.syncLocation();
  const cleanup = page.startRequest();
  await setImmediate();
  page.set("lastSuccess", { CN: feed });
  page.set("checkpoints", { CN: checkpoint });
  page.set("scan", { stage: "日 K 评分", completed: 4, total: 36 });
  page.set("strategy", "昨日涨停");
  button("停止本页等待").props.onClick();
  assert.equal(calls[0].signal.aborted, true);
  late(Response.json(feed));
  await setImmediate();
  assert.equal(page.get("feeds").CN, undefined);
  assert.match(elementText(page.render()), /进度已暂停 · 日 K 评分 4\/36.*上次完整快照/);
  cleanup();
  leave();
  page.remount();
  page.render();
  assert.equal(page.startRequest(), undefined);
  const returnCleanup = page.syncLocation();
  await setImmediate();
  assert.equal(page.get("strategy"), "昨日涨停");
  assert.equal(page.get("loadingMarket"), null);
  assert.equal(calls.length, 1);
  button("继续扫描").props.onClick();
  assert.equal(page.get("scan"), null);
  assert.equal(page.get("pausedScan"), undefined);
  page.render();
  const resumed = page.startRequest();
  await setImmediate();
  assert.equal(calls[1].headers["X-TrendSight-Resume"], checkpoint.token);
  assert.equal(page.get("feeds").CN.fetchedAt, feed.fetchedAt);
  resumed();
  returnCleanup();
});

test("a stopped scan survives reload in the same history entry without saving private records or a continuation token", async context => {
  const feed = await pagePayload(context, "CN");
  const history = { state: { routerKey: 123 }, replaceState(state) { this.state = state; } };
  let userId = "first-owner";
  let onAccountChange;
  const load = () => pageHarness({
    browser: { history, addEventListener() {}, removeEventListener() {} },
    account: {
      getAccountStorageStatus: () => ({ userId }),
      subscribeAccountStorage(listener) { onAccountChange = listener; return () => {}; },
    },
  });
  const calls = [];
  context.mock.method(globalThis, "fetch", async (_url, init) => {
    calls.push(init.headers);
    return Response.json(feed);
  });
  const page = load();
  page.render();
  const leave = page.syncLocation();
  await setImmediate();
  page.set("pausedScan", { stage: "日 K 评分", checkpoint: scanPoint() });
  page.set("scope", "main");
  page.set("lookup", "001257");
  page.set("presetName", "private-name");
  page.set("compareKeys", ["CN:123456"]);
  page.set("lastSuccess", { CN: feed });
  page.render();
  page.savePausedView();
  page.set("lookup", "601068");
  page.render();
  page.savePausedView();
  leave();
  const saved = structuredClone(history.state);
  assert.equal(saved.routerKey, 123);
  assert.doesNotMatch(JSON.stringify(saved), /test-resume-token|private-name|CN:123456|opportunities|001257/);

  // A fresh module has no in-memory selection, checkpoint or public cache.
  const restored = load();
  restored.render();
  assert.equal(restored.startRequest(), undefined);
  const unload = restored.syncLocation();
  await setImmediate();
  assert.equal(calls.length, 0);
  assert.equal(restored.get("scope"), "main");
  assert.equal(restored.get("checkpoints").CN, undefined);
  const tree = restored.render();
  assert.match(elementText(tree), /进度已暂停.*仅沪深主板/);
  assert.equal(findElement(tree, node => node.props?.["aria-label"] === "搜索筛后候选代码或名称").props.value, "601068");
  findElement(tree, node => node.type === "button" && elementText(node) === "重新扫描").props.onClick();
  assert.deepEqual(structuredClone(history.state), { routerKey: 123 });
  restored.render();
  const finish = restored.startRequest();
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]["X-TrendSight-Resume"], undefined);
  assert.equal(restored.get("lookup"), "601068");
  assert.equal(restored.get("scope"), "main");
  finish();
  unload();

  history.state = saved;
  userId = "second-owner";
  const other = load();
  other.render();
  const exit = other.syncLocation();
  await setImmediate();
  assert.equal(other.get("pausedScan"), undefined);
  assert.equal(other.get("lookup"), "");
  assert.deepEqual(structuredClone(history.state), { routerKey: 123 });
  other.set("pausedScan", { stage: "连接选股服务" });
  other.render();
  other.savePausedView();
  assert.ok(history.state.trendSightScreenerPause);
  userId = undefined;
  onAccountChange();
  assert.deepEqual(structuredClone(history.state), { routerKey: 123 });
  exit();
});

test("failed refresh takes precedence over freshness after switching markets, then clears on success", async context => {
  const feed = await pagePayload(context, "US");
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-31T08:36:56Z") });
  const previous = { ...feed, fetchedAt: new Date().toISOString(),
    diagnostics: { ...feed.diagnostics, incomplete: true, warnings: ["部分结果"] } };
  const page = pageHarness();
  page.set("feeds", { US: previous, CN: await pagePayload(context, "CN") });
  page.set("market", "US");
  page.set("loadingMarket", null);
  let offline = true;
  context.mock.method(globalThis, "fetch", async () => {
    if (offline) throw new Error("Failed to fetch");
    return Response.json({ ...feed, fetchedAt: new Date().toISOString() });
  });
  const button = name => findElement(page.render(), node => node.type === "button" && elementText(node) === name);
  const header = () => elementText(findElement(page.render(), node => node.props?.["aria-label"] === "智能选股视图与行情操作"));
  button("↻ 刷新").props.onClick();
  page.render();
  const cleanup = page.startRequest();
  await setImmediate();
  cleanup();
  const failure = header();
  assert.match(page.get("errors").US, /网络连接失败，请检查网络后重试/);
  assert.match(failure, /刷新失败.*上次部分结果.*覆盖.*上次采集.*本次尝试/);
  assert.doesNotMatch(failure, /刚刚更新/);
  assert.equal(page.get("pageRefreshAt").US, undefined);
  button("A股").props.onClick();
  button("美股").props.onClick();
  assert.equal(header(), failure);
  assert.equal(page.get("feeds").US, previous);
  offline = false;
  button("↻ 刷新").props.onClick();
  page.render();
  const retry = page.startRequest();
  await setImmediate();
  assert.match(header(), /刚刚更新/);
  assert.doesNotMatch(header(), /刷新失败/);
  retry();
});

test("the pool review return restores the matching market's expanded panels without stealing active focus", async () => {
  for (const moved of [false, true]) {
    let focused = false;
    let top = 330, resize, disconnected = false;
    const listeners = new Map();
    const panels = [{ open: false }, { open: true }];
    const card = { dataset: { poolKey: "CN:600150" }, querySelectorAll: () => panels, querySelector: () => trigger };
    const trigger = {
      closest: selector => selector === "[data-pool-key]" ? card : null, matches: () => true, addEventListener() {},
      getBoundingClientRect: () => ({ top, bottom: top + 40 }), focus: () => { focused = true; browser.activeElement = trigger; },
    };
    const browser = {
      location: new URL("http://localhost/screener?view=pool"), activeElement: moved ? {} : null, innerHeight: 768,
      addEventListener(type, callback) { listeners.set(type, callback); }, removeEventListener() {}, requestAnimationFrame(fn) { fn(); },
      querySelectorAll: () => [{ dataset: { poolKey: "US:600150" } }, card], querySelector: () => null,
      getElementById: () => null, scrollBy: change => { top -= change.top; },
      ResizeObserver: class {
        constructor(callback) { resize = callback; }
        observe(target) { assert.equal(target, card); }
        disconnect() { disconnected = true; }
      },
    };
    const page = pageHarness({ view: "pool", account: {
      getAccountStorageStatus: () => ({ userId: "user" }), subscribeAccountStorage() { return () => {}; },
    }, browser });
    const entry = { market: "CN", symbol: "600150", hypothesis: "供需变化" };
    page.render();
    const leave = page.syncLocation();
    await setImmediate();
    findElement(page.render(), node => node.type === "ResearchPoolView").props.onReview(entry, trigger);
    leave();
    panels[1].open = false;
    page.remount();
    page.render();
    const returned = page.syncLocation();
    await setImmediate();
    page.set("researchPool", [entry]);
    page.render();
    page.positionRow();
    assert.deepEqual(panels.map(panel => panel.open), [false, true]);
    assert.equal(focused, !moved);
    if (!moved) {
      top = 1051;
      resize();
      assert.equal(top, 718, "a late timeline must keep the full transfer link in view");
      listeners.get("wheel")();
      assert.ok(disconnected);
      top = 1051;
      resize();
      assert.equal(top, 1051, "do not follow after an intentional scroll");
    } else assert.equal(resize, undefined);
    returned();
  }
});

test("keyboard focus checks the whole label against the measured sticky navigation", async context => {
  const deltas = [];
  const target = { matches: () => true, closest: selector => selector === "label"
    ? { getBoundingClientRect: () => ({ top: 96, bottom: 130 }) } : null };
  const page = pageHarness({ browser: {
    activeElement: target, innerHeight: 768, requestAnimationFrame(fn) { fn(); },
    getElementById: () => ({ closest: () => ({ getBoundingClientRect: () => ({ bottom: 136 }) }) }),
    querySelector: () => null, scrollBy: ({ top }) => deltas.push(top),
  } });
  page.set("feeds", { CN: await pagePayload(context, "CN") });
  const pool = findElement(page.render(), node => node.props?.["aria-labelledby"] === "stock-pool-title");
  pool.props.onFocusCapture({ target });
  assert.deepEqual(deltas, [-50]);
  pool.props.onFocusCapture({ target: {} });
  assert.deepEqual(deltas, [-50], "do not chase a control after the user has moved focus");
});

test("compare feedback remains docked and both close actions restore the same trigger", async context => {
  const feed = await pagePayload(context, "US");
  const stocks = ["600066", "600150", "600000"].map(symbol => ({
    ...feed.opportunities[0], market: "CN", symbol, score: 87, strategies: ["今日精选"],
  }));
  let keyDown;
  const page = pageHarness({ browser: {
    body: { style: {} },
    addEventListener: (type, fn) => { if (type === "keydown") keyDown = fn; },
    removeEventListener: () => {},
  } });
  page.set("feeds", { CN: { ...feed, market: "CN", opportunities: stocks } });
  page.set("loadingMarket", null);
  const button = (tree, label) => findElement(tree, node => node.type === "button" && elementText(node) === label);
  const compare = () => findElement(page.render(), node => node.type?.name === "ComparePanel");
  for (let n = 1; n <= 3; n++) {
    button(page.render(), "对比").props.onClick();
    const dock = findElement(page.render(), node => node.props?.["data-compare-dock"] === "");
    assert.match(elementText(findElement(dock, node => node.props?.role === "status")), new RegExp("已加入对比.*" + n + "/3"));
    assert.equal(page.get("toast"), "");
  }
  const trigger = button(page.render(), "已选 3/3 · 去对比");
  let restored = 0;
  const node = { isConnected: true, focus() { restored++; } };
  trigger.props.ref.current = node;
  for (const escape of [true, false]) {
    trigger.props.onClick();
    const panel = compare();
    const dialog = panel.type(panel.props);
    findElement(dialog, el => el.props?.role === "dialog").props.ref.current = { querySelectorAll: () => [], focus() {} };
    const cleanup = page.mountDialog();
    if (escape) keyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    else button(dialog, "返回候选").props.onClick();
    assert.equal(page.get("compareVisible"), false);
    cleanup();
    assert.equal(button(page.render(), "已选 3/3 · 去对比").props.ref.current, node);
  }
  assert.equal(restored, 2);
});
