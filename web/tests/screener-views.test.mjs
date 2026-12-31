import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { stockRouteKey } from "../app/lib/security.ts";
import * as assessment from "../app/lib/screenerAssessment.ts";
import * as poolEvidence from "../app/features/screener/researchPoolEvidence.ts";

// Render the actual presentation components without bundler-specific CSS loading.
function loadView(name) {
  const source = readFileSync(new URL(`../app/features/screener/${name}.tsx`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    require(module) {
      if (module === "react/jsx-runtime") return jsxRuntime;
      if (module === "next/link") return { default: (props) => React.createElement("a", props) };
      if (module.endsWith("security")) return { stockRouteKey };
      if (module.endsWith("screenerAssessment")) return assessment;
      if (module.endsWith("researchPoolEvidence")) return poolEvidence;
      if (module.endsWith("ReviewEvents")) return { default: ({ code, market, sector }) =>
        React.createElement("span", { "data-event-key": market + ":" + code }, sector) };
      if (module.endsWith(".css")) return { default: new Proxy({}, { get: (_, key) => key }) };
      throw new Error(`Unexpected view dependency: ${module}`);
    },
  });
  return exports.default;
}

const ResearchPoolView = loadView("ResearchPoolView");
const StrategyEvidenceView = loadView("StrategyEvidenceView");
const entries = Array.from({ length: 30 }, (_, index) => ({
  market: "CN", symbol: String(index + 1).padStart(6, "0"), name: `观察记录${index + 1}`,
  sector: "测试行业", risk: 40, score: 70, addedAt: "2026-10-09T08:00:00.000Z",
}));
const poolProps = { entries, averageRisk: 40, sector: "测试行业", dateLabel: () => "10月9日", onOpen: () => false };

function descendants(node, predicate) {
  if (!node || typeof node !== "object") return [];
  const children = React.Children.toArray(node.props?.children);
  return [...(predicate(node) ? [node] : []), ...children.flatMap((child) => descendants(child, predicate))];
}

test("research pool renders every saved entry including the ninth and thirtieth without a feed", () => {
  const html = renderToStaticMarkup(React.createElement(ResearchPoolView, poolProps));
  assert.equal((html.match(/<a /g) ?? []).length, 30);
  for (const index of [9, 30]) {
    assert.match(html, new RegExp(`观察记录${index}<`));
    assert.ok(html.includes(`href="/?stock=${String(index).padStart(6, "0")}"`));
  }
  assert.match(html, /线索保留 30 天/);
  assert.match(html, /平均风险/);
  assert.doesNotMatch(html, /NaN|undefined/);
});

test("saved observations retain their market in direct research links", () => {
  const usEntry = { ...entries[0], market: "US", symbol: "BRK.B", name: "Berkshire" };
  const html = renderToStaticMarkup(React.createElement(ResearchPoolView, { ...poolProps, entries: [usEntry] }));
  assert.ok(html.includes(`href="/?stock=${encodeURIComponent(stockRouteKey({ code: usEntry.symbol, market: usEntry.market }))}"`));
});

test("Beijing listings stay in the research pool without unsupported stock or review routes", () => {
  const saved = ["920001", "430001", "830001"].map((symbol, index) => ({ ...entries[index], symbol }));
  const latest = new Map([[saved[0].symbol, { score: 72 }]]);
  let opened;
  const props = { ...poolProps, entries: saved, latest, onEdit() {}, onOpen(item) { opened = item; return true; } };
  const html = renderToStaticMarkup(React.createElement(ResearchPoolView, props));
  assert.doesNotMatch(html, /href=|>转复盘</);
  assert.match(html, /北交所.*观察/);
  const controls = descendants(ResearchPoolView(props), node => node.type === "button" && node.props["aria-label"]?.includes("机会详情"));
  assert.equal(controls.length, 1);
  controls[0].props.onClick();
  assert.equal(opened, saved[0]);
});

