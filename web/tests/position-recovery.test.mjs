import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as holdings from "../app/lib/holdings.ts";
import * as recovery from "../app/lib/positionRecovery.ts";
import * as monitors from "../app/lib/priceMonitor.ts";

const { diagnosePositionBook, previewPositionRecovery } = recovery;
const position = { code: "600001", shares: 10, cost: 12, updatedAt: "2026-12-21T03:00:00Z" };
const us = { ...position, code: "mu", market: "US", shares: "12", cost: "5.50", origin: "csv", recordRevision: 4 };
const archive = { position: { ...position, code: "600002" }, closedAt: "2026-12-22T03:00:00Z" };
const raw = JSON.stringify([position, us, archive, { ...position, cost: 8 }]);
const rules = JSON.stringify({
  "position:US:MU": { role: "position", above: 6, history: [] },
  "position:600003": { role: "position", above: 10, history: [] },
  "watch:600009": { role: "watch", above: 11, history: [] },
});

test("row diagnostics include duplicates in the original sum only, keep original units, archives and legacy metadata", () => {
  const source = diagnosePositionBook(raw, rules);
  assert.deepEqual(source.before, {
    cost: { CNY: 200, USD: 66 }, active: 3, closed: 1, unreadable: 0, owned: 2, rules: 2, matched: 1,
  });
  assert.deepEqual(source.lines.filter(row => row.duplicate).map(row => row.number), [1, 4]);
  assert.throws(() => previewPositionRecovery(source, {}, rules), /重复/);
  assert.throws(() => previewPositionRecovery(source, { 1: null, 4: null }, rules), /必须保留/);
  assert.throws(() => previewPositionRecovery(source, { 2: null, 4: null }, rules), /正常记录/);
  assert.throws(() => previewPositionRecovery(source, { 3: null, 4: null }, rules), /正常记录/);
  const first = previewPositionRecovery(source, { 4: null }, rules);
  assert.deepEqual(first.review.map(row => row.number), [1, 4]);
  assert.deepEqual(JSON.parse(first.value), [position, us, archive]);
  assert.deepEqual(first.after, { ...source.before, cost: { CNY: 120, USD: 66 }, active: 2 });
  assert.equal(diagnosePositionBook(first.value, rules), null);
  const other = previewPositionRecovery(source, { 1: null }, rules);
  assert.deepEqual(other.after.cost, { CNY: 80, USD: 66 });
});

test("unreadable rows require valid corrections, keyed legacy mismatches get explicit review, malformed documents need a complete replacement", () => {
  const broken = { ...position, cost: 0 };
  const source = diagnosePositionBook(JSON.stringify({ "US:OTHER": us, "600001": broken }), "bad rules");
  // Integer CN keys enumerate ahead of symbol keys in the legacy object format.
  assert.match(source.lines[1].issue, /存储键/);
  assert.equal(source.before.unreadable, 1);
  assert.equal(source.before.matched, undefined);
  assert.throws(() => previewPositionRecovery(source, { 1: null }, null), /重复记录/);
  assert.throws(() => previewPositionRecovery(source, { 1: "[" }, null), /第 1 行/);
  const preview = previewPositionRecovery(source, { 1: JSON.stringify(position) }, null);
  assert.deepEqual(JSON.parse(preview.value), [position, us]);
  assert.deepEqual(preview.review.map(row => row.number), [1, 2]);
  const partial = diagnosePositionBook(raw.slice(0, -1), null);
  assert.equal(partial.lines, null);
  assert.equal(partial.before, null);
  assert.throws(() => previewPositionRecovery(partial, { 0: "[]" }, null), /空账本/);
  assert.throws(() => previewPositionRecovery(partial, { 0: raw }, null), /重复/);
  const backup = JSON.stringify([position, us, archive]);
  const restored = previewPositionRecovery(partial, { 0: backup }, null);
  assert.equal(restored.value, backup);
  assert.equal(restored.review.length, 3);
});

test("repairs cannot discard distinct fills or edit an existing trade chain", () => {
  const traded = { ...position, trades: [{ date: "2026-12-21", side: "buy", shares: 10, price: 12, before: 0, priorCost: 0 }] };
  const duplicate = diagnosePositionBook(JSON.stringify([traded, position]), null);
  assert.throws(() => previewPositionRecovery(duplicate, { 1: null }, null), /成交流水/);
  assert.deepEqual(JSON.parse(previewPositionRecovery(duplicate, { 2: null }, null).value), [traded]);
  const wrongBalance = diagnosePositionBook(JSON.stringify([{ ...traded, shares: 11 }]), null);
  assert.throws(() => previewPositionRecovery(wrongBalance, { 1: JSON.stringify(position) }, null), /成交流水/);
  assert.deepEqual(JSON.parse(previewPositionRecovery(wrongBalance, { 1: JSON.stringify(traded) }, null).value), [traded]);
  const unreadable = diagnosePositionBook(JSON.stringify([{ ...traded, shares: 11 }, position]), null);
  assert.throws(() => previewPositionRecovery(unreadable, { 1: null }, null), /成交流水/);
  assert.deepEqual(JSON.parse(previewPositionRecovery(unreadable, { 1: JSON.stringify(traded), 2: null }, null).value), [traded]);
});

