import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { calculateIndicators } from "../app/lib/market.ts";

const require = createRequire(import.meta.url);
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));

// Load the actual panel and children with public-data code, without a browser or an account.
async function component(name, dependencies = {}) {
  const source = readFileSync(new URL(`../app/components/${name}.tsx`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const libraries = [...compiled.matchAll(/require\("(\.\.\/lib\/[^"]+)"\)/g)].map(match => match[1]);
  const modules = Object.fromEntries(await Promise.all(libraries.map(async path =>
    [path, await import(new URL(`../app/components/${path}.ts`, import.meta.url))])));
  const sandbox = {
    exports: {}, require: path => dependencies[path] ?? modules[path] ?? require(path),
    window: { devicePixelRatio: 1 }, document: { documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  vm.runInNewContext(compiled, sandbox);
  return sandbox.exports;
}

const empty = { default: () => null };
const panelDependencies = {
  "./KlineViewportControls": await component("KlineViewportControls"),
  "./USSessionQuotes": await component("USSessionQuotes"),
  "./QuoteCrossCheckDetails": await component("QuoteCrossCheckDetails", { "./QuoteCrossCheckDetails.module.css": { default: {} } }),
  "./LevelOneFlow": await component("LevelOneFlow", { "./LevelOneFlow.module.css": { default: {} } }),
  "../features/portfolio/useArchivedSignals": { useArchivedSignals: () => row => row },
  "./StockFlowEvidence": empty, "./SignalInspection": empty,
};
const panel = (await component("RealtimeTradingPanel", panelDependencies)).default;
const snapshot = {
  code: "600000", name: "样本", date: "2026-12-23", time: "15:00:00", marketStatus: "已收盘",
  source: "样本报价", fetchedAt: "2026-12-23T16:30:18Z", previousClose: 10, price: 10, change: 0, changePct: 0,
  open: 10, high: 10, low: 10, volume: 1000, amount: 10000, bids: [], asks: [], minuteCandles: [],
};
const show = (changes = {}, props = {}) => render(panel, {
  snapshot: { ...snapshot, ...changes }, load: { phase: "success" }, ...props,
});
const levels = (...volumes) => volumes.map((volume, index) => ({ price: volume ? 10 : 0, volume, level: index + 1 }));

test("the minute view anchors L1 after the chart and distinguishes quote time from exchange-local receipt time", () => {
  const html = show({ open: 0, high: 0, low: 0, volume: 0, amount: 0 });
  assert.match(html, /2026-12-23 15:00:00 · 北京时间/);
  assert.match(html, /报价获取 2026-12-24 00:30:18 北京时间/);
  assert.match(html, /aria-controls="level1-flow".*realtime-chart-card.*id="level1-flow"/);
  assert.match(html, /今开<\/span><strong>—<\/strong>.*最高<\/span><strong>—<\/strong>.*最低<\/span><strong>—/);
  assert.match(html, /成交量（股）<\/span><strong>0<\/strong>/);
});

test("both sides of the book use the same depth scale, with a neutral zero only for balanced non-empty orders", () => {
  const html = show({ bids: levels(200, 100, 0, 0, 0), asks: levels(100, 100, 100, 0, 0) });
  assert.match(html, /委比 0.0%/);
  assert.match(html, /orderbook-levels asks.*width:50%.*orderbook-mid.*orderbook-levels bids.*width:100%/);
  assert.match(html, /买五合计<\/span><strong>300<\/strong>.*卖五合计<\/span><strong>300<\/strong>/);
  const noOrders = show({ bids: levels(0, 0, 0, 0, 0), asks: levels(0, 0, 0, 0, 0) });
  assert.match(noOrders, /五档盘口暂不可用/);
  assert.doesNotMatch(noOrders, /委比.*%/);
  const incomplete = show({ bids: levels(100), asks: levels(100, 100, 100, 100, 100) });
  assert.match(incomplete, /委比 —.*买五合计<\/span><strong>—/);
  assert.doesNotMatch(incomplete, /委比 -66/);
  const gap = show({ bids: levels(200, 100, 50, 0, 0).filter(row => row.level !== 2), asks: levels(500, 0, 0, 0, 0) });
  assert.match(gap, /委比 —.*买3.*买五合计<\/span><strong>—/);
  assert.doesNotMatch(gap, /买2/);
  const broken = show({ bids: [null], asks: levels(500, 300, 200, 100, 100) });
  assert.match(broken, /五档盘口暂不可用/);
  assert.doesNotMatch(broken, /委比.*%/);
});

test("US daily fallback is never presented as a regular-session print and US quotes never render a CN book", () => {
  const html = show({
    code: "TEST", price: 0.4778, low: 0.4751, high: 1.1, open: 1, time: "", quoteKind: "daily-bar",
    source: "日线", bids: levels(100), amountEstimated: true,
  }, { market: "US" });
  assert.match(html, /日 K 备用价 · \$0\.4778/);
  assert.match(html, /常规盘<\/strong><span>未覆盖/);
  assert.match(html, /报价获取 2026-12-23 11:30:18 美东时间/);
  assert.match(html, /最高<\/span><strong>1\.100<\/strong>.*最低<\/span><strong>0\.4751/);
  assert.match(html, /成交额（美元）<\/span><strong>估算 /);
  assert.doesNotMatch(html, /五档买卖盘|L1 资金切片/);
  const minuteOnly = show({}, { snapshot: null, market: "US", load: { phase: "error" },
    minuteSignals: { date: snapshot.date, lastTime: "15:59", count: 1, source: "分钟源", candles: [{ close: 0.4778 }] } });
  assert.match(minuteOnly, /末根收价 0\.4778，独立报价待核验/);
  assert.doesNotMatch(minuteOnly, /暂无与报价同日的常规盘分钟 K/);
});

test("US quote age, daily finality and the last regular minute remain separate from the extended quote", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T06:00:00Z") });
  const date = snapshot.date;
  const candles = [{ time: "16:00", open: 10, high: 10, low: 9, close: 9.99, volume: 10, amount: 99.9 }];
  const input = { code: "TEST", time: "16:00:00", quoteKind: "delayed", fetchedAt: "2026-12-24T05:59:59Z",
    usExtended: { date: "2026-12-24", time: "00:58:00", session: "夜盘时段", price: 20, source: "夜盘来源" } };
  const minuteSignals = { date, lastTime: "16:00", count: 1, candles, source: "常规盘分钟源", closed: false, analysis: { guidePoints: [] } };
  const history = { source: "日线来源", covered: true, observedAt: date + " 16:15:00" };
  const close = { date, verified: true, postClose: true, reason: "日线已交叉核验", evidence: { date, minuteDiffers: true } };
  const props = { market: "US", usDailyReview: { history, close }, minuteSignals };
  const html = show(input, props);
  assert.match(html, /此前交易日 · 暂停分钟 B\/S 判断/);
  assert.match(html, /常规报价（此前交易日） · 日 K 已定稿 · 1 分钟末根异价 · 夜盘时段仅观察/);
  assert.match(html, /末分钟与收盘价不同，末根未确认/);
  assert.match(html, /日线来源 · 2026-12-23 16:15:00 美东 · 日线已交叉核验/);
  assert.match(html, /常规盘分钟源 · 截至 2026-12-23 16:00 美东/);
  assert.match(html, /夜盘时段 · 2026-12-24 00:58:00 美东 夜盘来源/);
  assert.match(html, /5 分钟 K 仅供观察，不能补齐常规盘 1 分钟 K/);
  assert.match(html, /从美东 09:31 起连续的单源分钟 K/);
  assert.doesNotMatch(html, /分钟 K 有缺口/);
  const other = show(input, { ...props, minuteSignals: { ...minuteSignals, date: "2026-12-22" } });
  assert.doesNotMatch(other, /末根异价/);
  assert.match(other, /1 分钟仅供查看/);
  const gap = show(input, { ...props, minuteIssue: "gap",
    usDailyReview: { history, close: { ...close, verified: false, evidence: undefined, reason: "等待收盘核验" } } });
  assert.match(gap, /日 K 未定稿 · 1 分钟有缺口/);
  assert.match(gap, /缺失时段是否成交未知.*暂停分钟 B\/S 判断/);
  assert.doesNotMatch(gap, /末根异价/);
  assert.doesNotMatch(show(), /四时段图按起点标注/);
});

test("US minute evidence distinguishes an absent regular quote from a daily substitute", () => {
  const missing = show({}, { market: "US", snapshot: null, load: { phase: "error" } });
  assert.match(missing, /常规报价（未取得） · 日 K 待核验 · 1 分钟未取得/);
  const fallback = show({ quoteKind: "daily-bar", time: "" }, { market: "US" });
  assert.match(fallback, /常规报价（未覆盖，使用日 K 备用价）/);
  assert.doesNotMatch(fallback, /日 K 已定稿/);
});

function find(tree, match) {
  if (Array.isArray(tree)) return tree.map(child => find(child, match)).find(Boolean);
  if (!tree?.props) return undefined;
  return match(tree) ? tree : find(tree.props.children, match);
}

// Mount the chart's event handlers and opt into the canvas effects in drawing tests.
function chartHooks() {
  const slots = [];
  const effects = [];
  let cursor = 0;
  return {
    restart() { effects.length = 0; cursor = 0; },
    reset() { slots.length = 0; this.restart(); },
    memo: (fn, compare) => Object.assign(fn, { compare }),
    useRef(current) { return slots[cursor++] ??= { current }; },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], next => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
    },
    useMemo(create, deps) {
      const index = cursor++;
      if (!slots[index] || deps.some((value, i) => !Object.is(slots[index].deps[i], value))) {
        slots[index] = { deps, value: create() };
      }
      return slots[index].value;
    },
    useEffect(fn) { effects.push(fn); }, useCallback: fn => fn,
    paint(tree) {
      const calls = [];
      const context = new Proxy({ measureText: text => ({ width: text.length * 6 }) }, {
        get: (target, key) => target[key] ?? ((...args) => calls.push({ key, args, align: target.textAlign })),
      });
      const canvas = find(tree, entry => entry.type === "canvas");
      canvas.props.ref.current = Object.assign(new EventTarget(), { style: {}, getContext: () => context });
      effects.forEach(effect => effect());
      return calls;
    },
  };
}

test("stock-chart price comparison uses only visible endpoints, preserves zoom on return and labels provisional bars", async () => {
  const hooks = chartHooks();
  const chart = (await component("MarketChart", { react: hooks, "./KlineViewportControls": empty })).default;
  const candles = [100, 110, 108, 99].map((close, index) => ({
    close, date: `2026-12-2${index + 1}`, key: `2026-12-2${index + 1}`, provisional: index === 3,
  }));
  const hovered = [];
  let range = { from: 0, to: 1 };
  const view = () => {
    hooks.restart();
    return chart({
      appearance: "light", candles, range, resetVisible: 120, events: [], annotations: [], indicators: { guidePoints: [] },
      onRangeChange: value => { range = value; }, onHover: value => hovered.push(value),
    });
  };
  assert.match(renderToStaticMarkup(view()), /2026-12-21 → 2026-12-22.*\+10\.00%/);
  const latest = () => find(view(), entry => entry.type === "button" && entry.props.children === "回到最新").props;
  latest().onClick();
  assert.deepEqual(range, { from: 2, to: 3 });
  assert.ok(latest().disabled);
  assert.match(renderToStaticMarkup(view()), /-8\.33%.*末根未定稿/);
  const canvas = find(view(), entry => entry.type === "canvas");
  for (const key of ["Home", "End", "Escape"]) canvas.props.onKeyDown({ key, preventDefault() {} });
  assert.deepEqual(hovered, [2, 3, null]);
  for (const value of [0, NaN, Infinity]) {
    candles[2].close = value;
    assert.match(renderToStaticMarkup(view()), /首末收价涨跌 <strong class="">—/);
  }
});

test("a daily estimate marks both turnover and its derived VWAP and clears when the evidence changes", async () => {
  const hooks = chartHooks();
  const chart = (await component("MarketChart", { react: hooks, "./KlineViewportControls": empty })).default;
  const bar = { date: snapshot.date, key: snapshot.date, open: 1, low: 0.9975, high: 1.1, close: 1.1,
    change: 0.1, changePct: 10, amount: 110, volume: 100, vwap: 1.1 };
  const props = {
    appearance: "dark", candles: [bar], indicators: { guidePoints: [] }, annotations: [], events: [],
    range: { from: 0, to: 0 }, onHover() {}, dailyContexts: { [bar.date]: { date: bar.date, amountEstimated: true } },
  };
  const view = next => { hooks.restart(); return chart(next); };
  find(view(props), item => item.type === "canvas").props.onKeyDown({ key: "End", preventDefault() {} });
  const html = renderToStaticMarkup(view(props));
  assert.match(html, /成交额<\/dt><dd>约 110/);
  assert.match(html, /均价<\/dt><dd>约 1\.100/);
  assert.match(html, /最低<\/dt><dd>0\.9975/);
  const updated = { ...props, dailyContexts: {} };
  assert.equal(chart.compare(props, updated), false);
  assert.doesNotMatch(renderToStaticMarkup(view(updated)), /约 110|约 1\.100/);
});

test("removing an unverified final candle reanchors the visible window before End or canvas drawing", async () => {
  const hooks = chartHooks();
  const chart = (await component("MarketChart", { react: hooks, "./KlineViewportControls": empty })).default;
  const bars = ["21", "22"].map(day => ({ date: "2026-12-" + day, key: day, label: day, open: 10,
    close: 10.05, high: 11, low: 9, change: 0.05, changePct: 0.5, vwap: 10, volume: 100 }));
  for (const size of [2, 1, 0]) {
    const candles = bars.slice(0, size);
    const inspected = [];
    const view = () => {
      hooks.restart();
      return chart({
        appearance: "light", candles, indicators: calculateIndicators(candles), lowerIndicator: "VOL", overlays: {},
        benchmarkCandles: [bars[0]], range: { from: 1, to: 2 }, events: [], annotations: [],
        onHover: index => inspected.push(index),
      });
    };
    const canvas = find(view(), entry => entry.type === "canvas").props;
    assert.ok(canvas["aria-label"].includes(size ? `当前显示第 1 到 ${size} 根` : "暂无可显示 K 线"));
    canvas.onKeyDown({ key: "End", preventDefault() {} });
    assert.deepEqual(inspected, size ? [size - 1] : []);
    hooks.paint(view());
    assert.doesNotMatch(renderToStaticMarkup(view()), /青色虚线/);
  }
});

test("minute inspection survives touch release and never assigns an old index to a different minute", async () => {
  const hooks = chartHooks();
  const interactivePanel = (await component("RealtimeTradingPanel", { ...panelDependencies, react: hooks })).default;
  const candles = ["09:31", "09:33"].map(time => ({ time, open: 10, high: 10, low: 10, close: 10, volume: 100, amount: 1000 }));
  const panelTree = interactivePanel({ snapshot, market: "CN", load: { phase: "success" },
    minuteSignals: { date: snapshot.date, count: 2, candles, analysis: { guidePoints: [] } } });
  const minute = find(panelTree, entry => entry.props.candles === candles);
  hooks.reset();
  const view = (next = candles) => { hooks.restart(); return minute.type({ ...minute.props, candles: next }); };
  const canvas = () => find(view(), entry => entry.type === "canvas").props;
  const tooltip = next => find(view(next), entry => entry.props.className === "realtime-hover-card");
  const touch = { pointerId: 42, pointerType: "touch", clientX: 74, clientY: 100,
    currentTarget: { getBoundingClientRect: () => ({ width: 960, height: 360, left: 0, top: 0 }) } };
  canvas().onPointerDown(touch);
  canvas().onPointerUp(touch);
  canvas().onPointerLeave(touch);
  assert.match(renderToStaticMarkup(tooltip()), /09:31/);
  canvas().onPointerMove({ ...touch, pointerType: "mouse", clientX: 77 });
  assert.equal(tooltip(), undefined, "09:32 is missing, so inspection must not snap to another time");
  canvas().onKeyDown({ key: "End", preventDefault() {} });
  assert.match(renderToStaticMarkup(tooltip()), /09:33/);
  const filled = [candles[0], { ...candles[0], time: "09:32" }, candles[1]];
  assert.match(renderToStaticMarkup(tooltip(filled)), /09:33/);
  assert.equal(tooltip(filled.slice(0, 2)), undefined);
  const updated = view([candles[0], { ...candles[1], close: 10.08, high: 10.08 }]);
  const labels = hooks.paint(updated).filter(call => call.key === "fillText").map(call => call.args[0]);
  assert.deepEqual(labels.slice(-2), ["10.080", "+0.80%"], "the keyboard crosshair must update with the forming bar");
  canvas().onKeyDown({ key: "Escape" });
  assert.equal(tooltip(), undefined);
});

test("the lower panel fits moving volume and positions RSI/KDJ labels at their actual thresholds", async () => {
  const hooks = chartHooks();
  const chart = (await component("MarketChart", { react: hooks, "./KlineViewportControls": empty })).default;
  const candles = Array.from({ length: 35 }, (_, index) => ({
    date: String(index), key: String(index), label: String(index), open: 10, close: 10.05, high: 11, low: 9,
    change: 0.05, changePct: 0.5, vwap: 10, volume: index === 14 ? 10_000 : 100,
  }));
  const indicators = calculateIndicators(candles);
  for (const lowerIndicator of ["VOL", "RSI", "KDJ"]) {
    hooks.reset();
    const calls = hooks.paint(chart({
      appearance: "light", candles, indicators, lowerIndicator, overlays: { nineTurn: true, guides: true },
      range: { from: 15, to: 34 }, events: [], annotations: [], onHover() {},
    }));
    const labels = calls.filter(call => call.key === "fillText");
    const title = labels.find(call => call.args[0].startsWith(lowerIndicator));
    assert.equal(title.align, "left");
    const paths = calls.filter(call => call.key === "moveTo" || call.key === "lineTo");
    assert.ok(paths.every(call => call.args[1] >= 0 && call.args[1] <= 560), "the volume averages escaped the chart");
    if (lowerIndicator === "VOL") {
      assert.ok(labels.some(call => call.args[0] === "2,080"));
      continue;
    }
    for (const level of lowerIndicator === "RSI" ? ["30", "70"] : ["20", "80"]) {
      const label = labels.find(call => call.args[0] === level && call.args[2] > title.args[2] && call.align === "left");
      assert.ok(paths.some(call => call.key === "moveTo" && Math.abs(call.args[1] - (label.args[2] - 3)) < 0.01),
        lowerIndicator + " threshold " + level + " must align with its label");
    }
  }
});

test("a disputed quote keeps both raw tapes in the minute panel and identifies the paused signal", () => {
  const html = show({ crossCheck: { status: "conflict", detail: "新浪与腾讯现价冲突",
    primary: { ...snapshot, provider: "新浪" }, secondary: { ...snapshot, provider: "腾讯", price: 10.01, high: 10.01 },
  } }, { signalPauseReason: "多源报价冲突" });
  assert.match(html, /data-state="conflict"/);
  assert.match(html, /新浪与腾讯现价冲突/);
  assert.match(html, /新浪 · 600000.*现价 10　.*腾讯 · 600000.*现价 10.01/);
  assert.match(html, /多源报价冲突/);
});

test("minute keyboard inspection keeps four-digit prices intact and the live quote outside the axes", async () => {
  const hooks = chartHooks();
  const interactive = (await component("RealtimeTradingPanel", { ...panelDependencies, react: hooks })).default;
  const candles = ["09:31", "09:32", "15:00"].map(time => ({
    time, open: 1498.001, high: 1500.999, low: 1497.008, close: 1500, volume: 100, amount: 150000,
  }));
  const panelTree = interactive({
    snapshot: { ...snapshot, previousClose: 1500, price: 1500 }, market: "CN", load: { phase: "success" },
    minuteSignals: { date: snapshot.date, count: 3, candles, analysis: { guidePoints: [] } },
  });
  const minute = find(panelTree, entry => entry.props.candles === candles);
  hooks.reset();
  const view = () => { hooks.restart(); return minute.type(minute.props); };
  const wrap = find(view(), entry => entry.props.className?.startsWith("realtime-canvas-wrap"));
  assert.ok(find(view(), entry => entry.props.className === "realtime-chart-quote"));
  assert.equal(find(wrap, entry => entry.props.className === "realtime-chart-quote"), undefined);
  for (const [key, time] of [["Home", "09:31"], ["ArrowRight", "09:32"], ["End", "15:00"]]) {
    find(view(), entry => entry.type === "canvas").props.onKeyDown({ key, preventDefault() {} });
    const tooltip = find(view(), entry => entry.props.className === "realtime-hover-card");
    assert.equal(tooltip.props["data-wide-prices"], true);
    assert.ok((tooltip.props.style.left ?? tooltip.props.style.right) > 76);
    const html = renderToStaticMarkup(tooltip);
    assert.ok(html.includes(time));
    assert.match(html, /1498\.001.*1500\.999.*1497\.008.*1500\.000/);
    const labels = hooks.paint(view()).filter(call => call.key === "fillText" && call.args[0] === "1500.000");
    assert.equal(labels.length, 1, "a tick, quote and crosshair at the same price share a single label");
  }
});

test("dense B/S and nine-turn markers stay on their own bar while individual counts remain inspectable", async () => {
  const hooks = chartHooks();
  const chart = (await component("MarketChart", { react: hooks, "./KlineViewportControls": empty })).default;
  const candles = Array.from({ length: 230 }, (_, index) => ({
    date: "day-" + index, key: "day-" + index, label: "day-" + index, open: 10, high: 11, low: 9,
    close: 10, change: 0, changePct: 0, vwap: 10, volume: 100, amount: 1000,
  }));
  const indicators = calculateIndicators(candles);
  indicators.guidePoints.fill(null);
  indicators.nineTurn.fill(null);
  for (let index = 221; index <= 229; index++) {
    indicators.nineTurn[index] = { count: index - 220, direction: "buy", completed: index === 229 };
  }
  indicators.guidePoints[229] = { type: "buy", score: 4, confidence: "confirmed", reasons: [] };
  indicators.guidePoints[228] = { type: "buy", score: 2, confidence: "watch", reasons: [] };
  const view = from => {
    hooks.restart();
    return chart({ appearance: "light", candles, indicators, lowerIndicator: "VOL", overlays: { nineTurn: true, guides: true },
      range: { from, to: 229 }, annotations: [], events: [], onHover() {} });
  };
  for (const from of [0, 210]) {
    const calls = hooks.paint(view(from)).filter(call => call.key === "fillText" && call.align === "center");
    const marker = label => calls.find(call => call.args[0] === label)?.args;
    const buy = marker("B");
    const turn = marker("9");
    assert.ok(buy && turn);
    assert.equal(buy[1], turn[1]);
    assert.ok(Math.abs(buy[1] - (12 + (960 - 12 - 82) * (229.5 - from) / (230 - from))) < 0.01);
    assert.ok(Math.abs(buy[2] - turn[2]) >= 13, "the letter must clear the completed nine's disc");
    assert.equal(!!marker("8"), from === 210);
    const inspect = key => find(view(from), entry => entry.type === "canvas").props.onKeyDown({ key, preventDefault() {} });
    inspect("End");
    assert.match(renderToStaticMarkup(view(from)), /信号 B4.*九转 · 下跌 9 · 完成/);
    inspect("ArrowLeft");
    assert.match(renderToStaticMarkup(view(from)), /信号 b2.*九转 · 下跌 8/);
  }
});

test("MACD shares the visible candle centres and reports full-history values on each cursor move", async () => {
  const hooks = chartHooks();
  const chart = (await component("MarketChart", { react: hooks, "./KlineViewportControls": empty })).default;
  const candles = Array.from({ length: 130 }, (_, index) => ({
    date: "bar-" + index, key: "bar-" + index, label: "bar-" + index, open: 10, high: 11, low: 9,
    close: 10 + Math.sin(index / 4), change: 0, changePct: 0, vwap: 10, volume: 100, amount: 1000,
  }));
  const indicators = calculateIndicators(candles);
  // Exact zero must leave the zero line visible even between two signed bars.
  indicators.macdHist[125] = 0;
  const view = (from, lowerIndicator = "MACD") => {
    hooks.restart();
    return chart({ appearance: "light", candles, indicators, lowerIndicator, overlays: {},
      range: { from, to: 129 }, annotations: [], events: [], onHover() {} });
  };
  const readings = tree => find(tree, node => node.props.id === "chart-macd-readings");
  const checkLegend = (tree, index) => {
    const legend = readings(tree);
    assert.equal(legend.props["data-candle"], candles[index].key);
    assert.match(renderToStaticMarkup(legend), /MACD .*\(12,26,9\)/);
    for (const [metric, series] of [["DIF", indicators.macdDif], ["DEA", indicators.macdDea], ["HIST", indicators.macdHist]]) {
      const item = find(legend, entry => entry.props["data-metric"] === metric);
      const value = Number(find(item, entry => entry.type === "b").props.children);
      assert.ok(Math.abs(value - series[index]) < 0.00051, metric + " must follow the same candle");
    }
  };
  let previousWidth = 0;
  for (const from of [10, 110]) {
    checkLegend(view(from), 129);
    const calls = hooks.paint(view(from));
    const tick = calls.find(call => call.key === "fillText" && call.args[0] === "0" && call.align === "left");
    const zero = tick.args[2] - 4;
    assert.ok(calls.some(call => call.key === "moveTo" && call.args[1] === zero));
    const bars = calls.filter(call => call.key === "fillRect" && call.args[1] === zero);
    assert.equal(bars.length, 130 - from - 1);
    assert.ok(bars.some(call => call.args[3] > 0) && bars.some(call => call.args[3] < 0));
    assert.ok(bars[0].args[2] > previousWidth);
    previousWidth = bars[0].args[2];
    const pitch = (960 - 12 - 82) / (130 - from);
    const centre = index => 12 + pitch * (index - from + 0.5);
    for (const { args: [left, , width, height] } of bars) {
      const index = from + Math.floor((left + width / 2 - 12) / pitch);
      assert.ok(Math.abs(left + width / 2 - centre(index)) < 0.01);
      assert.equal(Math.sign(height), -Math.sign(indicators.macdHist[index]));
    }
    for (const [key, index] of [["Home", from], ["ArrowRight", from + 1], ["End", 129]]) {
      find(view(from), item => item.type === "canvas").props.onKeyDown({ key, preventDefault() {} });
      checkLegend(view(from), index);
      const dots = hooks.paint(view(from)).filter(call => call.key === "arc" && call.args[2] === 3);
      assert.equal(dots.length, 2);
      assert.ok(dots.every(dot => Math.abs(dot.args[0] - centre(index)) < 0.01));
    }
  }
  for (const indicator of ["VOL", "KDJ", "RSI"]) assert.equal(readings(view(110, indicator)), undefined);
});

test("flat MACD has a labelled zero axis and no fictitious positive histogram bars", async () => {
  const hooks = chartHooks();
  const chart = (await component("MarketChart", { react: hooks, "./KlineViewportControls": empty })).default;
  const candles = Array.from({ length: 6 }, (_, index) => ({
    date: "bar-" + index, key: "bar-" + index, label: "bar-" + index, open: 10, high: 10, low: 10,
    close: 10, change: 0, changePct: 0, vwap: 10, volume: 100, amount: 1000,
  }));
  const tree = chart({ appearance: "dark", candles, indicators: calculateIndicators(candles), lowerIndicator: "MACD",
    overlays: {}, range: { from: 0, to: candles.length - 1 }, annotations: [], events: [], onHover() {} });
  const calls = hooks.paint(tree);
  const tick = calls.find(call => call.key === "fillText" && call.args[0] === "0" && call.align === "left");
  assert.ok(tick);
  assert.ok(!calls.some(call => call.key === "fillRect" && Math.abs(call.args[1] - (tick.args[2] - 4)) < 2));
  assert.match(renderToStaticMarkup(tree), /data-metric="HIST".*<b class="">0<\/b>/);
});

async function mountMinuteChart(market, candles, minutesStale = false) {
  const hooks = chartHooks();
  const interactive = (await component("RealtimeTradingPanel", { ...panelDependencies, react: hooks })).default;
  const tree = interactive({
    snapshot: market === "CN" ? snapshot : { ...snapshot, code: "TEST" }, market, minutesStale, load: { phase: "success" },
    minuteSignals: { date: snapshot.date, count: candles.length, candles, lastTime: candles.at(-1).time, analysis: { guidePoints: [] } },
  });
  const minute = find(tree, entry => entry.props.candles === candles);
  hooks.reset();
  const view = () => { hooks.restart(); return minute.type(minute.props); };
  const canvas = () => find(view(), entry => entry.type === "canvas").props;
  const legend = () => renderToStaticMarkup(find(view(), entry => entry.props.className === "minute-macd-legend"));
  return {
    legend,
    paint: () => hooks.paint(view()),
    press: key => canvas().onKeyDown({ key, preventDefault() {} }),
    point: clientX => canvas().onPointerMove({ clientX, clientY: 515, pointerId: 1, pointerType: "mouse",
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 580 }) } }),
    check(time, indicators, index) {
      const html = legend();
      assert.ok(html.includes(time));
      const values = [...html.matchAll(/<b>([^<]+)<\/b>/g)].map(match => Number(match[1]));
      assert.equal(values.length, 3);
      [indicators.macdDif, indicators.macdDea, indicators.macdHist].forEach((series, metric) =>
        assert.ok(Math.abs(values[metric] - series[index]) <= 0.000051, "minute readout must use the full session up to " + time));
    },
  };
}

