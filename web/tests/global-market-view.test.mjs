import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import vm from "node:vm";
import * as react from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as indexes from "../app/lib/globalIndexes.ts";
import * as usIndexes from "../app/lib/usMarketIndexes.ts";
import * as viewport from "../app/lib/klineViewport.ts";
import * as cadence from "../app/lib/marketCadence.ts";
import * as sessions from "../app/lib/equitySessions.ts";
import * as deadlines from "../app/lib/requestDeadline.ts";
import * as security from "../app/lib/security.ts";
import * as projection from "../app/lib/robinsonProjection.ts";
import * as format from "../app/features/global-markets/format.ts";
import * as navigation from "../app/lib/workspaceNavigation.ts";

const compile = (path) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const page = compile("../app/global-markets/page.tsx");
const overview = compile("../app/features/global-markets/MarketOverview.tsx");
const map = compile("../app/features/global-markets/MarketMap.tsx");
const boundary = compile("../app/features/global-markets/MarketCardBoundary.tsx");

function mount(context, now = Date.parse("2026-12-14T02:00:00Z"), browser = {}) {
  const state = [], refs = [], timers = [], effects = [], pending = [];
  let slot = 0, active = "overview", inPage = false, interval, visibility, latest;
  const document = { visibilityState: "visible", addEventListener(_, fn) { visibility = fn; }, removeEventListener() { visibility = undefined; } };
  const window = {
    location: { search: "?stock=US%3AAAPL" },
    setTimeout(fn) { timers.push(fn); }, setInterval(fn) { interval = fn; }, clearTimeout() {}, clearInterval() { interval = undefined; },
    ...browser.window,
  };
  Object.assign(document, browser.document);
  // Run the page's real timer callbacks; child panels render with React's server hooks.
  const hooks = {
    Component: react.Component,
    useState(value) {
      if (!inPage) return react.useState(value);
      const id = slot++;
      if (!(id in state)) state[id] = value;
      return [state[id], (update) => { state[id] = typeof update === "function" ? update(state[id]) : update; }];
    },
    useRef(value) { return inPage ? refs[slot++] ??= { current: value } : react.useRef(value); },
    useEffect(fn) { effects.push(fn); }, useMemo(fn) { return fn(); }, useCallback(fn) { return fn; },
  };
  const modules = {
    "../lib/marketCadence": cadence, react: hooks, "react/jsx-runtime": jsx,
    "../components/AppearanceProvider": { useAppearance: () => ({}) },
    "../components/SiteBanner": { default: ({ currentStockMarket, currentStockCode }) => `${currentStockMarket}:${currentStockCode}` },
    "../components/WorkspaceTabs": { WorkspacePanel: ({ view, children }) => view === active ? children : null, WorkspaceTabs: () => null },
    "../hooks/useWorkspaceView": { useWorkspaceView: () => [active, () => {}] },
    "../lib/workspaceNavigation": navigation,
    "../lib/globalIndexes": browser.indexes ?? indexes, "../lib/usMarketIndexes": usIndexes, "../lib/klineViewport": viewport,
    "../lib/requestDeadline": deadlines, "../lib/security": security, "../lib/equitySessions": sessions,
    "../../lib/robinsonProjection": projection,
    "../features/global-markets/format": format, "./format": format,
  };
  function load(code) {
    const exports = {};
    vm.runInNewContext(code, {
      exports, window, document, URLSearchParams, AbortController, Error, DOMException,
      Date: class extends Date { static now() { return now; } },
      fetch: (_, { signal }) => new Promise((resolve) => pending.push({ signal, resolve })),
      require: (name) => modules[name] ?? { default: () => null },
    });
    return exports;
  }
  modules["../features/global-markets/MarketOverview"] = load(overview);
  modules["../features/global-markets/MarketMap"] = load(map);
  modules["../features/global-markets/MarketCardBoundary"] = load(boundary);
  const Page = load(page).default;
  function render(view = "overview") {
    slot = 0;
    active = view;
    inPage = true;
    const element = Page();
    latest = element;
    inPage = false;
    return renderToStaticMarkup(element);
  }
  render();
  const cleanups = effects.map((fn) => fn());
  context.after(() => cleanups.forEach((fn) => fn?.()));
  timers.splice(0).forEach((fn) => fn());
  return { render, pending, tick: () => interval?.(), resume: () => visibility?.(), advance: ms => { now += ms; },
    toggle(label) {
      const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
      const button = nodes(latest).find(node => node.type === "button" && node.props.children === label);
      assert.ok(button && !button.props.disabled);
      button.props.onClick();
      cleanups.splice(0).forEach(fn => fn?.());
      const first = effects.length;
      render(active);
      cleanups.push(...effects.slice(first).map(fn => fn()));
      timers.splice(0).forEach(fn => fn());
    },
    layoutQuotes() {
      const index = effects.length;
      render("regions");
      cleanups[0]?.();
      cleanups[0] = effects[index]();
    },
  };
}

