import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as react from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as replay from "../app/lib/minuteReplay.ts";
import * as consistency from "../app/lib/minuteConsistency.ts";
import * as examples from "../app/lib/minuteReplayExample.ts";
import * as metrics from "../app/lib/minuteSignalPerformance.ts";
import * as performance from "../app/lib/signalPerformance.ts";
import * as clock from "../app/lib/quoteEvidence.ts";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { readReplayPages } from "../app/features/portfolio/useHoldingSignalTimeline.ts";

const source = file => ts.transpileModule(readFileSync(new URL(`../app/${file}.tsx`, import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function component(code, imports) {
  const exports = {};
  vm.runInNewContext(code, {
    exports, Error, AbortController, FormData: class { constructor(form) { return form; } },
    require: name => name.endsWith(".css") ? { default: {} } : ({ react, "react/jsx-runtime": jsx, ...imports })[name],
  });
  return exports;
}

const selects = component(source("components/AppSelect"), { "react-dom": {} });
const table = component(source("components/SignalPerformanceTable"), { "./AppSelect": selects, "../lib/signalPerformance": performance });
const stats = component(source("features/portfolio/MinuteReplayStats"), {
  "../../components/AppSelect": selects,
  "../../components/SignalPerformanceTable": table, "../../lib/minuteSignalPerformance": metrics,
});
const code = source("features/portfolio/MinuteReplay");
const check = component(source("features/portfolio/MinuteReplayCheck"), {});

// Submit the actual JSX handlers and render their resulting status and stats.
function panel(timeoutMs, sampleOnly = false) {
  const slots = [];
  let index;
  const hooks = {
    useState(initial) {
      const i = index++;
      slots[i] ??= typeof initial === "function" ? initial() : initial;
      return [slots[i], value => { slots[i] = value; }];
    },
    useRef(initial) { const i = index++; return slots[i] ??= { current: initial }; },
    useEffect() {},
  };
  const { default: MinuteReplay } = component(code, {
    react: hooks, "../../lib/minuteReplay": replay, "../../lib/quoteEvidence": clock,
    "../../lib/minuteConsistency": consistency, "../../lib/minuteReplayExample": examples, "./MinuteReplayCheck": check,
    "../../lib/requestDeadline": { createRequestDeadline: (parent, ms) => createRequestDeadline(parent, timeoutMs ?? ms) },
    "./MinuteReplayStats": stats, "./useHoldingSignalTimeline": { readReplayPages },
  });
  const render = () => { index = 0; return MinuteReplay(sampleOnly ? { sampleOnly } : { userId: "fixture" }); };
  const form = () => render().props.children.find(node => node?.type === "form");
  const elements = node => Array.isArray(node) ? node.flatMap(elements)
    : node?.props ? [node, ...elements(node.props.children)] : [];
  const buttons = () => elements(render()).filter(node => node.type === "button");
  const sampleForm = new FormData();
  for (const [key, value] of Object.entries(replay.replayDefaults)) sampleForm.set(key, String(value));
  return {
    html: () => renderToStaticMarkup(render()),
    submit(file = "") {
      const data = new FormData();
      for (const [key, value] of Object.entries(replay.replayDefaults)) data.set(key, String(value));
      data.set("book", new File([file], file ? "test.csv" : ""));
      return form().props.onSubmit({ currentTarget: data, preventDefault() {} });
    },
    change: () => form().props.onChange(),
    editSample(shares) {
      sampleForm.set("shares", String(shares));
      buttons().find(node => node.props.type === "submit").props.ref.current = { form: sampleForm };
      form().props.onChange();
    },
    runSample: () => form().props.onSubmit({ currentTarget: sampleForm, preventDefault() {} }),
    sampleButton: label => buttons().find(node => [node.props.children].flat().join("") === label),
  };
}

const at = "2026-12-21T06:51:00.000Z";
const entry = {
  stockKey: "600410", timelineKey: "600410|14:24",
  record: {
    period: "1m", date: "2026-12-21", time: "14:50", firstConfirmedAt: at, state: "confirmed",
    changes: [{ at, ruleVersion: "test-v1", availableAt: at, receivedAt: at, from: "", to: "B4 已确认", price: 10 }],
  },
};
const page = (records, next = null, total = records.length) => Response.json({ records, total, next, version: "snapshot" });

test("the shared performance table separates daily B6+ coverage from minute B3–B5", () => {
  const days = Array.from({ length: 12 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 11, i + 1)).toISOString().slice(0, 10), close: 100, volume: 1,
  }));
  const guides = days.map((_, i) => i === 0 || i === 3 ? { type: "buy", score: 7 } : null);
  const daily = renderToStaticMarkup(react.createElement(table.default, {
    title: "日 K", buySignals: 3, samples: performance.dailySignalSamples(days, guides, "CN"),
  }));
  assert.match(daily, /B3 \/ B4 \/ B5 \/ B6\+/);
  assert.match(daily, /正式 B 共 3 个，按分数分组 2 个，完成收盘观察 1 个/);
  assert.match(daily, /1 个分数不足 3 或无效/);
  assert.match(daily, /A 股 B6\+.*1 \/ 2.*未满 10 根 1/);
  assert.match(daily, /同日并列.*均分剩余权重/);
  const minute = renderToStaticMarkup(react.createElement(stats.default, { events: [], quotes: [] }));
  assert.match(minute, /分钟信号表现 · B3 \/ B4 \/ B5/);
  assert.doesNotMatch(minute, /B6\+|完成收盘观察|未满 10 根/);
});

