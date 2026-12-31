import assert from "node:assert/strict";
import test from "node:test";
import { emptyFinancialDataset } from "../app/lib/financials.ts";
import { emptyNewsDataset, parseNewsCsv } from "../app/lib/news.ts";
import { backtestGuideSignals, buildResearchReport } from "../app/lib/research.ts";

const success = { phase: "success" };
const day = { key: "2026-12-23", date: "2026-12-23", close: 0.4778, changePct: 0 };
const next = { key: "2026-12-24", date: "2026-12-24", close: 0.48, changePct: 0.46, provisional: true };
const news = parseNewsCsv([
  "股票代码,情绪倾向,新闻标题,原文链接,情绪得分",
  "AAPL,中性,产品发布,https://example.com/apple,0",
].join("\n"));
const financials = emptyFinancialDataset();
financials.code = "AAPL";
financials.analysis.latestReportDate = "2026-09-30";
financials.snapshot = { ...financials.snapshot, asOfDate: "2026-12-22", peTtm: 22, dividendYieldTtm: 0 };

function report(options = {}) {
  const candles = options.candles ?? [day];
  return buildResearchReport({
    market: "US", code: "AAPL", name: "Apple", timeframe: "1d", priceBasis: "前复权",
    marketLoad: success, marketObservedAt: "2026-12-24 13:04:00", candles,
    conclusion: null, backtest: backtestGuideSignals(candles, { guidePoints: [] }),
    financialLoad: success, financialDataset: financials, newsLoad: success, newsDataset: news,
    generatedAt: "2026-12-25 10:00", ...options,
  });
}

test("export distinguishes idle, in-flight, failed, empty and genuinely neutral feeds", () => {
  for (const [phase, label] of [["idle", "未加载"], ["loading", "加载中"], ["error", "加载失败"]]) {
    const body = report({ financialLoad: { phase }, newsLoad: { phase } });
    assert.ok(body.includes("基本面" + label));
    assert.ok(body.includes("新闻" + label));
    assert.doesNotMatch(body, /财报截至|PE TTM|新闻数量|综合倾向|综合得分|产品发布/);
  }
  const empty = report({ newsDataset: emptyNewsDataset(), financialDataset: emptyFinancialDataset() });
  assert.match(empty, /暂无相关报道/);
  assert.doesNotMatch(empty, /综合倾向|综合得分|财报截至/);
  const neutral = report();
  assert.match(neutral, /新闻数量：1[\s\S]*综合倾向：中性[\s\S]*综合得分：0\.000/);
  assert.match(neutral, /股息率 TTM：\+0\.00%/);
  assert.match(neutral, /估值截至：2026-12-22[\s\S]*财报截至：2026-09-30/);
});

test("export excludes foreign report dates and mixed news summaries, even when the selected code is present", () => {
  const other = parseNewsCsv("股票代码,情绪倾向,新闻标题,原文链接,情绪得分\nMSFT,正面,MSFT news,https://example.com/msft,1");
  for (const newsDataset of [other, { ...news, items: [...news.items, ...other.items] }, { ...news, codes: ["AAPL", "MSFT"] }]) {
    const body = report({ financialDataset: { ...financials, code: "MSFT" }, newsDataset });
    assert.match(body, /证券不匹配/);
    assert.doesNotMatch(body, /PE TTM|2026-09-30|MSFT|产品发布|综合倾向|综合得分/);
  }
  assert.match(report({ isFund: true, financialLoad: { phase: "idle" } }), /公司财报不适用/);
});

test("a price conflict overrides a seemingly valid basis, stale conclusions and all backtest numbers", () => {
  const body = report({
    pricePending: true, pricePendingReason: "收盘价冲突", candles: [day, next],
    conclusion: { label: "旧判断", summary: "旧趋势", points: ["旧证据"] },
  });
  assert.match(body, /收盘价冲突/);
  assert.match(body, /暂停日 K 回测/);
  assert.doesNotMatch(body, /0\.4800|0\.46%|旧判断|旧证据|样本不足|回测截至|去重信号|样本 0|信号回测采用/);
  assert.match(body, /产品发布/);
  assert.match(report({ pricePending: true }), /价格口径待核验/);
  assert.match(report({ priceBasis: "复权待核验", pricePending: false }), /暂停日 K 回测/);
});

