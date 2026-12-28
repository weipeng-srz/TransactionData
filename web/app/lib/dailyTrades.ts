import { providerOk, readProviderText } from "./boundedText.ts";
import { parseCsvRecords } from "./csv.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { cnStockVenue, eastmoneyStockMarket, marketNumber as finiteNumber, parseCnStockCode, validMarketDay, validMarketTime } from "./cnMarketValidation.ts";

const eastmoneyDailyTradesEndpoint = "https://push2.eastmoney.com/api/qt/stock/details/get";
const tencentDailyTradesEndpoint = "https://stock.gtimg.cn/data/index.php";
const maxResponseBytes = 4 * 1024 * 1024;

export type DailyTradesRequest = {
  code: string;
  date: string;
  name: string;
  previousClose: number | null;
};

export type DailyTrade = {
  time: string;
  price: number;
  priceChange: number | null;
  volumeLots: number;
  tradeCount: number | null;
  amount: number | null;
  sideCode: string;
};

export type ParsedDailyTrades = {
  code: string;
  previousClose: number | null;
  trades: DailyTrade[];
  source: string;
  recordKind: "aggregate" | "individual";
  granularity: string;
  tradeCountBasis: string;
  amountBasis: string;
};

export function normalizeDailyTradesRequest(value: unknown): DailyTradesRequest {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const input = value as { code?: unknown; date?: unknown; name?: unknown; previousClose?: unknown };
  const code = parseCnStockCode(input.code);
  if (!code) throw new Error("请输入有效的 6 位沪深 A 股代码");
  const date = String(input.date ?? "").trim();
  if (!validMarketDay(date) || equitySessionClose("CN", date) === null) throw new Error("交易日期无效或休市");
  const name = String(input.name ?? "").trim().slice(0, 80) || code;
  const previousClose = positiveNumber(input.previousClose);
  return { code, date, name, previousClose };
}

export async function fetchDailyTradesCsv(request: DailyTradesRequest, signal?: AbortSignal): Promise<string> {
  if (!request.code || request.code !== parseCnStockCode(request.code)) throw new Error("沪深成交明细代码无效");
  // Leave room in the browser's 30-second request budget for delivery. A
  // stalled primary must also leave time to try the dated paginated feed.
  const deadline = createRequestDeadline(signal, 28_000);
  try {
    const timeline = await fetchTencentTradeTimeline(request.code, deadline.signal);
    if (timeline.date !== request.date) throw new Error(`成交明细日期为 ${timeline.date}，请先刷新单日行情后再下载`);
    let parsed: ParsedDailyTrades;
    try {
      parsed = await fetchEastmoneyDailyTrades(request.code, deadline.signal);
      if (parsed.code !== request.code) throw new Error("成交明细服务返回了不匹配的股票代码");
      if (!parsed.trades.length) throw new Error("该交易日暂未返回可下载的 L1 成交明细");
    } catch (primaryError) {
      deadline.signal.throwIfAborted();
      try {
        parsed = await fetchTencentDailyTrades(request, timeline, deadline.signal);
      } catch (fallbackError) {
        throw new Error(`L1 成交明细主备服务均不可用：主源 ${errorMessage(primaryError)}；备用源 ${errorMessage(fallbackError)}`);
      }
    }
    return buildDailyTradesCsv(request, parsed);
  } finally {
    deadline.cancel();
    deadline.dispose();
  }
}

async function fetchEastmoneyDailyTrades(code: string, signal: AbortSignal): Promise<ParsedDailyTrades> {
  const endpoint = new URL(eastmoneyDailyTradesEndpoint);
  endpoint.searchParams.set("secid", `${eastmoneyStockMarket(code)}.${code}`);
  endpoint.searchParams.set("fields1", "f1,f2,f3,f4,f5");
  endpoint.searchParams.set("fields2", "f51,f52,f53,f54,f55");
  endpoint.searchParams.set("pos", "-200000");
  endpoint.searchParams.set("iscca", "1");
  endpoint.searchParams.set("ndays", "1");
  endpoint.searchParams.set("_", Date.now().toString());
  return parseDailyTradesResponse(await fetchProviderText(endpoint, "https://quote.eastmoney.com/", "东方财富 L1 成交明细", signal));
}

