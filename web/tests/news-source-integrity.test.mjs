import assert from "node:assert/strict";
import test from "node:test";

import { POST } from "../app/api/local-stock-news/route.ts";
import { catalystEvidence } from "../app/lib/candidateValidation.ts";
import { disclosureStageText, parseCninfoAnnouncements } from "../app/lib/holdingAnnouncements.ts";
import { parseNewsCsv } from "../app/lib/news.ts";
import { groupNewsEvents } from "../app/lib/newsEvents.ts";
import { newsAtCutoff } from "../app/lib/predictionNews.ts";
import { fetchRemoteNewsCsv, normalizeRemoteNewsRequest } from "../app/lib/remoteNews.ts";
import { fetchUSNewsCsv } from "../app/lib/usStockNews.ts";

const code = "000001";
const lookup = { Code: code, Name: "平安银行", Classify: "AStock", QuoteID: "0.000001" };
const article = { title: "平安银行公布财报", url: "https://example.test/report", ctime: 1_700_000_000 };
const backup = {
  Art_Title: "平安银行发布公告", Art_Url: "https://example.test/notice", Art_ShowTime: "2025-01-01 09:00:00",
};
const postNews = () => POST(new Request("https://example.test/api/local-stock-news", {
  method: "POST", body: JSON.stringify({ code }),
}));

function mockSources(t, loadSina, loadBackup, lookupResult = lookup) {
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    switch (url.hostname) {
      case "searchapi.eastmoney.com": return Response.json({ QuotationCodeTable: { Data: [lookupResult] } });
      case "search.sina.com.cn": return loadSina(url, options);
      case "np-listapi.eastmoney.com": return loadBackup(url, options);
      default: return new Response(null, { status: 503 });
    }
  });
}

test("CN news retries malformed, empty and unrelated HTTP 200 pages and labels the actual source", async t => {
  let primary;
  mockSources(t, () => Response.json(primary), () => Response.json({ code: 1, data: { list: [backup] } }));
  for (primary of [{ error: "throttled" }, { data: { list: [] } }, { data: { list: [{ ...article, title: "另一家公司发布公告" }] } }]) {
    const response = await postNews();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-TickLens-Source"), "eastmoney-stock-news");
    const { items } = parseNewsCsv(await response.text());
    assert.deepEqual(items.map(item => [item.portal, item.title]), [["东方财富个股资讯", backup.Art_Title]]);
  }
});

test("verified empty search results survive a backup failure, invalid lists do not become verified empties", async t => {
  let primary = { data: { list: [] } };
  mockSources(t, () => Response.json(primary), () => new Response(null, { status: 429 }));
  const empty = await postNews();
  assert.equal(empty.status, 200);
  assert.equal(parseNewsCsv(await empty.text()).summary.total, 0);
  for (primary of [{}, { data: { list: [{}] } }]) {
    const failed = await postNews();
    assert.equal(failed.status, 502);
    assert.equal(failed.headers.get("Cache-Control"), "no-store");
  }
});

test("CN news isolates malformed rows, drops future publications and limits after sorting valid dates", async t => {
  const reports = [
    null,
    { ...article, ctime: null, title: "平安银行无时间记录" },
    { ...article, ctime: 4_100_000_000, title: "平安银行未来消息" },
    article,
    { ...article, ctime: article.ctime + 1, title: "平安银行股东大会" },
  ];
  mockSources(t, () => Response.json({ data: { list: reports } }), () => new Response(null, { status: 503 }));
  const { items } = parseNewsCsv(await fetchRemoteNewsCsv(code, 2));
  assert.deepEqual(items.map(item => item.title), ["平安银行股东大会", article.title]);
  const { items: all } = parseNewsCsv(await fetchRemoteNewsCsv(code, 5));
  assert.equal(all.length, 3);
  assert.equal(all.at(-1).publishedAt, "");
});

