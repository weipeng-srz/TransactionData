import { equitySessionClose, previousEquitySessions } from "../app/lib/equitySessions.ts";
import { buildFinancialAnalysis } from "../app/lib/financialAnalysis.ts";
import { emptyFinancialDataset } from "../app/lib/financials.ts";
import { scoreScreenerOpportunity } from "../app/lib/screenerData.ts";

export const now = "2026-12-31T08:17:00.000Z";
const fetchedAt = "2026-12-31T08:16:00.000Z";
const securities = {
  "600519": { code: "600519", name: "模拟沪股", market: "CN", currency: "CNY", date: "2026-12-31", price: 1568 },
  "AAPL": { code: "AAPL", name: "模拟美股", market: "US", currency: "USD", date: "2026-12-30", price: 339.98 },
};

function bars({ market, date, price }, count) {
  const days = [...previousEquitySessions(market, date, count - 1).reverse(), date];
  return days.map((date, i) => {
    const close = Number((price - (count - 1 - i)).toFixed(2));
    return { date, open: close - 1, high: close + 1, low: close - 2, close, volume: 40_000 };
  });
}

function daily(stock) {
  const { code, market, currency, name } = stock;
  const rows = bars(stock, 80);
  const basis = market === "CN" ? "前复权" : "新浪美股日K · 前复权";
  const observedAt = market === "CN" ? fetchedAt : "2026-12-31 03:16:00";
  return [
    `#META,股票代码=${code},股票名称=${name},价格口径=${basis},市场=${market},币种=${currency},成交数据级别=日K聚合,采集时间=${observedAt}`,
    ...rows.map(row => `#DAY,交易日期=${row.date},前复权因子=1`),
    "交易日期,成交时间,数据序号,股票代码,股票名称,原始成交价格(元),前复权成交价格(元),成交量(股),数据级别",
    ...rows.flatMap(({ date, open, low, high, close }) => {
      const end = equitySessionClose(market, date);
      const times = ["09:30:00", "10:30:00", end === "13:00:00" ? "12:00:00" : "14:00:00", end];
      return [open, low, high, close].map((value, i) =>
        [date, times[i], i + 1, code, name, value.toFixed(2), value.toFixed(2), 10000, "日K聚合"].join(","));
    }),
  ].join("\n");
}

function realtime(stock) {
  const { price, date, market } = stock;
  return {
    ...stock, fetchedAt, time: equitySessionClose(market, date), source: "离线样本", marketStatus: "已收盘",
    quoteKind: market === "US" ? "delayed" : undefined,
    previousClose: price - 1, open: price - 1, high: price + 1, low: price - 2,
    volume: 40_000, amount: price * 40_000, change: 1, changePct: 100 / (price - 1),
    minuteStatus: "empty", minuteCandles: [], asks: [], bids: [],
  };
}

function financials() {
  // 2025 annual revenue grew 20%, while fourth-quarter revenue fell 10%.
  const rows = [2024, 2025].flatMap(year => ["03-31", "06-30", "09-30", "12-31"].map((day, i) => {
    const latest = year === 2025;
    const revenue = (latest ? [130, 260, 390, 480] : [100, 200, 300, 400])[i] * 1e8;
    return {
      REPORT_DATE: year + "-" + day, NOTICE_DATE: year + 1 + "-03-01",
      TOTAL_OPERATE_INCOME: revenue, OPERATE_COST: revenue * (latest ? 0.32 : 0.30),
      PARENT_NETPROFIT: revenue * 0.2, DEDUCT_PARENT_NETPROFIT: revenue * 0.15,
      NETCASH_OPERATE: revenue * 0.15, ACCOUNTS_RECE: (latest ? 15 : 20) * 1e8,
      CONTRACT_LIAB: (latest ? 55 : 50) * 1e8,
    };
  }));
  const input = { result: { data: rows } };
  const analysis = buildFinancialAnalysis({ income: input, balance: input, cashflow: input, indicators: input });
  return {
    ...emptyFinancialDataset(), code: "600519", name: "模拟沪股", analysis, fetchedAt,
    reports: analysis.periods.map(p => ({ reportDate: p.reportDate, noticeDate: p.noticeDate, ...p.cumulative })),
  };
}

const indexes = {
  fetchedAt, source: "离线样本", usQuotes: [], fearGauges: [], shanghaiHistory: [], historyIssues: [],
  quotes: [{
    id: "ftse", symbol: "b_FTSE", code: "FTSE", name: "英国富时 100", city: "伦敦", country: "英国",
    region: "欧洲", timezone: "Europe/London", map: { longitude: -0.0994, latitude: 51.5151, anchor: "left" },
    date: "2026-12-31", time: "16:15:00", timestampKind: "quote", marketStatus: "交易中",
    price: 10000, change: 1, changePct: 0.01,
  }],
};

export function screener(newer) {
  const tradeDate = newer ? "2026-12-30" : "2026-09-30";
  const modelVersion = newer ? "fixture-v2" : "fixture-v1";
  const capturedAt = newer ? fetchedAt : "2026-12-31T08:10:00.000Z";
  const rows = bars({ market: "US", date: tradeDate, price: 120 }, 30);
  const stock = scoreScreenerOpportunity({
    ...rows.at(-1), market: "US", symbol: "AAPL", name: "模拟美股", exchange: "NASDAQ",
    price: 120, previousClose: 119, change: 0.84, volume: 1e6, amount: 120e6, marketCap: 1e11,
    turnover: 1, sector: "科技", themes: ["科技"], streak: 0, securityType: "股票", qualityTier: "standard",
  }, rows);
  return {
    market: "US", tradeDate, source: "离线样本", fetchedAt: capturedAt, quoteStatus: newer ? "已收盘" : "日 K 滞后",
    snapshot: { moodScore: 50, mood: "中性", indexEvidence: [] }, brief: {}, structure: { rows: [], stats: [] },
    themes: [], sourceLinks: [], strategyEvidence: [], strategySamples: {},
    opportunities: [{
      ...stock, score: newer ? 80 : 62, strategies: ["今日精选"], audit: { ...stock.audit, modelVersion },
      quoteEvidence: { capturedAt, source: "离线样本", tradeDate, time: "", session: "常规会话", finality: "待核验" },
    }],
    diagnostics: {
      universeCount: 1, scannedCount: 1, qualityCount: 1, expandedQualityCount: 1, prefilterCount: 1,
      analyzedCount: 1, requestedPageCount: 1, failedHistoryCount: 0, failedPageCount: 0,
      incomplete: false, warnings: [], modelVersion,
    },
  };
}

export function fixtures(route, path) {
  const code = route.request().postDataJSON()?.code;
  const stock = securities[code];
  if (stock && ["/api/realtime-market", "/api/us-stock-realtime"].includes(path)) return route.fulfill({ json: realtime(stock) });
  if (stock && ["/api/local-stock-data", "/api/us-stock-data"].includes(path)) return route.fulfill({ body: daily(stock), contentType: "text/csv" });
  if (path === "/api/local-stock-financials") return route.fulfill({ json: financials() });
  if (path === "/api/global-indexes") return route.fulfill({ json: indexes });
  if (path.endsWith("-news")) return route.fulfill({
    contentType: "text/csv", body: "股票代码,股票名称,检索入口,频道,媒体来源,发布时间,相关性得分,情绪倾向,情绪得分,正向词,负向词,新闻标题,新闻摘要,原文链接,采集时间\n",
  });
  if (path === "/api/telemetry") return route.fulfill({ status: 204 });
  return route.fulfill({ status: 404, json: { error: "本回归未提供此数据" } });
}
