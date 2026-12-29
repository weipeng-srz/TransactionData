import { providerOk, readProviderText } from "./boundedText.ts";
import { cnStockVenue, matchesCnSeries, parseCnStockCode, validMarketDay, validMarketTime } from "./cnMarketValidation.ts";
import type { DailyTrade, DailyTradesRequest, ParsedDailyTrades } from "./dailyTrades.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

const endpoint = "https://web.ifzq.gtimg.cn/appstock/app/dealinfo/getMingxiV2";
const limit = 100;
const maxRequests = 128;
type Tick = { id: number; trade: DailyTrade };

function parseTick(raw: unknown): Tick {
  const fields = typeof raw === "string" ? raw.split("/") : [];
  const [sequence, time, p, delta, lots, value, sideCode] = fields;
  const id = Number(sequence), price = Number(p), priceChange = Number(delta), volumeLots = Number(lots), amount = Number(value);
  if (fields.length !== 7 || !/^\d+$/.test(sequence) || !Number.isSafeInteger(id)
    || !validMarketTime(time) || !/^[BSM]$/.test(sideCode)
    || !/^\d+(?:\.\d+)?$/.test(p) || !Number.isFinite(price) || price <= 0
    || !/^[+-]?\d+(?:\.\d+)?$/.test(delta) || !Number.isFinite(priceChange)
    || !/^\d+$/.test(lots) || !Number.isSafeInteger(volumeLots * 100)
    || !/^\d+(?:\.\d{1,2})?$/.test(value) || !Number.isSafeInteger(Math.round(amount * 100))) {
    throw new Error("腾讯分批成交明细的序号、时刻、方向或量价异常");
  }
  return { id, trade: { time, price, priceChange, volumeLots, amount, sideCode, tradeCount: null } };
}

function parseBatch(text: string, symbol: string, date: string, cursor?: number): Tick[] {
  let payload;
  try { payload = JSON.parse(text); } catch { throw new Error("腾讯分批成交明细响应无法解析"); }
  const data = payload?.data;
  if (payload?.code !== 0 || !Array.isArray(data?.data) || !data.data.length || data.data.length > limit) {
    throw new Error("腾讯分批成交明细为空或批次异常");
  }
  // The normal response echoes only the date. Reject conflicting identity when supplied.
  if (!matchesCnSeries(data, symbol)) throw new Error("腾讯分批成交明细证券代码不符");
  if (data.date !== date && data.date !== date.replaceAll("-", "")) throw new Error("腾讯分批成交明细交易日期不符");
  const ticks: Tick[] = data.data.map(parseTick).reverse();
  if (cursor != null && ticks[ticks.length - 1].id > cursor) throw new Error("腾讯分批成交明细超出请求序号");
  for (let i = 1; i < ticks.length; i++) {
    const prev = ticks[i - 1], next = ticks[i];
    if (prev.id + 1 !== next.id) throw new Error(`腾讯分批成交明细缺号或序号重复、倒退（${prev.id} → ${next.id}）`);
    if (prev.trade.time > next.trade.time) throw new Error("腾讯分批成交明细时间倒退");
  }
  return ticks;
}

async function fetchBatch(symbol: string, date: string, signal: AbortSignal, cursor?: number) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ code: symbol, limit: String(limit), direction: "1" }).toString();
  if (cursor != null) url.searchParams.set("id", String(cursor));
  const deadline = createRequestDeadline(signal, 4_000);
  try {
    return await deadline.run(async () => {
      const response = await fetch(url, {
        signal: deadline.signal, cache: "no-store", redirect: "manual",
        headers: { Referer: "https://gu.qq.com/", Accept: "application/json" },
      });
      if (!providerOk(response)) throw new Error(`腾讯分批成交明细 HTTP ${response.status}`);
      return parseBatch(await readProviderText(response, 64 * 1024, deadline.signal), symbol, date, cursor);
    });
  } finally {
    deadline.dispose();
  }
}

function sameTrade({ trade: a }: Tick, { trade: b }: Tick) {
  return a.time === b.time && a.price === b.price && a.priceChange === b.priceChange
    && a.volumeLots === b.volumeLots && a.amount === b.amount && a.sideCode === b.sideCode;
}

// Replica IDs may differ. Commit each later suffix once and compare complete seconds
// on both sides of the join, never a partial first or last second of a page.
async function collect(symbol: string, date: string, signal: AbortSignal): Promise<DailyTrade[]> {
  const chunks: Tick[][] = [];
  let page = await fetchBatch(symbol, date, signal);
  let keep = page.length;
  let requests = 1;
  while (page[0].id !== 0) {
    const firstTime = page[0].trade.time;
    const start = page.findIndex(tick => tick.trade.time !== firstTime);
    const end = page.findIndex((tick, i) => i >= start + 5 && tick.trade.time !== page[i - 1].trade.time);
    if (start < 0 || end < 0) throw new Error("腾讯分批成交明细缺少可核对的整秒交叠区间");
    const overlap = page.slice(start, end);
    // Allow for slightly different numbering while reserving room for older trades.
    const cursor = page[end].id + 16;
    for (let attempt = 0; ; attempt++) {
      if (attempt === 3) throw new Error(`腾讯分批成交明细在 ${firstTime} 前无法核对整秒交叠`);
      if (++requests > maxRequests) throw new Error("腾讯分批成交明细请求超限，未取到当日起点");
      const older = await fetchBatch(symbol, date, signal, cursor + attempt);
      const oldest = older[0];
      if (oldest.trade.time > firstTime || (oldest.trade.time === firstTime && oldest.id !== 0)) continue;
      const offset = older.findIndex(tick => tick.trade.time === overlap[0].trade.time);
      const after = older[offset + overlap.length];
      if (offset <= 0 || !after || after.trade.time <= overlap[overlap.length - 1].trade.time) continue;
      if (!overlap.every((tick, i) => sameTrade(tick, older[offset + i]))) continue;
      chunks.push(page.slice(start, keep));
      page = older;
      keep = offset;
      break;
    }
  }
  chunks.push(page.slice(0, keep));
  return chunks.reverse().flatMap(chunk => chunk.map(tick => tick.trade));
}

export async function fetchTencentTradeBatches(request: DailyTradesRequest, signal: AbortSignal): Promise<ParsedDailyTrades> {
  const { code, date, previousClose } = request;
  if (!code || parseCnStockCode(code) !== code) throw new Error("腾讯分批成交明细沪深代码无效");
  if (!validMarketDay(date) || equitySessionClose("CN", date) === null) throw new Error("腾讯分批成交明细交易日无效");
  const deadline = createRequestDeadline(signal, 20_000);
  try {
    const trades = await collect(cnStockVenue(code) + code, date, deadline.signal);
    deadline.signal.throwIfAborted();
    return {
      code, previousClose, trades, source: "腾讯公开Level-1成交明细（getMingxiV2 分批核对）",
      recordKind: "aggregate", granularity: "约 3 秒聚合切片",
      tradeCountBasis: "备用源不提供切片内成交笔数，字段留空", amountBasis: "上游成交额",
    };
  } finally {
    deadline.dispose();
  }
}