test("capacity overflow permits explicit archival with the original position and a valid close date", () => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ ...position, code: String(600000 + i) }));
  const source = diagnosePositionBook(JSON.stringify(rows), null);
  assert.match(source.lines[0].issue, /200/);
  assert.throws(() => previewPositionRecovery(source, { 1: JSON.stringify(archive) }, null), /原值归档/);
  const after = previewPositionRecovery(source, { 1: JSON.stringify({ ...archive, position: rows[0] }) }, null);
  assert.equal(after.after.closed, 1);
  assert.equal(after.after.active, 200);
});

function renderRecovery(original, confirm = false) {
  const source = readFileSync(new URL("../app/components/PositionRecovery.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const state = [];
  let cursor = 0;
  let download;
  const writes = [];
  const props = { userId: "alice", pending: false, entries: [{ key: holdings.holdingsStorageKey, revision: 4, value: original }] };
  const imports = {
    "react/jsx-runtime": jsx,
    react: {
      useMemo: task => task(),
      useState(initial) {
        const index = cursor++;
        if (!(index in state)) state[index] = initial;
        return [state[index], next => { state[index] = next; }];
      },
    },
    "./Auth.module.css": { default: {} },
    "../lib/holdings": holdings,
    "../lib/priceMonitor": monitors,
    "../lib/positionRecovery": {
      ...recovery,
      async savePositionRecovery(user, base, rules, preview, accepted) {
        writes.push({ user, base, rules, preview, accepted });
        props.entries[0] = { ...base, revision: base.revision + 1, value: preview.value };
        return props.entries[0];
      },
    },
  };
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, require: name => imports[name], Blob, window: { confirm: () => confirm, setTimeout() {} },
    URL: { createObjectURL(blob) { download = blob; return "blob:test"; } },
    document: { createElement: () => ({ click() {} }) },
  });
  function nodes(node) {
    if (Array.isArray(node)) return node.flatMap(nodes);
    if (!node?.props) return [];
    if (typeof node.type === "function") return nodes(node.type(node.props));
    return [node, ...nodes(node.props.children)];
  }
  function render() {
    cursor = 0;
    return nodes(exports.default(props));
  }
  return {
    render, writes, download: () => download,
    toggle(index, checked) { render().filter(node => node.type === "input")[index].props.onChange({ target: { checked } }); },
    button(label) { return render().find(node => node.type === "button" && String(node.props.children).includes(label))?.props; },
  };
}

test("the account panel exports unparseable content verbatim, keeps healthy books hidden and never writes a cancelled preview", async () => {
  const invalid = raw.slice(1);
  const broken = renderRecovery(invalid);
  broken.button("导出持仓原件").onClick();
  assert.equal(await broken.download().text(), invalid);
  assert.equal(renderRecovery(JSON.stringify([position])).render().length, 0);
  const ui = renderRecovery(raw);
  ui.toggle(1, true);
  ui.button("预览修复结果").onClick();
  assert.equal(ui.button("确认并保存持仓").disabled, true);
  ui.toggle(2, true);
  assert.equal(ui.button("确认并保存持仓").disabled, true);
  ui.toggle(3, true);
  assert.equal(ui.button("确认并保存持仓").disabled, false);
  ui.button("确认并保存持仓").onClick();
  assert.equal(ui.writes.length, 0);
  ui.button("撤销全部预览修改").onClick();
  assert.equal(ui.button("确认并保存持仓"), undefined);
  assert.ok(ui.render().filter(node => node.type === "input").every(node => !node.props.checked));
});

test("reopening a saved correction preserves the original evidence and requires a new explicit review", async () => {
  const ui = renderRecovery(raw, true);
  ui.toggle(1, true);
  ui.button("预览修复结果").onClick();
  ui.toggle(2, true);
  ui.toggle(3, true);
  ui.button("确认并保存持仓").onClick();
  await new Promise(setImmediate);
  assert.equal(ui.writes.length, 1);
  assert.deepEqual(JSON.parse(ui.writes[0].preview.value), [position, us, archive]);
  ui.button("导出持仓原件").onClick();
  assert.equal(await ui.download().text(), raw);
  ui.button("撤回选择").onClick();
  assert.ok(ui.button("预览修复结果"));
  assert.equal(ui.writes.length, 1);
});
