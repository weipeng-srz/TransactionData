import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as react from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as format from "../app/features/global-markets/format.ts";
import { calculateMacd } from "../app/lib/market.ts";
import { plotIndexFromPointer } from "../app/lib/chartInteraction.ts";

const pageSource = readFileSync(new URL("../app/global-markets/page.tsx", import.meta.url), "utf8");
const mapSource = readFileSync(new URL("../app/features/global-markets/MarketMap.tsx", import.meta.url), "utf8");
const overviewSource = readFileSync(new URL("../app/features/global-markets/MarketOverview.tsx", import.meta.url), "utf8");
const globalStyles = readFileSync(new URL("../app/global-markets/global-markets.css", import.meta.url), "utf8");

test("pressing a map link keeps its projected coordinates until navigation", () => {
  assert.match(globalStyles, /\.global-marker-label \{[^}]*transform: translate\(var\(--marker-label-x\), var\(--marker-label-y\)\)/);
  assert.doesNotMatch(globalStyles, /\.global-page-shell a:active\s*\{[^}]*transform: scale/);
});

test("market breadth distinguishes loading, missing quotes and observed zero changes", () => {
  const code = ts.transpileModule(overviewSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    require(name) {
      if (name === "react/jsx-runtime") return jsxRuntime;
      if (name === "./format") return format;
      if (name.endsWith(".css")) return { default: {} };
      throw new Error(name);
    },
  });
  const unavailable = { available: 0, rising: 0, falling: 0, flat: 0, missing: 25, risingPct: null };
  const render = (props) => renderToStaticMarkup(jsxRuntime.jsx(exports.default, {
    loading: false, hasMarketData: false, venues: [], open: unavailable, snapshot: unavailable, ...props,
  }));
  assert.match(render({ loading: true }), /正在获取行情/);
  assert.match(render({}), /暂无报价/);
  assert.doesNotMatch(render({}), /<em class="is-up">0|正在获取行情/);
  const live = render({ hasMarketData: true, snapshot: { ...unavailable, flat: 1, available: 1, missing: 24, risingPct: 0 } });
  assert.match(live, /暂无开市交易所/);
  assert.match(live, /上涨 0%（0\/1） · 缺失 24/);
  assert.doesNotMatch(live, /涨幅居前|跌幅居前/);
  assert.match(live, /flex-grow:0.*flex-grow:1.*flex-grow:0/);
  const moves = render({
    hasMarketData: true,
    rankedMoves: [
      { id: "dow", name: "道琼斯", changePct: -2 },
      { id: "shanghai", name: "上证指数", changePct: 1 },
      { id: "ftse", name: "富时", changePct: 0 },
    ],
  });
  assert.match(moves, /涨幅居前.*href="#quote-shanghai".*width:50%.*\+1.00%/);
  assert.match(moves, /跌幅居前.*href="#quote-dow".*width:100%.*-2.00%/);
  assert.doesNotMatch(moves, /href="#quote-ftse"/);
});

