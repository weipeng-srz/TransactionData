import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as pictures from "../app/lib/studyImage.ts";
import * as study from "../app/lib/studyView.ts";

const view = {
  code: "600519", market: "CN", savedAt: "2026-12-15T13:12:10.000Z", timeframe: "1d",
  range: { from: 1, to: 2 }, preset: "holding", overlays: ["ma5"], firstKey: "2026-12-14", lastKey: "2026-12-15",
  mode: "pro", tab: "overview", lowerIndicator: "VOL", title: "私人名称", account: "私人账号",
};
const inputs = {
  view, ready: true, priceBasis: "前复权", cached: true,
  history: { code: view.code, market: view.market, observedAt: "2026-12-15 15:08:07", source: "公开日线" },
  candles: [
    { date: "2026-12-11", key: "2026-12-11", close: 777 },
    { date: "2026-12-14", key: "2026-12-14", close: 100, position: 9988, annotation: "私人标注" },
    { date: "2026-12-15", key: "2026-12-15", close: 123.45, tradePrice: 567.89, provisional: true },
  ],
};

function fakeCanvas() {
  const text = [];
  const ctx = new Proxy({ fillText: value => text.push(value) }, { get: (target, key) => target[key] ?? (() => {}) });
  return {
    text, focus() {}, getContext: () => ctx,
    toDataURL: type => { assert.equal(type, "image/png"); return "data:image/png;base64,test"; },
  };
}

test("07-06 · public image draws the selected closes, acquisition, provisional and cache warnings without private overlays", () => {
  const canvas = fakeCanvas();
  const image = pictures.publicStudyImage(inputs);
  assert.deepEqual(image.prices, [100, 123.45]);
  assert.doesNotMatch(JSON.stringify(image), /私人|9988|567\.89|777|holding|ma5/);
  pictures.drawStudyImage(canvas, image);
  assert.equal(canvas.width, 1280);
  assert.equal(canvas.height, 1040);
  const text = canvas.text.join("\n");
  assert.match(text, /600519.*CNY/);
  assert.match(text, /公开日线/);
  assert.match(text, /2026-12-15 15:08:07/);
  assert.match(text, /只读缓存.*暂评.*未定稿/);
  assert.doesNotMatch(text, /私人|9988|567\.89|777|holding|ma5/);
  for (const change of [{ pending: true }, { ready: false }, { history: { ...inputs.history, code: "000001" } }]) {
    const paused = pictures.publicStudyImage({ ...inputs, ...change });
    assert.deepEqual(paused.prices, []);
    assert.match(paused.warnings, /暂停引用价格/);
  }
});

test("07-07/06 · the dialog separates the origin, copies exactly the expanded URL and downloads only the reviewed PNG", async () => {
  const origin = "https://example.test";
  const code = ts.transpileModule(readFileSync(new URL("../app/components/StudyShare.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  const states = [];
  let slot, copied, clicked;
  const react = {
    useRef: initial => states[slot++] ??= { current: initial },
    useState(initial) {
      const i = slot++;
      return [states[i] ??= initial, value => { states[i] = value; }];
    },
  };
  const libs = { react, "react/jsx-runtime": jsx, "../lib/studyView": study, "../lib/studyImage": pictures };
  const navigator = { clipboard: { writeText: async value => { copied = value; } } };
  const anchor = { click() { clicked = this.href; } };
  vm.runInNewContext(code, {
    exports, navigator, require: name => libs[name], window: { location: { origin }, requestAnimationFrame: fn => fn() },
    document: { createElement: name => { assert.equal(name, "a"); return anchor; } },
  });
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  const image = pictures.publicStudyImage(inputs);
  const render = () => { slot = 0; return nodes(exports.StudyShare({ view, image, onClose() {} })); };
  const click = name => render().find(el => el.type === "button" && el.props.children === name).props.onClick();
  const element = type => render().find(el => el.type === type);
  assert.ok(render().some(el => el.type === "dd" && el.props.children === origin));
  const heading = render().find(el => el.props.className === "study-heading");
  assert.ok(nodes(heading).some(el => el.props.children === "关闭"));
  const link = element("textarea");
  assert.equal(link.props.value, study.studyUrl(view, origin));
  assert.equal(element("details").props.open, undefined);
  click("复制链接");
  assert.equal(copied, link.props.value);
  navigator.clipboard.writeText = async () => { throw new Error("disabled"); };
  const details = element("details").props.ref.current = { open: false };
  let selected;
  link.props.ref.current = { focus() {}, select() { selected = link.props.value; } };
  click("复制链接");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(details.open, true);
  assert.equal(selected, copied);
  element("canvas").props.ref.current = fakeCanvas();
  assert.equal(render().find(el => el.props.className === "study-image").props.hidden, true);
  click("保存图片");
  assert.equal(clicked, undefined);
  assert.equal(render().find(el => el.props.className === "study-image").props.hidden, false);
  click("下载 PNG");
  assert.equal(clicked, "data:image/png;base64,test");
  assert.match(anchor.download, /^TrendSight-600519-.*\.png$/);
});
