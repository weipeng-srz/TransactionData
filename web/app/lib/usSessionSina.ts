import { providerOk, readProviderText } from "./boundedText.ts";
import { getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";
import { usStockSymbolPattern } from "./security.ts";
import { classifySession, validSessionBar } from "./usSessionClock.ts";
import type { USSessionBar } from "./usSessionTypes.ts";

let retryAt = 0;

// Bind the JSONP envelope to this request. The US feed generally omits a symbol
// on individual records. Never evaluate the callback or accept an arbitrary array.
function callback(code: string) {
  if (typeof code !== "string" || !usStockSymbolPattern.test(code)) throw new Error("美股代码无效");
  return "_ts5_" + code.replaceAll(".", "_dot_").replaceAll("-", "_dash_");
}

function decimal(value: unknown) {
  if (typeof value === "number") return value;
  return typeof value === "string" && /^\d{1,15}(?:\.\d{1,8})?$/.test(value) ? Number(value) : NaN;
}

export function parseSinaSessions(text: string, code: string, now: Date): USSessionBar[] {
  const prefix = "var " + callback(code) + "=(";
  const body = text.trim().replace(/^\/\*[^]*?\*\/\s*/, "");
  if (!body.startsWith(prefix) || !body.endsWith(");")) throw new Error("新浪五分钟响应不匹配");
  const rows = JSON.parse(body.slice(prefix.length, -2));
  if (!Array.isArray(rows) || rows.length > 1500) throw new Error("新浪五分钟格式异常");
  const day = getHoldingDailySession("US", now);
  if (!day) return [];
  const date = day.localDate === day.date && day.localTime < "09:30:00"
    ? previousEquitySessions("US", day.date, 1)[0] : day.date;
  const result: USSessionBar[] = [];
  for (const row of rows) {
    if ([row?.code, row?.symbol].some(value => value !== undefined && value !== code)
      || (row?.currency !== undefined && row.currency !== "USD")) throw new Error("新浪五分钟证券或币种不符");
    if (typeof row?.d !== "string" || row.d.slice(0, 10) !== date || !/^\d{4}-\d\d-\d\d \d\d:[0-5][05]:00$/.test(row.d)
      || (row.interpolated !== undefined && row.interpolated !== false)) continue;
    // End-labelled ET (09:35 … 16:00). Round-trip both offsets through the
    // exchange clock so half days, EDT and EST all use the same calendar.
    const end = Date.parse(row.d.replace(" ", "T") + "Z");
    for (const hours of [4, 5]) {
      const start = new Date(end + hours * 3_600_000 - 300_000);
      const local = classifySession(start, 5, now);
      if (local?.session !== "regular" || local.date !== date
        || local.time !== new Date(end - 300_000).toISOString().slice(11, 16)) continue;
      const bar = { ...local, at: start.toISOString(), minutes: 5, source: "新浪美股",
        open: decimal(row.o), high: decimal(row.h), low: decimal(row.l), close: decimal(row.c), volume: decimal(row.v) };
      if (validSessionBar(bar, now, code)) result.push(bar);
      break;
    }
  }
  return result;
}

export async function fetchSinaSessions(code: string, signal: AbortSignal, now: Date) {
  signal.throwIfAborted();
  const tag = callback(code);
  if (Date.now() < retryAt) throw new Error("新浪五分钟暂停重试");
  const url = new URL("https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20" + tag + "=/US_MinKService.getMinK");
  url.search = new URLSearchParams({ symbol: code, type: "5", ___qn: "3" }).toString();
  const response = await fetch(url, { redirect: "manual", cache: "no-store", signal,
    headers: { Accept: "*/*", Referer: "https://finance.sina.com.cn/stock/usstock/" } });
  if (!providerOk(response)) {
    if (response.status === 429 || response.status === 403) retryAt = Date.now() + 60_000;
    throw new Error("新浪五分钟暂不可用");
  }
  return parseSinaSessions(await readProviderText(response, 256 * 1024, signal), code, now);
}