const shanghai = indexes.GLOBAL_INDEXES.find(({ id }) => id === "shanghai");
const feed = {
  fetchedAt: "2026-12-14T12:00:00.000Z", quotes: [{
    ...shanghai, price: 3200, changePct: 0, date: "2026-12-14", time: "15:00", timestampKind: "quote",
  }],
  usQuotes: [], fearGauges: [], shanghaiHistory: [], historyIssues: ["VIX 历史刷新失败，沿用 2026-12-11 日线"],
};

test("a delayed first layout repositions a displaced quote once unless the reader has moved", async context => {
  for (const [top, action, expected] of [[874, null, 1], [320, null, 0], [874, "wheel", 0], [874, "touchmove", 0], [874, "keydown", 0], [874, "hashchange", 0]]) {
    const events = new EventTarget();
    let scrolls = 0;
    const target = {
      getBoundingClientRect: () => ({ top, bottom: top + 78, height: 78 }),
      scrollIntoView: () => { scrolls += 1; },
    };
    const app = mount(context, undefined, {
      window: {
        location: { hash: "#quote-bovespa", search: "?view=map" }, innerHeight: 840,
        addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
        requestAnimationFrame(fn) { fn(); }, cancelAnimationFrame() {},
      },
      document: { getElementById: id => id === "quote-bovespa" ? target : null },
    });
    await setImmediate();
    if (action) events.dispatchEvent(new Event(action));
    app.pending[0].resolve(Response.json(feed));
    await setImmediate();
    app.layoutQuotes();
    assert.equal(scrolls, expected);
    app.tick();
    await setImmediate();
    app.pending[1].resolve(Response.json(feed));
    await setImmediate();
    app.layoutQuotes();
    assert.equal(scrolls, expected, "polling must leave the viewport alone");
  }
});

test("missing regional or US status and incomplete breadth sets preserve the shell and retry within the missing card", async context => {
  for (const missing of ["dow", "shanghai", "expiredIds"]) {
    const app = mount(context, undefined, { indexes: { ...indexes, summarizeIndexBreadth(...args) {
      const result = indexes.summarizeIndexBreadth(...args);
      if (missing === "expiredIds") delete result.expiredIds;
      else result.statuses.delete(missing);
      return result;
    } } });
    await setImmediate();
    app.pending[0].resolve(Response.json(feed));
    await setImmediate();
    const regions = app.render("regions");
    assert.match(regions, /US:AAPL.*<h1>全球市场<\/h1>.*市场状态缺失.*重试/);
    assert.match(regions, /美洲市场.*欧洲市场.*亚太市场/);
    if (missing === "dow") assert.match(regions, /3,200\.00.*id="quote-dow".*重试道琼斯/);
    if (missing === "shanghai") assert.match(regions, /重试上证指数.*美股核心指数/);
    assert.match(app.render("map"), /现货涨跌幅 1 \/ 5/);
  }
});

