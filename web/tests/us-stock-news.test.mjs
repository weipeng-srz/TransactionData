import assert from "node:assert/strict";
import test from "node:test";

import { parseNewsCsv } from "../app/lib/news.ts";
import { fetchUSNewsCsv } from "../app/lib/usStockNews.ts";

function appleLookupResponse() {
  const apple = Buffer.from([0xc6, 0xbb, 0xb9, 0xfb]);
  return Buffer.concat([
    Buffer.from('var trendsight="', "ascii"),
    apple,
    Buffer.from(",41,aapl,aapl,", "ascii"),
    apple,
    Buffer.from(",,", "ascii"),
    apple,
    Buffer.from(',99,1,ESG,,;";', "ascii"),
  ]);
}

function article(title, summary, url, ctime) {
  return { title, searchSummary: summary, url, ctime, media_show: "测试媒体" };
}

async function withAppleNews(items, run) {
  const originalFetch = globalThis.fetch;
  const searchRequests = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "suggest3.sinajs.cn") return new Response(appleLookupResponse());
    if (url.hostname === "search.sina.com.cn") {
      searchRequests.push(url);
      return new Response(JSON.stringify({ data: { list: items } }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`unexpected request ${url}`);
  };
  try {
    return await run(searchRequests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("disambiguates AAPL from fruit news and scores explicit company or ticker evidence", async () => {
  const items = [
    article("保存苹果不能放冰箱", "水果保鲜方法汇总", "https://example.com/fruit-storage", 1_775_000_001),
    article("动物园大熊猫吃苹果", "今日投喂水果", "https://example.com/panda", 1_775_000_002),
    article("苹果期货培训开班", "分析师讲解农产品交易", "https://example.com/apple-futures", 1_775_000_003),
    article("苹果公司发布新款 iPhone", "新产品将在秋季上市", "https://example.com/apple-company", 1_775_000_004),
    article("AAPL shares rise after earnings", "Revenue beat expectations", "https://example.com/aapl?utm_source=feed", 1_775_000_005),
    article("苹果股价盘前上涨", "分析师上调目标价", "https://example.com/apple-stock", 1_775_000_006),
    article("供应商上调季度指引", "Nasdaq-listed AAPL remains its largest customer", "https://example.com/aapl-supplier", 1_775_000_007),
  ];

  await withAppleNews(items, async (searchRequests) => {
    const dataset = parseNewsCsv(await fetchUSNewsCsv("aapl", 30));
    assert.equal(searchRequests.length, 1);
    assert.equal(searchRequests[0].searchParams.get("q"), "AAPL 苹果公司");
    assert.deepEqual(new Set(dataset.items.map((item) => item.title)), new Set([
      "苹果公司发布新款 iPhone",
      "AAPL shares rise after earnings",
      "苹果股价盘前上涨",
      "供应商上调季度指引",
    ]));
    assert.equal(dataset.items.find((item) => item.title === "AAPL shares rise after earnings")?.relevance, 1);
    assert.equal(dataset.items.find((item) => item.title === "苹果公司发布新款 iPhone")?.relevance, 0.99);
    assert.equal(dataset.items.find((item) => item.title === "苹果股价盘前上涨")?.relevance, 0.95);
    assert.equal(dataset.items.find((item) => item.title === "供应商上调季度指引")?.relevance, 0.94);
  });
});

test("deduplicates AAPL articles by normalized title and canonical URL", async () => {
  const items = [
    article("AAPL shares rise after earnings", "Revenue beat expectations", "https://example.com/aapl?utm_source=feed", 1_775_000_001),
    article("AAPL shares rise — after earnings!", "Duplicate headline", "https://example.com/title-copy", 1_775_000_002),
    article("AAPL analysts lift target", "Duplicate canonical URL", "https://example.com/aapl?utm_source=other", 1_775_000_003),
    article("苹果公司扩大股票回购", "董事会批准新计划", "https://example.com/buyback", 1_775_000_004),
  ];

  await withAppleNews(items, async () => {
    const dataset = parseNewsCsv(await fetchUSNewsCsv("AAPL", 30));
    assert.deepEqual(dataset.items.map((item) => item.title).sort(), [
      "AAPL shares rise after earnings",
      "苹果公司扩大股票回购",
    ].sort());
  });
});

test("falls back to the stock-specific Eastmoney feed when Sina rate limits news", async () => {
  const originalFetch = globalThis.fetch;
  const requestedHosts = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requestedHosts.push(url.hostname);
    if (url.hostname === "suggest3.sinajs.cn") return new Response(appleLookupResponse());
    if (url.hostname === "search.sina.com.cn") return new Response("rate limited", { status: 429 });
    if (url.hostname === "searchapi.eastmoney.com") {
      return Response.json({ QuotationCodeTable: { Data: [{ Code: "AAPL", Name: "苹果", Classify: "UsStock", QuoteID: "105.AAPL" }] } });
    }
    if (url.hostname === "np-listapi.eastmoney.com") {
      assert.equal(url.searchParams.get("mTypeAndCode"), "105.AAPL");
      return Response.json({ code: 1, data: { list: [{
        Art_Title: "苹果公司发布新款 iPhone，AAPL 盘前上涨",
        Art_Url: "http://finance.eastmoney.com/a/202608273855315126.html",
        Art_ShowTime: "2026-08-27 07:18:06",
        Author: "测试媒体",
      }] } });
    }
    throw new Error(`unexpected request ${url}`);
  };
  try {
    const dataset = parseNewsCsv(await fetchUSNewsCsv("AAPL", 30));
    assert.equal(dataset.items.length, 1);
    assert.equal(dataset.items[0].portal, "东方财富个股资讯");
    assert.equal(dataset.items[0].media, "测试媒体");
    assert.equal(dataset.items[0].url, "https://finance.eastmoney.com/a/202608273855315126.html");
    assert.deepEqual(requestedHosts.sort(), ["feeds.finance.yahoo.com", "np-listapi.eastmoney.com", "search.sina.com.cn", "searchapi.eastmoney.com", "suggest3.sinajs.cn"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("supplements a successful ten-result search with current US symbol feeds, then ranks by New York publication time", async (context) => {
  const older = Array.from({ length: 10 }, (_, i) => article(`NVDA 公司月报第${i}篇`, "", `https://news.example/older/${i}`, 1_730_000_000 + i));
  const calls = [];
  context.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    calls.push(url.hostname);
    switch (url.hostname) {
      case "suggest3.sinajs.cn": return new Response(appleLookupResponse()); // unrelated first suggestion
      case "search.sina.com.cn": return Response.json({ data: { list: older } });
      case "searchapi.eastmoney.com": return new Response("unrelatedCallback({});");
      case "quote.eastmoney.com":
        assert.equal(url.pathname, "/us/NVDA.html");
        return new Response('<script>var quotecode = "105.NVDA";</script>');
      case "np-listapi.eastmoney.com":
        assert.equal(url.searchParams.get("mTypeAndCode"), "105.NVDA");
        return Response.json({ code: 1, data: { list: [
          { Art_Title: "英伟达盘前上涨，另一家公司股价下跌", Art_ShowTime: "2025-06-11 19:10:00", Art_Url: "https://news.example/early" },
          { Art_Title: "苹果公司下调目标价", Art_ShowTime: "2025-06-11 19:11:00", Art_Url: "https://news.example/unrelated" },
          { Art_Title: "NVDA 收到报价", Art_ShowTime: "2099-06-11 19:14:00", Art_Url: "https://news.example/future" },
        ] } });
      case "feeds.finance.yahoo.com":
        assert.equal(url.searchParams.get("s"), "NVDA");
        return new Response(`<rss><channel>
          <item><title><![CDATA[Nvidia shares slump premarket]]></title><pubDate>Wed, 11 Jun 2025 11:08:06 +0000</pubDate><link>https://wire.example/early?a=1&amp;b=2</link></item>
          <item><title>Nvidia market note</title><pubDate>Wed, 11 Jun 2025 11:12:00 +0000</pubDate><link>https://news.example/early?utm_source=feed</link></item>
          <item><title>NVDA late story</title><pubDate>Wed, 11 Jun 2099 11:08:20 +0000</pubDate><link>https://wire.example/future</link></item>
          <item><title>NVDA missing timezone</title><pubDate>Wed, 11 Jun 2025 11:09:00</pubDate><link>https://wire.example/no-zone</link></item>
        </channel></rss>`);
      default: throw new Error("unexpected provider");
    }
  });
  const data = parseNewsCsv(await fetchUSNewsCsv("NVDA", 30));
  assert.equal(data.summary.total, 12);
  assert.equal(data.summary.portals, 3);
  assert.deepEqual(data.items.slice(0, 2).map(x => [x.publishedAt, x.sentiment, x.portal]), [
    ["2025-06-11 07:10:00", "正面", "东方财富个股资讯"],
    ["2025-06-11 07:08:06", "负面", "Yahoo Finance RSS"],
  ]);
  assert.deepEqual(data.items[0].negativeTerms, []);
  assert.equal(data.items[1].url, "https://wire.example/early?a=1&b=2");
  assert.equal(data.items[0].stockName, "NVDA");
  assert.equal(calls.length, 6);
  const top = parseNewsCsv(await fetchUSNewsCsv("NVDA", 1));
  assert.equal(top.items.length, 1);
  assert.equal(top.items[0].title, data.items[0].title);
});

test("US news keeps unknown sentiment neutral and rejects wrong quote IDs", async (context) => {
  let attemptedFeed = false;
  context.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    switch (url.hostname) {
      case "search.sina.com.cn": return Response.json({ data: { list: [
        article("英伟达发布新计划", "", "https://news.example/plan", 1_730_000_000),
        article("NVDA submits commission filing", "NVDA did not beat expectations", "https://news.example/commission", 1_730_000_001),
        article("英伟达未获批", "", "https://news.example/pending", 1_730_000_002),
      ] } });
      case "searchapi.eastmoney.com": return Response.json({ QuotationCodeTable: { Data: [{ Code: "NVDA", Classify: "UsStock", QuoteID: "105.AAPL" }] } });
      case "quote.eastmoney.com": return new Response('var quotecode = "105.NVDAX";');
      case "np-listapi.eastmoney.com": attemptedFeed = true;
    }
    return new Response(null, { status: 503 });
  });
  const data = parseNewsCsv(await fetchUSNewsCsv("NVDA", 30));
  assert.equal(attemptedFeed, false);
  assert.equal(data.summary.total, 3);
  assert.equal(data.summary.neutral, 3);
});

test("US news cancels pending providers even when their fetch implementations ignore abort", async (context) => {
  const controller = new AbortController();
  const signals = [];
  context.mock.method(globalThis, "fetch", async (input, { signal }) => {
    if (new URL(input).hostname === "suggest3.sinajs.cn") return new Response(appleLookupResponse());
    signals.push(signal);
    if (signals.length === 3) controller.abort();
    return new Promise(() => {});
  });
  await assert.rejects(fetchUSNewsCsv("AAPL", 30, controller.signal), { name: "AbortError" });
  assert.equal(signals.length, 3);
  assert.ok(signals.every(signal => signal.aborted));
});

test("US premarket direction is scoped to the issuer and does not score plans or another ticker's move", async context => {
  const headlines = [
    "盘前快讯：英伟达涨0.19%，另一家公司跌超10%",
    "英伟达评级遭下调",
    "英伟达暴跌，同行逆势上涨",
    "有报道称客户计划采购英伟达产品",
    "英伟达(NVDA.US)遭标普降级",
    "英伟达未遭穆迪降级",
    "英伟达推出降级版本芯片",
  ];
  context.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "search.sina.com.cn") return Response.json({
      data: { list: headlines.map((title, i) => article(title, "", "https://source.example/" + i, 1_740_000_000 - i)) },
    });
    if (url.hostname === "feeds.finance.yahoo.com") return new Response(`<rss><channel>
      <item><title>Other Inc stock surges</title><description>Other Inc. is compared to Nvidia.</description>
      <pubDate>Wed, 11 Jun 2025 11:00:00 GMT</pubDate><link>https://source.example/other</link></item>
    </channel></rss>`);
    return new Response(null, { status: 503 });
  });
  const { items } = parseNewsCsv(await fetchUSNewsCsv("NVDA", 30));
  assert.deepEqual(items.map(item => item.sentiment), ["正面", "负面", "负面", "中性", "负面", "中性", "中性"]);
  assert.deepEqual(items[0].positiveTerms, ["涨0.19%"]);
  assert.deepEqual(items[0].negativeTerms, []);
  assert.deepEqual(items[4].negativeTerms, ["遭标普降级"]);
});

