import assert from "node:assert/strict";
import test from "node:test";
import { compareAnnouncementToSignal, parseCninfoAnnouncements } from "../app/lib/holdingAnnouncements.ts";
import { aggregateCandles, createDemoDataset } from "../app/lib/market.ts";
import { parseNewsCsv } from "../app/lib/news.ts";
import { groupNewsEvents } from "../app/lib/newsEvents.ts";
import { buildChartEvents } from "../app/lib/research.ts";
import { buildEventStudies } from "../app/lib/advancedResearch.ts";
import { fetchRemoteNewsCsv } from "../app/lib/remoteNews.ts";
import { newsAtCutoff } from "../app/lib/predictionNews.ts";
import { buildNextDayPrediction } from "../app/lib/nextDayPrediction.ts";
import { buildPortfolioWorkbenchDigest } from "../app/lib/portfolioWorkbench.ts";

const code = "600000";
const deal = "收购星海新技术开发科技有限公司51%股权";
const proposed = `关于拟${deal}的公告`;
const approved = `关于${deal}事项审议通过的公告`;
const pdf = "https://static.cninfo.com.cn/finalpage/2026-06-29/1000000010.PDF";

function news(rows) {
  const header = "股票代码,股票名称,新闻标题,发布时间,情绪倾向,情绪得分,原文链接,媒体来源,相关性得分,采集时间";
  return parseNewsCsv([header, ...rows.map(([title, url, date = "2026-06-29", score = 1]) =>
    [code, "测试公司", title, date, score > 0 ? "正面" : "负面", score, url, "公告", 1, "2026-06-30 15:00:00"].join(","))].join("\n"));
}

test("similar headlines cannot suppress distinct stakes or stages, and copies keep their own sources", () => {
  const { items } = news([
    [proposed, pdf],
    ["测试公司：" + proposed, "https://example.com/reprint"],
    [proposed.replace("51%", "52%"), "https://example.com/other"],
    [proposed + "（修订）", "https://example.com/revised"],
    [approved, "https://example.com/confirmed", "2026-06-30 10:01:00"],
  ]);
  assert.equal(items.length, 4);
  const events = groupNewsEvents(items);
  assert.equal(events.length, 2);
  assert.equal(events[0].item.title, approved);
  assert.equal(events[0].stage, "通过");
  assert.equal(events[0].disclosure.url, pdf);
  assert.equal(events[0].disclosure.publishedAt, "2026-06-29");
  assert.deepEqual(events[0].sources.map((source) => source.stage).sort(), ["拟议", "拟议", "更正或补充", "通过"].sort());
  assert.equal(events[1].sources.length, 1);
});

test("event presentation and a sentiment filter cannot assign a later revision to an earlier model cutoff", () => {
  const data = createDemoDataset();
  const candles = aggregateCandles(data.rows, data.codes[0], "1d");
  const yesterday = candles.at(-2).date;
  const today = candles.at(-1).date;
  const { items } = news([[proposed, pdf, yesterday + " 14:00:00"], [`关于${deal}终止的公告`, "https://example.com/update", today + " 14:00:00", -1]]);
  const before = structuredClone(items);
  const [event] = groupNewsEvents(items);
  assert.equal(event.stage, "涉及终止或撤回");
  assert.equal(groupNewsEvents(items, "正面")[0].item.title, proposed);
  assert.deepEqual(groupNewsEvents(items, "中性"), []);
  assert.deepEqual(items, before);
  const model = (mode) => buildNextDayPrediction(candles, { market: "CN", mode, newsItems: items }).externalContext.news;
  assert.equal(model("today").cutoff, yesterday);
  assert.equal(model("today").itemCount, 1);
  assert.equal(model("today").weightedScore, 1);
  assert.equal(model("tomorrow").itemCount, 2);
  const digest = buildPortfolioWorkbenchDigest([{ code, name: "测试公司" }], {}, {
    [code]: { date: today, newsItems: items, status: "ready" },
  });
  assert.equal(digest.attentionNews.length, 1);
  assert.equal(digest.negativeNewsCount, 1);
  assert.match(digest.attentionNews[0].eventSummary, /终止.*2 份来源.*原始披露/);
});

test("filing identifiers are scoped by issuer and a media label or spoofed filing domain is not an original", () => {
  const { items } = news([
    ["分红计划（公告编号：2026-001）", "https://static.cninfo.com.cn.example.org/finalpage/2026-06-29/1000000010.PDF"],
    ["权益分派实施公告（公告编号：2026-001）", "https://example.com/1", ""],
    ["分红计划（公告编号：2026-002）", "https://example.com/2"],
  ]);
  const events = groupNewsEvents([...items, { ...items[0], code: "000001" }]);
  assert.equal(events.length, 3);
  const pair = events.find((event) => event.sources.length === 2);
  assert.equal(pair.item.publishedAt, "2026-06-29");
  assert.equal(pair.sources.at(-1).publishedAt, "");
  assert.equal(pair.disclosure, undefined);
});

