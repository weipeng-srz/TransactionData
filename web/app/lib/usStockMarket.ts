import { createRequestDeadline } from "./requestDeadline.ts";
import { isUSStockSymbol, normalizeUSSymbol } from "./security.ts";
import { lookupUSStock } from "./usStockLookup.ts";
import { adjustUSDailyRows, fetchUSActions } from "./usCorporateActions.ts";
import { exchangeCorrections } from "./corporateActions.ts";
import { dailyReviewSession } from "./holdingDailyLevels.ts";
import { officialUSCloses, publicUSClose } from "./usCloseEvidence.ts";
import { exchangeClock } from "./quoteEvidence.ts";

const dailyEndpoint = "https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20_trendsight=/US_MinKService.getDailyK";
const maxResponseBytes = 12 * 1024 * 1024;

export type USDailyRow = {
  date: string;
  rawPriceDigits?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
};

export function normalizeUSMarketRequest(value: unknown): { code: string; days: number } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const input = value as { code?: unknown; days?: unknown };
  const code = normalizeUSSymbol(input.code);
  const days = input.days == null ? 180 : Number(input.days);
  if (!isUSStockSymbol(code)) throw new Error("请输入有效的美股代码，例如 AAPL 或 BRK.B");
  if (!Number.isInteger(days) || days < 20 || days > 1250) throw new Error("交易日数量必须在 20 到 1250 之间");
  return { code, days };
}

export function parseUSDailyResponse(body: string): USDailyRow[] {
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error("美股日线服务返回了异常内容");
  let value: unknown;
  try {
    value = JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new Error("美股日线数据无法解析");
  }
  return (Array.isArray(value) ? value : []).flatMap((raw) => {
    const item = raw as Record<string, unknown>;
    const date = String(item.d ?? "").slice(0, 10);
    const open = positiveNumber(item.o);
    const high = positiveNumber(item.h);
    const low = positiveNumber(item.l);
    const close = positiveNumber(item.c);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !open || !high || !low || !close) return [];
    const volume = nonNegativeNumber(item.v);
    // Save the source scale before the CSV writer pads raw prices to four places.
    // JSON numbers lack reliable trailing zeros. Only trust explicit decimal strings.
    const digits = [item.o, item.h, item.l, item.c].map(value =>
      typeof value === "string" && /^\d+\.\d{2,3}$/.test(value) ? value.split(".")[1].length : 4);
    return [{ date, open, high, low, close, volume, amount: nonNegativeNumber(item.a) || close * volume,
      ...(digits.some(n => n < 4) ? { rawPriceDigits: digits.join("/") } : {}) }];
  });
}

export async function fetchUSDailyRows(code: string, days = 180, signal?: AbortSignal): Promise<USDailyRow[]> {
  const deadline = createRequestDeadline(signal, 18_000);
  try {
    return await deadline.run(async () => {
      const request = normalizeUSMarketRequest({ code, days });
      const url = new URL(dailyEndpoint);
      url.searchParams.set("symbol", request.code);
      url.searchParams.set("___qn", "3");
      const response = await fetch(url, {
        headers: {
          Accept: "*/*",
          Referer: "https://finance.sina.com.cn/stock/usstock/",
          "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)",
        },
        signal: deadline.signal,
      });
      if (!response.ok) throw new Error(`美股日线服务请求失败：HTTP ${response.status}`);
      const body = await response.text();
      if (new TextEncoder().encode(body).byteLength > maxResponseBytes) throw new Error("美股日线响应超过安全上限");
      const rows = parseUSDailyResponse(body).slice(-request.days);
      if (!rows.length) throw new Error("美股日线服务未返回可用数据");
      return rows;
    });
  } finally {
    deadline.dispose();
  }
}

// Deployment-owned HTTPS bridge to the licensed primary-market close file.
// It supplies the same dated, public record schema as US_OFFICIAL_CLOSES.
function combineClosingFiles(...files: (string | undefined)[]) {
  return JSON.stringify(files.flatMap(file => {
    if (!file) return [];
    try {
      const rows: unknown = JSON.parse(file);
      return Array.isArray(rows) ? rows : [];
    } catch { return []; }
  }));
}

