import assert from "node:assert/strict";
import test from "node:test";
import { compareAnnouncementToSignal, parseCninfoAnnouncements } from "../app/lib/holdingAnnouncements.ts";
import { aggregateCandles, createDemoDataset } from "../app/lib/market.ts";
import { parseNewsCsv } from "../app/lib/news.ts";
import { groupNewsEvents } from "../app/lib/newsEvents.ts";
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
  const { items } = news([[proposed, pdf, yesterday], [`关于${deal}终止的公告`, "https://example.com/update", today, -1]]);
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