test("global polling lets a slow body finish, reports partial coverage and keeps dated evidence on failure", async (context) => {
  const app = mount(context);
  await setImmediate();
  let release;
  app.pending[0].resolve({ ok: true, json: () => new Promise((resolve) => { release = resolve; }) });
  await setImmediate();
  app.tick();
  app.resume();
  await setImmediate();
  assert.equal(app.pending.length, 1);
  assert.equal(app.pending[0].signal.aborted, false);
  release(feed);
  await setImmediate();
  const overview = app.render();
  assert.match(overview, /US:AAPL/);
  assert.match(overview, /href="#us-volatility"/);
  assert.match(overview, /VIX 历史刷新失败，沿用 2026-12-11 日线/);
  assert.match(overview, /缺少现货涨跌幅.*href="#quote-dow"/);
  assert.doesNotMatch(overview, /缺少现货涨跌幅.*href="#quote-shanghai"/);
  assert.match(app.render("map"), /现货涨跌幅 1 \/ 5/);
  app.tick();
  await setImmediate();
  app.pending[1].resolve(Response.json({ ...feed, fetchedAt: "bad", quotes: [] }));
  await setImmediate();
  assert.match(app.render(), /暂用上次行情.*3,200\.00/);
  app.tick();
  await setImmediate();
  app.pending[2].resolve(Response.json({ ...feed, quotes: [null] }));
  await setImmediate();
  assert.match(app.render(), /暂用上次行情.*3,200\.00/);
});

test("pausing aborts an in-flight poll, keeps the selected regions frozen across cadence and visibility, then refreshes once", async context => {
  const app = mount(context);
  await setImmediate();
  app.pending[0].resolve(Response.json(feed));
  await setImmediate();
  app.tick();
  await setImmediate();
  app.render("regions");
  app.toggle("暂停更新");
  assert.equal(app.pending[1].signal.aborted, true);
  app.pending[1].resolve(Response.json({ ...feed, quotes: [{ ...feed.quotes[0], price: 9999 }] }));
  const paused = app.render("regions");
  assert.match(paused, /已暂停.*可能过期.*恢复更新.*3,200\.00/);
  for (let tick = 0; tick < 2; tick++) {
    app.advance(300_000);
    app.tick();
    app.resume();
    await setImmediate();
  }
  assert.equal(app.pending.length, 2);
  assert.equal(app.render("regions"), paused);
  app.toggle("恢复更新");
  await setImmediate();
  assert.equal(app.pending.length, 3);
  app.pending[2].resolve(Response.json({ ...feed, quotes: [{ ...feed.quotes[0], price: 3201 }] }));
  await setImmediate();
  assert.match(app.render("regions"), /暂停更新.*3,201\.00/);
});

test("stock return validates both pieces of context while VIX source time is never assigned the browser timezone", async context => {
  const app = mount(context, undefined, { window: { location: { search: "?stock=US%3AAAPL&stockTab=market&private=abc" } } });
  const fearGauges = indexes.parseFearGaugeQuotes('var hq_str_b_VIX="VIX,17.0400,-1.62,-8.68,,,2026-12-14,16:39:16,17.4800";', [], new Date(feed.fetchedAt));
  await setImmediate();
  app.pending[0].resolve(Response.json({ ...feed, fearGauges }));
  await setImmediate();
  for (const view of ["overview", "regions", "trend", "map"]) {
    const html = app.render(view);
    assert.match(html, /href="\/\?stock=US%3AAAPL&amp;tab=market">返回 AAPL 研究/);
    assert.match(html, /采集 .*GMT/);
    assert.doesNotMatch(html, /private=|本地时间/);
    if (["overview", "regions"].includes(view)) assert.match(html, /源时间 · 2026-12-14 16:39:16 · 源时区未提供/);
  }
  const invalid = mount(context, undefined, { window: { location: { search: "?stock=600519&stockTab=https://example.invalid" } } });
  assert.match(invalid.render(), /href="\/\?stock=600519">返回 600519 研究/);
  assert.doesNotMatch(mount(context, undefined, { window: { location: { search: "" } } }).render(), /返回 .*研究/);
});