async function fetchClosingFile(code: string) {
  const endpoint = typeof process === "undefined" ? undefined : process.env?.US_OFFICIAL_CLOSE_URL;
  if (!endpoint) return;
  const guard = createRequestDeadline(undefined, 2500);
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password) return;
    url.searchParams.set("code", code);
    return await guard.run(async () => {
      const response = await fetch(url, { redirect: "manual", signal: guard.signal, headers: { Accept: "application/json" } });
      if (!response.ok || Number(response.headers.get("Content-Length")) > 512 * 1024) return;
      const json = await response.text();
      return json.length <= 512 * 1024 ? json : undefined;
    });
  } catch { return; }
  finally { guard.dispose(); }
}

// Cross-check only the most recently completed session. Older Yahoo prices may
// have been split-adjusted, and the extended and adjusted fields are not closes.
async function fetchPublicClose(code: string) {
  const session = dailyReviewSession("US");
  const delayed = exchangeClock("US", new Date(Date.now() - 20 * 60_000));
  if (!session || delayed.date + delayed.time < session.date + session.closeTime) return;
  const guard = createRequestDeadline(undefined, 1900);
  try {
    return await guard.run(async () => {
      const symbol = code.replaceAll(".", "-");
      const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol) + "?range=5d&interval=1d";
      const response = await fetch(url, { cache: "no-store", redirect: "manual", signal: guard.signal,
        headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" } });
      if (!response.ok || Number(response.headers.get("Content-Length")) > 128 * 1024) return;
      const body = await response.text();
      if (body.length > 128 * 1024) return;
      const { chart } = JSON.parse(body);
      if (chart?.error || chart?.result?.length !== 1) return;
      const { meta, indicators, timestamp } = chart.result[0];
      const period = meta?.currentTradingPeriod?.regular;
      if (meta?.symbol !== symbol || meta.currency !== "USD" || meta.exchangeTimezoneName !== "America/New_York"
        || meta.dataGranularity !== "1d" || !["EQUITY", "ETF"].includes(meta.instrumentType)
        || !Array.isArray(timestamp) || !period || timestamp.at(-1) !== period.start
        || ![period.start, period.end, meta.regularMarketTime].every(Number.isSafeInteger)
        || !Number.isFinite(meta.regularMarketPrice) || indicators?.quote?.length !== 1) return;
      const at = (seconds: number) => exchangeClock("US", new Date(seconds * 1000));
      const start = at(period.start), end = at(period.end), last = at(meta.regularMarketTime);
      if (start.date !== session.date || start.time !== "09:30:00" || end.date !== session.date
        || end.time !== session.closeTime || last.date !== session.date) return;
      const daily = indicators.quote[0];
      const values = ["open", "high", "low", "close", "volume"].map(field => {
        const series = daily[field];
        const raw = Array.isArray(series) && series.length === timestamp.length ? series.at(-1) : null;
        return Number.isFinite(raw) ? Number(raw.toFixed(4)) : NaN;
      });
      const [open, high, low, price, volume] = values;
      if (price !== meta.regularMarketPrice) return;
      const collected = new Date();
      const clock = exchangeClock("US", collected);
      return publicUSClose(JSON.stringify({ provider: "Yahoo Finance", code, date: session.date, time: last.time,
        open, high, low, price, volume, fetchedAt: collected.toISOString() }), code, clock.date + " " + clock.time);
    });
  } catch { return; }
  finally { guard.dispose(); }
}

export async function fetchUSMarketCsv(input: unknown): Promise<string> {
  const { code, days } = normalizeUSMarketRequest(input);
  const [rows, identity, actions, closingFile, publicClose] = await Promise.all([
    fetchUSDailyRows(code, days),
    lookupUSStock(code).catch(() => ({ code, name: code, market: "US" as const, currency: "USD" as const })),
    fetchUSActions(code), fetchClosingFile(code), fetchPublicClose(code),
  ]);
  const adjustments = adjustUSDailyRows(rows, code, actions);
  const pending = [...adjustments.values()].some(item => item.uncertain);
  const adjusted = [...adjustments.values()].some(item => item.factor !== 1);
  const basis = pending ? "新浪美股日K · 权益待核验" : adjusted ? "新浪美股日K · 前复权" : "新浪美股日K";
  const contexts = rows.map(({ date, rawPriceDigits }) => {
    const { factor, action, uncertain } = adjustments.get(date)!;
    return ["#DAY", `交易日期=${date}`, `前复权因子=${factor}`,
      ...(rawPriceDigits ? [`原始OHLC小数位=${rawPriceDigits}`] : []),
      ...(action ? [`旧股派现=${action.cash}`, `新旧股比=${action.ratio}`, `权益来源=${action.source}`] : []),
      ...(uncertain ? ["权益待核验=1"] : [])];
  });
  const now = new Date();
  const session = dailyReviewSession("US", now);
  // The ex-date can start before the provider publishes a single daily bar
  // for that session. Carry the event separately without inventing OHLC.
  const extra = new Map([...(actions ?? []), ...exchangeCorrections(code)].map(action => [action.date, action]));
  for (const action of extra.values()) {
    if (!session || action.date <= rows.at(-1)!.date || action.date > session.date) continue;
    contexts.push(["#DAY", `交易日期=${action.date}`, `旧股派现=${action.cash}`, `新旧股比=${action.ratio}`, `权益来源=${action.source}`]);
  }
  const fetchedAt = now.toLocaleString("sv-SE", { timeZone: "America/New_York", hour12: false }).replace("T", " ");
  const local = typeof process === "undefined" ? undefined : process.env?.US_OFFICIAL_CLOSES;
  const official = officialUSCloses(combineClosingFiles(local, closingFile), code, fetchedAt)
    .filter(record => rows.some(row => row.date === record.date));
  const metadata = [
    `股票代码=${code}`,
    `股票名称=${identity.name}`,
    "市场=US",
    "币种=USD",
    "时区=America/New_York",
    `价格口径=${basis}`,
    `复权源=${actions ? "新浪美股复权" : "未取得"}`,
    "成交数据级别=日K聚合",
    "成交时间精度=日线拆分展示",
    `数据截止=${rows.at(-1)?.date ?? ""}`,
    `采集时间=${fetchedAt}`,
    ...(official.length ? [`官方收盘记录=${JSON.stringify(official)}`] : []),
    ...(publicClose && publicClose.date === rows.at(-1)?.date ? [`公开收盘记录=${JSON.stringify(publicClose)}`] : []),
  ];
  const header = ["交易日期", "成交时间", "股票代码", "股票名称", "性质", "成交价格(元)", "成交量(股)", "成交金额(元)", "前复权成交价格(元)", "前复权因子", "交易时段", "数据级别", "原始成交价格(元)"];
  const sessions = [
    { time: "09:30:00", price: (row: USDailyRow) => row.open, share: 0.18 },
    { time: "11:00:00", price: (row: USDailyRow) => row.low, share: 0.27 },
    { time: "14:00:00", price: (row: USDailyRow) => row.high, share: 0.27 },
    { time: "16:00:00", price: (row: USDailyRow) => row.close, share: 0.28 },
  ];
  const records = rows.flatMap((row) => sessions.map((session) => {
    const price = session.price(row);
    const volume = Math.round(row.volume * session.share);
    const { factor } = adjustments.get(row.date)!;
    return [row.date, session.time, code, identity.name, "中性盘", price.toFixed(4), String(volume), (price * volume).toFixed(2),
      (price / factor).toFixed(8), String(factor), "美股常规交易", "日K聚合", price.toFixed(4)];
  }));
  return `\uFEFF${[
    ["#META", ...metadata],
    ...contexts,
    header,
    ...records,
  ].map((row) => row.map(csvCell).join(",")).join("\n")}`;
}

function positiveNumber(value: unknown): number { const parsed = Number(value); return Number.isFinite(parsed) && parsed > 0 ? parsed : 0; }
function nonNegativeNumber(value: unknown): number { const parsed = Number(value); return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0; }
function csvCell(value: string): string { const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value; return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe; }