async function fetchTencentTradeTimeline(code: string, signal: AbortSignal): Promise<ReturnType<typeof parseTencentTradeTimeline>> {
  const symbol = cnStockVenue(code) + code;
  const timelineEndpoint = new URL(tencentDailyTradesEndpoint);
  timelineEndpoint.searchParams.set("appn", "detail");
  timelineEndpoint.searchParams.set("action", "timeline");
  timelineEndpoint.searchParams.set("c", symbol);
  return parseTencentTradeTimeline(await fetchProviderText(timelineEndpoint, "https://gu.qq.com/", "腾讯成交时间线", signal), symbol);
}

async function fetchTencentDailyTrades(request: DailyTradesRequest, timeline: ReturnType<typeof parseTencentTradeTimeline>, signal: AbortSignal): Promise<ParsedDailyTrades> {
  const symbol = cnStockVenue(request.code) + request.code;
  const trades: DailyTrade[] = [];
  const seen = new Set<number>();
  const concurrency = 8;
  for (let start = 0; start < timeline.pageCount; start += concurrency) {
    signal.throwIfAborted();
    const pageNumbers = Array.from({ length: Math.min(concurrency, timeline.pageCount - start) }, (_, index) => start + index);
    const batches = await Promise.all(pageNumbers.map(async (page) => {
      const endpoint = new URL(tencentDailyTradesEndpoint);
      endpoint.searchParams.set("appn", "detail");
      endpoint.searchParams.set("action", "data");
      endpoint.searchParams.set("c", symbol);
      endpoint.searchParams.set("p", String(page));
      const body = await fetchProviderText(endpoint, "https://gu.qq.com/", `腾讯成交明细第 ${page + 1} 页`, signal);
      return parseTencentDailyTradePage(body, symbol, page, seen);
    }));
    batches.forEach((batch) => trades.push(...batch));
  }
  if (trades.some((trade, index) => index > 0 && trade.time < trades[index - 1].time)) {
    throw new Error("腾讯成交明细时点倒退");
  }
  return {
    code: request.code,
    previousClose: request.previousClose,
    trades,
    source: "腾讯公开Level-1成交明细（东方财富主源不可用时自动降级）",
    recordKind: "aggregate",
    granularity: "约 3 秒聚合切片",
    tradeCountBasis: "备用源不提供切片内成交笔数，字段留空",
    amountBasis: "上游成交额",
  };
}

async function fetchProviderText(endpoint: URL, referer: string, label: string, signal: AbortSignal): Promise<string> {
  const deadline = createRequestDeadline(signal, 8_000);
  try {
    return await deadline.run(async () => {
      const response = await fetch(endpoint, {
        cache: "no-store",
        headers: {
          Accept: "application/json,text/plain,*/*",
          Referer: referer,
          "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)",
        },
        signal: deadline.signal,
      });
      if (!providerOk(response)) throw new Error(`HTTP ${response.status}`);
      const body = await readProviderText(response, maxResponseBytes, deadline.signal);
      return body;
    });
  } catch (reason) {
    throw new Error(`${label}请求失败：${reason instanceof Error ? reason.message : "连接异常"}`);
  } finally {
    deadline.dispose();
  }
}

