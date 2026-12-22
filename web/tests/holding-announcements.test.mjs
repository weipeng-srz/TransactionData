import assert from "node:assert/strict";
import test from "node:test";
import { createHoldingAnnouncementsHandler } from "../app/api/holding-announcements/route.ts";
import { fetchHoldingAnnouncements } from "../app/lib/cninfoAnnouncements.ts";
import { compareAnnouncementToSignal, parseCninfoAnnouncements } from "../app/lib/holdingAnnouncements.ts";

const code = "600123";
const day = "2026-12-07";
const now = new Date("2026-12-08T06:00:00Z");
const announcement = (id, title, dateTime = `${day}T00:00:00+08:00`, extra = {}) => ({
  secCode: code,
  announcementId: id,
  announcementTitle: title,
  announcementTime: Date.parse(dateTime),
  adjunctUrl: `finalpage/${day}/${id}.PDF`,
  ...extra,
});

function parse(announcements) {
  return parseCninfoAnnouncements({ announcements, totalRecordNum: announcements.length }, code, "2026-12-06", "2026-12-08", now);
}

test("overlapping publication entries deduplicate on official ID/URL and retain the earliest sourced timestamp", () => {
  const canonical = `https://static.cninfo.com.cn/finalpage/${day}/1000000010.PDF`;
  const title = "关于拟收购股权的公告";
  const feed = parse([
    announcement("1000000010", title, `${day}T14:20:00+08:00`),
    announcement("1000000010", title, `${day}T13:40:00+08:00`, { adjunctUrl: `${canonical}?from=search` }),
    announcement("1000000099", title, `${day}T13:41:00+08:00`, { adjunctUrl: canonical }),
    announcement("1000000011", title, `${day}T14:01:00+08:00`, { adjunctUrl: `https://evil.invalid/finalpage/${day}/1000000011.PDF` }),
    announcement("1000000012", title, `${day}T14:01:00+08:00`, { secCode: "600129" }),
    announcement("1000000013", title, `${day}T14:01:00+08:00`, { adjunctUrl: `https://static.cninfo.com.cn@evil.invalid/finalpage/${day}/1000000013.PDF` }),
  ]);
  assert.equal(feed.items.length, 1);
  assert.deepEqual(feed.items[0], {
    id: "1000000010", title, url: canonical, disclosureDate: day, publishedAt: "2026-12-07T05:40:00.000Z",
    stage: "proposal", update: false,
  });
  assert.equal(compareAnnouncementToSignal(feed.items[0], day, "13:39"), "晚于信号 K 线时间");
  assert.equal(compareAnnouncementToSignal(feed.items[0], day, "13:40"), "与信号同分钟");
  assert.equal(compareAnnouncementToSignal(feed.items[0], day, "13:41"), "早于信号 K 线时间");
  assert.equal(compareAnnouncementToSignal(feed.items[0], day, ""), "早于信号 K 线时间");
});

test("a calendar-date marker or ingestion timestamp cannot order an announcement against a signal", () => {
  const feed = parse([announcement("1000000010", "关于收购方案的进展公告", `${day}T00:00:00+08:00`, {
    storageTime: Date.parse(`${day}T13:30:00+08:00`),
  })]);
  const [item] = feed.items;
  assert.equal(item.disclosureDate, day);
  assert.equal(item.publishedAt, null);
  assert.equal(item.update, true);
  assert.equal(item.stage, "unknown");
  assert.equal(compareAnnouncementToSignal(item, day, "13:30"), "分钟先后待核验");
});

test("stage labels require explicit title evidence and reject negated, terminated and merely revised events", () => {
  const titles = [
    ["关于拟收购股权的公告", "proposal", false],
    ["2026年临时股东大会决议公告", "vote", false],
    ["关于取得监管部门核准批复的公告", "approved", false],
    ["关于收购标的完成交割的公告", "implemented", false],
    ["关于拟收购股权方案的修订公告", "unknown", true],
    ["关于拟收购股权终止的公告", "unknown", false],
    ["关于尚未获批的公告", "unknown", false],
    ["关于未获得批准的公告", "unknown", false],
    ["关于股东大会未通过议案的公告", "unknown", false],
    ["关于重组未完成实施的公告", "unknown", false],
  ];
  const feed = parse(titles.map(([title], index) => announcement(String(1000000000 + index), title)));
  assert.deepEqual(feed.items.map(({ title, stage, update }) => [title, stage, update]), titles);
});

