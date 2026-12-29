import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { renderToStaticMarkup as html } from "react-dom/server";
import ts from "typescript";
import * as security from "../app/lib/security.ts";
import * as priceMonitor from "../app/lib/priceMonitor.ts";
import * as holdings from "../app/lib/holdings.ts";
import * as holdingReconciliation from "../app/lib/holdingReconciliation.ts";
import * as portfolioEarnings from "../app/lib/portfolioEarnings.ts";
import * as formatting from "../app/features/portfolio/formatting.ts";

const require = createRequire(import.meta.url);
const source = path => readFileSync(new URL(`../app/${path}.tsx`, import.meta.url), "utf8");
const compilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX };
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const find = (tree, predicate) => nodes(tree).find(node => predicate(node.props, node.type))?.props;

// Exercise the real controls with state carried between renders and no account connection.
function fixture(path, mocks = {}, name = "default") {
  const state = [];
  let cursor = 0;
  const modules = {
    security, priceMonitor, holdings, holdingReconciliation, portfolioEarnings, formatting,
    AppSelect: { AppSelect: "app-select", SelectOption: "select-option" },
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial;
        return [state[i], value => { state[i] = typeof value === "function" ? value(state[i]) : value; }];
      },
      useId: () => "group", useMemo: compute => compute(), useEffect() {}, useRef: current => ({ current }),
      useSyncExternalStore: (_, get) => get(),
    }, ...mocks,
  };
  const exports = {};
  const code = source(path) + (name === "default" ? "" : `\nexport { ${name} };`);
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions }).outputText, {
    exports, require(id) {
      if (id === "react/jsx-runtime") return require(id);
      if (id.endsWith(".css")) return { default: new Proxy({}, { get: (_, property) => property }) };
      return modules[id.split("/").at(-1)] ?? {};
    },
  });
  return props => { cursor = 0; return exports[name](props); };
}

const stock = { code: "600000", name: "样本银行", shares: 550, cost: 10, updatedAt: "2026-12-01T08:00:00Z" };

test("monitor thresholds stay effective until the edited pair is valid and acknowledged", () => {
  let confirmed = JSON.stringify({ "position:600000": { role: "position", above: 143, below: 96, history: [] } });
  let pending = null, error = null;
  const monitor = fixture("features/portfolio/PriceMonitors", { accountStorage: {
    accountStorage: { getItem: () => pending ?? confirmed, setItem: (_, value) => { pending = value; } },
    getAccountStorageStatus: () => ({ userId: "demo" }), getAccountStorageKeyError: () => error,
    getConfirmedAccountEntry: () => ({ value: confirmed }),
    isAccountStorageKeyPending: key => key === priceMonitor.monitorKey && pending != null,
  } });
  const render = () => monitor({ stocks: [stock], holdings: { "600000": stock }, quotes: {}, positions: true, userId: "demo" });
  const edit = (name, value) => find(render(), props => props.name === name).onChange({ target: { value } });
  const submit = () => find(render(), (_, type) => type === "form").onSubmit({ preventDefault() {} });
  assert.match(html(render()), /条件已保存/);
  edit("above", "120");
  edit("below", "140");
  assert.match(html(render()), /未保存.*减仓价应低于加仓价/);
  submit();
  assert.equal(pending, null);
  edit("below", "99");
  assert.doesNotMatch(html(render()), /减仓价应低于加仓价|条件已保存/);
  assert.match(html(render()), /未保存.*加仓 ≥ 143 · 减仓 ≤ 96/);
  submit();
  assert.match(html(render()), /等待服务器确认.*加仓 ≥ 143 · 减仓 ≤ 96/);
  error = "同步失败";
  assert.match(html(render()), /未保存 · 同步失败.*加仓 ≥ 143 · 减仓 ≤ 96/);
  confirmed = pending;
  pending = error = null;
  assert.match(html(render()), /条件已保存.*加仓 ≥ 120 · 减仓 ≤ 99/);
});

test("the same CSV keeps row choices across tabs but drops consent and blocks revision changes", () => {
  const preview = fixture("features/portfolio/HoldingImportPreview");
  const csv = holdings.parseHoldingsCsv("股票代码,股票名称,持股数量,平均成本价\n600000,样本银行,1500,10.23\n000001,样本甲,100,8.99\n", stock.updatedAt);
  const render = (active = true, revision = 1) => preview({
    csv, filename: "fixture.csv", active, revision, holdings: { "600000": stock }, watchlist: [], onCommit: assert.fail,
  });
  const inputs = tree => nodes(tree).filter(node => node.type === "input" && node.props.type === "checkbox").map(node => node.props);
  inputs(render())[0].onChange();
  const consent = inputs(render()).at(-1);
  consent.onChange({ target: { checked: true } });
  assert.equal(inputs(render()).at(-1).checked, true);
  render(false);
  assert.equal(inputs(render())[0].checked, true);
  assert.equal(inputs(render()).at(-1).checked, false);
  assert.match(html(render(true, 2)), /预览已过期/);
  find(render(true, 2), props => props.children === "重新预览").onClick();
  assert.equal(inputs(render(true, 2))[0].checked, false);
  assert.match(source("components/PortfolioHome"), /csv\.userId === user\?\.id[\s\S]*?hidden=\{workspaceView !== "holdings"\}[\s\S]*?<HoldingImportPreview key=\{csv\.id\}/);
});

