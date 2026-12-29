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