export function parseDailyTradesResponse(body: string): ParsedDailyTrades {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("成交明细数据无法解析");
  }
  const root = payload as { rc?: unknown; data?: { code?: unknown; market?: unknown; prePrice?: unknown; details?: unknown } } | null;
  if (finiteNumber(root?.rc) !== 0 || !root?.data || !Array.isArray(root.data.details)) {
    throw new Error("成交明细服务返回了异常内容");
  }
  const code = String(root.data.code ?? "").trim();
  const previousClose = positiveNumber(root.data.prePrice);
  if (!/^\d{6}$/.test(code) || !previousClose) throw new Error("成交明细基础字段不完整");
  if (root.data.market !== undefined && String(root.data.market) !== eastmoneyStockMarket(code)) {
    throw new Error("成交明细市场与股票代码不符");
  }
  let previousTime = "";
  const seen = new Set<string>();
  const trades = root.data.details.flatMap((raw) => {
    const fields = String(raw).split(",");
    const time = String(fields[0] ?? "").trim();
    const price = positiveNumber(fields[1]);
    const volumeLots = nonNegativeInteger(fields[2]);
    const tradeCount = nonNegativeInteger(fields[3]);
    const sideCode = String(fields[4] ?? "").trim();
    // 集合竞价期间的 0 笔快照没有成交。
    if (tradeCount === 0) return [];
    if (!validMarketTime(time) || time < previousTime || !price || volumeLots == null || tradeCount == null) {
      throw new Error("成交明细时点或量价异常");
    }
    const key = [time, price, volumeLots, tradeCount, sideCode].join(",");
    if (seen.has(key)) throw new Error("成交明细存在重复切片");
    seen.add(key);
    previousTime = time;
    return [{ time, price, priceChange: null, volumeLots, tradeCount, amount: null, sideCode }];
  });
  return {
    code,
    previousClose,
    trades,
    source: "东方财富公开Level-1成交明细",
    recordKind: "aggregate",
    granularity: "上游聚合时间切片",
    tradeCountBasis: "单条Level-1时间切片内聚合的成交笔数",
    amountBasis: "成交价×成交量估算",
  };
}

export function parseTencentTradeTimeline(body: string, symbol?: string): { date: string; pageCount: number } {
  const value = parseJavascriptArray(body, "腾讯成交时间线", symbol && "v_detail_time_" + symbol);
  const compactDate = String(value[0] ?? "");
  const date = `${compactDate.slice(0, 4)}-${compactDate.slice(4, 6)}-${compactDate.slice(6)}`;
  const ranges = String(value[1] ?? "").split("|");
  if (!validMarketDay(date) || equitySessionClose("CN", date) === null || ranges.length > 120 || ranges.some(range => {
    const [start, end, extra] = range.split("~");
    return extra !== undefined || !validMarketTime(start) || !validMarketTime(end) || start > end;
  })) throw new Error("腾讯成交时间线字段不完整");
  return { date, pageCount: ranges.length };
}

export function parseTencentDailyTradePage(body: string, symbol?: string, page?: number, seen?: Set<number>): DailyTrade[] {
  const value = parseJavascriptArray(body, "腾讯成交明细", symbol && "v_detail_data_" + symbol);
  if (page !== undefined && nonNegativeInteger(value[0]) !== page) throw new Error("腾讯成交明细页码不匹配");
  const rows = String(value[1] ?? "").split("|");
  return rows.map((raw) => {
    const fields = raw.split("/");
    const sequence = nonNegativeInteger(fields[0]);
    if (sequence == null || seen?.has(sequence)) throw new Error("腾讯成交明细序号无效或跨页重复");
    seen?.add(sequence);
    const time = String(fields[1] ?? "").trim();
    const price = positiveNumber(fields[2]);
    const priceChange = finiteNumber(fields[3]);
    const volumeLots = nonNegativeInteger(fields[4]);
    const amount = finiteNumber(fields[5]);
    const sideCode = String(fields[6] ?? "").trim();
    if (!validMarketTime(time) || !price || volumeLots == null || amount == null || amount < 0) {
      throw new Error("腾讯成交明细分页为空或量价异常");
    }
    return { time, price, priceChange, volumeLots, tradeCount: null, amount, sideCode };
  });
}