test("tracking arguments are ignored without erasing document IDs or merging vague recurring headlines", () => {
  const { items } = news([
    ["回购公司股份进展", "https://example.com/a?id=1&utm_campaign=x"],
    ["公司回购进展", "https://example.com/a?id=1", "2026-06-30"],
    ["回购公司股份进展", "https://example.com/a?id=2", "2026-06-28"],
  ]);
  const events = groupNewsEvents(items);
  assert.equal(events.length, 2);
  assert.equal(events[0].sources.length, 1);
  assert.equal(events[0].stage, "进展");
});

test("each filing is compared against the signal at its own time, not an earlier event time", () => {
  const announcements = [proposed, approved].map((announcementTitle, index) => ({
    secCode: code, announcementTitle, announcementTime: Date.parse(`2026-06-29T${index ? "14:40" : "10:00"}:00+08:00`),
    announcementId: `10000000${index}`, adjunctUrl: `finalpage/2026-06-29/10000000${index}.PDF`,
  }));
  const { items: [event] } = parseCninfoAnnouncements({ announcements, totalRecordNum: announcements.length },
    code, "2026-06-29", "2026-06-29", new Date("2026-06-29T07:00:00Z"));
  assert.deepEqual(event.disclosures.map((doc) => compareAnnouncementToSignal(doc, "2026-06-29", "14:24")),
    ["早于信号 K 线时间", "晚于信号 K 线时间"]);
  assert.equal(compareAnnouncementToSignal(event, "2026-06-29", "14:24"), "晚于信号 K 线时间");
});

test("a later repost cannot supply the original time, and today's scheduled release stays unavailable", () => {
  const record = (id, stamp) => ({
    secCode: code, announcementTitle: proposed, announcementTime: Date.parse(stamp + "+08:00"),
    announcementId: id, adjunctUrl: `finalpage/2026-06-29/${id}.PDF`,
  });
  const rows = [record("100000000", "2026-06-29T00:00"), record("100000000", "2026-06-30T10:12"),
    record("100000001", "2026-06-30T15:00")];
  for (const announcements of [rows, rows.toReversed()]) {
    const feed = parseCninfoAnnouncements({ announcements, totalRecordNum: 3 },
      code, "2026-06-29", "2026-06-30", new Date("2026-06-30T04:00:00Z"));
    assert.equal(feed.items.length, 1);
    assert.equal(feed.items[0].id, "100000000");
    assert.equal(feed.items[0].disclosureDate, "2026-06-29");
    assert.equal(feed.items[0].publishedAt, null);
    assert.equal(feed.items[0].disclosures, undefined);
  }
});

test("three same-day buyback headlines become one chart and study event with all original publications", async (context) => {
  const publications = [
    ["亨通光电：累计回购213万股，成交总金额8237.94万元", "18:23:03"],
    ["亨通光电(600487.SH)：已累计回购213万股股份", "18:12:24"],
    ["亨通光电：已累计回购213万股 支付金额8237.94万元", "18:12:16"],
  ];
  const rows = publications.map(([title, time], index) => ({
    Art_Title: title, Art_Url: "https://example.test/" + index, Author: "媒体" + index, Art_ShowTime: "2026-12-23 " + time,
  }));
  context.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.hostname === "searchapi.eastmoney.com") {
      return Response.json({ QuotationCodeTable: { Data: [{ Code: "600487", Name: "亨通光电", Classify: "AStock", QuoteID: "1.600487" }] } });
    }
    if (url.hostname === "search.sina.com.cn") return new Response("", { status: 429 });
    assert.equal(url.hostname, "np-listapi.eastmoney.com");
    return Response.json({ code: 1, data: { list: [...rows, rows[0], { ...rows[0], Art_ShowTime: "2026-12-22 11:05:18" }] } });
  });
  const { items, summary } = parseNewsCsv(await fetchRemoteNewsCsv("600487", 30));
  assert.equal(summary.total, 2, "a different publication day remains distinct, even with the same headline and URL");
  const [latest] = items;
  assert.equal(latest.duplicateCount, 3);
  assert.equal(latest.reports.length, 3);
  assert.equal(groupNewsEvents(items)[0].sources.length, 3);
  for (const input of [items, items.flatMap((item) => item.reports ?? [item])]) {
    const chart = buildChartEvents(input, {}, "600487");
    assert.deepEqual(chart.map(event => event.date), ["2026-12-22", "2026-12-23"]);
    const studies = buildEventStudies(chart, [{ date: "2026-12-23", close: 40 }, { date: "2026-12-24", close: 44 }]);
    assert.equal(studies.length, 1);
    assert.equal(studies[0].category, "回购");
    assert.ok(Math.abs(studies[0].onePeriod - 10) < 1e-8);
    assert.deepEqual(studies[0].sources.map(s => s.publishedAt), ["2026-12-23 18:12:16", "2026-12-23 18:12:24", "2026-12-23 18:23:03"]);
  }
});

