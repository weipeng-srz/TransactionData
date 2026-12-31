import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as security from "../app/lib/security.ts";
import * as watchlist from "../app/lib/watchlist.ts";

const react = {
  useMemo: callback => callback(),
  useSyncExternalStore: (_, snapshot) => snapshot(),
  memo: component => component,
};
const imports = {
  react, "react/jsx-runtime": jsx, "next/link": { default: "a" }, "./ViewModeSwitch": { default: () => null },
  "../lib/security": security, "../lib/watchlist": watchlist,
};
function load(file, modules) {
  const source = readFileSync(new URL("../app/" + file, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, Error, CustomEvent, window: { dispatchEvent() {} },
    require: name => name.endsWith(".css") ? { default: {} } : modules[name] ?? imports[name],
  });
  return exports;
}
function nodes(node) {
  return Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
}

test("the stock title uses one ticker and the unverified overnight quote is labeled next to its neutral price", () => {
  const Header = load("components/StockWorkspaceHeader.tsx", {}).default;
  const render = (name, code, extended) => renderToStaticMarkup(jsx.jsx(Header, {
    name, code, market: "美股", direction: "is-down", price: "$341.20", change: "−1.00%", extended, stats: [],
  }));
  const html = render("苹果", "AAPL", { session: "夜盘时段", price: 338.346, tradedAt: null, note: "仅报价，成交时刻未核验" });
  assert.match(html, /<h1>苹果 · AAPL<\/h1>.*常规盘.*is-down.*−1\.00%.*夜盘时段.*<strong>\$338\.346<\/strong><small>仅报价<\/small>/);
  assert.match(render("AAPL", "AAPL"), /<h1>AAPL<\/h1><span>美股<\/span>/);
  assert.doesNotMatch(render("苹果", "AAPL", { session: "盘后", price: 340, tradedAt: "2026-12-30T22:00:00Z", note: "末笔" }), /仅报价/);
  const styles = readFileSync(new URL("../app/components/StockWorkspace.module.css", import.meta.url), "utf8");
  assert.match(styles, /\.extended strong \{[^}]*color: var\(--apple-text\)/);
});

test("watchlist entry requests authentication or adds the confirmed identity once, with explicit pinning and capacity errors", () => {
  const key = "ticklens.watchlist.v1";
  const entries = new Map();
  const stock = { code: "AAPL", market: "US", currency: "USD", name: "苹果" };
  let error = "";
  const modules = {
    react: { ...react, useState: () => [error, value => { error = value; }] },
    "../lib/accountStorage": { accountStorage: { getItem: name => entries.get(name), setItem: (name, value) => entries.set(name, value) } },
  };
  modules["../hooks/useWatchlistPosition"] = load("hooks/useWatchlistPosition.ts", modules);
  const header = load("components/StockWorkspaceHeader.tsx", modules).default;
  const action = loginHref => {
    const target = nodes(header({ stats: [], watchlist: { stock, loginHref } })).find(node => node.props.stock === stock);
    return target.type(target.props);
  };
  const button = () => nodes(action()).find(node => node.type === "button");
  const login = "/login?next=%2F%3Fstock%3DUS%253AAAPL";
  assert.equal(nodes(action(login)).find(node => node.type === "a").props.href, login);
  assert.equal(entries.size, 0);
  const add = button();
  assert.equal(add.props.children, "加入自选");
  add.props.onClick();
  add.props.onClick();
  const [apple] = JSON.parse(entries.get(key));
  assert.deepEqual(JSON.parse(entries.get(key)), [{ ...stock, addedAt: apple.addedAt }]);
  assert.match(renderToStaticMarkup(action()), /已自选/);
  assert.equal(button(), undefined);
  const full = Array.from({ length: 50 }, (_, index) => ({ code: String(index + 600000), name: "样本", addedAt: apple.addedAt }));
  entries.set(key, JSON.stringify([full[0], apple]));
  const pin = button();
  assert.equal(pin.props.children, "置顶");
  pin.props.onClick();
  assert.deepEqual(JSON.parse(entries.get(key)), [apple, full[0]]);
  for (const raw of [JSON.stringify(full), "{"]) {
    entries.set(key, raw);
    button().props.onClick();
    assert.match(renderToStaticMarkup(action()), /role="alert".*自选(已满|记录不完整)/);
    assert.equal(entries.get(key), raw);
  }
});

test("zero coverage never ranks as a strength or weakness, or plots a neutral growth score", () => {
  const modules = { "../lib/accountStorage": { accountStorage: { getItem: () => null } } };
  const guide = load("components/BeginnerGuideCard.tsx", modules).default;
  const score = load("components/StockScoreCard.tsx", modules).default;
  const growth = { key: "growth", label: "成长能力", score: 50, coverage: 0, summary: "中性观察", reasons: [] };
  const report = {
    score: 51, coverage: 57, signal: { tone: "hold", headline: "证据大致均衡" },
    dimensions: [growth, { key: "trend", label: "趋势结构", score: 62, coverage: 100, reasons: [] },
      { key: "risk", label: "风险韧性", score: 73, coverage: 80, reasons: [] }],
  };
  let retries = 0;
  const card = financialState => guide({ report, financialState, onRetry: () => { retries++; } });
  const warning = card("error");
  assert.match(renderToStaticMarkup(warning), /风险韧性相对较强 · 趋势结构需要核验.*暂无增长证据/);
  nodes(warning).find(node => node.props.children === "重试财务数据").props.onClick();
  assert.equal(retries, 1);
  for (const phase of ["loading", "success", "fund"]) {
    const text = renderToStaticMarkup(card(phase));
    assert.match(text, /暂无增长证据/);
    assert.doesNotMatch(text, /中性观察|重试财务数据/);
  }
  const detail = renderToStaticMarkup(score({ report }));
  assert.match(detail, /八个维度的可用指标占比取平均，不代表上涨概率/);
  assert.match(detail, /成长能力 暂无证据/);
  assert.doesNotMatch(detail, /中性观察|成长能力 50 分|stock-score-radar-area/);
  growth.coverage = 33;
  assert.match(renderToStaticMarkup(card("success")), /中性观察 · 覆盖 33%/);
  assert.match(renderToStaticMarkup(score({ report })), /stock-score-radar-area/);
});
