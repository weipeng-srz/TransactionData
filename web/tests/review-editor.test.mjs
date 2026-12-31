import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import * as journal from "../app/lib/tradingJournal.ts";
import * as security from "../app/lib/security.ts";
import * as reviewQuotes from "../app/features/review/useReviewQuotes.ts";
import * as reviewTags from "../app/features/review/reviewTags.ts";

const source = readFileSync(new URL("../app/features/review/ReviewEditor.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const validationSource = readFileSync(new URL("../app/features/review/reviewValidation.ts", import.meta.url), "utf8");
const validationExports = {};
vm.runInNewContext(ts.transpileModule(validationSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, {
  exports: validationExports,
  require(name) { if (name === "../../lib/tradingJournal") return journal; throw new Error(name); },
});

function editor(initialEntry, initialRules = [], clock = Date) {
  const slots = [];
  const changes = [];
  const saved = [];
  const focused = [];
  const scrolled = [];
  const controls = [];
  const form = { current: { querySelectorAll: () => controls } };
  let cursor = 0;
  const props = {
    entry: initialEntry, rules: initialRules, strategies: [], errors: [],
    tagInputs: reviewTags.emptyTagInputs,
    onTagInputsChange(next) { props.tagInputs = next; },
    onChange(next) { changes.push(next); props.entry = next; },
    onSave(complete) { saved.push(complete); },
    onCancel() {}, onDeriveRule() {}, onCreateRule() {},
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, Date: clock,
    require(name) {
      if (name === "react/jsx-runtime") return jsxRuntime;
      if (name === "../../components/AppSelect") return { AppSelect: "AppSelect", SelectOption: "SelectOption" };
      if (name.endsWith(".css")) return { default: new Proxy({}, { get: (_, key) => key }) };
      if (name === "../../lib/tradingJournal") return journal;
      if (name === "../../lib/security") return security;
      if (name === "./reviewValidation") return validationExports;
      if (name === "./reviewTags") return reviewTags;
      if (name === "./useReviewQuotes") return reviewQuotes;
      if (name === "react") return {
        cloneElement: React.cloneElement,
        useState(initial) {
          const index = cursor++;
          if (!(index in slots)) slots[index] = initial;
          return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
        },
        useId: () => "test-editor",
        useRef: () => form,
        useEffect() {},
      };
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  return { props, changes, saved, focused, scrolled, controls, render() {
    cursor = 0;
    const tree = exports.default(props);
    const nativeControls = nodes(tree, (node) => typeof node.type === "function" && node.props?.name)
      .flatMap((node) => nodes(node.type(node.props), (child) => ["input", "AppSelect", "textarea"].includes(child.type)));
    nativeControls.push(...nodes(tree, (node) => node.type === "input" && ["tagInput", "mistakeInput"].includes(node.props.name)));
    const oldControls = new Map(controls.map((control) => [control.dataset.field, control]));
    controls.splice(0, controls.length, ...nativeControls.map((node) => ({
      ...oldControls.get(node.props.name), dataset: { field: node.props.name }, validity: oldControls.get(node.props.name)?.validity ?? { badInput: false },
      focus(options) { focused.push({ field: node.props.name, options }); },
      scrollIntoView(options) { scrolled.push({ field: node.props.name, options }); },
    })));
    return tree;
  } };
}

function nodes(node, predicate) {
  if (!node || typeof node !== "object") return [];
  return [...(predicate(node) ? [node] : []), ...React.Children.toArray(node.props?.children).flatMap((child) => nodes(child, predicate))];
}

function text(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return React.Children.toArray(node?.props?.children).map(text).join("");
}

function field(tree, label) {
  const match = nodes(tree, (node) => node.props?.label === label)[0];
  assert.ok(match, `Expected editor field: ${label}`);
  const control = nodes(match, (node) => ["input", "AppSelect", "textarea"].includes(node.type))[0];
  assert.ok(control, `Expected control for: ${label}`);
  return control;
}

function button(tree, label) {
  const match = nodes(tree, (node) => node.type === "button" && (node.props["aria-label"] ?? text(node)) === label)[0];
  assert.ok(match, `Expected button: ${label}`);
  return match;
}

function validEntry(overrides = {}) {
  return {
    ...journal.createReviewEntry("2026-10-13", { code: "600519", name: "贵州茅台", market: "CN" }),
    title: "确认后入场", thesis: "回踩支撑后量缩", lesson: "等待确认再执行", nextAction: "跌破支撑则退出",
    operation: "buy", operationPrice: 100, entryPrice: 98, entryDate: "2026-10-13", quantity: 100,
    ...overrides,
  };
}

function validRule(overrides = {}) {
  return { ...journal.createTradingRule(), title: "等待回踩", condition: "突破后量缩回踩", action: "确认支撑后入场", invalidation: "跌破支撑则放弃", ...overrides };
}

function addRule(harness, ruleId) {
  const select = nodes(harness.render(), (node) => node.type === "AppSelect" && node.props.id === "test-editor-rule")[0];
  select.props.onChange({ target: { value: ruleId } });
  button(harness.render(), "加入检查").props.onClick();
}

for (const kind of ["trade", "observation"]) {
  test(`${kind} records update operation price independently from trade entry price and preserve clearing`, () => {
    const original = validEntry({ kind });
    const harness = editor(original);
    field(harness.render(), "本次操作").props.onChange({ target: { value: kind === "trade" ? "sell" : "observe" } });
    field(harness.render(), "操作时价格（元）").props.onChange({ target: { value: "123.45" } });
    assert.equal(harness.props.entry.operationPrice, 123.45);
    assert.equal(harness.props.entry.operation, kind === "trade" ? "sell" : "observe");
    assert.equal(harness.props.entry.entryPrice, 98, "post-operation comparison must not overwrite trade cost");
    assert.equal(original.operationPrice, 100, "controlled edits must not mutate the supplied record");
    assert.equal(nodes(harness.render(), (node) => node.props?.label === "实际入场均价（元）").length, kind === "trade" ? 1 : 0);
    field(harness.render(), "操作时价格（元）").props.onChange({ target: { value: "" } });
    assert.equal(harness.props.entry.operationPrice, null, "an empty input must not become a fabricated zero price");
    assert.match(journal.validateReviewEntry(harness.props.entry, true).join(" "), /操作时价格/);
  });
}

test("adding a rule captures its wording and version without exposing retired rules or rewriting old checks", () => {
  const rule = validRule({ status: "active", version: 3 });
  const retired = validRule({ id: "retired-rule", status: "retired", title: "旧规则" });
  const harness = editor(validEntry(), [rule, retired]);
  const picker = nodes(harness.render(), (node) => node.type === "AppSelect" && node.props.id === "test-editor-rule")[0];
  assert.ok(!nodes(picker, (node) => node.type === "SelectOption").some((node) => node.props.value === retired.id));
  addRule(harness, rule.id);
  const snapshot = harness.props.entry.ruleChecks[0];
  const expected = JSON.stringify(journal.snapshotTradingRule(rule));
  assert.equal(JSON.stringify(snapshot), expected);
  harness.props.rules = [{ ...rule, version: 4, title: "修订后的规则", condition: "新的触发条件", action: "新的动作" }, retired];
  const tree = harness.render();
  assert.equal(JSON.stringify(harness.props.entry.ruleChecks[0]), expected);
  const card = nodes(tree, (node) => node.type === "article")[0];
  assert.match(text(card), /等待回踩/);
  assert.match(text(card), /v3/);
  assert.match(text(card), /突破后量缩回踩/);
  assert.ok(!text(card).includes("新的触发条件"));
  const updatedPicker = nodes(tree, (node) => node.type === "AppSelect" && node.props.id === "test-editor-rule")[0];
  assert.ok(!nodes(updatedPicker, (node) => node.type === "SelectOption").some((node) => node.props.value === rule.id), "a selected rule cannot be added twice");
});

test("pending and broken rule checks retain user input and require an explicit result and reason", () => {
  const rule = validRule();
  const harness = editor(validEntry(), [rule]);
  addRule(harness, rule.id);
  const pendingSnapshot = harness.props.entry.ruleChecks[0];
  assert.match(journal.validateReviewEntry(harness.props.entry, true).join(" "), /逐条评价/);
  const resultPicker = (tree) => nodes(tree, (node) => node.type === "AppSelect" && nodes(node, (option) => option.type === "SelectOption" && option.props.value === "broken").length > 0)[0];
  resultPicker(harness.render()).props.onChange({ target: { value: "broken" } });
  assert.equal(harness.props.entry.ruleChecks[0].result, "broken");
  assert.equal(pendingSnapshot.result, "pending", "updates must preserve previous snapshots");
  assert.match(journal.validateReviewEntry(harness.props.entry, true).join(" "), /原因/);
  const note = nodes(harness.render(), (node) => node.type === "textarea" && node.props.placeholder?.startsWith("用具体行为说明"))[0];
  note.props.onChange({ target: { value: "回踩前追高，下一次等待收盘确认" } });
  assert.equal(harness.props.entry.ruleChecks[0].note, "回踩前追高，下一次等待收盘确认");
  assert.deepEqual(journal.validateReviewEntry(harness.props.entry, true), []);
  for (const result of ["followed", "na"]) {
    resultPicker(harness.render()).props.onChange({ target: { value: result } });
    assert.equal(harness.props.entry.ruleChecks[0].result, result);
    assert.deepEqual(journal.validateReviewEntry(harness.props.entry, true), []);
  }
});

test("save draft and complete review use separate callbacks and saving prevents duplicate form submission", () => {
  const harness = editor(validEntry());
  const tree = harness.render();
  assert.equal(tree.type, "form");
  assert.equal(tree.props.noValidate, true, "draft saving must not be blocked by native required validation");
  const draftButton = button(tree, "保存草稿");
  assert.equal(draftButton.props.type, "button");
  draftButton.props.onClick();
  let prevented = false;
  tree.props.onSubmit({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(harness.saved, [false, true]);
  assert.equal(button(tree, "完成复盘").props.type, "submit");
  harness.props.saving = true;
  const savingTree = harness.render();
  const savingButtons = nodes(savingTree, (node) => node.type === "button" && text(node) === "保存中…");
  assert.equal(savingButtons.length, 2);
  assert.ok(savingButtons.every((node) => node.props.disabled));
  savingTree.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(harness.saved, [false, true]);
});

test("errors remain accessible while filled reviews can derive rules and research links use the selected market", () => {
  const harness = editor(validEntry({ code: "AAPL", market: "US" }));
  let derived = 0;
  let cancelled = 0;
  harness.props.onDeriveRule = () => { derived += 1; };
  harness.props.onCancel = () => { cancelled += 1; };
  harness.props.errors = ["请逐条评价关联规则的执行情况"];
  const tree = harness.render();
  const alert = nodes(tree, (node) => node.props?.role === "alert")[0];
  assert.equal(alert.props.tabIndex, -1);
  assert.match(text(alert), /请逐条评价关联规则的执行情况/);
  const researchLink = nodes(tree, (node) => node.type === "a" && node.props.href.startsWith("/?stock="))[0];
  assert.equal(new URL(researchLink.props.href, "https://example.test").searchParams.get("stock"), "US:AAPL");
  assert.equal(researchLink.props.target, "_blank");
  const derive = nodes(tree, (node) => node.type === "button" && text(node).startsWith("提炼交易规则"))[0];
  assert.equal(derive.props.disabled, false);
  derive.props.onClick();
  button(tree, "取消编辑").props.onClick();
  assert.equal(derived, 1);
  assert.equal(cancelled, 1);
  harness.props.entry = { ...harness.props.entry, nextAction: "" };
  assert.equal(nodes(harness.render(), (node) => node.type === "button" && text(node).startsWith("提炼交易规则"))[0].props.disabled, true);
});

test("strategy selection adds only missing usable rules and keeps historical wording, outcomes and notes intact", () => {
  const existingRule = validRule({ id: "existing", status: "active", version: 1 });
  const oldCheck = { ...journal.snapshotTradingRule(existingRule), result: "followed", note: "按原计划执行" };
  const testingRule = validRule({ id: "testing", status: "testing", title: "测试中的仓位规则" });
  const activeRule = validRule({ id: "active", status: "active", title: "执行中的退出规则" });
  const retiredRule = validRule({ id: "retired", status: "retired" });
  const unrelatedRule = validRule({ id: "unrelated", status: "active" });
  const harness = editor(validEntry({ ruleChecks: [oldCheck] }), [
    { ...existingRule, title: "已修改的现行名称", condition: "修订条件", version: 4 },
    testingRule, activeRule, retiredRule, unrelatedRule,
  ]);
  harness.props.strategies = [{
    id: "strategy-1", name: "趋势回踩策略", description: "趋势向上，等待缩量回踩。", status: "active",
    ruleIds: ["existing", "testing", "active", "retired", "missing", "testing"],
    createdAt: "2026-10-13T00:00:00.000Z", updatedAt: "2026-10-13T00:00:00.000Z",
  }];
  field(harness.render(), "选择交易策略").props.onChange({ target: { value: "strategy-1" } });
  assert.equal(harness.props.entry.strategyId, "strategy-1");
  assert.equal(harness.props.entry.setup, "趋势回踩策略");
  assert.equal(harness.props.entry.ruleChecks.length, 3);
  assert.equal(harness.props.entry.ruleChecks[0], oldCheck, "the historical check must not be replaced with the current rule");
  assert.equal(harness.props.entry.ruleChecks[0].ruleVersion, 1);
  assert.equal(harness.props.entry.ruleChecks[0].note, "按原计划执行");
  assert.deepEqual(Array.from(harness.props.entry.ruleChecks, (check) => check.ruleId), ["existing", "testing", "active"]);
  assert.ok(harness.props.entry.ruleChecks.slice(1).every((check) => check.result === "pending" && check.note === ""));
  field(harness.render(), "选择交易策略").props.onChange({ target: { value: "strategy-1" } });
  assert.equal(harness.props.entry.ruleChecks.length, 3, "selecting the same strategy cannot duplicate checks");
  harness.props.strategies = [{ ...harness.props.strategies[0], name: "后来改名的策略" }];
  assert.equal(field(harness.render(), "本次策略名称 / 交易形态").props.value, "趋势回踩策略", "current strategy names must not rewrite the recorded setup");
});

test("clearing strategy keeps snapshots and custom setup while archived strategies remain history-only", () => {
  const rule = validRule();
  const oldCheck = journal.snapshotTradingRule(rule);
  const harness = editor(validEntry({ strategyId: "archived", setup: "历史突破策略", ruleChecks: [oldCheck] }), [rule]);
  harness.props.strategies = [
    { id: "archived", name: "历史突破策略", description: "", status: "archived", ruleIds: [rule.id], createdAt: "2026-10-13T00:00:00.000Z", updatedAt: "2026-10-13T00:00:00.000Z" },
    { id: "other-archived", name: "其他停用策略", description: "", status: "archived", ruleIds: [], createdAt: "2026-10-13T00:00:00.000Z", updatedAt: "2026-10-13T00:00:00.000Z" },
  ];
  const strategyPicker = field(harness.render(), "选择交易策略");
  const options = nodes(strategyPicker, (node) => node.type === "SelectOption");
  assert.equal(options.find((node) => node.props.value === "archived").props.disabled, true);
  assert.ok(!options.some((node) => node.props.value === "other-archived"));
  strategyPicker.props.onChange({ target: { value: "" } });
  assert.equal(harness.props.entry.strategyId, "");
  assert.equal(harness.props.entry.setup, "历史突破策略");
  assert.equal(harness.props.entry.ruleChecks[0], oldCheck);
  const changesBefore = harness.changes.length;
  field(harness.render(), "选择交易策略").props.onChange({ target: { value: "archived" } });
  assert.equal(harness.changes.length, changesBefore, "disabled strategies cannot be added by a stale selection event");
  field(harness.render(), "本次策略名称 / 交易形态").props.onChange({ target: { value: "自定义观察形态" } });
  assert.equal(harness.props.entry.setup, "自定义观察形态");
  assert.equal(harness.props.entry.ruleChecks[0], oldCheck);
});

test("custom rule creation is available directly from an incomplete review and disabled during saving", () => {
  const harness = editor(validEntry({ lesson: "", nextAction: "" }));
  let requested = 0;
  harness.props.onCreateRule = () => { requested += 1; };
  const create = button(harness.render(), "＋ 自定义交易规则");
  assert.equal(create.props.type, "button");
  assert.equal(create.props.disabled, false);
  create.props.onClick();
  assert.equal(requested, 1);
  assert.deepEqual(harness.saved, [], "the parent owns draft persistence and returning the new rule snapshot");
  harness.props.saving = true;
  assert.equal(button(harness.render(), "＋ 自定义交易规则").props.disabled, true);
});

function renderedField(tree, name) {
  const wrapper = nodes(tree, (node) => typeof node.type === "function" && node.props?.name === name)[0];
  assert.ok(wrapper, `Expected named field: ${name}`);
  return wrapper.type(wrapper.props);
}

function renderedControl(tree, name) {
  return nodes(renderedField(tree, name), (node) => ["input", "AppSelect", "textarea"].includes(node.type))[0];
}

test("completion highlights required controls, focuses the first in reading order, and clears corrected errors immediately", () => {
  const harness = editor(validEntry({ title: "", operationPrice: null, thesis: "", lesson: "", nextAction: "" }));
  harness.render().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(harness.saved, []);
  assert.equal(harness.focused[0].field, "title");
  assert.equal(harness.scrolled[0].field, "title");
  assert.equal(harness.scrolled[0].options.block, "center");
  let tree = harness.render();
  for (const name of ["title", "operationPrice", "thesis", "lesson", "nextAction"]) {
    const control = renderedControl(tree, name);
    assert.equal(control.props["aria-invalid"], true);
    assert.equal(control.props["aria-required"], true);
    assert.equal(control.props.name, name);
    assert.equal(control.props["data-field"], name);
    assert.ok(control.props["aria-describedby"].includes(`${control.props.id}-error`));
    assert.ok(nodes(renderedField(tree, name), (node) => node.props?.id === `${control.props.id}-error`).length);
  }
  field(tree, "复盘标题").props.onChange({ target: { value: "补充后的复盘" } });
  tree = harness.render();
  assert.equal(renderedControl(tree, "title").props["aria-invalid"], undefined);
  assert.equal(renderedControl(tree, "operationPrice").props["aria-invalid"], true);
  tree.props.onSubmit({ preventDefault() {} });
  assert.equal(harness.focused.at(-1).field, "operationPrice", "subsequent submissions advance to the next missing field");
});

test("drafts allow missing completion-only fields while invalid values still locate their controls", () => {
  const harness = editor(validEntry({ title: "", thesis: "", lesson: "", nextAction: "", operationPrice: null, fees: -1 }));
  button(harness.render(), "保存草稿").props.onClick();
  assert.deepEqual(harness.saved, []);
  assert.equal(harness.focused.at(-1).field, "fees");
  assert.equal(renderedControl(harness.render(), "title").props["aria-invalid"], undefined);
  field(harness.render(), "交易总费用（元）").props.onChange({ target: { value: "0" } });
  assert.equal(renderedControl(harness.render(), "fees").props["aria-invalid"], undefined);
  button(harness.render(), "保存草稿").props.onClick();
  assert.deepEqual(harness.saved, [false]);
});

test("bad native numeric input is rejected even when an optional controlled value is empty", () => {
  const harness = editor(validEntry({ targetPrice: null }));
  let tree = harness.render();
  harness.controls.find((control) => control.dataset.field === "targetPrice").validity.badInput = true;
  button(tree, "保存草稿").props.onClick();
  assert.deepEqual(harness.saved, []);
  assert.equal(harness.focused.at(-1).field, "targetPrice");
  tree = harness.render();
  assert.equal(renderedControl(tree, "targetPrice").props["aria-invalid"], true);
  tree.props.onChangeCapture({ target: { name: "targetPrice" } });
  harness.controls.find((control) => control.dataset.field === "targetPrice").validity.badInput = false;
  field(harness.render(), "计划目标价").props.onChange({ target: { value: "110" } });
  button(harness.render(), "保存草稿").props.onClick();
  assert.deepEqual(harness.saved, [false]);
});

test("rule errors are keyed per rule and move from pending results to the missing violation reason", () => {
  const checks = ["first-rule", "second-rule"].map((id) => journal.snapshotTradingRule(validRule({ id })));
  const harness = editor(validEntry({ ruleChecks: checks }));
  harness.render().props.onSubmit({ preventDefault() {} });
  assert.equal(harness.focused.at(-1).field, "ruleChecks.first-rule.result");
  let control = renderedControl(harness.render(), "ruleChecks.first-rule.result");
  const label = renderedField(harness.render(), "ruleChecks.first-rule.result");
  assert.equal(control.type, "AppSelect");
  assert.equal(label.props.htmlFor, control.props.id);
  assert.equal(control.props.name, "ruleChecks.first-rule.result");
  assert.equal(control.props["data-field"], control.props.name);
  assert.equal(control.props["aria-required"], true);
  assert.equal(control.props["aria-invalid"], true);
  assert.equal(control.props["aria-describedby"], control.props.id + "-error");
  assert.ok(nodes(label, node => node.props.id === control.props["aria-describedby"]).length);
  control.props.onChange({ target: { value: "broken" } });
  harness.render().props.onSubmit({ preventDefault() {} });
  assert.equal(harness.focused.at(-1).field, "ruleChecks.first-rule.note");
  control = renderedControl(harness.render(), "ruleChecks.first-rule.note");
  assert.equal(control.props["aria-invalid"], true);
  control.props.onChange({ target: { value: "提前入场，未等确认" } });
  harness.render().props.onSubmit({ preventDefault() {} });
  assert.equal(harness.focused.at(-1).field, "ruleChecks.second-rule.result");
  renderedControl(harness.render(), "ruleChecks.second-rule.result").props.onChange({ target: { value: "followed" } });
  harness.render().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(harness.saved, [true]);
});

test("domain date, pairing, numeric, code and text errors all map to an editable field", () => {
  const cases = [
    [{ date: "2026-02-30" }, "date"], [{ entryDate: "not-a-date" }, "entryDate"],
    [{ exitDate: "2026-10-01" }, "exitDate"], [{ reviewDate: "2026-10-01" }, "reviewDate"],
    [{ date: "2999-01-01" }, "date"], [{ entryDate: "2999-01-01" }, "entryDate"],
    [{ exitPrice: 110, exitDate: "" }, "exitDate"], [{ exitPrice: null, exitDate: "2026-10-13" }, "exitPrice"],
    [{ code: "invalid" }, "code"], [{ entryPrice: Number.NaN }, "entryPrice"],
    [{ plannedEntry: Infinity }, "plannedEntry"], [{ title: "t".repeat(301) }, "title"],
    [{ marketContext: "x".repeat(20001) }, "marketContext"],
  ];
  for (const [override, expectedField] of cases) {
    const result = validationExports.reviewValidation(validEntry(override), true);
    assert.ok(result.fields[expectedField], `Expected ${expectedField} for ${Object.keys(override).join(",")}`);
    assert.ok(result.errors.length > 0);
  }
});

test("all record fields expose independent accessible names and saving locks the whole editor", () => {
  const harness = editor(validEntry());
  let tree = harness.render();
  const wrappers = nodes(tree, (node) => typeof node.type === "function" && node.props?.label);
  const names = wrappers.map((wrapper) => renderedControl(tree, wrapper.props.name).props.name);
  assert.equal(names.length, new Set(names).size);
  assert.ok(names.every(Boolean));
  harness.props.saving = true;
  tree = harness.render();
  const fieldset = nodes(tree, (node) => node.type === "fieldset" && node.props.className === "formBody")[0];
  assert.equal(fieldset.props.disabled, true);
});

for (const action of ["create", "derive"]) {
  test(`${action} rule navigation validates and focuses invalid draft fields before asking the parent to save`, () => {
    const harness = editor(validEntry({ code: "600" }));
    let navigated = 0;
    harness.props[action === "create" ? "onCreateRule" : "onDeriveRule"] = () => { navigated += 1; };
    const actionButton = (tree) => action === "create" ? button(tree, "＋ 自定义交易规则") : nodes(tree, (node) => node.type === "button" && text(node).startsWith("提炼交易规则"))[0];
    actionButton(harness.render()).props.onClick();
    assert.equal(navigated, 0);
    assert.equal(harness.focused.at(-1).field, "code");
    assert.equal(renderedControl(harness.render(), "code").props["aria-invalid"], true);
    field(harness.render(), "股票代码").props.onChange({ target: { value: "600519" } });
    actionButton(harness.render()).props.onClick();
    assert.equal(navigated, 1);
    assert.deepEqual(harness.saved, [], "only the parent rule flow should persist its source record");
  });
}

test("rule creation preserves completion requirements when editing a completed record", () => {
  const harness = editor(validEntry({ status: "complete", title: "" }));
  let navigated = 0;
  harness.props.onCreateRule = () => { navigated += 1; };
  button(harness.render(), "＋ 自定义交易规则").props.onClick();
  assert.equal(navigated, 0);
  assert.equal(harness.focused.at(-1).field, "title");
  assert.equal(renderedControl(harness.render(), "title").props["aria-invalid"], true);
});

const freshQuote = { price: 1500, updatedAt: "2026-10-13 14:59:00 北京时间", asOfDate: "2026-10-13", asOfTime: "14:59:00" };
class AtClose extends Date { constructor() { super("2026-10-13T07:00:00.000Z"); } }

test("quick observations explain qualitative completion and require an explicit choice and a reason", () => {
  const entry = { ...journal.createReviewEntry("2026-10-13", { market: "US", code: "AAPL", name: "苹果" }),
    thesis: "核实公告原文", lesson: "先核对时点", nextAction: "回看披露" };
  const h = editor(entry);
  h.props.quickStart = true;
  const toggle = (tree) => nodes(tree, node => node.type === "input" && node.props.type === "checkbox")[0];
  button(h.render(), "快速观察").props.onClick();
  assert.match(text(h.render()), /无价格也能保存草稿.*仅定性复核.*说明原因/);
  button(h.render(), "完整填写").props.onClick();
  h.render().props.onSubmit({ preventDefault() {} });
  assert.equal(h.focused.at(-1).field, "operationPrice");
  assert.equal(toggle(h.render()).props.checked, false);
  toggle(h.render()).props.onChange({ target: { checked: true } });
  assert.equal(h.props.entry.qualitativeReason, "");
  button(h.render(), "保存草稿").props.onClick();
  h.render().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(h.saved, [false]);
  assert.equal(h.focused.at(-1).field, "qualitativeReason");
  field(h.render(), "不记录价格的原因").props.onChange({ target: { value: "观察时无可靠报价" } });
  h.render().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(h.saved, [false, true]);
  assert.equal(h.props.entry.code, "AAPL");
  assert.equal(h.props.entry.operationPrice, null);
  const saved = journal.parseJournal({ ...journal.emptyJournal(), entries: [{ ...h.props.entry, status: "complete" }] }).entries[0];
  const reopened = editor(saved);
  assert.equal(toggle(reopened.render()).props.checked, true);
  assert.equal(field(reopened.render(), "不记录价格的原因").props.value, "观察时无可靠报价");
  toggle(reopened.render()).props.onChange({ target: { checked: false } });
  field(reopened.render(), "操作时价格（美元）").props.onChange({ target: { value: "102.25" } });
  assert.equal(reopened.props.entry.operationPrice, 102.25);
  assert.equal("qualitativeReason" in reopened.props.entry, false);
  assert.equal(toggle(reopened.render()), undefined);
  for (const [label, value] of [["股票代码", "NVDA"], ["操作 / 观察日期", "2026-10-12"], ["记录类型", "trade"]]) {
    const changed = editor(saved);
    field(changed.render(), label).props.onChange({ target: { value } });
    assert.equal("qualitativeReason" in changed.props.entry, false);
    changed.render().props.onSubmit({ preventDefault() {} });
    assert.equal(changed.focused.at(-1).field, "operationPrice");
    assert.deepEqual(changed.saved, []);
  }
});

test("quick observation carries quote time and text into the very same draft, but never into a fill", () => {
  const stock = journal.createReviewEntry("2026-10-13", { code: "600519", name: "贵州茅台", market: "CN" });
  const quick = editor(stock, [], AtClose);
  let saved;
  Object.assign(quick.props, {
    quickStart: true, observationDate: stock.date, quote: freshQuote,
    onQuickSave: (next) => { saved = next; },
  });
  button(quick.render(), "快速观察").props.onClick();
  const note = nodes(quick.render(), (node) => node.type === "textarea")[0];
  note.props.onChange({ target: { value: "观察财报后量价变化" } });
  quick.render().props.onSubmit({ preventDefault() {} });
  assert.equal(saved.id, stock.id);
  assert.equal(saved.kind, "observation");
  assert.equal(saved.thesis, "观察财报后量价变化");
  assert.equal(saved.operationPrice, 1500);
  assert.equal(saved.quoteTime, quick.props.quote.updatedAt);
  assert.equal(saved.quoteRecordedAt, "2026-10-13T07:00:00.000Z");
  assert.equal(journal.parseJournal({ ...journal.emptyJournal(), entries: [saved] }).entries[0].id, stock.id);
  const trade = editor(stock);
  trade.props.quickStart = true;
  trade.props.quote = quick.props.quote;
  button(trade.render(), "记录成交").props.onClick();
  assert.equal(trade.props.entry.operation, "buy");
  assert.equal(trade.props.entry.operationPrice, null);
  assert.equal(button(trade.render(), "确认并继续填写").props.disabled, true);
});

test("quick trade restores manual fills only for the same instrument and date", () => {
  const h = editor(journal.createReviewEntry("2026-10-13"));
  h.props.quickStart = true;
  const choose = label => button(h.render(), label).props.onClick();
  const change = (label, value) => {
    const row = nodes(h.render(), n => n.type === "label" && text(n).startsWith(label))[0];
    const control = nodes(row, n => n.type === "input" || n.type === "AppSelect")[0];
    control.props.onChange({ target: { value } });
  };
  choose("记录成交");
  change("股票代码", "600519");
  change("成交类型", "reduce");
  change("数量", "200");
  change("本次成交价", "15.25");
  choose("快速观察");
  assert.equal(h.props.entry.operationPrice, null);
  assert.equal(h.props.entry.quantity, null);
  choose("记录成交");
  assert.equal(h.props.entry.operation, "reduce");
  assert.equal(h.props.entry.quantity, 200);
  assert.equal(h.props.entry.operationPrice, 15.25);
  for (const [label, value] of [["股票代码", "000001"], ["观察日期", "2026-10-12"], ["市场", "US"]]) {
    change("成交类型", "sell");
    change("数量", "100");
    change("本次成交价", "8.50");
    choose("快速观察");
    change(label, value);
    choose("记录成交");
    assert.equal(h.props.entry.operation, "buy");
    assert.equal(h.props.entry.quantity, null);
    assert.equal(h.props.entry.operationPrice, null);
  }
});

test("sticky validation jump follows corrections without attempting a second submission", () => {
  const harness = editor(validEntry({ operationPrice: null, lesson: "" }));
  harness.render().props.onSubmit({ preventDefault() {} });
  assert.equal(harness.focused.at(-1).field, "operationPrice");
  field(harness.render(), "操作时价格（元）").props.onChange({ target: { value: "102" } });
  button(harness.render(), "定位待检查项 · 剩余 1 项").props.onClick();
  assert.equal(harness.focused.at(-1).field, "lesson");
  assert.deepEqual(harness.saved, []);
  field(harness.render(), "核心经验").props.onChange({ target: { value: "等待回踩" } });
  assert.doesNotMatch(text(harness.render()), /定位待检查项/);
});

test("observations hide empty trade metrics and explain when automatic pricing is unavailable", () => {
  const harness = editor(validEntry({ kind: "observation", operation: "observe", operationPrice: null }));
  assert.equal(nodes(harness.render(), node => node.props?.["aria-label"] === "交易计算结果").length, 0);
  const quick = editor(validEntry({ operationPrice: null }));
  Object.assign(quick.props, { quickStart: true, observationDate: quick.props.entry.date, unavailableQuoteTime: "2026-10-12 15:00 北京时间" });
  button(quick.render(), "快速观察").props.onClick();
  assert.match(text(quick.render()), /暂不填价.*2026-10-12/);
  quick.render().props.onSubmit({ preventDefault() {} });
  assert.equal(quick.props.entry.operationPrice, null);
  assert.equal(quick.props.entry.quoteTime, undefined);
});

test("both quick save and opening the full form recheck age without a refresh or another render", () => {
  for (const full of [false, true]) {
    let now = "2026-10-13T02:00:10.000Z";
    const h = editor(validEntry({ operationPrice: null }), [], class extends Date { constructor() { super(now); } });
    Object.assign(h.props, { quickStart: true, observationDate: h.props.entry.date, quote: {
      ...freshQuote, asOfTime: "10:00:00", updatedAt: "2026-10-13 10:00:00 北京时间",
    } });
    button(h.render(), "快速观察").props.onClick();
    const form = h.render();
    assert.match(text(form), /参考价 1500/);
    now = "2026-10-13T02:02:01.000Z";
    if (full) button(form, "完整填写").props.onClick();
    else form.props.onSubmit({ preventDefault() {} });
    assert.equal(h.props.entry.operationPrice, null);
    assert.equal(h.props.entry.quoteTime, undefined);
    assert.equal(h.props.entry.quoteRecordedAt, undefined);
    assert.ok(h.props.entry.thesis);
  }
});

test("changing the stock after quick observation drops the captured price, source time and previous name", () => {
  const entry = validEntry({ operationPrice: null });
  const harness = editor(entry, [], AtClose);
  Object.assign(harness.props, { quickStart: true, observationDate: entry.date, quote: freshQuote });
  button(harness.render(), "快速观察").props.onClick();
  button(harness.render(), "完整填写").props.onClick();
  assert.equal(harness.props.entry.operationPrice, 1500);
  field(harness.render(), "股票代码").props.onChange({ target: { value: "000001" } });
  const updated = harness.props.entry;
  assert.equal(updated.code, "000001");
  assert.equal(updated.name, "");
  assert.equal(updated.quoteTime, undefined);
  assert.equal(updated.quoteRecordedAt, undefined);
  assert.equal(updated.operationPrice, null);
  assert.equal(journal.priceChange(updated.operationPrice, 15), null);
  harness.render().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(harness.saved, []);
  assert.equal(harness.focused.at(-1).field, "operationPrice");
  assert.equal(updated.thesis, entry.thesis);
  assert.equal(entry.name, "贵州茅台");
});

test("changing market or date invalidates automatic observations without erasing manual prices", () => {
  const observation = validEntry({ kind: "observation", operation: "observe", operationPrice: 1500, quoteTime: "2026-10-13 15:00 北京时间" });
  for (const [label, value] of [["交易市场", "US"], ["操作 / 观察日期", "2026-10-12"]]) {
    const harness = editor(observation);
    field(harness.render(), label).props.onChange({ target: { value } });
    assert.equal(harness.props.entry.operationPrice, null);
    assert.equal(harness.props.entry.quoteTime, undefined);
    assert.equal(harness.props.entry.name, label === "交易市场" ? "" : observation.name);
  }
  const manual = editor(observation);
  field(manual.render(), "股票代码").props.onChange({ target: { value: observation.code } });
  assert.equal(manual.props.entry.quoteTime, observation.quoteTime);
  field(manual.render(), "操作时价格（元）").props.onChange({ target: { value: "18.75" } });
  assert.equal(manual.props.entry.quoteTime, undefined);
  field(manual.render(), "股票代码").props.onChange({ target: { value: "000001" } });
  assert.equal(manual.props.entry.operationPrice, 18.75);
  assert.equal(manual.props.entry.entryPrice, observation.entryPrice);
  assert.equal(manual.props.entry.name, "");
});

test("an observation hides execution-only fields without trapping invalid values, and switching back can restore the trade", () => {
  const harness = editor(validEntry({ quantity: 0, fees: -1, operation: "reduce" }));
  const change = value => field(harness.render(), "记录类型").props.onChange({ target: { value } });
  change("observation");
  assert.equal(harness.props.entry.quantity, null);
  assert.equal(harness.props.entry.fees, null);
  assert.equal(harness.props.entry.entryPrice, null);
  assert.equal(harness.props.entry.entryDate, "");
  assert.deepEqual(journal.validateReviewEntry(harness.props.entry, false), []);
  change("trade");
  assert.equal(harness.props.entry.quantity, 0);
  assert.equal(harness.props.entry.fees, -1);
  assert.equal(harness.props.entry.operation, "reduce");
  change("observation");
  field(harness.render(), "股票代码").props.onChange({ target: { value: "000001" } });
  change("trade");
  assert.equal(harness.props.entry.quantity, null);
});

test("converting a quote-based observation to a trade requires a manual execution price", () => {
  const harness = editor(validEntry({ kind: "observation", operation: "observe", quoteTime: "2026-10-13 15:00 北京时间" }));
  field(harness.render(), "记录类型").props.onChange({ target: { value: "trade" } });
  assert.equal(harness.props.entry.operationPrice, null);
  assert.equal(harness.props.entry.quoteTime, undefined);
});

test("unfinished labels use the same limits as explicit additions and keep invalid text focused", () => {
  const harness = editor(validEntry({ tags: ["既有"], mistakes: ["追涨杀跌"] }));
  const input = name => nodes(harness.render(), n => n.type === "input" && n.props.name === name)[0];
  const type = (name, value) => input(name).props.onChange({ target: { value } });
  type("tagInput", "既有，新标签、 新标签");
  type("mistakeInput", "追涨杀跌");
  button(harness.render(), "添加标签").props.onClick();
  assert.deepEqual(harness.props.entry.tags, ["既有", "新标签"]);
  assert.equal(input("mistakeInput").props.value, "追涨杀跌");
  button(harness.render(), "添加失误").props.onClick();
  assert.deepEqual(harness.props.entry.mistakes, ["追涨杀跌"]);
  for (const name of ["tagInput", "mistakeInput"]) {
    const invalid = "长".repeat(101);
    type(name, invalid);
    button(harness.render(), "保存草稿").props.onClick();
    assert.equal(harness.focused.at(-1).field, name);
    assert.equal(input(name).props["aria-invalid"], true);
    assert.equal(input(name).props.value, invalid);
    assert.deepEqual(harness.saved, []);
    type(name, "长".repeat(100));
    assert.equal(input(name).props["aria-invalid"], false);
  }
  button(harness.render(), "保存草稿").props.onClick();
  assert.deepEqual(harness.saved, [false]);
  const existing = Array.from({ length: 50 }, (_, i) => "标签" + i);
  const full = validEntry({ tags: existing, mistakes: existing });
  const result = reviewTags.prepareReviewTags(full, { tagInput: "新增", mistakeInput: "新增" });
  assert.deepEqual(Object.keys(result.errors), ["tagInput", "mistakeInput"]);
  assert.deepEqual(reviewTags.prepareReviewTags(full, { tagInput: "标签0", mistakeInput: "标签1" }).errors, {});
});

test("derive-rule guidance names only the missing fields or describes the enabled action", () => {
  for (const [lesson, nextAction, expected, disabled] of [
    ["", " ", "请填写核心经验和下一次行动。", true],
    ["有结论", "", "请填写下一次行动。", true],
    [" ", "有行动", "请填写核心经验。", true],
    ["有结论", "有行动", "先保存本次复盘，再将下一次行动带入新规则的执行动作。", false],
  ]) {
    const tree = editor(validEntry({ lesson, nextAction })).render();
    const box = nodes(tree, n => n.props?.className === "deriveBox")[0];
    assert.equal(text(nodes(box, n => n.type === "p")[0]), expected);
    assert.equal(nodes(box, n => n.type === "button")[0].props.disabled, disabled);
  }
});

test("a quick fill follows its stock and requires explicit reuse, including after draft recovery", () => {
  const h = editor(journal.createReviewEntry("2026-10-13"));
  h.props.quickStart = true;
  button(h.render(), "记录成交").props.onClick();
  for (const [label, value] of [["股票代码", "600519"], ["数量", "100"], ["本次成交价", "1500"]]) {
    const row = nodes(h.render(), n => n.type === "label" && text(n).startsWith(label))[0];
    nodes(row, n => n.type === "input")[0].props.onChange({ target: { value } });
  }
  h.render().props.onSubmit({ preventDefault() {} });
  field(h.render(), "股票代码").props.onChange({ target: { value: "000001" } });
  assert.equal(h.props.entry.title, "000001 · 成交");
  assert.equal(h.props.entry.priorSecurity, "600519");
  assert.match(nodes(h.render(), node => node.type === "a" && node.props.target === "_blank")[0].props.href, /stock=000001/);
  const restored = editor(journal.parseEditingReviewEntry(JSON.parse(JSON.stringify(h.props.entry))));
  button(restored.render(), "保存草稿").props.onClick();
  assert.deepEqual(restored.saved, []);
  button(restored.render(), "确认沿用原成交信息").props.onClick();
  button(restored.render(), "保存草稿").props.onClick();
  assert.deepEqual(restored.saved, [false]);
  assert.equal(restored.props.entry.quantity, 100);
  assert.equal(restored.props.entry.operationPrice, 1500);
  field(restored.render(), "复盘标题").props.onChange({ target: { value: "我的复盘" } });
  field(restored.render(), "股票代码").props.onChange({ target: { value: "600519" } });
  assert.equal(restored.props.entry.title, "我的复盘");
  button(restored.render(), "清空重填").props.onClick();
  assert.equal(restored.props.entry.quantity, null);
  assert.equal(restored.props.entry.operationPrice, null);
});

test("fractional A shares can be saved as pending, and checked dates reset after edits", () => {
  const h = editor(validEntry({ date: "2026-12-23", entryDate: "2026-12-28", exitDate: "2026-12-29", exitPrice: 102, quantity: 0.5 }));
  assert.match(text(h.render()), /早于开仓日 5 天/);
  button(h.render(), "改为决策日").props.onClick();
  button(h.render(), "保存草稿").props.onClick();
  h.render().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(h.saved, [false]);
  assert.equal(h.focused.at(-1).field, "quantity");
  field(h.render(), "成交数量（股）").props.onChange({ target: { value: "1" } });
  h.render().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(h.saved, [false, true]);
  field(h.render(), "开仓日期").props.onChange({ target: { value: "2026-12-29" } });
  assert.equal(h.props.entry.dateBasis, undefined);
  assert.match(text(h.render()), /早于开仓日 6 天/);
});

test("chooser descriptions belong to the clickable buttons and a restored observation stays one field", () => {
  const item = { ...journal.createReviewEntry("2026-10-13"), kind: "observation", thesis: "下次对照原始披露" };
  const choose = editor(item);
  choose.props.quickStart = true;
  for (const [label, hint] of [["快速观察", "记想法与验证条件"], ["记录成交", "记方向、价格和数量"]]) {
    const card = button(choose.render(), label);
    const description = nodes(card, node => node.type === "small")[0];
    assert.equal(text(description), hint);
    assert.equal(description.props.id, card.props["aria-describedby"]);
  }
  const h = editor(item);
  const fields = [], modes = [];
  Object.assign(h.props, { initialMode: "observation", resumeField: "thesis",
    onModeChange: value => modes.push(value), onFieldFocus: value => fields.push(value) });
  const form = h.render();
  assert.equal(form.props["data-review-quick"], "observation");
  assert.equal(form.props["data-resume-field"], "thesis");
  assert.equal(nodes(form, node => node.type === "textarea")[0].props.value, item.thesis);
  assert.equal(button(form, "加入待完成").props.disabled, false);
  form.props.onFocusCapture({ target: { dataset: { field: "thesis" } } });
  assert.deepEqual(fields, ["thesis"]);
  button(form, "完整填写").props.onClick();
  assert.deepEqual(modes, ["full"]);
  assert.equal(field(h.render(), "决策依据").props.value, item.thesis);
});

test("single purchases can reuse precise fills without overwriting a prior average or applying to a sale", () => {
  const base = validEntry({ market: "US", code: "AAPL", date: "2026-12-31", entryDate: "", entryPrice: null, operationPrice: 100.12345 });
  for (const prior of [null, 98.8]) {
    const h = editor({ ...base, entryPrice: prior });
    button(h.render(), "沿用本次成交价和日期").props.onClick();
    assert.equal(h.props.entry.entryDate, base.date);
    assert.equal(h.props.entry.entryPrice, prior ?? base.operationPrice);
    assert.match(text(h.render()), /多次买入.*均价/);
    for (const name of ["date", "entryDate", "exitDate"]) assert.match(renderedField(h.render(), name).props.children.at(-1).props.children, /美东时间/);
    field(h.render(), "实际入场均价（美元）").props.onChange({ target: { value: "100.01" } });
    assert.equal(h.props.entry.entryPrice, 100.01);
    assert.equal(h.props.entry.operationPrice, base.operationPrice);
  }
  assert.doesNotMatch(text(editor({ ...base, operation: "sell" }).render()), /沿用本次成交价和日期/);
});

test("a legacy completion awaiting verification never presents itself as an eligible completed review", () => {
  const item = validEntry({ status: "complete", quantity: 0.1234, date: "2026-12-28", entryDate: "2026-12-26", exitDate: "2026-12-27", exitPrice: 110 });
  const app = editor(item);
  const tree = app.render();
  assert.match(text(tree), /编辑待核草稿/);
  assert.match(text(tree), /核对并完成复盘/);
  assert.doesNotMatch(text(tree), /保存已完成复盘|编辑已完成|更新这次复盘/);
  tree.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(app.saved, []);
  assert.equal(item.status, "complete");
});