test("a mismatched suggestion cannot lend another stock its name and bare codes cannot match longer numbers", async t => {
  const titles = ["万科A公布季报", "昨日成交1000001股", "上证指数（000001.SH）盘中上涨",
    "上证指数（000001）盘中上涨", "SH.000001 行情", "000001.XSHG 走势", "000001.SZ 公布业绩"];
  mockSources(t, () => Response.json({ data: { list: titles.map(title => ({ ...article, title })) } }),
    () => new Response(null, { status: 503 }), { ...lookup, Code: "000002", Name: "万科A", QuoteID: "0.000002" });
  const { items } = parseNewsCsv(await fetchRemoteNewsCsv(code, 30));
  assert.deepEqual(items.map(item => [item.stockName, item.title]), [[code, titles.at(-1)]]);
});

test("a verified A-share name allows exact qualified ticker matches but cannot override a conflicting venue", async t => {
  const titles = ["平安银行（000001.SH）发布公告", "000001.SZ 公布业绩", "平安银行股东大会"];
  mockSources(t, () => Response.json({ data: { list: titles.map(title => ({ ...article, title })) } }),
    () => new Response(null, { status: 503 }));
  const { items } = parseNewsCsv(await fetchRemoteNewsCsv(code, 30));
  assert.deepEqual(items.map(item => item.title), titles.slice(1));
});

test("explicitly conflicting venue identifiers do not resolve to another security's news", () => {
  for (const stock of ["sh000001", "000001.SH", "600519.SZ", "sz600519", "sh600519.SZ"]) {
    assert.throws(() => normalizeRemoteNewsRequest({ code: stock }), /交易所/);
  }
  assert.equal(normalizeRemoteNewsRequest({ code: "SZ000001" }).code, code);
  assert.equal(normalizeRemoteNewsRequest({ code: "600519.sh" }).code, "600519");
});

test("a slow primary response body leaves budget for the CN backup even if text ignores abort", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let primarySignal;
  mockSources(t, (_, { signal }) => {
    primarySignal = signal;
    return new Response(new ReadableStream());
  }, () => Response.json({ code: 1, data: { list: [backup] } }));
  const pending = fetchRemoteNewsCsv(code, 10);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(primarySignal.aborted, false);
  t.mock.timers.tick(4_501);
  assert.equal(primarySignal.aborted, true);
  assert.equal(parseNewsCsv(await pending).items[0].title, backup.Art_Title);
});

test("cancelling a CN news request aborts the primary and does not start another source", async t => {
  const controller = new AbortController();
  let attemptedBackup = false;
  let primarySignal;
  mockSources(t, (_, { signal }) => {
    primarySignal = signal;
    controller.abort();
    return new Response(null, { status: 503 });
  }, () => {
    attemptedBackup = true;
    return Response.json({ code: 1, data: { list: [backup] } });
  });
  await assert.rejects(fetchRemoteNewsCsv(code, 10, controller.signal), { name: "AbortError" });
  assert.equal(primarySignal.aborted, true);
  assert.equal(attemptedBackup, false);
});

test("a stalled name lookup falls back to the exact code and a stalled backup settles as unavailable", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  let query;
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = new URL(input);
    signals.push(signal);
    if (url.hostname === "search.sina.com.cn") {
      query = url.searchParams.get("q");
      return new Response(null, { status: 429 });
    }
    return new Promise(() => {});
  });
  const pending = assert.rejects(fetchRemoteNewsCsv(code, 30), /新闻服务暂不可用/);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1_801);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signals[0].aborted, true);
  assert.equal(query, code);
  assert.equal(signals.length, 3);
  t.mock.timers.tick(4_501);
  assert.equal(signals[2].aborted, true);
  await pending;
});

test("one malformed Eastmoney row cannot hide good siblings or roll a nonexistent date into a later month", async t => {
  mockSources(t, () => new Response(null, { status: 503 }), () => Response.json({ code: 1, data: { list: [
    null, backup,
    { ...backup, Art_Title: "平安银行临时股东大会", Art_ShowTime: "2025-02-29 10:00:00" },
    { ...backup, Art_Title: "平安银行披露年报", Art_ShowTime: "2025-01-01 10:00:00Z" },
  ] } }));
  const { items } = parseNewsCsv(await fetchRemoteNewsCsv(code, 30));
  assert.deepEqual(items.map(item => [item.title, item.publishedAt]), [
    ["平安银行披露年报", "2025-01-01 18:00:00"],
    [backup.Art_Title, backup.Art_ShowTime],
    ["平安银行临时股东大会", ""],
  ]);
});

