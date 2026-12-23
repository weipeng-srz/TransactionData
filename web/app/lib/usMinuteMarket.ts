import { exchangeClock } from "./quoteEvidence.ts";
import { hasMinuteGap } from "./minuteQuality.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import type { RealtimeMinuteCandle, RealtimeSnapshot } from "./realtimeMarket.ts";
import { usableUSMinute, usMinuteSources } from "./usMinuteSession.ts";

type USMinuteResult = { source: string; date: string; candles: RealtimeMinuteCandle[]; fetchedAt: string };
type MinuteRow = { date: string; time: string; values: number[] };
const locations = new Map<string, { id: string; until: number }>();
const completed = new Map<string, USMinuteResult>();
const sinaEndpoint = "https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20_trendsight=/US_MinKService.getMinK";

async function readProvider(url: URL, signal: AbortSignal) {
  const response = await fetch(url, {
    cache: "no-store",
    headers: {
      Accept: "*/*",
      "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)",
      Referer: url.hostname.endsWith("eastmoney.com") ? "https://quote.eastmoney.com/" : "https://finance.sina.com.cn/stock/usstock/",
    },
    signal,
  });
  if (!response.ok) throw new Error("分钟行情服务暂不可用");
  const body = await response.arrayBuffer();
  if (body.byteLength > 512 * 1024) throw new Error("分钟数据响应过大");
  return new TextDecoder().decode(body);
}

async function eastmoneyId(code: string, signal: AbortSignal) {
  const hit = locations.get(code);
  if (hit && hit.until > Date.now()) return hit.id;
  const url = new URL("https://searchapi.eastmoney.com/api/suggest/get");
  url.search = new URLSearchParams({ input: code, type: "14", count: "10" }).toString();
  const matches: { Classify: string; Code: string; MktNum: string; QuoteID: string }[] = JSON.parse(await readProvider(url, signal))?.QuotationCodeTable?.Data;
  const entry = matches?.find((row) => row.Classify === "UsStock" && row.Code === code && /^(105|106|107)$/.test(row.MktNum)
    && row.QuoteID === row.MktNum + "." + code);
  if (!entry) throw new Error("未核验美股市场编号");
  if (locations.size >= 512) locations.delete(locations.keys().next().value!);
  locations.set(code, { id: entry.QuoteID, until: Date.now() + 6 * 3_600_000 });
  return entry.QuoteID;
}

function selectSession(rows: MinuteRow[], source: string, now: Date) {
  const local = exchangeClock("US", now);
  const candles = new Map<string, RealtimeMinuteCandle>();
  let date = "";
  for (const row of rows) {
    if (row.date < date) continue;
    const [open, close, high, low, volume, amount] = row.values;
    const bar = { time: row.time, open, close, high, low, volume, amount };
    if (!usableUSMinute(row.date, bar, local)) continue;
    if (date !== row.date) {
      candles.clear();
      date = row.date;
    }
    candles.set(bar.time, bar);
  }
  return { date, source, fetchedAt: now.toISOString(), candles: [...candles.values()].sort((a, b) => a.time.localeCompare(b.time)) };
}

export function parseSinaUSMinutes(body: string, now = new Date()) {
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error("未返回美股分钟数据");
  const rows = JSON.parse(body.slice(start, end + 1));
  if (!Array.isArray(rows) || rows.length > 4096) throw new Error("美股分钟数据格式异常");
  // Sina labels minute ends in New York time, spanning multiple sessions.
  return selectSession(rows.flatMap((row) => {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/.test(row?.d)) return [];
    return [{ date: row.d.slice(0, 10), time: row.d.slice(11, 16), values: [row.o, row.c, row.h, row.l, row.v, row.a].map(Number) }];
  }), usMinuteSources.sina, now);
}

export function parseEastmoneyUSMinutes(
  payload: { data?: { code?: string; market?: number; klines?: string[] } }, id: string, now = new Date(),
) {
  const data = payload?.data;
  if (!data || data.market + "." + data.code !== id || !Array.isArray(data.klines) || data.klines.length > 480) {
    throw new Error("美股分钟数据与请求不匹配");
  }
  return selectSession(data.klines.flatMap((row) => {
    const [label, ...fields] = row.split(",");
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(label)) return [];
    // Eastmoney minute ends cross midnight in Beijing.
    const epoch = Date.parse(label.replace(" ", "T") + ":00+08:00");
    if (!Number.isFinite(epoch) || new Date(epoch + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ") !== label) return [];
    const stamp = exchangeClock("US", new Date(epoch));
    return [{ date: stamp.date, time: stamp.time.slice(0, 5), values: fields.slice(0, 6).map(Number) }];
  }), usMinuteSources.eastmoney, now);
}

async function fetchUSMinutes(code: string, source: "sina" | "eastmoney", signal: AbortSignal) {
  const deadline = createRequestDeadline(signal, 1900);
  try {
    return await deadline.run(async () => {
      if (source === "sina") {
        const url = new URL(sinaEndpoint);
        url.search = new URLSearchParams({ symbol: code, type: "1", ___qn: "3" }).toString();
        return parseSinaUSMinutes(await readProvider(url, deadline.signal));
      }
      const id = await eastmoneyId(code, deadline.signal);
      const url = new URL("https://push2his.eastmoney.com/api/qt/stock/kline/get");
      url.search = new URLSearchParams({ secid: id, klt: "1", fqt: "0", lmt: "390", end: "20500101",
        fields1: "f1,f2,f3,f4,f5,f6", fields2: "f51,f52,f53,f54,f55,f56,f57" }).toString();
      return parseEastmoneyUSMinutes(JSON.parse(await readProvider(url, deadline.signal)), id);
    });
  } finally {
    deadline.dispose();
  }
}

export async function loadUSMinutes(code: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const prior = completed.get(code);
  if (prior && Date.now() - Date.parse(prior.fetchedAt) < 10_000) return prior;
  let last: USMinuteResult | undefined;
  for (const source of ["sina", "eastmoney"] as const) {
    const result = await fetchUSMinutes(code, source, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (!result || (last?.date && result.date < last.date)) continue;
    // Preserve the primary series for display if neither provider can
    // supply a continuous session. Never fill individual bars across feeds.
    const gap = hasMinuteGap(result.candles, "US");
    if (!last || result.date > last.date || !gap) last = result;
    if (result.candles.length && !gap) break;
  }
  if (last?.candles.length) {
    if (completed.size >= 128) completed.delete(completed.keys().next().value!);
    completed.set(code, last);
  }
  return last;
}

export function combineUSMinutes(quote: RealtimeSnapshot, minutes?: USMinuteResult): RealtimeSnapshot {
  // Do not join the opening minutes of a new day to the previous regular close.
  const ready = minutes && minutes.date === quote.date && minutes.candles.length > 0;
  return { ...quote, minuteSource: minutes?.source ?? usMinuteSources.unavailable,
    minuteStatus: ready ? "ready" : minutes ? "empty" : "error",
    minuteFetchedAt: minutes?.fetchedAt,
    minuteCandles: ready ? minutes.candles : [] };
}