export function buildDailyTradesCsv(request: DailyTradesRequest, parsed: ParsedDailyTrades): string {
  const fetchedAt = new Date().toISOString();
  const lastTradeTime = parsed.trades.reduce((latest, trade) => trade.time > latest ? trade.time : latest, "");
  const dataLevel = parsed.recordKind === "individual" ? "公开Level-1逐笔成交" : "公开Level-1成交明细";
  const lines: string[][] = [[
    "#META",
    `股票代码=${request.code}`,
    `股票名称=${request.name}`,
    `交易日期=${request.date}`,
    `成交数据级别=${dataLevel}`,
    `记录类型=${parsed.recordKind === "individual" ? "逐笔" : "聚合"}`,
    `聚合粒度=${parsed.granularity}`,
    `数据截止=${lastTradeTime ? `${request.date} ${lastTradeTime} 北京时间` : "未知"}`,
    `上游提供成交笔数=${parsed.trades.some((trade) => trade.tradeCount != null) ? "是" : "否"}`,
    "数据序号口径=文件内单日顺序",
    `成交笔数口径=${parsed.tradeCountBasis}`,
    `成交金额口径=${parsed.amountBasis}`,
    "交易时段口径=按原始北京时间划分，性质码不代表时段。15:00 后至 15:05 前的记录待核验",
    `数据来源=${parsed.source}`,
    `采集时间=${fetchedAt}`,
  ], [
    "交易日期", "成交时间", "数据序号", "股票代码", "股票名称", "成交价格(元)", "价格变动(元)", "涨跌幅(%)",
    "成交量(手)", "成交量(股)", "成交笔数", "成交金额(元)", "性质", "原始性质代码", "交易时段", "数据级别",
  ]];
  const previousClose = parsed.previousClose ?? request.previousClose;
  let previousPrice = previousClose;
  parsed.trades.forEach((trade, index) => {
    const volumeShares = trade.volumeLots * 100;
    const change = trade.priceChange ?? (previousPrice == null ? null : trade.price - previousPrice);
    lines.push([
      request.date,
      trade.time,
      String(index + 1),
      request.code,
      request.name,
      trade.price.toFixed(3),
      change == null ? "" : change.toFixed(3),
      previousClose ? (((trade.price / previousClose) - 1) * 100).toFixed(3) : "",
      String(trade.volumeLots),
      String(volumeShares),
      trade.tradeCount == null ? "" : String(trade.tradeCount),
      (trade.amount ?? trade.price * volumeShares).toFixed(2),
      sideName(trade.sideCode),
      trade.sideCode,
      sessionName(trade.time),
      `${dataLevel}（${parsed.granularity}）`,
    ]);
    previousPrice = trade.price;
  });
  return `\uFEFF${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function readDailyTradesMetadata(csv: string) {
  // The header is a logical CSV record. A quoted name can contain a newline.
  const end = csv.indexOf("\r\n交易日期,成交时间,");
  const [cells] = parseCsvRecords((end < 0 ? csv : csv.slice(0, end)).replace(/^\uFEFF/, ""));
  const get = (key: string) => cells?.find((cell) => cell.startsWith(`${key}=`))?.slice(key.length + 1) || "未知";
  return {
    label: get("记录类型") === "逐笔" ? "下载逐笔成交" : "下载 L1 成交明细",
    source: get("数据来源"),
    granularity: get("聚合粒度"),
    cutoff: get("数据截止"),
    tradeCount: get("上游提供成交笔数"),
  };
}
function sideName(value: string): string {
  if (value === "1" || value === "S") return "卖盘";
  if (value === "2" || value === "B") return "买盘";
  if (value === "4" || value === "M") return "中性盘";
  return "其他";
}

function sessionName(time: string): string {
  if (time >= "09:15:00" && time <= "09:25:00") return "开盘集合竞价";
  if ((time >= "09:30:00" && time <= "11:30:00") || (time >= "13:00:00" && time < "14:57:00")) return "连续竞价";
  if (time >= "14:57:00" && time <= "15:00:00") return "收盘集合竞价";
  // Both public feeds expose a side code, not an exchange phase. A delayed
  // closing print (e.g. 15:00:02) cannot establish after-hours execution.
  if (time >= "15:05:00" && time <= "15:30:00") return "盘后交易";
  return "时段待核验";
}

function positiveNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function nonNegativeInteger(value: unknown): number | null {
  const number = finiteNumber(value);
  return number != null && Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function parseJavascriptArray(body: string, label: string, expectedName?: string): unknown[] {
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error(`${label}返回了异常内容`);
  if (expectedName && body.slice(0, start).trim().replace(/\s*=\s*$/, "") !== expectedName) {
    throw new Error(`${label}证券代码不匹配`);
  }
  let value: unknown;
  try { value = JSON.parse(body.slice(start, end + 1)); } catch { throw new Error(`${label}数据无法解析`); }
  if (!Array.isArray(value)) throw new Error(`${label}返回了异常内容`);
  return value;
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : "未知错误";
}

function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