test("minute MACD keeps CN missing slots blank, excludes post-market and aligns with volume and cursor", async () => {
  const candles = ["09:31", "09:32", "09:34", "15:00", "15:01"].map((time, i) => ({
    time, open: 10, high: 11, low: 9, close: [10, 10.5, 9.5, 10.25, 11][i], volume: 100, amount: 1000,
  }));
  const chart = await mountMinuteChart("CN", candles, true);
  const indicators = calculateIndicators(candles.slice(0, 4));
  assert.match(chart.legend(), /MACD \(12,26,9\).*当日初始化 · 仅供查看/);
  chart.check("15:00", indicators, 3);
  const calls = chart.paint();
  const centre = slot => 72 + (960 - 72 - 82) * (slot + 0.5) / 240;
  const zero = calls.find(call => call.key === "fillText" && call.args[0] === "0").args[2] - 4;
  const bars = calls.filter(call => call.key === "fillRect" && call.args[1] > zero - 60);
  assert.equal(bars.length, 3, "the initial zero and the post-market minute have no histogram bars");
  [1, 3, 239].forEach((slot, i) => {
    const { args: [x, y, width, height] } = bars[i];
    assert.ok(Math.abs(x + width / 2 - centre(slot)) < 0.01);
    assert.equal(Math.sign(zero - y - height / 2), Math.sign(indicators.macdHist[i + 1]));
    assert.ok(calls.some(call => call.key === "fillRect" && call.args[0] === x && call.args[2] === width &&
      call.args[1] < zero - 60 && call.args[3] > 50), "volume must share the MACD slot");
  });
  assert.ok(!calls.some(call => call.key === "lineTo" && call.args[1] > zero - 60 &&
    Math.abs(call.args[0] - centre(3)) < 0.01), "DIF and DEA must break across a gap");
  chart.point(centre(2));
  assert.match(chart.legend(), /09:33.*—.*—.*—/);
  chart.point(centre(1));
  chart.check("09:32", indicators, 1);
  for (const [key, index] of [["Home", 0], ["ArrowRight", 1], ["ArrowRight", 2], ["End", 3]]) {
    chart.press(key);
    chart.check(candles[index].time, indicators, index);
  }
  assert.doesNotMatch(show(), /minute-macd-legend/);
});

