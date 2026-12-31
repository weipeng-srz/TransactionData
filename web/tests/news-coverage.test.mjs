import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as news from "../app/lib/news.ts";
import * as events from "../app/lib/newsEvents.ts";
import * as disclosures from "../app/lib/holdingAnnouncements.ts";
import { publicationTime } from "../app/lib/predictionNews.ts";
import { exchangeClock } from "../app/lib/quoteEvidence.ts";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { newsAgeDays } from "../app/lib/researchWindows.ts";

const require = createRequire(import.meta.url);
const flush = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const text = node => Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children)
  : typeof node === "string" || typeof node === "number" ? String(node) : "";

function panel(name, fetch) {
  const source = readFileSync(new URL(`../app/features/portfolio/${name}.tsx`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const values = [];
  let cursor, effect;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in values)) values[index] = initial;
      return [values[index], next => { values[index] = typeof next === "function" ? next(values[index]) : next; }];
    },
    useRef: value => react.useState({ current: value })[0],
    useMemo: fn => fn(),
    useEffect: fn => { effect = fn; },
  };
  const imports = {
    react, "../../lib/news": news, "../../lib/newsEvents": events, "../../lib/holdingAnnouncements": disclosures,
    "../../lib/quoteEvidence": { exchangeClock }, "../../lib/predictionNews": { publicationTime },
    "../../lib/researchWindows": { newsAgeDays }, "../../lib/requestDeadline": { createRequestDeadline },
    "./AnnouncementAlignment.module.css": { default: {} },
  };
  const exports = {};
  vm.runInNewContext(code, { exports, AbortController, URLSearchParams, fetch, require: id => imports[id] ?? require(id) });
  const render = () => {
    cursor = 0;
    return exports.default({ code: "600519", stockKey: "600519", cutoff: "2026-12-31", date: "2026-12-31" });
  };
  return { render, effect: () => effect(), find: type => nodes(render()).find(node => node.type === type) };
}

const csv = [
  "股票代码,检索入口,情绪倾向,新闻标题,原文链接,发布时间",
  "600519,新浪搜索,中性,公司年度财务报告披露,https://example.org/original,2026-12-31 09:00:00",
  "600519,新浪搜索,中性,公司年度财务报告披露,https://example.org/copy,2026-12-31 16:04:33",
  "600519,新浪搜索,正面,渠道调研,https://example.org/other,2026-12-17",
  "600519,新浪搜索,正面,窗口外,https://example.org/old,2026-12-16",
].join("\n");

test("coverage separates original reports, grouped events and the date filter without editing scoring inputs", () => {
  const { items } = news.parseNewsCsv(csv, "600519");
  const before = structuredClone(items);
  assert.deepEqual(events.newsCoverage(items), { articles: 4, source: "新浪搜索", last: "2026-12-31 16:04:33" });
  assert.equal(items.length, 3);
  assert.equal(items.filter(item => newsAgeDays(item.publishedAt, "2026-12-31") !== null).length, 2);
  assert.equal(events.newsWindowRange("2026-01-01"), "2025-12-18 至 2026-01-01");
  assert.equal(events.newsWindowRange(""), "截止日待核验");
  assert.deepEqual(items, before);
});

test("historical coverage stays independent of keyword filtering and distinguishes failed or empty searches", async () => {
  let response = csv;
  const ui = panel("HistoricalNews", async (url, options) => {
    assert.equal(url, "/api/local-stock-news");
    assert.deepEqual(JSON.parse(options.body), { code: "600519", through: "2026-12-31", limit: 100 });
    return { ok: !!response, text: async () => response };
  });
  const search = async () => {
    ui.find("form").props.onSubmit({ preventDefault() {} });
    await flush();
    return text(ui.render());
  };
  assert.match(await search(), /不参与评分.*2026-12-17 至 2026-12-31.*最多 100 篇.*窗口内 3 篇，归并 2 个事件.*16:04:33 北京时间.*已跳过 1/);
  nodes(ui.render()).find(node => node.props.type === "search").props.onChange({ target: { value: "没有匹配" } });
  assert.match(text(ui.render()), /窗口内 3 篇，归并 2 个事件.*历史筛选后 0 个事件.*清除历史筛选/);
  response = csv.split("\n")[0];
  assert.match(await search(), /未取得窗口内报道/);
  response = null;
  assert.match(await search(), /历史查询失败/);
});

test("announcements preserve latest original publication precision and distinguish truncation, absence and failure", async () => {
  const first = { id: "a", title: "进展", disclosureDate: "2026-12-30", publishedAt: "2026-12-30T02:00:00Z" };
  const last = { id: "b", title: "通过", disclosureDate: "2026-12-31", publishedAt: "2026-12-31T08:00:00Z" };
  const query = async (items, truncated = false) => {
    const ui = panel("AnnouncementAlignment", async () => ({
      ok: !!items, json: async () => ({ from: "2026-12-30", to: "2026-12-31", state: "ready", truncated, items }),
    }));
    ui.render().props.onToggle({ currentTarget: { open: true } });
    ui.render();
    ui.effect();
    await flush();
    return text(ui.render());
  };
  assert.match(await query([{ ...first, disclosures: [first, last] }]), /匹配 2 份原文，归并 1 个事件.*最新披露 2026-12-31 16:00:00 北京时间/);
  assert.match(await query([{ ...last, publishedAt: null }]), /最新披露 2026-12-31（时刻不全）/);
  assert.match(await query([]), /暂无可展示的原始公告/);
  assert.doesNotMatch(await query([], true), /暂无可展示的原始公告/);
  assert.match(await query([], true), /可能不完整/);
  assert.match(await query(null), /公告源暂不可用.*重试/);
});
