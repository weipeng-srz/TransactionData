import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as format from "../app/features/global-markets/format.ts";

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

test("shows Shanghai Composite candles, whole-market turnover states and volume analysis", () => {
  assert.match(pageSource, /上证指数日 K 与沪深两市成交额/);
  assert.match(pageSource, /实心放量 \/ 斜纹缩量 \/ 虚线20日均额/);
  assert.match(pageSource, /上证与深证综指成交额按日求和/);
  assert.match(pageSource, /analyzeShanghaiIndexHistory/);
  assert.match(pageSource, /onPointerLeave=\{\(\) => \{ if \(!dragRef\.current\) setHoverIndex\(null\); \}\}/);
  assert.match(pageSource, /activeX < width \/ 2 \? "is-edge-end" : "is-edge-start"/);
  assert.match(pageSource, /<KlineViewportControls/);
  assert.match(pageSource, /zoomKlineRange/);
  assert.match(pageSource, /panKlineRange/);
  assert.match(pageSource, /onDoubleClick=/);
  assert.match(globalStyles, /\.shanghai-amount-bar\.is-contract/);
  assert.match(globalStyles, /shanghai-volume-contraction/);
  assert.match(globalStyles, /\.global-shanghai-tooltip\.is-edge-start/);
});

test("shows VIX coordinates only while the pointer is inside the chart", () => {
  assert.match(pageSource, /onPointerLeave=\{\(\) => \{ if \(!dragRef\.current\) setHoverIndex\(null\); \}\}/);
  assert.match(pageSource, /hoverIndex == null \|\| !visible\.length \? null/);
  assert.doesNotMatch(pageSource, /fear-crosshair-point/);
  assert.doesNotMatch(globalStyles, /\.fear-crosshair-point/);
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
  assert.match(pageSource, /className="global-mobile-refresh"[\s\S]*?disabled=\{loading\}[\s\S]*?onClick=\{\(\) => void refresh\(\)\}/);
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