test("a buyback key respects share units, issuer, as-of date, stages, conflicting amounts and historical availability", () => {
  const execution = "测试公司：累计回购213万股";
  const missing = [execution, "https://example.test/b", "2026-06-29 11:00:00"];
  const amount = [execution + "耗资100万元", "https://example.test/a", "2026-06-29 10:00:00"];
  const conflict = [execution + "耗资200万元", "https://example.test/c", "2026-06-29 16:00:00"];
  const same = ["测试公司(600000.SH)：已累计回购公司股份2130000股支付金额1000000元", "https://example.test/d"];
  const { items } = news([missing, amount, same]);
  assert.equal(items.length, 1);
  assert.equal(items[0].sources.length, 3);
  const isolated = news([
    missing,
    ["测试公司：首次回购213万股", "https://example.test/first"],
    ["测试公司：拟回购213万股", "https://example.test/plan"],
    ["测试公司：累计回购213股", "https://example.test/small"],
    ["测试公司：截至6月20日累计回购213万股", "https://example.test/day20"],
    ["测试公司：截至6月21日累计回购213万股", "https://example.test/day21"],
    ["测试公司：累计回购213万股并完成注销", "https://example.test/cancel"],
  ]).items;
  assert.equal(isolated.length, 7);
  assert.equal(groupNewsEvents([...isolated, { ...isolated[0], code: "000001" }]).length, 8);
  const conflictItems = news([amount, missing, conflict]).items;
  assert.equal(conflictItems.length, 3);
  for (const input of [conflictItems, conflictItems.toReversed()]) {
    assert.equal(groupNewsEvents(input).length, 3);
    assert.equal(buildChartEvents(input, {}, code).length, 3);
    const cutoff = newsAtCutoff(input, "CN", "2026-06-29", "15:00:00");
    assert.equal(cutoff.length, 1);
    assert.equal(cutoff[0].duplicateCount, 2, "the later conflict cannot rewrite the earlier grouping");
  }
});

test("study dates and stages stay distinct even when the news timeline links one deal", () => {
  const { items } = news([
    [proposed, pdf, "2026-06-29 08:00:00"],
    [approved, "https://example.test/approved", "2026-06-29 14:00:00"],
    [approved, "https://example.test/reprint", "2026-06-30 09:00:00"],
  ]);
  assert.equal(groupNewsEvents(items).length, 1);
  assert.deepEqual(buildChartEvents(items, {}, code).map(event => event.date), ["2026-06-29", "2026-06-29", "2026-06-30"]);
});

test("share units compare exactly without rounding fractional shares or dropping a decimal", () => {
  const { items } = news([
    ["测试公司：累计回购8.13万股", "https://example.test/decimal"],
    ["测试公司：累计回购81300股", "https://example.test/shares"],
    ["测试公司：累计回购0.000813亿股", "https://example.test/hundred-million"],
    ["测试公司：累计回购8.13001万股", "https://example.test/imprecise"],
    ["测试公司：累计回购813万股", "https://example.test/large"],
  ]);
  assert.equal(items.length, 3);
  assert.deepEqual(items.map(item => item.duplicateCount).sort(), [1, 1, 3]);
});

function personnel(rows) {
  const header = "股票代码,股票名称,新闻标题,新闻摘要,发布时间,情绪倾向,情绪得分,原文链接,媒体来源,相关性得分";
  return parseNewsCsv([header, ...rows.map(([title, summary, time, score = -1, url, media], index) => [
    "600018", "上港集团", title, summary, "2026-12-" + (time ?? "24 10:00:00"),
    score < 0 ? "负面" : "正面", score, url ?? "https://example.test/" + index, media ?? "媒体" + index, 1,
  ].join(","))].join("\n"));
}

