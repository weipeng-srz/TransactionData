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