test("repeated 409 during minute replay ends with a non-empty error, no partial results and a working retry", async t => {
  let count = 0;
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    const query = new URL(url, "https://example.test").searchParams;
    assert.equal(query.get("scope"), "all");
    assert.equal(query.get("period"), "1m");
    count++;
    assert.equal(query.get("replay"), "1");
    if (!query.has("before")) return page([entry], entry.timelineKey, 2);
    assert.equal(query.get("version"), "snapshot");
    return new Response(null, { status: 409 });
  });
  const ui = panel();
  await ui.submit();
  assert.equal(count, 6);
  assert.match(ui.html(), /role="alert".*信号记录多次更新/);
  assert.doesNotMatch(ui.html(), /回放完成|账户快照|分钟信号表现/);
  fetch.mock.mockImplementation(async () => page([]));
  await ui.submit();
  assert.match(ui.html(), /回放完成.*读取 0 条分钟记录.*账户尚未留存分钟信号/);
  assert.match(ui.html(), /已完成 0 \/ 0/);
  assert.doesNotMatch(ui.html(), /role="alert"/);
});

test("page progress, no-book replay and verified midpoint samples are visible before the transaction list", async t => {
  let release;
  const fetch = t.mock.method(globalThis, "fetch", async url => url.includes("before=")
    ? new Promise(resolve => { release = () => resolve(page([{ ...entry, timelineKey: "000001", record: { ...entry.record, state: "watch", changes: [], firstConfirmedAt: null } }], null, 2)); })
    : page([entry], entry.timelineKey, 2));
  const ui = panel();
  const task = ui.submit();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(ui.html(), /role="status">已读取 1 \/ 2 条分钟记录/);
  assert.match(ui.html(), /fieldset disabled/);
  release();
  await task;
  assert.match(ui.html(), /读取 2 条分钟记录.*可回放事件 1 条.*模拟成交 0 笔.*未载入盘口，仅核查时序/);
  assert.match(ui.html(), /已完成 0 \/ 1/);
  ui.change();
  assert.doesNotMatch(ui.html(), /回放完成|账户快照/);
  fetch.mock.mockImplementation(async () => page([entry]));
  const rows = Array.from({ length: 6 }, (_, i) => {
    const time = `14:${51 + i}:01`;
    return `600410,2026-12-21,${time},${time},10,500,10.01,500,交易,11,9,1,0,软件,高`;
  });
  await ui.submit([replay.replayHeader, ...rows].join("\n"));
  assert.match(ui.html(), /模拟成交 1 笔.*已完成 1 \/ 1.*最早可用/);
  await ui.submit("invalid");
  assert.match(ui.html(), /role="alert".*盘口表头不匹配/);
  assert.doesNotMatch(ui.html(), /模拟成交 1 笔/);
});

test("empty errors, incomplete snapshots and stalled requests cannot disappear or report zero samples", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error(""); });
  const ui = panel();
  await ui.submit();
  assert.match(ui.html(), /role="alert".*请重试/);
  fetch.mock.mockImplementation(async () => page([entry], null, 2));
  await ui.submit();
  assert.match(ui.html(), /信号记录未读全/);
  fetch.mock.mockImplementation(() => new Promise(() => {}));
  const stalled = panel(10);
  await stalled.submit();
  assert.match(stalled.html(), /role="alert".*超时/);
  assert.doesNotMatch(stalled.html(), /fieldset disabled|回放完成|已完成 0/);
});