test("one dated resignation reported by six outlets is one vote and study with six traceable sources", () => {
  const filing = "https://static.cninfo.com.cn/finalpage/2026-12-24/1225740069.PDF";
  const rows = [
    ["上港集团：总裁宋晓东辞职", "12月23日收到辞职报告", "23 16:00:00"],
    ["上港集团：宋晓东先生辞去董事、总裁等职务", "公告编号：2026-067", "23 17:00:00"],
    ["上港集团董事兼总裁宋晓东因工作调整离任", "公司于2026年12月23日收到辞职报告", "23 18:00:00"],
    ["上港集团总裁辞任，董事长暂代职责", "12月24日公告称，总裁宋晓东于2026-12-23离任", "24 09:30:00"],
    ["上港集团总裁宋晓东卸任 董事长代行职责", "", "24 11:00:00"],
    ["上港集团关于董事、总裁离任暨董事长代行总裁职责的公告",
      "证券简称：上港集团 编号：2026-067 2026年12月23日收到总裁宋晓东先生的辞职报告", "24 14:00:00", 1, filing, "公告"],
  ];
  for (const dataset of [personnel(rows), personnel(rows.toReversed())]) {
    const { items, summary } = dataset;
    assert.equal(summary.total, 1);
    assert.equal(summary.negative, 1);
    assert.equal(summary.averageScore, -1, "a later official publication does not lend sentiment to the previous day");
    assert.equal(summary.latestAt, "2026-12-24 14:00:00");
    assert.equal(items[0].duplicateCount, 6);
    assert.equal(items[0].reports.length, 6);
    for (const input of [items, items[0].reports]) {
      const events = groupNewsEvents(input);
      assert.equal(events.length, 1);
      assert.equal(events[0].disclosure.url, filing);
      assert.equal(events[0].sources.length, 6);
      assert.deepEqual(groupNewsEvents(input, "正面"), []);
      const chart = buildChartEvents(input, {}, "600018");
      assert.deepEqual(chart.map(event => event.date), ["2026-12-23"]);
      assert.equal(chart[0].sources.length, 6);
    }
    assert.equal(newsAtCutoff(items, "CN", "2026-12-23", "15:00:00").length, 0);
    const before = newsAtCutoff(items, "CN", "2026-12-24", "10:00:00");
    assert.equal(before[0].duplicateCount, 4);
    assert.equal(before[0].sources.some(source => source.url === filing), false);
  }
});

test("different officers, roles, dates, corrections and ambiguous filings cannot be joined by a partial report", () => {
  const rows = [
    ["上港集团总裁宋晓东辞职", "12月23日收到辞职报告 公告编号：2026-067"],
    ["上港集团总裁宋晓东辞职", "12月23日收到辞职报告 公告编号：2026-068"],
    ["上港集团总裁宋晓东辞职", "12月23日收到辞职报告"],
    ["上港集团总裁宋晓东辞职", "12月24日收到辞职报告"],
    ["上港集团副总裁宋晓东离任", "12月23日收到辞职报告"],
    ["上港集团总裁王小明离任", "12月23日收到辞职报告"],
    ["上港集团总裁辞职", "12月23日收到辞职报告"],
    ["上港集团总裁宋晓东辞职更正公告", "公告编号：2026-067"],
    ["上港集团否认总裁宋晓东辞职", "12月23日收到辞职报告"],
    ["上港集团聘任新总裁", "新任总裁于12月23日履职"],
  ];
  for (const input of [rows, rows.toReversed()]) {
    const { items, summary } = personnel(input);
    assert.equal(summary.total, rows.length);
    assert.equal(groupNewsEvents(items).length, rows.length);
    assert.equal(buildChartEvents(items, {}, "600018").length, rows.length);
  }
  const numbered = personnel([
    ["上港集团发布经营数据", "公告编号：2026-066"],
    ["上港集团披露吞吐量情况（公告编号：2026—066）", ""],
    ["上港集团发布经营数据", "公告编号：2026-065"],
  ]);
  assert.equal(numbered.summary.total, 2);
  assert.equal(groupNewsEvents(numbered.items).length, 2);
  assert.equal(groupNewsEvents(numbered.items.flatMap(item => item.reports ?? [item])).length, 2);
});

test("a date-only source and a filing-only source agree without conflating unnamed or different deputies", () => {
  const reports = [
    ["上港集团总裁宋晓东辞职", "12月23日收到辞职报告"],
    ["上港集团总裁宋晓东辞职", "公告编号：2026-067"],
    ["上港集团副总裁离任", "副总裁张小三于12月23日离任"],
    ["上港集团副总裁离任", "副总裁王小五于12月23日离任"],
    ["上港集团副总裁离任", "12月23日收到辞职报告"],
  ];
  for (const rows of [reports, reports.toReversed()]) {
    const { items, summary } = personnel(rows);
    assert.equal(summary.total, 4);
    assert.equal(groupNewsEvents(items).length, 4);
    assert.equal(items.find(item => item.duplicateCount === 2).title, reports[0][0]);
  }
});