test("US minute MACD is seeded before zooming and leaves actual time gaps uncompressed", async () => {
  const candles = Array.from({ length: 130 }, (_, index) => {
    const minute = 571 + index + (index >= 120 ? 3 : 0);
    const time = [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, "0")).join(":");
    return { time, open: 10, high: 11, low: 9, close: 10 + Math.sin(index / 8), volume: 100, amount: 1000 };
  });
  const chart = await mountMinuteChart("US", candles);
  const indicators = calculateIndicators(candles);
  chart.press("Home");
  chart.check(candles[10].time, indicators, 10);
  const centre = slot => 72 + (960 - 72 - 82) * (slot + 0.5) / 123;
  chart.point(centre(111));
  assert.match(chart.legend(), /11:32.*—.*—.*—/);
  chart.point(centre(113));
  chart.check(candles[120].time, indicators, 120);
  for (const key of ["+", "-", "0"]) {
    chart.press(key);
    chart.press("End");
    chart.check(candles[129].time, indicators, 129);
  }
});

test("clicking an event in a dense daily cluster locates the correct date and original headline", async () => {
  const hooks = chartHooks();
  const chart = (await component("MarketChart", { react: hooks, "./KlineViewportControls": empty })).default;
  const candles = Array.from({ length: 120 }, (_, i) => ({
    key: String(i), date: String(i), time: "", open: 12, high: 13, low: 11, close: 12, change: 0, changePct: 0,
    amount: 1200, volume: 100, vwap: 12,
  }));
  const events = [
    { date: "11", kind: "dividend", label: "分红一" },
    { date: "12", kind: "news", label: "新闻一" },
    { date: "12", kind: "news", label: "新闻二" },
  ];
  let selected;
  const props = { appearance: "light", candles, indicators: calculateIndicators(candles), lowerIndicator: "RSI",
    range: { from: 1, to: 119 }, events, overlays: {}, annotations: [], onHover: value => { selected = value; } };
  const view = () => { hooks.restart(); return chart(props); };
  const marker = find(view(), item => item.props.className === "chart-event-marker");
  assert.match(marker.props["aria-label"], /3 条事件.*分红、新闻/);
  marker.props.onClick();
  const dialog = find(view(), item => item.type === "dialog");
  assert.match(renderToStaticMarkup(dialog), /分红一.*新闻一.*新闻二/);
  find(dialog, item => item.type === "button" && item.props.children[1]?.props?.children === "新闻二").props.onClick();
  assert.equal(selected, 12);
  assert.match(renderToStaticMarkup(find(view(), item => item.props.role === "tooltip")), /新闻二/);
  const legend = find(view(), item => item.props.id === "chart-oscillator-readings");
  assert.equal(legend.props["data-candle"], "12");
});