test("a sub-second publication remains visible and cannot enter the prediction at the start of its second", async t => {
  const publishedAt = "2025-06-11 15:00:00.123";
  mockSources(t, () => new Response(null, { status: 429 }),
    () => Response.json({ code: 1, data: { list: [{ ...backup, Art_ShowTime: publishedAt }] } }));
  const { items } = parseNewsCsv(await fetchRemoteNewsCsv(code, 1));
  assert.equal(items[0].publishedAt, publishedAt);
  assert.equal(groupNewsEvents(items)[0].sources[0].publishedAt, publishedAt);
  assert.equal(newsAtCutoff(items, "CN", "2025-06-11", "15:00:00").length, 0);
  assert.equal(newsAtCutoff(items, "CN", "2025-06-11", "15:00:01").length, 1);
});

test("Yahoo channel emptiness is distinct from broken XML, malformed entries and impossible calendar dates", async t => {
  let rss;
  t.mock.method(globalThis, "fetch", async input => new URL(input).hostname === "feeds.finance.yahoo.com"
    ? new Response(rss) : new Response(null, { status: 503 }));
  const feed = content => "<rss><channel>" + content + "</channel></rss>";
  const story = date => "<item><title>NVDA releases results</title><link>https://example.test/1</link><pubDate>" + date + "</pubDate></item>";
  const impossible = story("Fri, 29 Feb 2025 11:00:00 GMT");
  for (rss of ["<rss>", feed("<item><title>NVDA shares rise</title></item>"), feed(impossible)]) {
    await assert.rejects(fetchUSNewsCsv("NVDA", 30), /新闻服务暂不可用/);
  }
  rss = feed("");
  assert.equal(parseNewsCsv(await fetchUSNewsCsv("NVDA", 30)).items.length, 0);
  rss = feed(impossible + story("Thu, 29 Feb 2024 01:00:00 +0800"));
  const { items } = parseNewsCsv(await fetchUSNewsCsv("NVDA", 30));
  assert.deepEqual(items.map(item => item.publishedAt), ["2024-02-28 12:00:00"]);
});

test("US ticker matching distinguishes common words from symbols and ignores bad rows independently", async t => {
  const headlines = ["A new technology fund is now growing", "Agilent (NYSE: A) shares rise", "NOW shares drop",
    "Retail traders react (a change in rates)", "BRK-B earnings report", "BRK-A shares gain",
    "Cloud revenue (now) exceeds 2 billion", "Microsoft shares jump after new AI chip", "NYSE:AI gains after results",
    "AAPL.DE shares fall", "AAPL.US shares soar"];
  mockSources(t, () => Response.json({ data: { list: [
    null, ...headlines.map((title, i) => ({ ...article, title, url: "https://example.test/" + i })),
  ] } }), () => new Response(null, { status: 503 }));
  for (const [symbol, title] of [["A", headlines[1]], ["NOW", headlines[2]], ["BRK.B", headlines[4]],
    ["AI", headlines[8]], ["AAPL", headlines[10]]]) {
    const { items } = parseNewsCsv(await fetchUSNewsCsv(symbol, 30));
    assert.deepEqual(items.map(item => item.title), [title]);
  }
});

test("a new sentence about another company cannot reverse the ticker's direction", async t => {
  mockSources(t, () => Response.json({ data: { list: [
    { ...article, title: "Nvidia shares fall. AMD shares jump and soar." },
  ] } }), () => new Response(null, { status: 503 }));
  assert.equal(parseNewsCsv(await fetchUSNewsCsv("NVDA", 10)).items[0].sentiment, "负面");
});

