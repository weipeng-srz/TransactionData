import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import * as events from "../app/lib/reviewEvents.ts";
import * as citations from "../app/lib/reviewCitation.ts";
import { exchangeClock } from "../app/lib/quoteEvidence.ts";
import { loadReviewTimeline, reviewIndustrySubject } from "../app/lib/reviewEvents.ts";
import { validReviewCitation } from "../app/lib/reviewCitation.ts";
import { createReviewEntry, emptyJournal, followUpReview, nextReviewDate, parseJournal } from "../app/lib/tradingJournal.ts";

const now = new Date("2025-12-29T01:00:00+08:00");
const cn = { market: "CN", code: "600519" };
const us = { market: "US", code: "AAPL" };
const csv = rows => ["股票代码,情绪倾向,新闻标题,原文链接,发布时间,媒体来源", ...rows].join("\r\n");
const document = (id, title, date, time = null) => ({
  id, title, disclosureDate: date, publishedAt: time, url: `https://static.cninfo.com.cn/finalpage/${date}/${id}.pdf`,
});
const feed = { state: "ready", from: "2025-12-27", to: "2025-12-29", truncated: false, items: [] };
const citation = {
  stock: cn.code, kind: "news", title: "订单放缓", source: "样例",
  url: "https://example.test/orders", publishedAt: "2025-12-28", receivedAt: now.toISOString(),
};

test("a signed-in review requests only the security, optional historical day and limit, never private research fields", async () => {
  const calls = [];
  const first = document("123456", "拟投资扩产", "2025-12-27");
  const update = document("123457", "扩产方案更正", "2025-12-28", "2025-12-28T05:00:00Z");
  const data = await loadReviewTimeline({ ...cn, thesis: "保密", nextAction: "回看订单" }, new AbortController().signal, "", async (path, init) => {
    calls.push([path, init.body]);
    if (init.method === "POST") return new Response(csv([
      "600519,中性,订单变化,https://example.test/now,2025-12-29,样例媒体",
      "600519,中性,未来报道,https://example.test/future,2025-12-29 01:00:01,样例媒体",
      "600519,中性,无时间,https://example.test/unknown,,样例媒体",
      "600519,中性,坏链接,https://alice:password@example.test/,2025-12-28,样例媒体",
    ]));
    return Response.json({ ...feed, truncated: true, items: [{ ...update, disclosureDate: first.disclosureDate, disclosures: [first, update] }] });
  }, now);
  assert.deepEqual(calls, [
    ["/api/local-stock-news", '{"code":"600519","limit":100}'],
    ["/api/holding-announcements?stock=600519&date=2025-12-28", undefined],
  ]);
  assert.deepEqual(data.events.map(event => event.citation.publishedAt), ["2025-12-29", "2025-12-28 13:00:00", "2025-12-27"]);
  assert.equal(data.events[0].subject, "订单与交付");
  assert.equal(data.events[1].stage, "更正或补充");
  assert.equal(data.events[2].citation.title, first.title);
  assert.match(data.gaps.join(" "), /截断.*3 条/);
});

test("US disclosures remain on exchange day across Beijing midnight, including a missing clock without inventing midnight", async () => {
  const paths = [];
  const data = await loadReviewTimeline(us, new AbortController().signal, "", async path => {
    paths.push(path);
    return new Response(csv([
      "AAPL,中性,订单上升,https://example.test/1,2025-12-29T00:30:00+08:00,新闻",
      "AAPL,中性,公司声明,https://example.test/2,2025-12-28,来源",
      "AAPL,中性,当晚财报,https://example.test/3,2025-12-28 16:00,来源",
      "AAPL,中性,过期,https://example.test/4,2025-12-13 16:00,来源",
    ]));
  }, now);
  assert.deepEqual(paths, ["/api/us-stock-news"]);
  assert.equal(data.through, "2025-12-28");
  assert.deepEqual(data.events.map(event => event.citation.publishedAt), ["2025-12-28 11:30:00", "2025-12-28"]);
  assert.equal(data.events[0].citation.stock, "US:AAPL");
  assert.match(data.gaps.join(" "), /未覆盖独立公告/);
  await assert.rejects(loadReviewTimeline(us, new AbortController().signal, "2025-12-29", undefined, now), /截止日/);
});

test("historical queries are dated and do not substitute the latest feed on an error", async () => {
  const calls = [];
  const result = await loadReviewTimeline(cn, new AbortController().signal, "2025-12-25", async (url, init) => {
    if (init.method === "POST") {
      calls.push(JSON.parse(init.body));
      return new Response(csv(["600519,中性,历史记录,https://example.test/ok,2025-12-25,来源", "600519,中性,晚到记录,https://example.test/later,2025-12-26,来源"]));
    }
    return Response.json(feed); // mismatched dates
  }, now);
  assert.deepEqual(calls, [{ code: "600519", limit: 100, through: "2025-12-25" }]);
  assert.match(result.gaps.join(" "), /公告查询失败/);
  assert.deepEqual(result.events.map(event => event.citation.title), ["历史记录"]);
});