test("502 after 450 of 3749 resumes the exact server cursor without exposing a partial replay", async t => {
  const rows = Array.from({ length: 3749 }, (_, i) => ({
    ...entry, timelineKey: String(9000 - i), record: { ...entry.record, state: "watch", changes: [], firstConfirmedAt: null },
  }));
  const offsets = [];
  t.mock.method(globalThis, "fetch", async url => {
    const params = new URL(url, "https://example.test").searchParams;
    const offset = params.has("before") ? 9001 - Number(params.get("before")) : 0;
    offsets.push(offset);
    if (offset) assert.equal(params.get("version"), "snapshot");
    if (offsets.length === 4) return new Response(null, { status: 502 });
    const batch = rows.slice(offset, offset + 150);
    return page(batch, offset + 150 < rows.length ? batch.at(-1).timelineKey : null, rows.length);
  });
  const ui = panel();
  await ui.submit();
  assert.match(ui.html(), /从断点续读并回放.*已保留 450 \/ 3749/);
  assert.doesNotMatch(ui.html(), /回放完成|模拟成交 0 笔/);
  await ui.submit();
  assert.deepEqual(offsets.slice(0, 5), [0, 150, 300, 450, 450]);
  assert.equal(offsets.length, 26);
  assert.match(ui.html(), /回放完成.*读取 3749 条/);
  assert.doesNotMatch(ui.html(), /从断点续读/);
});

test("historical backfill cannot count as a minute replay sample or trigger a fill", async t => {
  const copies = ["initial", "gap"].map((backfill, i) => ({ ...entry, timelineKey: String(2 - i),
    record: { ...entry.record, changes: [{ ...entry.record.changes[0], backfill }] } }));
  t.mock.method(globalThis, "fetch", async () => page(copies));
  const ui = panel();
  await ui.submit();
  assert.match(ui.html(), /读取 2 条分钟记录.*可回放事件 0 条.*模拟成交 0 笔/);
  assert.match(ui.html(), /排除补录 2 条/);
});

