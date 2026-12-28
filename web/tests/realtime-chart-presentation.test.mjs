import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const realtimeSource = readFileSync(new URL("../app/components/RealtimeTradingPanel.tsx", import.meta.url), "utf8");
const appleStyles = readFileSync(new URL("../app/apple.css", import.meta.url), "utf8");
const refinementStyles = readFileSync(new URL("../app/apple-refinement.css", import.meta.url), "utf8");

test("the rendered auction card never counts a forming 14:57 bar or republishes stale totals", async () => {
  const compiled = ts.transpileModule(realtimeSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const modules = [...compiled.matchAll(/require\("(\.\.\/lib\/[^"]+)"\)/g)].map((match) => match[1]);
  const libs = Object.fromEntries(await Promise.all(modules.map(async (name) =>
    [name, await import(new URL(`../app/components/${name}.ts`, import.meta.url))])));
  libs["../features/portfolio/useArchivedSignals"] = { useArchivedSignals: () => signal => signal };
  const require = createRequire(import.meta.url);
  const sandbox = { exports: {}, require: (name) => libs[name] ?? (name.startsWith("./") ? { default: () => null } : require(name)) };
  vm.runInNewContext(compiled, sandbox);
  const bar = (time, volume) => ({ time, open: 10, high: 10, low: 10, close: 10, volume, amount: volume * 10 });
  const snapshot = {
    code: "601919", date: "2026-12-23", source: "测试", price: 10, previousClose: 10,
    time: "14:56:35", fetchedAt: "2026-12-23T06:56:35Z", minuteCandles: [bar("14:57", 867720)],
    bids: [], asks: [], open: 10, high: 10, low: 10, volume: 1e6, amount: 1e7, change: 0, changePct: 0,
  };
  const card = (data, minutesStale = false) => renderToStaticMarkup(React.createElement(sandbox.exports.default, {
    snapshot: data, load: { phase: "success" }, minutesStale,
  })).match(/<article class="is-auction">(.+?)<\/article>/)[1];
  const forming = card(snapshot);
  assert.match(forming, /14:56–14:57 连续竞价 · 形成中/);
  assert.doesNotMatch(forming, /867\.72万/);
  const close = { ...snapshot, time: "15:00:00", fetchedAt: "2026-12-23T07:00:02Z",
    minuteCandles: [...snapshot.minuteCandles, bar("15:00", 250000)] };
  assert.match(card(close), /已定稿.+额 250万/);
  const stale = card(close, true);
  assert.match(stale, /已过期/);
  assert.doesNotMatch(stale, /已定稿|250万/);
  const paused = renderToStaticMarkup(React.createElement(sandbox.exports.default, {
    snapshot: { ...close, fetchedAt: "2026-12-23T07:02:03Z" }, load: { phase: "success" }, minutesStale: true, minuteIssue: "gap", signalPauseReason: "收盘价冲突",
    minuteSignals: libs["../lib/signalEvidence"].inspectMinuteSignals(close, "CN"),
  }));
  assert.match(paused, /分钟 K 有缺口 · 分时快照已过期 · 收盘价冲突 · 暂停分钟 B\/S 判断，正在重试/);
  assert.match(paused, /<canvas/);
  assert.match(paused, /分钟采集 2026-12-23 15:00:02 北京时间/);
  const us = renderToStaticMarkup(React.createElement(sandbox.exports.default, {
    snapshot: { ...close, code: "MSOX", price: .4778, previousClose: .5901, time: "16:00:00" },
    load: { phase: "success" }, market: "US", signalPauseReason: "收盘价冲突",
    minuteSignals: { candles: [{ ...bar("16:00", 250), close: .4774 }], count: 1, lastTime: "16:00", date: close.date },
  }));
  assert.match(us, /待核验报价.*0\.4778/);
  const sparse = renderToStaticMarkup(React.createElement(sandbox.exports.default, {
    snapshot: { ...close, code: "MSOX", price: .4778, time: "16:00:00", marketStatus: "夜盘时段" },
    market: "US", minutesStale: true, minuteIssue: "gap", load: { phase: "success" },
    minuteSignals: { candles: [{ ...bar("16:00", 250), close: .4774 }], count: 1, lastTime: "16:00", date: close.date },
  }));
  assert.match(sparse, /按交易时段更新报价/);
  assert.match(sparse, /缺失时段是否成交未知.*暂停分钟 B\/S/);
  assert.doesNotMatch(sparse, /3 秒自动重试|正在重试|收盘价冲突/);
  assert.doesNotMatch(paused, /已定稿|收盘 K 线已核对|尚无规则触发/);
});

test("moves the latest quote into the minute K-line without duplicating the old quote tile", () => {
  const quoteStripStart = realtimeSource.indexOf('<div className="realtime-quote-strip">');
  const signalBarStart = realtimeSource.indexOf("realtime-signal-bar", quoteStripStart);
  const quoteStrip = realtimeSource.slice(quoteStripStart, signalBarStart);

  assert.ok(quoteStripStart >= 0);
  assert.ok(signalBarStart > quoteStripStart);
  assert.doesNotMatch(quoteStrip, />最新</);
  assert.match(quoteStrip, /label="今开"/);
  assert.match(quoteStrip, /label="成交额"/);
  assert.match(realtimeSource, /quote=\{\{[\s\S]*?price: snapshot\.price,[\s\S]*?change: snapshot\.change,[\s\S]*?changePct: snapshot\.changePct/);
  assert.match(realtimeSource, /className="realtime-chart-quote"[\s\S]*?最新价 \$\{quote\.price\.toFixed\(priceDigits\)\}/);
  assert.match(realtimeSource, /className=\{quoteDirection\}>\{quote\.price\.toFixed\(priceDigits\)\}<\/strong>/);
  assert.match(realtimeSource, /quote\.change\.toFixed\(priceDigits\)[\s\S]*?quote\.changePct\.toFixed\(2\)/);
  assert.match(realtimeSource, /A股当前交易日固定四小时1分钟K线[\s\S]*?最新价\$\{quote\.price\.toFixed\(priceDigits\)\}，涨跌幅/);
  assert.match(realtimeSource, /当前交易日1分钟K线，最新价\$\{quote\.price\.toFixed\(priceDigits\)\}，涨跌幅/);
});

test("draws the live price guide inside the plot and keeps narrow canvases contained", () => {
  assert.match(realtimeSource, /calculatePlot\(visibleCandles, previousClose, quote\.price, size, sessionMinuteOffsets\)/);
  assert.match(realtimeSource, /Math\.min\(previousClose, currentPrice,/);
  assert.match(realtimeSource, /context\.moveTo\(left, quoteY\)[\s\S]*?context\.lineTo\(plotRight, quoteY\)/);
  assert.match(realtimeSource, /context\.fillText\(quote\.price\.toFixed\(priceDigits\)/);
  assert.match(realtimeSource, /context\.fillText\(`\$\{quote\.changePct > 0 \? "\+" : ""\}\$\{quote\.changePct\.toFixed\(2\)\}%`/);
  assert.match(realtimeSource, /width: Math\.max\(1, entry\.contentRect\.width\)/);
  assert.doesNotMatch(realtimeSource, /width: Math\.max\(320, entry\.contentRect\.width\)/);
});

test("reserves a larger responsive chart surface and keeps controls or session status outside the canvas", () => {
  assert.match(appleStyles, /\.realtime-canvas-wrap \{[\s\S]*?min-height: 410px;[\s\S]*?height: clamp\(410px, 34vw, 480px\);/);
  assert.match(appleStyles, /\.realtime-chart-quote \{[\s\S]*?max-width: 140px;[\s\S]*?pointer-events: none;/);
  assert.match(refinementStyles, /\.realtime-quote-strip \{[\s\S]*?display: grid;[\s\S]*?grid-template-columns: repeat\(5, minmax\(0, 1fr\)\);[\s\S]*?overflow: hidden;/);
  assert.match(refinementStyles, /height: clamp\(430px, 60vw, 480px\);\s+min-height: 430px;/);
  assert.match(realtimeSource, /<div className="realtime-chart-control-dock is-session-fixed">[\s\S]*?固定 240 分钟 · 不缩放/);
  assert.match(realtimeSource, /<div className="realtime-session-summary"[\s\S]*?尾盘竞价 · 14:57–15:00[\s\S]*?盘后观察 · 15:00–16:00/);
  assert.match(realtimeSource, /<div className="realtime-chart-control-dock">[\s\S]*?<KlineViewportControls className="is-inline is-apple realtime-kline-controls"/);
  assert.match(appleStyles, /\.realtime-chart-control-dock \{[\s\S]*?display: flex;[\s\S]*?border-top: 1px solid var\(--apple-border\);/);
  assert.match(appleStyles, /\.realtime-session-summary \{[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.doesNotMatch(refinementStyles, /\.realtime-canvas-wrap \.realtime-kline-controls/);
  assert.match(refinementStyles, /@media \(max-width: 380px\)[\s\S]*?height: 460px;[\s\S]*?\.realtime-chart-control-dock > span \{[\s\S]*?display: none;/);
  assert.match(refinementStyles, /@media \(min-width: 821px\) and \(max-width: 1024px\)[\s\S]*?\.realtime-layout \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\);/);
});