test("wrong security fails just that source and preserves an independent announcement", async () => {
  const result = await loadReviewTimeline(cn, new AbortController().signal, "", async (url, init) =>
    init.method === "POST" ? new Response(csv(["000001,中性,错误证券,https://example.test/ok,2025-12-29,来源"]))
      : Response.json({ ...feed, items: [document("123457", "产品审批", "2025-12-28")] }), now);
  assert.match(result.gaps.join(" "), /个股报道查询失败/);
  assert.equal(result.events[0].citation.kind, "filing");
  assert.equal(result.events.length, 1);
});

test("a full raw news page marks truncation before consolidation", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => `AAPL,中性,新品上市,https://example.test/news/${i},2025-12-28,来源`);
  const result = await loadReviewTimeline(us, new AbortController().signal, "", async () => new Response(csv(rows)), now);
  assert.match(result.gaps.join(" "), /100 篇/);
  assert.equal(result.events.length, 1);
});

test("aborting a closed event panel releases stalled requests instead of displaying late data", async () => {
  const abort = new AbortController();
  const task = loadReviewTimeline(cn, abort.signal, "", () => new Promise(() => {}), now);
  await Promise.resolve();
  abort.abort();
  await assert.rejects(task, { name: "AbortError" });
});

test("industry clues use explicit title signals or a named sector, not a placeholder", () => {
  assert.equal(reviewIndustrySubject("半导体板块回顾", "半导体"), "半导体");
  assert.equal(reviewIndustrySubject("股票价格回顾", "股票"), "");
  assert.equal(reviewIndustrySubject("Capex update"), "产能与投入");
  assert.equal(reviewIndustrySubject("光伏制造出口管制"), "政策与贸易");
  assert.equal(events.reviewEventStage("年报预约披露日调整"), "预约 · 进展");
  assert.equal(events.reviewEventStage("年报正式披露"), "");
});

test("assessment and selected source are snapshots and survive backup, later edits do not rewrite them", () => {
  const entry = { ...createReviewEntry("2025-12-20", cn), reviewDate: "2025-12-27", thesis: "订单将增长", nextAction: "核对披露" };
  const decision = { verdict: "refuted", citations: [{ ...citation }] };
  const reviewed = followUpReview(entry, "done", "实际订单减少", "", decision);
  decision.citations[0].title = "后续改动";
  reviewed.thesis = "后来修改假设";
  const saved = parseJournal(JSON.stringify({ ...emptyJournal(), entries: [reviewed] })).entries[0];
  const historical = saved.followUps[0].assessment;
  assert.equal(historical.thesis, entry.thesis);
  assert.equal(historical.nextAction, entry.nextAction);
  assert.equal(historical.verdict, "refuted");
  assert.deepEqual(historical.citations, [citation]);
  assert.equal(entry.followUps, undefined);
  assert.throws(() => followUpReview(entry, "observe", "待验证", "2099-01-01", decision), /判定/);
  assert.throws(() => followUpReview(entry, "done", "确认", "", { ...decision, citations: [citation, citation] }), /重复/);
  assert.throws(() => followUpReview(entry, "done", "确认", "", { ...decision, citations: Array(4).fill(citation) }), /上限/);
  historical.citations[0].stock = "000001";
  assert.throws(() => parseJournal({ ...emptyJournal(), entries: [saved] }), /复核事件/);
});

test("imported citations reject unsafe links, private credentials, forged filing hosts, invalid and future dates", () => {
  for (const invalid of [
    { url: "javascript:alert(1)" }, { url: "https://a:b@example.test/" },
    { kind: "filing", source: "巨潮资讯" }, { publishedAt: "2025-02-30" }, { publishedAt: "2025-12-29 02:00:00" },
    { receivedAt: "not a timestamp" }, { stock: "AAPL" }, { secret: "unapproved field" },
  ]) assert.equal(validReviewCitation({ ...citation, ...invalid }, cn.market, cn.code), false);
});

test("backup cannot move a citation and its review into the future on the same Beijing day or after an entry edit", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.valueOf() });
  const entry = { ...createReviewEntry("2025-12-20", cn), reviewDate: "2025-12-27", thesis: "订单将增长" };
  const reviewed = followUpReview(entry, "done", "核对完毕", "", { verdict: "refuted", citations: [citation] });
  const state = { ...emptyJournal(), entries: [reviewed] };
  const assessment = reviewed.followUps[0].assessment;
  const future = new Date(Date.now() + 300_000).toISOString();
  reviewed.updatedAt = future;
  assessment.reviewedAt = future;
  assessment.citations[0].receivedAt = future;
  assessment.citations[0].publishedAt = "2025-12-29 01:04:50";
  assert.throws(() => parseJournal(state), /复核时刻/);
  t.mock.timers.tick(300_000);
  assert.doesNotThrow(() => parseJournal(state));
  reviewed.updatedAt = now.toISOString();
  assert.throws(() => parseJournal(state), /记录更新时间/);
});