test("price focus and expanded chart keep temporary range and indicator choices separate from the research view", async () => {
  const hooks = chartHooks();
  const { ExpandedMarketChart } = await component("MarketChart", { react: hooks, "./KlineViewportControls": empty });
  const props = { appearance: "light", security: "美股 AAPL", period: "日K", priceBasis: "复权",
    quote: "标记时点 · 延时报价", lowerIndicator: "RSI", range: { from: 10, to: 29 },
    overlays: { ma5: true, guides: true }, events: [{}], holdingRiskPlan: { lines: [] }, annotations: [{}],
    benchmarkCandles: [{}], candles: [], onExit() {} };
  for (const mode of ["focus", "full"]) {
    hooks.reset();
    const view = () => { hooks.restart(); return ExpandedMarketChart({ ...props, mode }); };
    const current = () => find(view(), item => item.props.range)?.props;
    assert.match(renderToStaticMarkup(find(view(), item => item.type === "header")), /AAPL.*日K.*退出/);
    assert.match(renderToStaticMarkup(find(view(), item => item.type === "p")), /标记时点 · 延时报价/);
    if (mode === "focus") {
      assert.equal(current().priceOnly, true);
      assert.ok(!Object.values(current().overlays).some(Boolean));
      assert.equal(current().events.length + current().annotations.length + current().benchmarkCandles.length, 0);
      assert.equal(current().holdingRiskPlan, null);
    } else {
      assert.equal(current().overlays.ma5, true);
      find(view(), item => item.type === "button" && item.props.children === "指标").props.onClick();
      find(view(), item => item.type === "button" && item.props.children === "KDJ").props.onClick();
      assert.equal(current().lowerIndicator, "KDJ");
    }
    current().onRangeChange({ from: 70, to: 90 });
    assert.equal(current().range.from, 70);
    assert.equal(props.range.from, 10);
    assert.equal(props.lowerIndicator, "RSI");
  }
});

