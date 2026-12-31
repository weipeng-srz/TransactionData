import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as viewport from "../app/lib/klineViewport.ts";
import * as sessions from "../app/lib/usSessionTypes.ts";
import * as sessionClock from "../app/lib/usSessionClock.ts";
import { exchangeClock } from "../app/lib/quoteEvidence.ts";

const require = createRequire(import.meta.url);

// Exercise the actual panel and chart handlers with a controlled stream of snapshots.
function mount(name, dependencies) {
  const path = new URL(`../app/components/${name}.tsx`, import.meta.url);
  const source = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const state = [];
  let cursor;
  const hooks = {
    useId: () => "test", useEffect() {}, useRef: current => ({ current }), useMemo: compute => compute(),
    useState(initial) {
      const i = cursor++;
      if (i === state.length) state.push(initial);
      return [state[i], next => { state[i] = next; }];
    },
  };
  const modules = { react: hooks, "../lib/usSessionTypes": sessions, [`./${name}.module.css`]: { default: {} }, ...dependencies };
  const sandbox = { exports: {}, require: id => modules[id] ?? require(id) };
  vm.runInNewContext(source, sandbox);
  return props => { cursor = 0; return sandbox.exports.default(props); };
}

function find(tree, match) {
  if (Array.isArray(tree)) return tree.map(node => find(node, match)).find(Boolean);
  if (!tree?.props) return;
  return match(tree) ? tree.props : find(tree.props.children, match);
}

test("US chart tracks new bars after End or 回到最新 and keeps historical inspection and zoom intact", () => {
  const bars = Array.from({ length: 24 }, (_, i) => {
    const at = new Date(Date.parse("2026-12-30T15:00:00Z") + i * 300_000).toISOString();
    const { date, time } = exchangeClock("US", new Date(at));
    return { at, date, time, session: "regular", minutes: 5, open: 10, high: 11, low: 9, close: 11, volume: 10 };
  });
  const data = { code: "TEST", bars: bars.slice(0, 20), asOf: "2026-12-30T17:00:00Z", issues: [] };
  const chart = mount("USSessionChart", { "../lib/klineViewport": viewport });
  const panel = mount("USSessionPanel", {
    "../lib/usSessionClock": sessionClock,
    "../lib/quoteEvidence": { exchangeClock }, "./useUSSessions": { useUSSessions: () => ({ data }) },
    "./USSessionChart": { default: chart }, "./USSessionDetail": { default: () => null },
  });
  const render = () => panel({ code: data.code });
  find(render(), node => node.props["aria-expanded"] === false).onClick();
  const totals = () => find(render(), node => node.props["aria-label"] === "各时段 K 线覆盖与成交量").children;
  assert.equal(totals()[0].props.children[1].props.children, "—");
  assert.equal(totals()[2].props.children[1].props.children, "200 股");
  assert.equal(totals()[2].props.children[0].props.children[2].props.children.join(""), "20 / 30");
  const view = () => chart(find(render(), node => node.type === chart));
  const slider = () => find(view(), node => node.props.role === "slider");
  const window = () => find(view(), node => node.props.type === "range");
  const press = key => slider().onKeyDown({ key, preventDefault() {} });
  const latest = () => find(view(), node => node.props.children === "回到最新");
  const position = () => slider()["aria-valuenow"];

  find(view(), node => node.props["aria-label"] === "放大时段 K 线").onClick();
  const count = data.bars.length - window().max;
  press("Home");
  press("ArrowRight");
  data.bars = bars.slice(0, 21);
  assert.equal(totals()[2].props.children[1].props.children, "210 股");
  assert.equal(position(), 2);
  latest().onClick();
  assert.equal(position(), 21);
  assert.equal(window().value, 21 - count);
  data.bars = bars.slice(0, 22);
  assert.equal(position(), 22);
  assert.equal(window().value, 22 - count);
  press("Home");
  press("End");
  data.bars = bars.slice(0, 23);
  assert.equal(position(), 23);
  assert.equal(latest(), undefined);

  // A correction can remove the former latest bar and leave the pinned one at the edge.
  press("ArrowLeft");
  data.bars = bars.slice(0, 22);
  assert.equal(position(), 22);
  latest().onClick();
  data.bars = bars;
  assert.equal(position(), 24);
});