test("calendar keeps the selected month across currencies and offers the latest local record", () => {
  const calendar = fixture("components/PortfolioEarnings");
  const row = (currency, date) => ({ currency, date, observedAt: date + "T20:00:00Z", profit: 12, positions: 1, priced: 1, status: "estimated" });
  const days = [row("USD", "2026-09-08"), row("CNY", "2026-10-12"), row("USD", "2026-11-06")];
  const render = () => calendar({ holdings: {}, recorder: { current: {}, history: { days }, now: new Date("2026-12-18T14:00:00Z") } });
  const month = () => find(render(), props => props["aria-label"] === "收益日历月份");
  const change = name => find(render(), props => props.children === name).onClick();
  month().onChange({ target: { value: "2026-10" } });
  change("美股 · USD");
  assert.equal(month().value, "2026-10");
  assert.match(html(render()), /美股 2026-10 暂无收益记录/);
  assert.doesNotMatch(html(render()), /¥/);
  change("A 股 · CNY");
  assert.equal(month().value, "2026-10");
  assert.match(html(render()), /2026-10-12 · \+¥12\.00/);
  change("美股 · USD");
  find(render(), props => props.children?.[0] === "查看最近有记录的月份 · ").onClick();
  assert.equal(month().value, "2026-11");
  assert.match(html(render()), /2026-11-06 · \+\$12\.00/);
});

test("review pages keep priority order, separate markets and reveal additional evidence in bounded groups", () => {
  const review = fixture("components/PortfolioWorkbenchSummary", {}, "ReviewGroups");
  const items = [
    ...Array.from({ length: 8 }, (_, n) => ({ market: "CN", code: "600000", stockName: "样本银行", key: "item-" + n })),
    { market: "US", code: "DEMO", stockName: "样本公司", key: "us" },
    { market: "CN", code: "600001", stockName: "样本甲", key: "cn" },
  ];
  const render = () => review({ label: "新闻", items, pageSize: 2, children: item => item.key });
  const group = () => find(render(), props => props["aria-expanded"] != null);
  assert.match(html(render()), /共 10 条 · 3 只证券.*样本银行.*item-0.*US:DEMO/);
  assert.doesNotMatch(html(render()), /item-1|样本甲/);
  find(render(), props => props.children?.[0] === "再显示 ").onClick();
  assert.match(html(render()), /item-3/);
  assert.doesNotMatch(html(render()), /item-4/);
  group().onClick();
  assert.equal(group()["aria-expanded"], false);
  assert.doesNotMatch(html(render()), /item-0/);
  find(render(), props => props["aria-label"] === "新闻下一页").onClick();
  assert.match(html(render()), /样本甲/);
  assert.doesNotMatch(html(render()), /样本银行/);
});

test("position editor cancels or accepts traversal without storing the draft and disposes its guards", () => {
  const tree = ts.createSourceFile("PortfolioHome.tsx", source("components/PortfolioHome"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const body = tree.statements.find(node => node.name?.text === "PortfolioHome").body;
  const setup = body.statements.filter(statement => ts.isVariableStatement(statement)
    ? ["editorDirty", "requestEditorClose"].includes(statement.declarationList.declarations[0].name.getText(tree))
    : ts.isExpressionStatement(statement) && statement.getText(tree).includes('addEventListener("popstate", leave'));
  assert.equal(setup.length, 3);
  const listeners = new Map();
  let accepted = false, cleanup, focus = 0;
  const field = { isConnected: true, focus: () => focus++ };
  const trade = { mode: "balance", date: "2026-12-28" };
  let editor = { base: stock, trade, originalTrade: trade, shares: "6444", cost: "10" };
  const window = {
    location: { href: "/?view=holdings" }, navigation: { currentEntry: { index: 1 } },
    addEventListener: (event, fn) => listeners.set(event, fn),
    removeEventListener: event => listeners.delete(event),
    requestAnimationFrame: fn => fn(), cancelAnimationFrame() {},
    history: { go: step => { window.navigation.currentEntry.index += step; } },
    confirm: () => accepted,
  };
  const state = {
    editor, editorOpen: true, setEditor: next => { editor = next; }, window, document: { activeElement: field },
    useCallback: fn => fn, useEffect: fn => { cleanup = fn(); },
    HTMLElement: Object, positionModalRef: { current: { contains: item => item === field } },
  };
  vm.runInNewContext(ts.transpileModule(setup.map(node => node.getText(tree)).join("\n"), { compilerOptions }).outputText, state);
  assert.ok(listeners.has("beforeunload"));
  let stopped = 0;
  const traverse = () => listeners.get("popstate")({ stopImmediatePropagation: () => stopped++ });
  window.location.href = "/?view=watchlist";
  window.navigation.currentEntry.index = 0;
  traverse();
  assert.equal(window.navigation.currentEntry.index, 1);
  window.location.href = "/?view=holdings";
  traverse();
  assert.equal(stopped, 2);
  assert.equal(editor.shares, "6444");
  assert.equal(focus, 1);
  accepted = true;
  window.location.href = "/?view=watchlist";
  window.navigation.currentEntry.index = 0;
  traverse();
  assert.equal(editor, null);
  assert.equal(stopped, 2);
  cleanup();
  assert.equal(listeners.size, 0);
});