test("the three original sell markers remain selectable, and a paused minute chart offers no old signals", async () => {
  const hooks = chartHooks();
  const interactive = (await component("RealtimeTradingPanel", { ...panelDependencies, react: hooks })).default;
  const candles = ["14:42", "14:43", "14:44"].map(time => ({
    time, open: 10, high: 10.1, low: 9.9, close: 10, volume: 50, amount: 500,
  }));
  const panelTree = interactive({ snapshot, market: "CN", load: { phase: "success" },
    minuteSignals: { date: snapshot.date, count: 3, candles, analysis: { guidePoints: [] } } });
  const minute = find(panelTree, entry => entry.props.candles === candles);
  const guidePoints = candles.map((_, i) => ({
    type: "sell", score: 3, confidence: i === 0 ? "watch" : "risk", provisional: i === 2, reasons: ["分钟样本"],
  }));
  hooks.reset();
  const view = (paused = false) => { hooks.restart(); return minute.type({ ...minute.props, guidePoints, paused }); };
  const marker = find(view(), item => item.props.className === "minute-signal-marker");
  assert.equal(marker.props.children, "S×3");
  assert.equal(marker.props["data-status"], "混合");
  marker.props.onClick();
  const dialog = find(view(), item => item.type === "dialog");
  assert.match(renderToStaticMarkup(dialog), /14:42.*观察.*14:43.*已确认.*14:44.*形成中/);
  for (const candle of candles) {
    const row = find(dialog, item => item.type === "button" && item.props.children[0]?.props?.children[0] === candle.time);
    row.props.onClick();
    const tooltip = find(view(), item => item.props.className === "realtime-hover-card");
    assert.ok(renderToStaticMarkup(tooltip).includes(candle.time));
  }
  assert.equal(find(view(true), item => item.props.className === "minute-signal-marker"), undefined);
});