test("global feed times out a stuck body and ignores it after recovery", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const app = mount(context);
  await setImmediate();
  let release;
  app.pending[0].resolve({ ok: true, json: () => new Promise((resolve) => { release = resolve; }) });
  await setImmediate();
  context.mock.timers.tick(18_000);
  await setImmediate();
  assert.match(app.render(), /超时/);
  assert.equal(app.pending[0].signal.aborted, true);
  app.tick();
  await setImmediate();
  app.pending[1].resolve(Response.json(feed));
  await setImmediate();
  release({ ...feed, quotes: [{ ...feed.quotes[0], price: 9999 }] });
  await setImmediate();
  const html = app.render();
  assert.match(html, /3,200\.00/);
  assert.doesNotMatch(html, /9,999\.00|暂用上次行情/);
});

test("trend links carry only a validated stock and full history stays selectable beyond 120 days", async (context) => {
  const app = mount(context);
  await setImmediate();
  const shanghaiHistory = sessions.previousEquitySessions("CN", "2026-12-14", 121).sort()
    .map(date => ({ date, open: 3199, low: 3195, high: 3210, close: 3200, amountCny: 300e8 }));
  app.pending[0].resolve(Response.json({ ...feed, shanghaiHistory }));
  await setImmediate();
  const regions = app.render("regions");
  for (const id of ["dow", "sp500", "nasdaq"]) {
    assert.ok(regions.includes(`href="/global-markets?view=trend&amp;index=${id}&amp;stock=US%3AAAPL"`));
  }
  assert.doesNotMatch(regions, /index=(?:nasdaq100|sox)/);
  assert.match(app.render("trend"), /aria-label="全部 121 个交易日">全部/);

  const invalid = mount(context, undefined, { window: { location: { search: "?stock=invalid&private=note" } } });
  const filtered = invalid.render("regions");
  assert.match(filtered, /href="\/global-markets\?view=trend&amp;index=sp500"/);
  assert.doesNotMatch(filtered, /private=|stock=/);
});

test("global panels mark suspect proxies, keep cash first and wait for full history windows", async (context) => {
  const app = mount(context);
  await setImmediate();
  const cash = Array(27).fill(""), proxy = Array(25).fill("");
  Object.assign(cash, { 1: "45678.12", 2: "1.12", 25: "Dec 11 03:55PM EST", 26: "45172.19" });
  Object.assign(proxy, { 21: "421.21", 22: "-9.5", 24: "Dec 14 07:00AM EST" });
  const usQuotes = usIndexes.parseUSMarketResponse(`var hq_str_gb_$dji="${cash}";var hq_str_gb_dia="${proxy}";`, new Date(feed.fetchedAt));
  const day = { date: "2026-12-10", open: 3199, low: 3195, high: 3210, close: 3200, amountCny: 300e8 };
  app.pending[0].resolve(Response.json({ ...feed, usQuotes, shanghaiHistory: [day, { ...day, date: "2026-12-11" }] }));
  await setImmediate();
  const regions = app.render("regions");
  assert.equal(usQuotes[0].closePrice, null);
  assert.match(regions, /最近现货快照.*45,678\.12.*\+1.12%.*方向代理 · DIA.*-9.50%.*代理波动异常/);
  assert.match(regions, /id="quote-dow".*id="us-volatility"/);
  assert.doesNotMatch(regions, /421\.21/);
  const trend = app.render("trend");
  assert.match(trend, /20日量能位置.*前 20 日样本不足/);
  assert.match(trend, /近5日指数.*5 日样本不足/);
  assert.doesNotMatch(trend, /shanghai-amount-ma20/);
  assert.equal(trend.match(/aria-pressed="true"/g)?.length, 1);
});