// Exercise the actual TSX controls without a browser or any upstream traffic.
function reviewComponent(name, dependencies) {
  const slots = [];
  let cursor = 0;
  const modules = {
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = initial;
        return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
      },
      useRef(initial) { return slots[cursor++] ??= { current: initial }; },
      useId: () => "review-action-form",
      useEffect() {},
    },
    "../../components/AppSelect": { AppSelect: "AppSelect", SelectOption: "SelectOption" },
    "react/jsx-runtime": jsxRuntime, "../../lib/reviewCitation": citations,
    "../../lib/quoteEvidence": { exchangeClock }, "../../lib/tradingJournal": { nextReviewDate },
    ...dependencies,
  };
  const source = readFileSync(new URL(`../app/features/review/${name}.tsx`, import.meta.url), "utf8");
  const exports = {};
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  vm.runInNewContext(code, { exports, AbortController, require: id => id.endsWith(".css") ? { default: {} } : modules[id] });
  function tree(node) {
    return React.isValidElement(node) ? [node, ...React.Children.toArray(node.props.children).flatMap(tree)] : [];
  }
  return { ...exports, render(props) { cursor = 0; return tree(exports.default(props)); } };
}

test("the event selector loads on demand, retains first receipt on refresh and submits a user verdict with evidence", async () => {
  let reads = 0;
  const eventView = reviewComponent("ReviewEvents", { "../../lib/reviewEvents": {
    ...events, async loadReviewTimeline() {
      const receivedAt = new Date(now.valueOf() + reads++ * 1000).toISOString();
      return { coverage: [], gaps: [], events: [{ citation: { ...citation, receivedAt }, subject: "订单与交付" }] };
    },
  } });
  const form = reviewComponent("ReviewFollowUp", { "./ReviewEvents": eventView });
  const entry = { ...createReviewEntry("2025-12-20", cn), reviewDate: "2025-12-27", thesis: "订单将增长", tags: ["行业·机械"] };
  let saved;
  const props = { entry, today: "2025-12-27", onSubmit: async (...args) => { saved = followUpReview(entry, ...args); return true; } };
  const panel = () => form.render(props).find(node => node.type === eventView.default).props;
  const controls = () => eventView.render(panel());
  const find = type => form.render(props).find(node => node.type === type);
  assert.equal(panel().sector, "机械");
  assert.equal(reads, 0);
  controls()[0].props.onToggle({ currentTarget: { open: true } });
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
  controls().find(node => node.type === "button").props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  controls().find(node => node.props.type === "checkbox").props.onChange();
  assert.equal(panel().selected[0].receivedAt, citation.receivedAt);
  form.render(props).find(node => node.props.children === "已复核").props.onClick();
  assert.equal(find("AppSelect").props.value, "undetermined");
  assert.equal(form.render(props).find(node => node.props.type === "submit").props.disabled, true);
  find("AppSelect").props.onChange({ target: { value: "refuted" } });
  find("textarea").props.onChange({ target: { value: "披露低于预期" } });
  await find("form").props.onSubmit({ preventDefault() {} });
  assert.equal(saved.followUps[0].assessment.verdict, "refuted");
  props.entry = saved;
  assert.equal(find(eventView.default), undefined);
  const history = find(eventView.CitationLink);
  assert.equal(history.props.item.url, citation.url);
  const link = eventView.CitationLink(history.props).props.children[0];
  assert.equal(link.props.rel, "noreferrer");
});

test("follow-up disclosures toggle, retain input and return focus to their own trigger on cancellation", () => {
  const form = reviewComponent("ReviewFollowUp", { "./ReviewEvents": { default: "ReviewEvents" } });
  const props = {
    entry: { ...createReviewEntry("2025-12-20", cn), reviewDate: "2025-12-27", thesis: "长假设和验证条件。".repeat(30) },
    today: "2025-12-27", onSubmit: () => assert.fail("a disclosure must not submit a review"),
  };
  const find = type => form.render(props).find(node => node.type === type);
  const button = label => form.render(props).find(node => node.type === "button" && node.props.children === label);
  const panel = () => form.render(props).find(node => node.props.id === button("延期").props["aria-controls"]);
  assert.equal(panel().props.hidden, true);
  button("已复核").props.onClick();
  assert.equal(button("已复核").props["aria-expanded"], true);
  assert.equal(panel().props.hidden, false);
  assert.equal(find("summary").props.children, "回看当时的假设");
  assert.equal(find("form").props["aria-label"], "已复核");
  find("textarea").props.onChange({ target: { value: "暂时保留的复核理由" } });
  button("延期").props.onClick();
  assert.equal(button("已复核").props["aria-expanded"], false);
  assert.equal(button("延期").props["aria-expanded"], true);
  assert.equal(find("input").props.type, "date");
  button("延期").props.onClick();
  assert.equal(panel().props.hidden, true);
  button("需要再观察").props.onClick();
  assert.equal(find("textarea").props.value, "暂时保留的复核理由");
  let focused = false;
  button("需要再观察").props.ref.current = { focus() { focused = true; } };
  button("取消").props.onClick();
  assert.ok(focused);
  assert.equal(panel().props.hidden, true);
  assert.equal(find("form"), undefined);
});
