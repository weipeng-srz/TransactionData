import { providerOk, readProviderText } from "./boundedText.ts";
import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { usScoreDate } from "./screenerSession.ts";

// Public chart data only. Index points must never be replaced with ETF or futures prices.
const symbols = { sp500: "us.INX", nasdaq: "us.IXIC", dow: "us.DJI" } as const;
type IndexId = keyof typeof symbols;
type IndexCandle = { date: string; open: number; close: number; high: number; low: number };
type History = { id: IndexId; candles: IndexCandle[]; fetchedAt: string; source: string };
const source = "腾讯财经 · 美股指数日线（美东，点）";
const maxDays = 260;
const cacheTtlMs = 5 * 60_000;
const cache = new Map<IndexId, History>();

function point(value: unknown) {
  return typeof value === "string" && /^\d{1,8}(?:\.\d{1,3})?$/.test(value) ? Number(value) : NaN;
}

function parseHistory(raw: string, id: IndexId, expected: string, now: Date): History {
  const payload = JSON.parse(raw);
  const symbol = symbols[id];
  const series = payload?.data?.[symbol];
  const quote = series?.qt?.[symbol];
  if (payload?.code !== 0 || !Array.isArray(quote) || quote[2] !== symbol.slice(2) || quote[35] !== "USD"
    || !Array.isArray(series.day) || series.day.length > maxDays) throw new Error("指数身份或日线结构异常");

  const local = exchangeClock("US", now);
  const stamp = quote[30];
  if (typeof stamp !== "string" || !/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(stamp)
    || stamp > local.date + " " + local.time) throw new Error("指数行情时刻异常");
  const [quoteDay, quoteTime] = stamp.split(" ");
  const quoteClose = equitySessionClose("US", quoteDay);
  if (!quoteClose || quoteTime < "09:30:00"
    || (quoteDay === expected ? quoteTime < quoteClose : quoteDay !== local.date || quoteDay < expected)) {
    throw new Error("缺少最近交易日的收盘证据");
  }

  const candles: IndexCandle[] = [];
  let previous = "";
  for (const row of series.day) {
    if (!Array.isArray(row) || row.length < 5) throw new Error("指数日线字段不全");
    const date = row[0];
    if (typeof date !== "string" || date <= previous || date > quoteDay || !equitySessionClose("US", date)) {
      throw new Error("指数日线日期异常");
    }
    previous = date;
    // A current-session row is provisional even if it already contains all four prices.
    if (date > expected) continue;
    const [open, close, high, low] = row.slice(1, 5).map(point);
    if (![open, close, high, low].every(value => value > 0)
      || high < Math.max(open, close) || low > Math.min(open, close)) throw new Error("指数点位异常");
    candles.push({ date, open, close, high, low });
  }

  const last = candles.at(-1);
  if (!last || last.date !== expected || candles.length < 60) throw new Error("完整指数日线不足");
  const prior = previousEquitySessions("US", expected, candles.length - 1);
  if (candles.length !== prior.length + 1 || prior.some((date, i) => date !== candles.at(-2 - i)?.date)) {
    throw new Error("指数日线跨越交易日缺口");
  }
  // During the next regular session compare the previous close, never the live price.
  const consistent = quoteDay === expected
    ? point(quote[3]) === last.close && point(quote[5]) === last.open
      && point(quote[33]) === last.high && point(quote[34]) === last.low
    : point(quote[4]) === last.close;
  if (!consistent) throw new Error("指数报价与日线不一致");
  return { id, candles, fetchedAt: now.toISOString(), source };
}

async function fetchHistory(id: IndexId, signal: AbortSignal): Promise<History> {
  const start = new Date();
  const expected = usScoreDate(start);
  if (!expected) throw new Error("美股交易日历待核验");
  const saved = cache.get(id);
  if (saved && saved.candles.at(-1)?.date === expected) {
    const age = start.getTime() - Date.parse(saved.fetchedAt);
    if (age >= 0 && age < cacheTtlMs) return saved;
  }

  const url = "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=" + symbols[id] + ",day,,," + maxDays;
  const response = await fetch(url, {
    cache: "no-store", redirect: "manual", signal, headers: { Referer: "https://gu.qq.com/" },
  });
  if (!providerOk(response)) throw new Error("指数日线服务不可用");
  const raw = await readProviderText(response, 64 * 1024, signal);
  const now = new Date();
  if (usScoreDate(now) !== expected) throw new Error("跨越美股收盘时点，请重新获取");
  const result = parseHistory(raw, id, expected, now);
  signal.throwIfAborted();
  cache.set(id, result);
  return result;
}

export async function usIndexHistoryResponse(values: string[], signal?: AbortSignal) {
  const headers = { "Cache-Control": "no-store" };
  const [id] = values;
  if (values.length !== 1 || (id !== "sp500" && id !== "nasdaq" && id !== "dow")) {
    return Response.json({ error: "请选择标普 500、纳斯达克综合指数或道琼斯工业指数。" }, { status: 400, headers });
  }
  const deadline = createRequestDeadline(signal, 4_000);
  try {
    const result = await deadline.run(() => fetchHistory(id, deadline.signal));
    return Response.json(result, { headers: { ...headers, "X-TickLens-Source": "tencent-us-index-history" } });
  } catch {
    const timeout = deadline.signal.reason?.name === "TimeoutError";
    return Response.json({ error: timeout ? "获取指数日线超时，请重试。" : "暂无可核验的美股指数日线，请稍后重试。" },
      { status: timeout ? 504 : 502, headers });
  } finally {
    deadline.dispose();
  }
}