test("stale cash remains in snapshot rankings and is called out in overview, regions and map", async (context) => {
  const app = mount(context);
  await setImmediate();
  app.pending[0].resolve(Response.json({
    ...feed, fetchedAt: "2026-12-14T02:00:00.000Z",
    quotes: [{ ...feed.quotes[0], changePct: 1.2, date: "2026-12-11" }],
  }));
  await setImmediate();
  const overview = app.render();
  assert.match(overview, /1 个开市报价待核验.*href="#quote-shanghai"/);
  assert.match(overview, /涨幅居前.*上证指数.*报价待核验.*\+1.20%/);
  assert.match(app.render("regions"), /报价时刻待核验，未计入开市广度/);
  assert.match(app.render("map"), /报价时刻待核验/);
});

test("a retained feed ages out on resume even before the new request completes", async context => {
  const fetchedAt = "2026-12-14T02:00:00.000Z";
  const app = mount(context, Date.parse(fetchedAt));
  const snapshot = { ...feed, fetchedAt, quotes: [{ ...feed.quotes[0], changePct: 1.2, time: "09:40:01" }] };
  await setImmediate();
  app.pending[0].resolve(Response.json(snapshot));
  await setImmediate();
  assert.match(app.render(), /当前开市广度.*上涨 100%（1\/1）.*跨市场最近快照/);
  app.advance(1_000);
  app.resume();
  await setImmediate();
  assert.match(app.render(), /当前开市广度.*无有效样本.*跨市场最近快照.*上涨 100%（1\/1）/);
  assert.match(app.render("regions"), /报价时刻待核验，未计入开市广度/);
  assert.match(app.render("map"), /报价时刻待核验/);
  app.pending[1].resolve(Response.json(snapshot));
  await setImmediate();
  assert.match(app.render(), /1 个开市报价待核验/);
  app.tick();
  await setImmediate();
  app.pending[2].resolve(Response.json({ error: "模拟失败" }, { status: 502 }));
  await setImmediate();
  assert.match(app.render(), /开市广度（沿用报价）.*无有效样本.*跨市场最近快照.*上涨 100%（1\/1）/);
});

test("the regions pressure card expires on resume and only scores recovered quotes, ignoring a retained API score", async context => {
  const fetchedAt = "2026-12-29T03:00:00Z";
  const app = mount(context, Date.parse(fetchedAt));
  const wire = indexes.GLOBAL_INDEXES.filter(d => d.region === "A股")
    .map(d => `var hq_str_${d.symbol}="${d.name},980,-20,-2,,,2026-12-29,10:40:01";`).join("\n");
  const quotes = indexes.parseGlobalIndexResponse(wire, new Date(fetchedAt));
  const fearGauges = indexes.parseFearGaugeQuotes(wire, quotes, new Date(fetchedAt));
  const snapshot = { ...feed, fetchedAt, quotes, fearGauges };
  await setImmediate();
  app.pending[0].resolve(Response.json(snapshot));
  await setImmediate();
  assert.match(app.render("regions"), /90\.0.*压力极高.*当前有效 9\/9/);
  app.advance(1_000);
  app.resume();
  await setImmediate();
  const expired = app.render("regions");
  assert.match(expired, /无有效样本.*当前有效 0\/9.*暂停当前压力评级.*源时间 2026-12-29 10:40:01.*采集 2026-12-29 11:00:00/);
  assert.doesNotMatch(expired, /压力极高|global-fear-scale/);
  app.pending[1].resolve(Response.json({
    ...snapshot, fetchedAt: "2026-12-29T03:00:01Z",
    quotes: [{ ...quotes[0], changePct: 1, time: "11:00:00" }, ...quotes.slice(1)],
  }));
  await setImmediate();
  const recovered = app.render("regions");
  assert.match(recovered, /15\.0.*压力很低.*当前有效 1\/9.*上涨 1、下跌 0.*源时间 2026-12-29 11:00:00/);
  assert.doesNotMatch(recovered, /压力极高/);
});