test("a hung supplementary provider cannot hide a usable completed response", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let pendingSignal;
  context.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = new URL(input);
    if (url.hostname === "search.sina.com.cn") return Response.json({
      data: { list: [article("NVDA releases results", "", "https://source.example/1", 1_740_000_000)] },
    });
    if (url.hostname === "feeds.finance.yahoo.com") {
      pendingSignal = signal;
      return new Promise(() => {});
    }
    return new Response(null, { status: 503 });
  });
  const request = fetchUSNewsCsv("NVDA", 30);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pendingSignal.aborted, false);
  context.mock.timers.tick(4501);
  const { items } = parseNewsCsv(await request);
  assert.equal(pendingSignal.aborted, true);
  assert.equal(items[0].portal, "新浪搜索");
});

test("canonical reprints keep the earliest dated original without borrowing later sentiment", async () => {
  await withAppleNews([
    article("AAPL exclusive", "", "https://news.example/item", null),
    article("AAPL shares surge on latest development", "", "https://news.example/item?utm_source=feed", 1_740_000_010),
    article("AAPL press conference", "Press briefing", "https://news.example/item?.tsrc=rss", 1_740_000_000),
    article("AAPL press conference!", "Shares surge", "https://mirror.example/copy", 1_740_000_020),
  ], async () => {
    const { items } = parseNewsCsv(await fetchUSNewsCsv("AAPL", 30));
    assert.equal(items.length, 1);
    assert.equal(items[0].title, "AAPL press conference");
    assert.equal(items[0].summary, "Press briefing");
    assert.equal(items[0].sentiment, "中性");
    assert.equal(items[0].publishedAt, "2025-02-19 16:20:00");
  });
});