test("an arbitrary media name containing 'sec' does not carry regulatory source weight", () => {
  const { items } = parseNewsCsv([
    "股票代码,新闻标题,情绪倾向,媒体来源,原文链接",
    "AAPL,季报,中性,Sector News,https://example.test/1",
    "AAPL,补充材料,中性,SEC,https://example.test/2",
    "AAPL,原始申报,中性,EDGAR,https://www.sec.gov/Archives/example",
  ].join("\n"));
  assert.deepEqual(items.map(item => item.sourceQuality), ["低", "高", "高"]);
});

test("stock-specific CSV consumers reject wrong or entirely invalid feeds but accept confirmed empty responses", () => {
  const header = "股票代码,新闻标题,情绪倾向,原文链接";
  const cn = "000001,季度报告,中性,https://example.test/cn";
  const us = "AAPL,财报,中性,https://example.test/us";
  const invalid = "000001,无效链接,中性,invalid";
  assert.equal(parseNewsCsv(header, code).summary.total, 0);
  assert.equal(parseNewsCsv([header, cn, invalid].join("\n"), code).skipped, 1);
  assert.deepEqual(parseNewsCsv([header, cn, us].join("\n")).codes, ["000001", "AAPL"]);
  assert.throws(() => parseNewsCsv([header, cn, us].join("\n"), code), /证券代码/);
  assert.throws(() => parseNewsCsv([header, cn].join("\n"), "AAPL"), /证券代码/);
  assert.throws(() => parseNewsCsv([header, invalid].join("\n"), code), /记录/);
  assert.throws(() => parseNewsCsv("股票代码," + header + "\nMSFT," + cn, code), /重复/);
  for (const score of ["100000", "NaN", "-0.8", ""]) {
    assert.throws(() => parseNewsCsv(header + ",情绪得分\n" + cn.replace("中性", "正面") + "," + score, code), /记录/);
  }
});

test("negated CN keywords do not assert the opposite news sentiment or mask later positive evidence", async t => {
  const reports = [
    "平安银行业务尚未获批，利润没有增长",
    "平安银行并无重大亏损",
    "平安银行业绩未大幅增长，获批新业务",
    "平安银行未上调派息，仍有分红",
  ].map((title, i) => ({ ...article, title, ctime: article.ctime - i }));
  mockSources(t, () => Response.json({ data: { list: reports } }), () => new Response(null, { status: 503 }));
  const { items } = parseNewsCsv(await fetchRemoteNewsCsv(code, 10), code);
  assert.deepEqual(items.map(item => item.sentiment), ["中性", "中性", "正面", "正面"]);
  assert.deepEqual(items.map(item => item.positiveTerms), [[], [], ["获批"], ["分红"]]);
});

test("a different issuer's clause cannot reverse the CN subject's direction", async t => {
  const titles = ["平安银行下跌，万科A利润大幅增长", "贵州茅台股份回购获批，平安银行跌停"];
  mockSources(t, () => Response.json({ data: { list: titles.map(title => ({ ...article, title })) } }),
    () => new Response(null, { status: 503 }));
  const { items } = parseNewsCsv(await fetchRemoteNewsCsv(code, 10), code);
  assert.deepEqual(items.map(item => [item.title, item.sentiment]), titles.map(title => [title, "负面"]));
  assert.deepEqual(items.map(item => item.positiveTerms), [[], []]);
});

test("an incomplete announcement feed cannot contribute a verified absence to candidate scores", () => {
  const day = "2025-06-11";
  const now = new Date(day + "T05:00:00Z");
  const parse = (announcements, totalRecordNum) => parseCninfoAnnouncements({ announcements, totalRecordNum }, code, day, day, now);
  const unrelated = {
    secCode: "000002", announcementId: "10000001", announcementTitle: "关于发布年报的公告",
    announcementTime: Date.parse(day + "T01:00:00Z"), adjunctUrl: "finalpage/2025-06-11/10000001.PDF",
  };
  const incomplete = parse([unrelated], 1);
  assert.deepEqual(incomplete.items, []);
  assert.equal(incomplete.truncated, true);
  assert.equal(catalystEvidence(incomplete, now).points, null);
  assert.equal(catalystEvidence(parse([], 0), now).points, 0);
  const verified = { ...unrelated, secCode: code };
  const mixed = parse([unrelated, verified], 2);
  assert.equal(mixed.truncated, true);
  assert.equal(mixed.items.length, 1);
  const duplicates = parse([verified, verified], 2);
  assert.equal(duplicates.truncated, false);
  assert.equal(duplicates.items.length, 1);
  assert.throws(() => parse([], null), /格式异常/);
});