test("groups official filings about one named stake across stages without grouping unrelated acquisitions or new repurchases", () => {
  const proposal = announcement("1000000041", "关于拟收购星海科技有限公司51%股权的公告", `${day}T10:10:00+08:00`);
  const approved = announcement("1000000042", "关于收购星海科技有限公司51%股权事项审议通过的公告", `${day}T12:10:00+08:00`);
  const implemented = announcement("1000000043", "关于收购星海科技有限公司51%股权完成交割的公告", `${day}T14:10:00+08:00`);
  const other = announcement("1000000044", "关于拟收购星海科技有限公司20%股权的公告", `${day}T10:12:00+08:00`);
  const old = announcement("1000000045", "关于注销前次回购股份完成的公告", `${day}T14:14:00+08:00`);
  const newPlan = announcement("1000000046", "关于拟回购公司股份并注销的公告", `${day}T14:15:00+08:00`);
  const { items } = parse([implemented, approved, other, proposal, old, newPlan]);
  assert.equal(items.length, 4);
  const event = items.find((item) => item.id === implemented.announcementId);
  assert.equal(event.publishedAt, "2026-12-07T02:10:00.000Z");
  assert.equal(event.url, `https://static.cninfo.com.cn/${implemented.adjunctUrl}`);
  assert.equal(event.stage, "implemented");
  assert.deepEqual(event.disclosures.map((item) => item.stage), ["proposal", "approved", "implemented"]);
  assert.equal(items.find((item) => item.id === old.announcementId).eventType, "prior-repurchase-cancellation");
  assert.equal(items.find((item) => item.id === newPlan.announcementId).stage, "proposal");
  assert.equal(items.find((item) => item.id === newPlan.announcementId).eventType, undefined);
});

test("the official feed resolves the exact A-share security and only fetches the adjacent dates", async () => {
  const calls = [];
  const mockedFetch = async (url, options) => {
    calls.push([url, Object.fromEntries(options.body)]);
    if (calls.length === 1) return Response.json([{ code, orgId: "a2bc", category: "A股" }]);
    return Response.json({ announcements: [announcement("1000000010", "权益分派实施公告")], totalRecordNum: 35, hasMore: true });
  };
  const result = await fetchHoldingAnnouncements(code, day, undefined, mockedFetch, now);
  assert.equal(result.state, "ready");
  assert.equal(result.truncated, true);
  assert.deepEqual(calls.map(([url]) => url), [
    "https://www.cninfo.com.cn/new/information/topSearch/query",
    "https://www.cninfo.com.cn/new/hisAnnouncement/query",
  ]);
  assert.equal(calls[1][1].stock, `${code},a2bc`);
  assert.equal(calls[1][1].column, "sse");
  assert.equal(calls[1][1].seDate, "2026-12-06~2026-12-08");
  assert.equal((await fetchHoldingAnnouncements("US:ZZZZ", day, undefined, mockedFetch, now)).state, "not-covered");
  assert.equal(calls.length, 2);
});

test("API distinguishes invalid query, source failure and a verified empty response", async () => {
  const request = (date) => new Request(`https://example.invalid/api/holding-announcements?stock=${code}&date=${date}`);
  const handler = createHoldingAnnouncementsHandler(async () => ({ state: "ready", items: [] }), () => now);
  assert.equal((await handler(request("2026-11-31"))).status, 400);
  assert.equal((await handler(request("2026-12-09"))).status, 400);
  const response = await handler(request(day));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { state: "ready", items: [] });
  const failed = createHoldingAnnouncementsHandler(async () => { throw new Error("offline"); }, () => now);
  assert.equal((await failed(request(day))).status, 502);
});

test("cninfo uses the Worker redirect mode and rejects an upstream redirect", async () => {
  const redirects = [];
  await assert.rejects(fetchHoldingAnnouncements(code, day, undefined, async (_, init) => {
    redirects.push(init.redirect);
    return Response.redirect("https://example.test/", 302);
  }, now), /HTTP 302/);
  assert.deepEqual(redirects, ["manual"]);
});