test("only finalized history supports a zero signal count, and US prices keep four decimals", () => {
  const partial = report({ candles: [next] });
  assert.match(partial, /暂无定稿数据/);
  assert.doesNotMatch(partial, /个去重信号|样本 0/);
  const mixed = report({ candles: [day, next] });
  assert.match(mixed, /未定稿价格：0\.4800/);
  assert.match(mixed, /回测截至 2026-12-23，未计入 2026-12-24/);
  assert.match(mixed, /共识别 0 个去重信号/);
  const penny = report({ candles: [{ ...day, close: 0.0004 }] });
  assert.match(penny, /最新收盘：0\.0004/);
  assert.match(penny, /USD/);
  assert.match(penny, /美东.*2026-12-24 13:04:00/);
  assert.doesNotMatch(penny, /涨跌停成交约束/);
});

test("A-share reports retain the local time label, price precision and trading constraints", () => {
  const body = report({
    market: "CN", code: "600000", name: "浦发银行", candles: [{ ...day, close: 10.125 }],
    newsDataset: emptyNewsDataset(), financialDataset: emptyFinancialDataset(),
  });
  assert.match(body, /A 股 · CNY/);
  assert.match(body, /北京.*2026-12-24 13:04:00/);
  assert.match(body, /最新收盘：10\.125\n/);
  assert.match(body, /涨跌停成交约束/);
});

test("a previous chart cannot be reported as fresh during a failed or pending market load", () => {
  for (const phase of ["idle", "loading", "error"]) {
    const body = report({ marketLoad: { phase } });
    assert.match(body, /暂停日 K 回测/);
    assert.doesNotMatch(body, /0\.4778|最新涨跌幅|共识别|日 K 采集时间/);
    assert.match(body, /产品发布/);
    assert.match(body, /财报截至：2026-09-30/);
  }
  const cachedAt = "2026-12-24T18:04:05Z";
  const cached = report({ marketLoad: { ...success, cachedAt }, newsLoad: { ...success, cachedAt } });
  assert.equal(cached.split(cachedAt).length - 1, 2);
  assert.match(cached, /最新收盘：0\.4778/);
});

test("the chart's first open or a provisional prior close cannot establish a daily percentage change", () => {
  const first = report({ candles: [{ ...day, open: 0.4, changePct: 19.45 }] });
  assert.match(first, /最新涨跌幅：—/);
  const partial = report({ candles: [{ ...day, provisional: true }, { ...next, provisional: false }] });
  assert.match(partial, /最新涨跌幅：—/);
  const flat = report({ candles: [day, { ...next, provisional: false, close: day.close, changePct: 0 }] });
  assert.match(flat, /最新涨跌幅：\+0\.00%/);
});

test("discarded news and inconsistent aggregates cannot establish a zero count or neutral tone", () => {
  for (const newsDataset of [
    { ...emptyNewsDataset(), skipped: 1 },
    { ...news, summary: { ...news.summary, averageScore: NaN } },
    { ...news, summary: { ...news.summary, total: 2 } },
  ]) {
    const body = report({ newsDataset });
    assert.match(body, /无法判断舆情/);
    assert.doesNotMatch(body, /新闻数量|综合倾向|综合得分|NaN/);
  }
});

test("08-07 · report publication times carry exchange offsets, including summer and repeated New York hours", () => {
  const item = (stamp, market = "US") => {
    const code = market === "US" ? "AAPL" : "600519";
    const newsDataset = { ...news, codes: [code], items: [{ ...news.items[0], code, publishedAt: stamp }] };
    return report({ market, code, newsDataset }).split("## 舆情")[1];
  };
  assert.match(item("2026-12-23 16:04:20", "CN"), /北京时间.*\n[\s\S]*16:04:20 \+08:00｜中性/);
  assert.match(item("2026-12-23 20:05:20"), /美东时间.*\n[\s\S]*20:05:20 -05:00｜中性/);
  assert.match(item("2026-07-22 10:15:12"), /10:15:12 -04:00｜中性/);
  assert.match(item("2026-11-01T05:30:00Z"), /01:30:00 -04:00｜中性/);
  assert.match(item("2026-11-01T06:30:00Z"), /01:30:00 -05:00｜中性/);
  assert.match(item("2026-11-01 01:30:00"), /偏移不明/);
  assert.match(item("2026-03-08 02:30:00"), /当地时间待核验/);
  assert.match(item("2026-06-01"), /2026-06-01（美东，仅日期）/);
  assert.match(item(""), /时间未知/);
});

test("08-09 · export keeps one verdict followed by the original numeric evidence", () => {
  for (const label of ["结构偏强", "震荡 / 信号分歧"]) {
    const points = ["MA5/10/20 多头排列", "MACD 多方", "ATR14 2.345", "支撑 11.222，压力 13.333"];
    const section = report({ conclusion: { label, summary: label + "；" + points.slice(0, 2).join("。"), points } })
      .split("## K线研判")[1].split("## B/S")[0];
    for (const phrase of [label, ...points]) assert.equal(section.split(phrase).length - 1, 1);
  }
});