const poolFeed = (day, version = "rules-a") => ({ market: "CN", tradeDate: day, fetchedAt: day + "T07:00:00.000Z",
  quoteStatus: "收盘待核验", source: "测试行情", diagnostics: { modelVersion: version } });
const candidate = (entry, feed, score) => ({ ...entry, score, quoteEvidence: { tradeDate: feed.tradeDate },
  audit: { evaluationDate: feed.tradeDate, modelVersion: feed.diagnostics.modelVersion } });
const original = poolFeed("2026-10-09");
const savedEntries = entries.slice(0, 3).map(entry => ({
  ...entry, scoreEvidence: poolEvidence.capturePoolEvidence(candidate(entry, original, entry.score), original),
}));

test("pool distinguishes missing observations from zero and compares later snapshots with the same model", () => {
  const feed = poolFeed("2026-10-12");
  const latest = new Map([[entries[0].symbol, candidate(entries[0], feed, 0)], [entries[1].symbol, candidate(entries[1], feed, 81)]]);
  const html = renderToStaticMarkup(React.createElement(ResearchPoolView, {
    ...poolProps, entries: savedEntries, latest, feed, previous: true,
  }));
  assert.match(html, /旧快照有评分<\/dt><dd>2 \/ 3 只/);
  assert.match(html, /入池 70 · 旧快照 0<small>变化 -70 分/);
  assert.match(html, /入池 70 · 旧快照 81<small>变化 \+11 分/);
  assert.match(html, /入池 70 · 旧快照 —<small>变化待核验/);
  assert.doesNotMatch(html, /NaN|undefined/);
});

test("pool shows original provenance and withholds deltas on repeated, incompatible or unknown snapshots", () => {
  const saved = savedEntries[0];
  const current = poolFeed("2026-10-12");
  const render = (feed, entry = saved, stock = candidate(saved, feed, 88)) => renderToStaticMarkup(React.createElement(
    ResearchPoolView, { ...poolProps, entries: [entry], latest: new Map([[entry.symbol, stock]]), feed },
  ));
  for (const [html, reason] of [
    [render(original, saved, candidate(saved, original, 70)), /同一快照/],
    [render(original), /快照冲突/],
    [render(poolFeed("2026-10-12", "rules-b")), /模型版本不同，暂停比较/],
    [render(poolFeed("2026-10-08")), /日期不可比/],
    [render(poolFeed("2026-10-11")), /日期不可比/],
    [render({ ...current, fetchedAt: "2026-10-08T07:00:00Z" }), /日期不可比/],
    [render({ ...current, fetchedAt: "2026-11-31T07:00:00Z" }), /日期不可比/],
    [render(current, { ...saved, scoreEvidence: { ...saved.scoreEvidence, evaluationDate: "2026-02-30" } }), /入池评分日未知/],
    [render(current, { ...saved, score: -1 }), /变化待核验/],
    [render(current, saved, { ...candidate(saved, current, 88), quoteEvidence: { tradeDate: "" } }), /日期不可比/],
    [render({ ...current, source: "其他来源" }), /来源不同/],
    [render(current, entries[0]), /入池评分日未知 · 来源未知/],
    [render(current, { ...saved, scoreEvidence: { ...saved.scoreEvidence, modelVersion: {} } }), /模型未知/],
  ]) {
    assert.match(html, reason);
    assert.doesNotMatch(html, /变化 [+-]?\d+ 分|NaN|undefined/);
  }
  const html = render(poolFeed("2026-10-12", "rules-b"));
  assert.match(html, /入池评分日 2026-10-09 · rules-a/);
  assert.match(html, /本批评分日 2026-10-12 · rules-b/);
  assert.match(html, /收盘待核验 · 来源 测试行情/);
});

