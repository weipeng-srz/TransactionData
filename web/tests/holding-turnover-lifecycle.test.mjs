import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as market from "../app/lib/market.ts";
import * as formatting from "../app/features/portfolio/formatting.ts";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { compareHoldingTurnover } from "../app/lib/holdingTurnover.ts";

const require = createRequire(import.meta.url);
function compile(path, dependencies, globals = {}) {
  const source = readFileSync(new URL("../app/features/portfolio/" + path, import.meta.url), "utf8");
  const sandbox = { exports: {}, require: (name) => dependencies[name] ?? require(name), ...globals };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText, sandbox);
  return sandbox.exports;
}

const date = "2026-12-22";
const profile = { date, time: "09:35:45", listedAShares: 100_000, quotedTurnoverPct: 1.21 };
const turnover = compareHoldingTurnover([{ date, time: "09:35", amount: 12_000, volume: 1_200, close: 10 }], date, "09:36", profile);
const reading = { profile, turnover, source: "新浪 5 分钟 K 量额" };

test("deadline releases loading, retries from the observer, retains failures only for the same identity and rejects a mismatched day", async () => {
  let result, notify, cleanup;
  let fetch = async () => new Promise(() => {});
  const refs = [{ current: {} }, { current: null }];
  let index = 0;
  const { useHoldingTurnover: runHook } = compile("useHoldingTurnover.ts", {
    react: {
      useRef: () => refs[index++],
      useState: () => [result, (next) => { result = typeof next === "function" ? next(result) : next; }],
      useEffect: (effect) => { if (!cleanup) cleanup = effect(); },
    },
    "../../lib/requestDeadline": { createRequestDeadline(signal, timeout) {
      assert.equal(timeout, 8_000);
      return createRequestDeadline(signal, 10);
    } },
  }, {
    URLSearchParams, AbortController, fetch: (...args) => fetch(...args),
    IntersectionObserver: class {
      constructor(receive) { notify = () => receive([{ isIntersecting: true }]); }
      observe() {}
      disconnect() {}
    },
    window: { requestAnimationFrame() {}, cancelAnimationFrame() {}, setInterval() {}, clearInterval() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
  });
  const render = (code = "600410", day = date) => {
    index = 0;
    return runHook(code, "CN", day);
  };
  assert.equal(render().pending, false);
  notify();
  assert.equal(render().pending, true);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(render().pending, false);
  assert.match(render().error, /超时/);
  fetch = async () => Response.json(reading);
  await render().retry();
  assert.equal(render().reading.turnover.volume, 1_200);
  assert.equal(render("600411").reading, undefined);
  assert.equal(render("600410", "2026-12-23").reading, undefined);
  fetch = async () => Response.error();
  await render().retry();
  assert.match(render().error, /失败/);
  assert.equal(render().reading.turnover.volume, 1_200);
  fetch = async () => Response.json({ turnover: { ...turnover, date: "2026-12-21" } });
  await render().retry();
  assert.match(render().error, /交易日.*不一致/);
  assert.equal(render().reading, undefined);
  cleanup();
});

test("the visible metric distinguishes quoted and cutoff turnover, exposes samples and marks stale values", () => {
  const { default: Metric } = compile("HoldingTurnoverMetric.tsx", {
    "../../lib/market": market, "./formatting": formatting,
    "./HoldingTurnoverComparison.module.css": {},
    "./useHoldingTurnover": { useHoldingTurnover: () => ({ reading, covered: true, error: "请求超时" }) },
  });
  const html = renderToStaticMarkup(React.createElement(Metric, { date, market: "CN", code: "600410" }));
  for (const text of ["额比", "量比", "VWAP ¥10.000", "截点换手率 1.20%", "报价换手率 1.21%", "历史同刻成交量与成交额", "请求超时", "旧值", "重试量能"]) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /加载中/);
});

test("a visible holding automatically switches cutoffs and a delayed response cannot replace newer same-day evidence", async () => {
  let result, cleanup, tick;
  let now = Date.parse(date + "T01:36:00Z");
  let calls = 0;
  const refs = [{ current: {} }, { current: null }];
  let index = 0;
  const { useHoldingTurnover: runHook } = compile("useHoldingTurnover.ts", {
    react: {
      useRef: () => refs[index++],
      useState: () => [result, next => { result = typeof next === "function" ? next(result) : next; }],
      useEffect: (effect) => { if (!cleanup) cleanup = effect(); },
    },
    "../../lib/requestDeadline": { createRequestDeadline },
  }, {
    URLSearchParams, AbortController,
    Date: class extends Date { static now() { return now; } },
    fetch: async () => {
      calls++;
      const time = calls === 2 ? "09:40" : "09:35";
      const validUntil = date + (calls === 1 ? "T01:40:00Z" : "T01:45:00Z");
      return Response.json({ ...reading, turnover: { ...turnover, time },
        freshness: { status: "ready", origin: "monitor", expectedTime: time, validUntil } });
    },
    window: { requestAnimationFrame: f => f(), cancelAnimationFrame() {}, setInterval(f) { tick = f; }, clearInterval() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
  });
  const render = () => {
    index = 0;
    return runHook("600410", "CN", date);
  };
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(render().freshness, /后台预热.*09:40 前有效/);
  tick();
  assert.equal(calls, 1);
  now = Date.parse(date + "T01:40:02Z");
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(render().reading.turnover.time, "09:40");
  await render().retry();
  assert.equal(render().reading.turnover.time, "09:40");
  assert.match(render().error, /倒退/);
  cleanup();
});
