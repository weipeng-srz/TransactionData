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

function workspace({ top = -240, nextTop = 138, desktop = true, sticky = true, hidden = false, connected = true, selected = "holdings" } = {}) {
  const events = [];
  const nav = { isConnected: connected, getBoundingClientRect: () => ({ bottom: 138 }) };
  const panel = { hidden, getAttribute: () => "work-tab-" + selected, getBoundingClientRect: () => ({ top }) };
  const imports = {
    react: { useState: () => [true, () => {}], useEffect() {} },
    "react/jsx-runtime": jsx,
    "./WorkspaceTabs.module.css": { default: {} },
    "./AppSelect": { AppSelect: "AppSelect", SelectOption: "SelectOption" },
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
      requestAnimationFrame: callback => { top = nextTop; callback(); },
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
  return { events, tabs: elements.filter(node => node.props.role === "tab"), more: elements.find(node => node.type === "AppSelect") };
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

test("mobile sticky tabs reveal the first row after leaving a long panel, including via More", () => {
  const expected = [["select", "holdings"], ["scroll", -378, "instant"]];
  const mobile = workspace({ desktop: false });
  mobile.tabs[1].props.onClick();
  assert.deepEqual(mobile.events, expected);
  const menu = workspace({ desktop: false });
  menu.more.props.onChange({ target: { value: "holdings" } });
  assert.deepEqual(menu.events, expected);
  const keyboard = workspace({ desktop: false });
  keyboard.tabs[0].props.onKeyDown({ key: "ArrowRight", preventDefault() {} });
  assert.deepEqual(keyboard.events, [...expected, ["work-tab-holdings", true]]);
});

test("alignment follows the new panel geometry and skips stale navigation", () => {
  const changed = workspace({ top: -1200, nextTop: 84 });
  changed.tabs[1].props.onClick();
  assert.deepEqual(changed.events, [["select", "holdings"], ["scroll", -1338, "instant"], ["scroll", -54, "instant"]]);
  for (const opts of [{ nextTop: 144 }, { connected: false, nextTop: 0 }, { selected: "watchlist", nextTop: -500 }]) {
    const { tabs, events } = workspace(opts);
    tabs[1].props.onClick();
    assert.deepEqual(events, [["select", "holdings"], ["scroll", -378, "instant"]]);
  }
});

test("reselecting a tab, visible or hidden panels and nested tabs preserve scroll position", () => {
  for (const options of [{ top: 160 }, { hidden: true }, { desktop: false, top: 160 }, { sticky: false }, { desktop: false, sticky: false }]) {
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

test("mobile tabs reserve only whole slots when clipped and reclaim the More menu when labels fit", () => {
  const nav = { clientWidth: 349 };
  const scroller = { parentElement: nav, clientWidth: 297 };
  const styles = new Map();
  const track = {
    style: { removeProperty: key => styles.delete(key), setProperty: (key, value) => styles.set(key, value) },
    querySelectorAll: selector => {
      if (selector.endsWith("span")) return [];
      let left = 4;
      return [44, 79, 44, 44, 79, 66].map(offsetWidth => {
        const offsetLeft = left;
        left += offsetWidth + 2;
        return { offsetLeft, offsetWidth };
      });
    },
  };
  let overflow, resize, cleanup, previous;
  const scrollRef = { current: scroller }, trackRef = { current: track };
  const imports = {
    react: {
      useState: () => [false, next => { overflow = next; }],
      useEffect(apply, deps) {
        if (previous && deps.every((value, i) => value === previous[i])) return;
        cleanup?.();
        previous = deps;
        cleanup = apply();
      },
    },
    "react/jsx-runtime": jsx,
    "./WorkspaceTabs.module.css": { default: {} },
    "./AppSelect": { AppSelect: "AppSelect", SelectOption: "SelectOption" },
    "./WorkspaceTabIcon": { WorkspaceTabIcon: () => null },
    "./useWorkspaceTabIndicator": { useWorkspaceTabIndicator: () => ({ scrollRef, trackRef, indicatorRef: {} }) },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, require: name => imports[name],
    window: { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) },
    getComputedStyle: () => ({ columnGap: "2px" }),
    ResizeObserver: class {
      constructor(callback) { resize = callback; }
      observe() {}
      disconnect() { resize = undefined; }
    },
  });
  const render = tabs => exports.WorkspaceTabs({ id: "stock", value: "overview", label: "个股研究视图", tabs });
  render([]);
  assert.equal(overflow, true);
  assert.match(styles.get("--tab-column"), /\/ 3 /);
  scroller.clientWidth = 242;
  nav.clientWidth = 294;
  resize();
  assert.match(styles.get("--tab-column"), /\/ 2 /);
  // The rail alone is still too narrow but all six labels fit without the menu.
  scroller.clientWidth = 352;
  nav.clientWidth = 404;
  resize();
  assert.equal(overflow, false);
  assert.equal(styles.has("--tab-column"), false);
  // Review counts arrive after the initial render, without a viewport resize.
  nav.clientWidth = scroller.clientWidth = 296;
  const labels = ["复盘记录", "交易策略", "交易规则", "复盘洞察"];
  const tabs = labels.map(label => ({ id: label, label }));
  const buttons = labels.map((_, i) => ({ offsetLeft: 4 + 68 * i, offsetWidth: 66 }));
  track.querySelectorAll = selector => selector.endsWith("span") ? [] : buttons;
  render(tabs);
  assert.equal(overflow, false);
  buttons.forEach((button, i) => {
    button.offsetLeft = 4 + 88 * i;
    if (i < 3) button.offsetWidth = 86;
  });
  render(tabs.map((tab, i) => i < 3 ? { ...tab, count: 0 } : tab));
  assert.equal(overflow, true);
  cleanup();
  assert.equal(resize, undefined);
});