test("turnover comparisons and MA20 restart after a missing trading day", async (context) => {
  const app = mount(context);
  await setImmediate();
  const dates = sessions.previousEquitySessions("CN", "2026-12-15", 43).reverse().toSpliced(21, 1);
  const shanghaiHistory = dates.map((date) => ({ date, open: 3200, low: 3195, high: 3210, close: 3200, amountCny: 300e8 }));
  app.pending[0].resolve(Response.json({ ...feed, shanghaiHistory }));
  await setImmediate();
  const trend = app.render("trend");
  assert.equal(trend.match(/shanghai-amount-bar is-unknown/g)?.length, 2);
  const path = trend.match(/shanghai-amount-ma20" d="([^"]+)"/)?.[1];
  assert.deepEqual(path?.match(/[ML]/g), ["M", "L", "M", "L"]);
});

test("cash rankings and map markers report the original cash timestamp during overnight futures trading", async (context) => {
  const app = mount(context);
  await setImmediate();
  const fetchedAt = "2026-12-15T02:00:05.000Z";
  const future = Object.assign(Array(13).fill(""), { 0: "98", 6: "10:00:00", 7: "100", 12: "2026-12-15" });
  const usQuotes = usIndexes.parseUSMarketResponse(`var hq_str_gb_$dji="DJI,100,1,Dec 14 04:00PM EST";var hq_str_hf_YM="${future}";`, new Date(fetchedAt));
  assert.equal(usQuotes[0].phaseChangePct, -2);
  app.pending[0].resolve(Response.json({ ...feed, fetchedAt, usQuotes }));
  await setImmediate();
  assert.match(app.render(), /道琼斯工业指数.*现货 Dec 14 04:00PM EST.*\+1.00%/);
  const map = app.render("map");
  assert.match(map, /现货 Dec 14 04:00PM EST.*当地采集.*夜盘/);
  assert.doesNotMatch(map, /纽约 · 夜盘/);
});

test("three open venues can leave just one valid index, then none when a failed refresh crosses its deadline", async context => {
  const fetchedAt = "2026-12-31T08:16:05Z";
  const app = mount(context, Date.parse(fetchedAt));
  const quotes = indexes.parseGlobalIndexResponse([
    'var hq_str_b_FTSE="FTSE,100,1,1,,,2026-12-31,16:15:00";',
    'var hq_str_b_CAC="CAC,100,-1,-1,,,2026-12-31,16:00:45";',
    'var hq_str_b_SENSEX="SENSEX,100,-1,-1,,,2026-12-31,16:00:07";',
    'var hq_str_b_DAX="DAX,100,0,0,,,2026-12-30,16:00:07";',
  ].join("\n"), new Date(fetchedAt));
  await setImmediate();
  app.pending[0].resolve(Response.json({ ...feed, fetchedAt, quotes }));
  await setImmediate();
  assert.match(app.render(), /上涨 33%（1\/3）.*伦敦、巴黎、孟买/);
  const failAt = async time => {
    app.tick();
    await setImmediate();
    app.advance(Date.parse(time) - clock);
    clock = Date.parse(time);
    app.pending.at(-1).resolve(Response.json({ error: "模拟失败" }, { status: 504 }));
    await setImmediate();
  };
  let clock = Date.parse(fetchedAt);
  await failAt("2026-12-31T08:20:46Z");
  const overview = app.render();
  assert.match(overview, /仅 1 个有效指数.*伦敦 · 富时 100 上涨.*上涨 100%（1\/1） · 未计入 2.*跨市场最近快照.*上涨 25%（1\/4）/);
  assert.match(overview, /巴黎 · CAC 40.*已过期.*孟买 · SENSEX.*已过期.*法兰克福 · DAX.*节假日休市/);
  for (const view of ["map", "regions"]) {
    const html = app.render(view);
    assert.match(html, /当前交易中 · 计入开市广度/);
    assert.match(html, /现货源时间 2026-12-31 16:15:00 · 源时区未提供/);
    assert.match(html, /当地采集 12\/31 08:16 · 采集时交易中/);
    assert.match(html, /沿用快照 · 距采集 4 分钟 · 源延迟未知/);
    assert.doesNotMatch(html, /16:15:00 UTC|距源时间/);
  }
  await failAt("2026-12-31T08:34:59Z");
  assert.match(app.render(), /仅 1 个有效指数/);
  await failAt("2026-12-31T08:35:00Z");
  assert.match(app.render(), /无有效样本 · 未计入 3.*跨市场最近快照.*上涨 25%（1\/4）/);
  assert.doesNotMatch(app.render(), /仅 1 个有效指数|上涨 0%/);
  assert.match(app.render("map"), /报价时刻待核验，未计入开市广度 · 已过期/);
});

test("an offset source retains its original date while the venue date and age stay comparable", async context => {
  const fetchedAt = "2026-12-14T18:00:00Z";
  const app = mount(context, Date.parse(fetchedAt));
  const quotes = indexes.parseGlobalIndexResponse('var hq_str_b_GSPTSE="TSX,100,0,0,,,2026-12-15,01:59:00+08:00";', new Date(fetchedAt));
  await setImmediate();
  app.pending[0].resolve(Response.json({ ...feed, fetchedAt, quotes }));
  await setImmediate();
  app.tick();
  await setImmediate();
  app.advance(120_000);
  app.pending[1].resolve(Response.json({ error: "模拟失败" }, { status: 502 }));
  await setImmediate();
  assert.match(app.render(), /仅 1 个有效指数.*多伦多 · S&amp;P\/TSX 平盘.*上涨 0%（0\/1）/);
  const toronto = app.render("regions").split('id="quote-tsx"')[1].split("</article>")[0];
  assert.match(toronto, /01:59:00\+08:00.*当地采集 12\/14 13:00.*距源时间 3 分钟/);
  assert.doesNotMatch(toronto, /源时区未提供/);
});

test("retained overnight proxies time out, then disappear on premarket while map and detail keep the collection phase", async context => {
  const fetchedAt = "2026-12-31T08:16:05Z";
  const app = mount(context, Date.parse(fetchedAt));
  const future = Object.assign(Array(13).fill(""), { 0: "98", 6: "16:16:02", 7: "100", 12: "2026-12-31" });
  const usQuotes = usIndexes.parseUSMarketResponse(`var hq_str_gb_$dji="DJI,100,1,Dec 30 04:32PM EST";var hq_str_hf_YM="${future}";`, new Date(fetchedAt));
  await setImmediate();
  app.pending[0].resolve(Response.json({ ...feed, fetchedAt, quotes: [], usQuotes }));
  await setImmediate();
  assert.match(app.render("regions"), /方向代理 · YM.*-2.00%/);
  assert.doesNotMatch(app.render("map"), /-2.00%|YM/);
  app.advance(31 * 60_000);
  app.resume();
  await setImmediate();
  app.pending[1].resolve(Response.json({ error: "模拟失败" }, { status: 504 }));
  await setImmediate();
  assert.match(app.render("regions"), /代理 · 报价超时或跨时段/);
  app.advance(13 * 60_000);
  app.resume();
  await setImmediate();
  for (const view of ["map", "regions"]) {
    const html = app.render(view);
    assert.match(html, /当地采集 12\/31 03:16 · 采集时夜盘/);
    assert.match(html, /当前盘前 · 未计入开市广度/);
    assert.match(html, /现货 Dec 30 04:32PM EST/);
    assert.doesNotMatch(html, /-2.00%|YM/);
  }
});

test("duplicate IDs, unrenderable prices and broken inactive charts cannot replace a prior snapshot", async context => {
  const app = mount(context);
  await setImmediate();
  app.pending[0].resolve(Response.json(feed));
  await setImmediate();
  for (const patch of [
    { quotes: [feed.quotes[0], feed.quotes[0]] },
    { quotes: [{ ...feed.quotes[0], priceDigits: 101 }] },
    { quotes: [{ ...feed.quotes[0], time: null }] },
    { shanghaiHistory: [null] },
    { fearGauges: [{ value: 12, components: [{}] }] },
  ]) {
    app.tick();
    await setImmediate();
    app.pending.at(-1).resolve(Response.json({ ...feed, ...patch }));
    await setImmediate();
    assert.match(app.render(), /暂用上次行情.*3,200\.00/);
  }
});
