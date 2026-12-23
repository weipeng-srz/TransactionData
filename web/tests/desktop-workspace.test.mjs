import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";

const readComponent = file => readFileSync(new URL(`../app/components/${file}`, import.meta.url), "utf8");
const compiled = ts.transpileModule(readComponent("WorkspaceTabs.tsx"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function workspace({ top = -240, desktop = true, sticky = true, hidden = false } = {}) {
  const events = [];
  const nav = { getBoundingClientRect: () => ({ bottom: 138 }) };
  const panel = { hidden, getBoundingClientRect: () => ({ top }) };
  const imports = {
    react: { useState: () => [true, () => {}], useEffect() {} },
    "react/jsx-runtime": jsx,
    "./WorkspaceTabs.module.css": { default: {} },
    "./WorkspaceTabIcon": { WorkspaceTabIcon: () => null },
    "./useWorkspaceTabIndicator": { useWorkspaceTabIndicator: () => ({
      scrollRef: { current: { parentElement: nav } }, trackRef: {}, indicatorRef: {},
    }) },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, require: name => imports[name],
    window: {
      matchMedia: () => ({ matches: desktop }),
      scrollBy: options => events.push(["scroll", options.top, options.behavior]),
    },
    document: { getElementById: id => id === "work-panel-stocks" ? panel : { focus: options => events.push([id, options.preventScroll]) } },
  });
  const tree = exports.WorkspaceTabs({
    id: "work", label: "工作台", sticky, value: "watchlist", onChange: id => events.push(["select", id]),
    tabs: [{ id: "watchlist", label: "自选", panel: "stocks" }, { id: "holdings", label: "持仓", panel: "stocks" }],
  });
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  const elements = nodes(tree);
  return { events, tabs: elements.filter(node => node.props.role === "tab"), more: elements.find(node => node.type === "select") };
}

test("sticky desktop tabs align a scrolled shared panel below navigation by click, keyboard and overflow menu", () => {
  const expected = [["select", "holdings"], ["scroll", -378, "instant"]];
  const click = workspace();
  click.tabs[1].props.onClick();
  assert.deepEqual(click.events, expected);
  const keyboard = workspace();
  keyboard.tabs[0].props.onKeyDown({ key: "ArrowRight", preventDefault() {} });
  assert.deepEqual(keyboard.events, [...expected, ["work-tab-holdings", true]]);
  const menu = workspace();
  menu.more.props.onChange({ target: { value: "holdings" } });
  assert.deepEqual(menu.events, expected);
});

test("reselecting a tab, visible or hidden panels, mobile and nested tabs preserve scroll position", () => {
  for (const options of [{ top: 160 }, { hidden: true }, { desktop: false }, { sticky: false }]) {
    const { tabs, events } = workspace(options);
    tabs[1].props.onClick();
    assert.deepEqual(events, [["select", "holdings"]]);
  }
  const { tabs, events } = workspace();
  tabs[0].props.onClick();
  assert.deepEqual(events, [["select", "watchlist"]]);
});

test("desktop stock content spans both legacy grid tracks and chart indicator controls wrap as a group", () => {
  const styles = readComponent("StockWorkspace.module.css");
  assert.match(styles, /@media \(min-width: 821px\)[\s\S]*?\.content\s*\{[^}]*grid-column: 1 \/ -1;/);
  assert.match(styles, /:global\(\.indicator-toggles\)\s*\{[^}]*flex: 0 0 auto;[^}]*flex-wrap: wrap;/);
});
