import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { bindKlineWheelGuard } from "../app/lib/klineViewport.ts";

const marketChart = readFileSync(new URL("../app/components/MarketChart.tsx", import.meta.url), "utf8");
const realtimeChart = readFileSync(new URL("../app/components/RealtimeTradingPanel.tsx", import.meta.url), "utf8");
const globalCharts = readFileSync(new URL("../app/global-markets/page.tsx", import.meta.url), "utf8");
const appleStyles = readFileSync(new URL("../app/apple.css", import.meta.url), "utf8");
const refinementStyles = readFileSync(new URL("../app/apple-refinement.css", import.meta.url), "utf8");
const globalStyles = readFileSync(new URL("../app/global-markets/global-markets.css", import.meta.url), "utf8");

test("uses the shared continuous viewport interaction across every K-line chart", () => {
  for (const source of [marketChart, realtimeChart, globalCharts]) {
    assert.match(source, /KlineViewportControls/);
    assert.match(source, /getKlineWheelIntent/);
    assert.match(source, /normalizeWheelDelta/);
    assert.match(source, /panKlineRange/);
    assert.match(source, /resolveKlineDragIntent/);
    assert.match(source, /wheelDeltaToKlinePan/);
    assert.match(source, /zoomKlineRange/);
    assert.match(source, /onDoubleClick=/);
    assert.match(source, /onLostPointerCapture=/);
  }

  assert.equal((globalCharts.match(/<KlineViewportControls/g) ?? []).length, 2);
  assert.equal((globalCharts.match(/onWheel=/g) ?? []).length, 2);
});

test("lets ordinary wheel events scroll the page before chart code can cancel them", () => {
  const chart = new EventTarget();
  const unbind = bindKlineWheelGuard(chart);
  const wheel = keys => chart.dispatchEvent(Object.assign(new Event("wheel", { cancelable: true }), keys));
  assert.equal(wheel({}), true);
  for (const key of ["shiftKey", "ctrlKey", "metaKey"]) assert.equal(wheel({ [key]: true }), false);
  unbind();
  assert.equal(wheel({ ctrlKey: true }), true);
  for (const source of [marketChart, realtimeChart, globalCharts]) {
    assert.match(source, /bindKlineWheelGuard/);
    const handlers = source.match(/onWheel=\{\(event\) => \{[\s\S]*?\n\s*\}\}/g) ?? [];
    assert.ok(handlers.length > 0);
    for (const handler of handlers) {
      const pageReturn = handler.indexOf('if (wheelIntent === "page") return;');
      const cancellation = handler.indexOf("if (!event.defaultPrevented) return;");
      assert.ok(pageReturn >= 0 && cancellation > pageReturn);
    }
  }
});

test("uses an eight-pixel touch direction lock, tap inspection, and leaves pinch zoom to the browser", () => {
  const combined = `${marketChart}\n${realtimeChart}\n${globalCharts}`;
  assert.ok((combined.match(/resolveKlineDragIntent\(/g) ?? []).length >= 4);
  assert.equal((combined.match(/touchAction:\s*"pan-y pinch-zoom"/g) ?? []).length, 4);
  assert.equal((combined.match(/event\.pointerType === "touch" \? "pending" : "horizontal"/g) ?? []).length, 4);
  assert.match(marketChart, /gesture\?\.intent === "pending"/);
  assert.equal((globalCharts.match(/gesture\?\.intent === "pending"/g) ?? []).length, 2);
});

test("shows minute-chart instructions that match the guarded wheel behavior", () => {
  assert.doesNotMatch(realtimeChart, />滚轮缩放 · 横向拖拽/);
  assert.match(realtimeChart, /普通滚轮滚页面/);
  assert.match(realtimeChart, /Ctrl\/⌘ \+ 滚轮缩放/);
  assert.match(realtimeChart, /Shift \+ 滚轮\/横拖平移/);
});

test("keeps the A-share minute chart on a fixed four-hour session while preserving US zoom", () => {
  assert.match(realtimeChart, /fixedCnSession = market === "CN"/);
  assert.match(realtimeChart, /CN_TRADING_MINUTES/);
  assert.match(realtimeChart, /固定 240 分钟 · 不缩放/);
  assert.match(realtimeChart, /尾盘竞价 · 14:57–15:00/);
  assert.match(realtimeChart, /盘后观察 · 15:00–16:00/);
  assert.match(realtimeChart, /if \(fixedCnSession\) return;\s+const wheelIntent/);
  assert.match(realtimeChart, /KlineViewportControls className="is-inline is-apple realtime-kline-controls"/);
});

test("keeps K-line stages draggable without stealing vertical touch scrolling", () => {
  assert.match(`${appleStyles}\n${refinementStyles}`, /touch-action:\s*pan-y/);
  assert.match(globalStyles, /touch-action:\s*pan-y/);
  assert.match(`${appleStyles}\n${refinementStyles}\n${globalStyles}`, /cursor:\s*grabbing/);
});

test("only the original chart pointer can move, cancel or finish a gesture", async () => {
  const { runInNewContext } = await import("node:vm");
  const viewport = await import("../app/lib/klineViewport.ts");
  for (const [name, source, fixedCnSession] of [
    ["daily", marketChart], ["US minute", realtimeChart], ["CN minute", realtimeChart, true],
    ["Shanghai", globalCharts.split("function ShanghaiIndexPanel(")[1]],
    ["VIX", globalCharts.split("function FearKlineChart(")[1]],
  ]) {
    const dragRef = { current: null };
    let moves = 0, hover = 0;
    const state = { ...viewport, dragRef, fixedCnSession, range: { from: 5, to: 14 },
      visible: Array(10), visibleCandles: Array(10), candles: Array(30), width: 300, plotWidth: 300,
      layoutRef: { current: { candleWidth: 30 } }, plot: { plotWidth: 300 }, size: { width: 300 },
      setRange: () => moves++, onRangeChange: () => moves++, setHover() {}, onHover() {}, setIsDragging() {},
      setHoverIndex: value => { if (value != null) hover++; },
      handlePointerMove: () => hover++, updateHover: () => hover++ };
    const handlers = Object.fromEntries(["PointerDown", "PointerMove", "PointerUp", "PointerCancel", "LostPointerCapture"].map(key => {
      const handler = source.split("on" + key + "={")[1].split(/}\s+on\w+=/)[0];
      return [key, runInNewContext("(" + handler + ")", state)];
    }));
    const first = { pointerId: 1, pointerType: "touch", clientX: 150, clientY: 20, isPrimary: true,
      currentTarget: { setPointerCapture() {}, hasPointerCapture: () => false, getBoundingClientRect: () => ({ width: 300 }) } };
    const other = { ...first, pointerId: 2, isPrimary: false };
    handlers.PointerDown(first);
    handlers.PointerDown(other);
    assert.equal(dragRef.current.pointerId, 1, name);
    handlers.PointerUp(other);
    handlers.PointerCancel(other);
    handlers.LostPointerCapture(other);
    assert.equal(dragRef.current?.pointerId, 1, name);
    handlers.PointerMove({ ...first, clientX: 90 });
    assert.equal(moves, fixedCnSession ? 0 : 1, name);
    handlers.PointerCancel(first);
    handlers.PointerUp(first);
    handlers.PointerMove(other);
    handlers.PointerDown(other);
    assert.equal(dragRef.current, null, name);
    assert.equal(hover, 0, name);
    handlers.PointerDown(first);
    handlers.LostPointerCapture(first);
    assert.equal(dragRef.current, null, name);
  }
});