test("standalone demo never loads or submits private data and labels the deliberate mismatch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unreachable"); });
  const ui = panel(undefined, true);
  assert.match(ui.html(), /分钟信号回放示例.*合成样例.*相符 5.*有差异 1.*证据不足 1/);
  assert.doesNotMatch(ui.html(), /历史盘口 CSV|账户快照|查看独立样例/);
  assert.match(ui.html(), /000333.*B4 已确认.*B5 已确认/);
  ui.change();
  assert.doesNotMatch(ui.html(), /回放完成/);
  await ui.submit("invalid");
  assert.match(ui.html(), /样例版本 demo-v1/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("changing sample parameters keeps the last verified run separate, collapsible and reversible", async () => {
  const ui = panel(undefined, true);
  ui.editSample(201);
  assert.match(ui.html(), /role="alert".*按 100 股递增/);
  assert.match(ui.html(), /参数已改，尚未重跑。上次结果 · 200 股/);
  assert.equal(ui.sampleButton("查看上次结果").props["aria-expanded"], false);
  ui.editSample(400);
  assert.doesNotMatch(ui.html(), /role="alert"|回放完成/);
  ui.sampleButton("查看上次结果").props.onClick();
  assert.equal(ui.sampleButton("收起上次结果").props["aria-expanded"], true);
  assert.match(ui.html(), /上次回放 · 200 股.*有差异 1/);
  let reset = false;
  ui.sampleButton("撤销参数修改").props.onClick({ currentTarget: { form: { reset: () => { reset = true; } } } });
  assert.equal(reset, true);
  assert.match(ui.html(), /本次样例 · 200 股.*回放完成/);
  ui.editSample(400);
  await ui.runSample();
  assert.match(ui.html(), /本次样例 · 400 股.*回放完成/);
  ui.editSample(600);
  assert.match(ui.html(), /尚未重跑。上次结果 · 400 股/);
  await ui.runSample();
  assert.match(ui.html(), /本次样例 · 600 股.*模拟成交 0 笔/);
});

test("account result shows independent state mismatch and excludes the symbol from fills and performance", async t => {
  const row = { ...entry, record: { ...entry.record, confirmationSource: "recorded",
    changes: [{ ...entry.record.changes[0], revision: 3 }] },
    stored: { revision: 3, observedAt: at, state: "confirmed", side: "B", score: 5, price: 10 } };
  t.mock.method(globalThis, "fetch", async () => page([row]));
  const ui = panel();
  await ui.submit([replay.replayHeader, "600410,2026-12-21,14:51:01,14:51:01,10,500,10.01,500,交易,11,9,1,0,软件,高"].join("\n"));
  assert.match(ui.html(), /模拟成交 0 笔.*有差异 1.*暂停本次模拟成交.*已完成 0 \/ 0/);
  assert.doesNotMatch(ui.html(), /合成样例/);
});

test("new account evidence is separated from legacy signals and the selected CSV cannot increase its coverage", async t => {
  const row = { ...entry, record: { ...entry.record, confirmationSource: "recorded",
    changes: [{ ...entry.record.changes[0], revision: 3, captureVersion: "forward-v1" }] },
    stored: { revision: 3, observedAt: at, state: "confirmed", side: "B", score: 4, price: 10 } };
  t.mock.method(globalThis, "fetch", async () => page([row, { ...entry, timelineKey: "000001" }]));
  const ui = panel();
  await ui.submit([replay.replayHeader, "600410,2026-12-21,14:51:01,14:51:01,10,500,10.01,500,交易,11,9,1,0,软件,高"].join("\n"));
  const html = ui.html();
  assert.match(html, /使用导入的 CSV.*账户新增样本 · 1 条记录.*后续盘口证据齐全 0\/1/);
  assert.match(html, /最近接收 2026-12-21 06:51:00.000 UTC/);
  assert.match(html, /回放核对证据不足.*0\/1（0.0%）.*1\/1（100.0%）/);
  assert.doesNotMatch(panel(undefined, true).html(), /账户新增样本/);
});

test("account replay reports verified books independently of price-only books and deduplicates overlapping windows", async t => {
  const row = { ...entry, record: { ...entry.record, confirmationSource: "recorded",
    changes: [{ ...entry.record.changes[0], revision: 3, captureVersion: "forward-v1" }] },
    stored: { revision: 3, observedAt: at, state: "confirmed", side: "B", score: 4, price: 10 } };
  const receivedAt = Date.parse(at) + 1000;
  const raw = { date: entry.record.date, time: "14:51:01", stockKey: entry.stockKey, at: receivedAt, receivedAt,
    bid: 10, ask: 10.01, bidSize: 500, askSize: 500, status: "trading", source: "test" };
  const complete = { ...raw, upper: 11, lower: 9, limitAt: receivedAt, limitSource: "腾讯",
    split: 1, cash: 0, actionAt: receivedAt, actionSource: "东方财富实施分配与新浪日K", knownAt: receivedAt + 100 };
  const priceOnly = { ...raw, at: raw.at + 30000, receivedAt: receivedAt + 30000, time: "14:51:31" };
  t.mock.method(globalThis, "fetch", async () => Response.json({ records: [row], books: [complete, priceOnly, complete],
    total: 1, next: null, version: "snapshot" }));
  const ui = panel();
  await ui.submit();
  const html = ui.html();
  assert.match(html, /模拟成交 1 笔.*账户双边盘口 2 条，其中 1 条可用于模拟成交/);
  assert.match(html, /后续盘口证据齐全 1\/1（100.0%）.*账户核验盘口 · 1 条盘口/);
});

test("order evidence identifies the demo, unavailable books and CSV without pooling first confirmations", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => page([entry]));
  const demo = panel(undefined, true).html();
  assert.equal(fetch.mock.callCount(), 0);
  assert.match(demo, /送达与模拟委托 · 合成样例 · 确认 7 · 委托 2 · 成交 1\/2/);
  assert.match(demo, /独立首确 7 根.*5 根在触发后 120 秒内送达账户/);
  assert.match(demo, /本机可用<\/td><td>6\/7<\/td><td>6\/7<\/td><td>—/);
  assert.match(demo, /拒绝 2 次.*成交前撤回 1.*撤回事件共 1 次/);
  const ui = panel();
  await ui.submit();
  assert.match(ui.html(), /送达与模拟委托 · 无可执行盘口 · 确认 1 · 委托 1 · 成交 0\/1/);
  await ui.submit([replay.replayHeader, "600410,2026-12-21,14:51:01,14:51:01,10,500,10.01,500,交易,11,9,1,0,软件,高"].join("\n"));
  const html = ui.html();
  assert.match(html, /送达与模拟委托 · 导入 CSV · 确认 1 · 委托 1 · 成交 1\/1/);
  assert.match(html, /独立首确 0 根.*确认快照.*首次检查盘口/);
  assert.doesNotMatch(html, /合成样例|委托 2 · 成交 1\/2/);
});