test("keeps A-share quotes in regions and the complete map in its own view", () => {
  const aSharePosition = pageSource.indexOf('className="global-a-share-board"');
  const shanghaiChartPosition = pageSource.indexOf("<ShanghaiIndexPanel");
  const mapPosition = pageSource.indexOf('<MarketMap');

  assert.ok(aSharePosition >= 0);
  assert.ok(shanghaiChartPosition > aSharePosition);
  assert.ok(mapPosition > shanghaiChartPosition);
  assert.ok(mapPosition > aSharePosition);
  assert.match(mapSource, /<img className="global-map-land" src="\/world-map-robinson\.svg"/);
  assert.match(mapSource, /<MarketMapMarker/);
  assert.doesNotMatch(mapSource, /global-map-region-label/);
  assert.doesNotMatch(mapSource, /<button[^>]+global-map-marker/);
  assert.doesNotMatch(mapSource, /global-marker-dot/);
  assert.match(mapSource, /className="global-map-mobile-list"/);
  assert.match(mapSource, /mappedMarkets\.map/);
  assert.match(mapSource, /global-marker-mobile-value/);
  assert.match(globalStyles, /@media \(max-width: 520px\)[\s\S]*?\.global-marker-label > \.global-marker-desktop-value \{ display: none; \}[\s\S]*?\.global-marker-label > \.global-marker-mobile-value \{ display: flex;[\s\S]*?\.global-map-mobile-list \{[\s\S]*?display: grid;/);
  assert.match(globalStyles, /\.global-map-mobile-list article \{[\s\S]*?min-height: 44px;/);
});

// Touch browsers dispatch pointerleave immediately after a tap. Only a second
// tap on that same session should close it. Mouse exit still closes a hover.
function checkChartPointer(chartName) {
  const chart = pageSource.split("function " + chartName + "(")[1].split("\nfunction ")[0];
  let hover = null;
  const dragRef = { current: null };
  const context = vm.createContext({
    dragRef, plotIndexFromPointer, setIsDragging() {}, width: 720, padding: { left: 8 }, plotWidth: 660,
    visible: Array(60), setHoverIndex: next => { hover = typeof next === "function" ? next(hover) : next; },
  });
  const up = vm.runInContext("(" + chart.match(/onPointerUp=\{([\s\S]*?)\}\s+onPointerCancel=/)[1] + ")", context);
  const leave = vm.runInContext("(" + chart.match(/onPointerLeave=\{([\s\S]*?)\}\s+onBlur=/)[1] + ")", context);
  function tap() {
    dragRef.current = { intent: "pending" };
    up({ pointerType: "touch", clientX: 338, currentTarget: {
      hasPointerCapture: () => false, getBoundingClientRect: () => ({ width: 720, left: 0 }),
    } });
    leave({ pointerType: "touch" });
  }
  tap();
  assert.equal(hover, 30);
  tap();
  assert.equal(hover, null);
  tap();
  dragRef.current = { intent: "horizontal" };
  leave({ pointerType: "mouse" });
  assert.equal(hover, 30);
  dragRef.current = null;
  leave({ pointerType: "mouse" });
  assert.equal(hover, null);
}

test("shows Shanghai Composite candles, whole-market turnover states and volume analysis", () => {
  assert.match(pageSource, /上证指数日 K 与沪深两市成交额/);
  assert.match(pageSource, /实心放量 \/ 斜纹缩量 \/ 虚线20日均额/);
  assert.match(pageSource, /上证与深证综指成交额按日求和/);
  assert.match(pageSource, /analyzeShanghaiIndexHistory/);
  checkChartPointer("ShanghaiIndexPanel");
  assert.match(pageSource, /activeX < width \/ 2 \? "is-edge-end" : "is-edge-start"/);
  assert.match(pageSource, /<KlineViewportControls/);
  assert.match(pageSource, /zoomKlineRange/);
  assert.match(pageSource, /panKlineRange/);
  assert.match(pageSource, /onDoubleClick=/);
  assert.match(globalStyles, /\.shanghai-amount-bar\.is-contract/);
  assert.match(globalStyles, /shanghai-volume-contraction/);
  assert.match(globalStyles, /\.global-shanghai-tooltip\.is-edge-start/);
});

test("VIX and US indexes retain a tapped date and clear mouse hover on exit", () => {
  checkChartPointer("FearKlineChart");
  assert.match(pageSource, /hoverIndex == null \|\| !visible\.length \? null/);
  assert.doesNotMatch(pageSource, /fear-crosshair-point/);
  assert.doesNotMatch(globalStyles, /\.fear-crosshair-point/);
});

test("chart keys leave browser zoom and history shortcuts untouched", () => {
  const handlers = [...pageSource.matchAll(/onKeyDown=\{([\s\S]*?)\}\s*>\s*<svg/g)];
  assert.equal(handlers.length, 2);
  for (const [, handler] of handlers) {
    let handled = 0;
    const keydown = vm.runInNewContext("(" + handler + ")", { setHoverIndex() {} });
    const preventDefault = () => handled++;
    keydown({ key: "0", metaKey: true, preventDefault });
    keydown({ key: "-", ctrlKey: true, preventDefault });
    keydown({ key: "ArrowLeft", altKey: true, preventDefault });
    assert.equal(handled, 0);
    keydown({ key: "Enter", preventDefault });
    assert.equal(handled, 1);
  }
});

test("keeps compact map values visible on mobile", () => {
  assert.match(globalStyles, /@media \(max-width: 820px\)[\s\S]*?\.global-marker-label \{[\s\S]*?display: block;/);
  assert.match(globalStyles, /@media \(max-width: 820px\)[\s\S]*?\.global-marker-label strong \{ display: inline;/);
  assert.match(globalStyles, /@media \(max-width: 820px\)[\s\S]*?\.global-marker-label b \{ display: inline;/);
  assert.doesNotMatch(globalStyles, /@media \(max-width: 700px\)[\s\S]*?\.global-marker-label \{ display: none;/);
});

test("landscape phones keep the Shanghai toolbar in its own row and quote labels clear of their dots", () => {
  assert.match(globalStyles, /@media \(max-width: 820px\)\s*\{\s*\.global-shanghai-header \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto;[^}]*\}\s*\.global-shanghai-header \.global-kline-actions \{[^}]*grid-column: 1 \/ -1;[^}]*flex-wrap: wrap;/);
  assert.match(globalStyles, /\(max-width: 820px\) and \(max-height: 560px\)\s*\{\s*\.global-marker-label > \.global-marker-desktop-value \{ display: none; \}\s*\.global-marker-label > \.global-marker-mobile-value \{ display: flex;/);
  assert.match(globalStyles, /\.global-map-viewport \{ max-width: min\(100%, clamp\(280px, calc\(\(48dvh - 48px\) \* 1\.971\), 576px\)\)/);
  const offsets = [...globalStyles.matchAll(/\.global-map-stage \.global-map-marker\[data-map-id="(\w+)"\] \.global-marker-label \{ transform: translate\([^,]+, (.+?)\); \}/g)];
  assert.deepEqual(offsets.map((match) => match[1]).sort(), ["asx", "bovespa", "dow", "ftse", "shanghai"]);
  for (const [, id, offset] of offsets) assert.equal(offset, id === "ftse" ? "calc(-100% - 8px)" : "8px");
});

test("keeps a touch-sized manual refresh action reachable on mobile", () => {
  assert.match(pageSource, /const loading = feedState === "loading" \|\| feedState === "refreshing"/);
  const button = pageSource.split('className="global-mobile-refresh"')[1]?.split("</button>")[0] ?? "";
  assert.match(button, /disabled=\{loading\}/);
  const handler = button.match(/onClick=\{(\(\) => \{[\s\S]*?\})\}/)?.[1];
  assert.ok(handler);
  for (const [globalView, usTrend, expectedHistory] of [["overview", true, 0], ["trend", false, 0], ["trend", true, 1]]) {
    let quotes = 0, history = 0;
    vm.runInNewContext("(" + handler + ")()", {
      globalView, usTrend, refresh: () => quotes++, setHistoryRefresh: update => { history = update(history); },
    });
    assert.deepEqual([quotes, history], [1, expectedHistory]);
  }
  assert.match(globalStyles, /\.global-mobile-refresh \{ display: none; \}/);
  assert.match(globalStyles, /@media \(max-width: 820px\)[\s\S]*?\.global-mobile-refresh \{[\s\S]*?min-height: 44px;[\s\S]*?width: max-content;[\s\S]*?display: flex;/);
});

test("separates current-open breadth from the asynchronous cross-market snapshot", () => {
  assert.match(overviewSource, /当前开市广度/);
  assert.match(overviewSource, /跨市场最近快照/);
  assert.match(pageSource, /openMarketMoves/);
  assert.match(pageSource, /summarizeIndexBreadth/);
  assert.match(overviewSource, /values\.risingPct/);
  assert.match(globalStyles, /\.global-summary strong em \{[\s\S]*?flex: 0 0 auto;[\s\S]*?overflow: visible;/);
  assert.match(globalStyles, /\.global-summary strong b \{[\s\S]*?min-width: \.72em;[\s\S]*?flex: 0 0 auto;[\s\S]*?overflow: visible;[\s\S]*?letter-spacing: 0;/);
});

test("labels the A-share gauge as a transparent pressure proxy", () => {
  assert.match(pageSource, /市场压力温度/);
  assert.match(pageSource, /计算公式/);
  assert.match(pageSource, /历史分位/);
  assert.doesNotMatch(pageSource, /A股恐慌指数/);
});

test("keeps the spot index primary and reduces extended-hours proxies to direction", () => {
  assert.match(pageSource, /现货指数为主口径/);
  assert.match(pageSource, /方向代理 · \{quote\?\.phaseInstrument\}/);
  assert.match(pageSource, /const spotValue = quote\?\.cashPrice/);
  assert.match(pageSource, /const spotChangePct = quote\?\.cashChangePct/);
  assert.doesNotMatch(pageSource, /<small>当前阶段值<\/small>/);
  assert.match(globalStyles, /\.global-us-close-row\.is-proxy/);
});

test("uses URL-backed views on every screen and retains legacy anchor access", () => {
  assert.match(pageSource, /document\.title = "全球市场 · TrendSight"/);
  assert.match(pageSource, /useWorkspaceView\(globalViews, "overview", "view", globalAnchors\)/);
  assert.match(pageSource, /label="全球市场视图"/);
  for (const view of ["overview", "regions", "trend", "map"]) {
    assert.match(pageSource, new RegExp(`view="${view}" active=\\{globalView\\}`));
  }
  assert.match(pageSource, /"a-share-indexes": "regions"/);
  assert.match(pageSource, /"shanghai-index": "trend"/);
  assert.match(pageSource, /"global-map": "map"/);
  assert.doesNotMatch(pageSource, /mobileChapter|platform-mobile-(chapter|visibility)|global-navigation-sidebar/);
});

function renderIndexMacd() {
  const source = readFileSync(new URL("../app/features/global-markets/IndexMacd.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const modules = { react, "react/jsx-runtime": jsxRuntime, "../../lib/market": { calculateMacd } };
  vm.runInNewContext(code, { exports, require: name => modules[name] });
  return (candles, from = 0, to = candles.length - 1, activeIndex = null) =>
    renderToStaticMarkup(jsxRuntime.jsx(exports.default, {
      candles, range: { from, to }, activeIndex, width: 720, left: 8, right: 52,
    }));
}

test("index MACD reads the full daily series, keeps the same date after zoom, and aligns with price centers", () => {
  const render = renderIndexMacd();
  const candles = Array.from({ length: 90 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
    close: 500 + i + Math.sin(i / 3) * 80,
  }));
  const { macdDif, macdDea, macdHist } = calculateMacd(candles.map(c => c.close));
  const full = render(candles, 30, 89, 42);
  const zoom = render(candles, 66, 85, 6);
  for (const output of [full, zoom]) {
    assert.ok(output.includes(candles[72].date));
    assert.ok(output.includes("DIF " + macdDif[72].toFixed(2)));
    assert.ok(output.includes("DEA " + macdDea[72].toFixed(2)));
    assert.ok(output.includes("柱 " + macdHist[72].toFixed(2)));
    assert.match(output, /path class="macd-dif"/);
    assert.match(output, /path class="macd-dea"/);
    assert.match(output, /rect class="is-up"/);
    assert.match(output, /rect class="is-down"/);
    assert.match(output, /line class="macd-zero"/);
    assert.doesNotMatch(output, /初始化中/);
  }
  assert.ok(full.includes(`class="fear-crosshair" x1="${8 + 42.5 * 660 / 60}"`));
  assert.ok(zoom.includes(`class="fear-crosshair" x1="${8 + 6.5 * 660 / 20}"`));
  const idle = render(candles, 66, 85);
  assert.ok(idle.includes(candles[85].date));
  assert.doesNotMatch(idle, /fear-crosshair/);
});

test("index MACD marks the first 25 readings, keeps a flat axis finite and rejects missing or disordered closes", () => {
  const render = renderIndexMacd();
  const candles = Array.from({ length: 26 }, (_, i) => ({ date: `2026-01-${String(i + 1).padStart(2, "0")}`, close: 17 }));
  const early = render(candles.slice(0, 25));
  assert.match(early, /初始化中/);
  assert.match(early, /DIF 0\.00/);
  assert.match(early, /DEA 0\.00/);
  assert.doesNotMatch(early, /<rect|NaN|Infinity/);
  assert.match(render(candles, 6, 25, 18), /初始化中/);
  assert.doesNotMatch(render(candles, 6, 25), /初始化中/);
  for (const invalid of [[], [...candles, candles.at(-1)], [...candles, { date: "2026-01-27", close: NaN }]]) {
    const output = render(invalid);
    assert.match(output, /缺少有效的日线数据/);
    assert.doesNotMatch(output, /<svg|<path|NaN|Infinity/);
  }
});