test("a conflicting headline on the same filing cannot be backdated or alter scores in either order", () => {
  const day = "2025-06-11";
  const now = new Date(day + "T10:00:00Z");
  const filing = (announcementTitle, clock, id = "10000001") => ({
    secCode: code, announcementTitle, announcementId: id,
    announcementTime: Date.parse(day + "T" + clock + ":00+08:00"),
    adjunctUrl: "finalpage/" + day + "/" + id + ".PDF",
  });
  const early = filing("关于拟收购股权的公告", "09:10");
  const late = filing("关于终止筹划收购的公告", "14:30");
  const other = filing("股东大会通知", "09:30", "10000002");
  for (const announcements of [[late, early, other], [early, other, late]]) {
    const feed = parseCninfoAnnouncements({ announcements, totalRecordNum: 3 }, code, day, day, now);
    assert.equal(feed.truncated, true);
    assert.deepEqual(feed.items.map(item => item.title), [other.announcementTitle]);
    assert.equal(catalystEvidence(feed, new Date(day + "T02:00:00Z")).points, null);
    assert.equal(catalystEvidence(feed, now).points, null);
  }
});

test("unobtained approvals and failed votes are never labelled as approved or awarded a positive catalyst", () => {
  const day = "2025-06-11";
  const now = new Date(day + "T10:00:00Z");
  for (const title of ["未取得监管机构核准批复", "尚未取得药品注册证批复", "尚未获得中国证监会核准", "股东大会未审议通过相关议案"]) {
    const announcements = [{
      secCode: code, announcementTitle: "关于" + title + "的公告", announcementId: "10000001",
      announcementTime: Date.parse(day + "T01:15:00Z"), adjunctUrl: "finalpage/" + day + "/10000001.PDF",
    }];
    const feed = parseCninfoAnnouncements({ announcements, totalRecordNum: 1 }, code, day, day, now);
    assert.equal(feed.items[0].stage, "unknown");
    assert.notEqual(disclosureStageText(title), "通过");
    assert.notEqual(catalystEvidence(feed, now).points, 3);
  }
  assert.equal(disclosureStageText("关于已取得监管机构核准批复的公告"), "通过");
});

test("a short news preview finds the same security behind a long run of sector stories", async t => {
  const sizes = [];
  const list = Array.from({ length: 70 }, (_, i) => ({ ...backup, Art_Title: "其他公司的消息", Art_Url: "https://example.test/" + i }));
  list.push(backup);
  mockSources(t, () => new Response("", { status: 429 }), url => {
    const size = Number(url.searchParams.get("pageSize"));
    sizes.push(size);
    return Response.json({ code: 1, data: { list: list.slice(0, size) } });
  });
  for (const limit of [5, 30]) {
    const data = parseNewsCsv(await fetchRemoteNewsCsv(code, limit), code);
    assert.deepEqual(data.items.map(item => item.title), [backup.Art_Title]);
  }
  assert.deepEqual(sizes, [100, 100]);
});

test("a ticker embedded in another listing or share class is not standalone evidence", async t => {
  const titles = ["BRK-B earnings", "BRK.A results", "X.AAPL rises", "AAPL-C outlook", "$AAPL-D falls", "AAPL.US results"];
  mockSources(t, () => Response.json({ data: { list: titles.map((title, i) => ({
    ...article, title, url: "https://example.test/story/" + i,
  })) } }), () => new Response("", { status: 503 }));
  for (const [symbol, expected] of [["BRK", []], ["BRK.B", [titles[0]]], ["AAPL", [titles[5]]]]) {
    const data = parseNewsCsv(await fetchUSNewsCsv(symbol, 10), symbol);
    assert.deepEqual(data.items.map(item => item.title), expected);
  }
});