test("pool opens a current-feed drawer when available and otherwise leaves its direct link usable", () => {
  for (const available of [true, false]) {
    let selected;
    let prevented = false;
    const tree = ResearchPoolView({ ...poolProps, onOpen: (entry) => { selected = entry; return available; } });
    const links = descendants(tree, (node) => typeof node.props?.href === "string");
    links[29].props.onClick({ preventDefault() { prevented = true; } });
    assert.equal(selected, entries[29]);
    assert.equal(prevented, available);
  }
});

test("empty pool explains its own lifecycle without a request-dependent loading gate", () => {
  const html = renderToStaticMarkup(React.createElement(ResearchPoolView, { ...poolProps, entries: [] }));
  assert.match(html, /从候选卡片或机会详情加入/);
  assert.doesNotMatch(html, /平均风险|NaN|<a /);
});

test("an empty research pool can return directly to discovery without opening a stock", () => {
  let visits = 0;
  const tree = ResearchPoolView({ ...poolProps, entries: [], onDiscover: () => { visits++; } });
  const controls = descendants(tree, (node) => node.type === "button");
  assert.equal(controls.length, 1);
  assert.equal(controls[0].props.children, "查看候选");
  controls[0].props.onClick();
  assert.equal(visits, 1);
});

test("strategy evidence keeps observed metrics, negative returns and methodology access", () => {
  const item = { strategy: "趋势突破", sampleSize: 17, winRate1D: 52.9, medianReturn1D: -0.2, averageReturn3D: 1.2, averageMfe3D: 2.4, averageMae3D: -1.5, window: "最近90日", methodology: "真实信号" };
  let selected;
  const props = { items: [item], onMethod: (value) => { selected = value; }, formatReturn: (value) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`, returnClass: (value) => value < 0 ? "fall" : "rise" };
  const html = renderToStaticMarkup(React.createElement(StrategyEvidenceView, props));
  assert.match(html, /17 次样本/);
  assert.match(html, /52\.9%/);
  assert.match(html, /-0\.20%/);
  assert.match(html, /\+2\.40% \/ -1\.50%/);
  descendants(StrategyEvidenceView(props), (node) => node.type === "button")[0].props.onClick();
  assert.equal(selected, item);
  const empty = renderToStaticMarkup(React.createElement(StrategyEvidenceView, { ...props, items: [] }));
  assert.match(empty, /不会生成模拟胜率/);
});

test("narrow desktop candidate tables allow scores to fit before sticky actions", () => {
  const styles = readFileSync(new URL("../app/screener/screener.module.css", import.meta.url), "utf8");
  const narrow = styles.split("@media (min-width: 821px) and (max-width: 1023px)").at(-1);
  assert.match(narrow, /\.tableWrap:not\(\.compactResults\) table\s*\{[^}]*min-width: 0;/);
  const page = readFileSync(new URL("../app/screener/page.tsx", import.meta.url), "utf8");
  assert.match(page, /styles\.stockCell\}>\s*<div>\s*<span className=\{styles\.rankTag\}>已评样本第 \{rank\}<\/span>\s*<button type="button" className=\{styles\.stockName\}/);
  assert.doesNotMatch(styles, /\.(rankTag|stockName)\s*\{[^}]*display:\s*none/);
  assert.match(narrow, /\.tableWrap \.stockCell\s*\{[^}]*min-width: 105px;/);
  assert.match(narrow, /\.tableWrap \.scoreButton\s*\{[^}]*white-space: nowrap;/);
});

test("research event panels receive a scoped symbol and sector and exclude research-only Beijing listings", () => {
  const html = renderToStaticMarkup(React.createElement(ResearchPoolView, { ...poolProps, entries: [
    { ...entries[0], market: "US", symbol: "AAPL", sector: "消费电子" },
    { ...entries[0], symbol: "920982" },
  ] }));
  assert.match(html, /data-event-key="US:AAPL">消费电子/);
  assert.doesNotMatch(html, /data-event-key="CN:920982"/);
});
