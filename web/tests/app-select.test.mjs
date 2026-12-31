import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import React, { createElement as h } from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const app = new URL("../app/", import.meta.url);
const code = ts.transpileModule(readFileSync(new URL("components/AppSelect.tsx", app), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const components = {};
vm.runInNewContext(code, {
  exports: components,
  require: name => ({ react: React, "react/jsx-runtime": jsx, "react-dom": {}, "./AppSelect.module.css": { default: {} } })[name],
});
const { AppSelect, SelectOption } = components;
const render = (props, ...items) => renderToStaticMarkup(h(AppSelect, {
  "aria-label": "观察窗口", onChange: assert.fail, ...props,
}, ...items));

test("application dropdowns do not render native pickers, including hidden fallbacks", () => {
  const files = readdirSync(app, { recursive: true }).filter(file => /\.[jt]sx?$/.test(file));
  assert.ok(files.includes("components/AppSelect.tsx"));
  const native = /<\s*(?:select|option|optgroup|datalist)\b|createElement\(\s*["'](?:select|datalist)["']/;
  assert.deepEqual(files.filter(file => native.test(readFileSync(new URL(file, app), "utf8"))), []);
});

test("the combobox keeps the chosen numeric value, nested labels and accessible form attributes", () => {
  const html = render({ value: 0, name: "window", id: "window-size", "aria-describedby": "hint" },
    h(SelectOption, { value: "" }, "全部"),
    h(React.Fragment, null, false, h(SelectOption, { value: 0 }, "本日 · ", 0), h(SelectOption, { value: 1 }, "次日")));
  assert.match(html, /<button [^>]*type="button"[^>]*role="combobox"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-describedby="hint"/);
  assert.match(html, /id="window-size"/);
  assert.match(html, />本日 · 0<\/span>/);
  assert.match(html, /<input type="hidden" name="window" value="0"/);
  assert.doesNotMatch(html, /次日|全部|aria-activedescendant|role="listbox"/);
});

test("empty and disabled menus are inoperable and overflow tabs retain their trigger label", () => {
  const choice = h(SelectOption, { value: "x", disabled: true }, "当前");
  assert.match(render({ value: "x" }, choice), /<button [^>]+disabled=""/);
  assert.match(render({ value: "" }), /暂无选项/);
  const overflow = render({ value: "x", triggerText: "更多", disabled: true }, choice);
  assert.match(overflow, /<button [^>]+disabled=""/);
  assert.match(overflow, />更多<\/span>/);
});

test("open lists consume page keys without committing, and blur or temporary disable clears the popup", () => {
  let menu = null;
  const refs = [], changes = [], exports = {};
  let cursor = 0;
  const hooks = {
    ...React,
    useId: () => "test",
    useLayoutEffect() {},
    useMemo: compute => compute(),
    useRef: initial => refs[cursor++] ??= { current: initial },
    useState: () => [menu, next => { menu = next; }],
  };
  vm.runInNewContext(code, {
    exports, document: { body: {} },
    require: name => ({
      react: hooks, "react/jsx-runtime": jsx, "react-dom": { createPortal: element => element },
      "./AppSelect.module.css": { default: {} },
    })[name],
  });
  const children = Array.from({ length: 7 }, (_, i) => h(SelectOption, { key: i, value: i, disabled: i === 2 }, String(i)));
  function button(disabled = false) {
    cursor = 0;
    const tree = exports.AppSelect({ value: 0, children, disabled, onChange: event => changes.push(event.target.value) });
    const [trigger, , list] = tree.props.children;
    trigger.props.ref.current = { focus() {}, closest: () => null };
    if (list) list.props.ref.current = { clientHeight: 132, children: children.map(() => ({ clientHeight: 44 })) };
    return trigger.props;
  }
  function press(key, handled = true) {
    let prevented = false;
    button().onKeyDown({ key, nativeEvent: {}, stopPropagation() {}, preventDefault() { prevented = true; } });
    assert.equal(prevented, handled);
    return button()["aria-activedescendant"];
  }
  press("PageDown", false);
  press("Enter");
  assert.equal(press("PageDown"), "test-4");
  assert.equal(press("PageDown"), "test-6");
  assert.equal(press("PageUp"), "test-3");
  assert.equal(press("PageUp"), "test-0");
  button().onBlur();
  assert.equal(button()["aria-expanded"], false);
  press("End");
  button(true);
  assert.equal(button()["aria-expanded"], false);
  assert.deepEqual(changes, []);
  press("End");
  press("Enter");
  assert.deepEqual(changes, ["6"]);
});
