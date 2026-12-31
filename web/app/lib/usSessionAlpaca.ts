import { providerOk, readProviderText } from "./boundedText.ts";
import { usStockSymbolPattern } from "./security.ts";
import { classifySession, validSessionBar } from "./usSessionClock.ts";
import type { USSessionBar } from "./usSessionTypes.ts";

type Feed = "sip" | "boats";
type Settings = { mode: "delayed" | "realtime"; key: string; secret: string };
let retryAt = 0;

// The guest endpoint must not start redistributing data merely because some
// unrelated app has credentials. Enabling a feed requires explicit opt-in.
export function alpacaSessionSettings(env: Record<string, string | undefined>): Settings | undefined {
  const mode = env.US_SESSIONS_ALPACA;
  if (mode !== "delayed" && mode !== "realtime") return;
  const key = env.APCA_API_KEY_ID?.trim(), secret = env.APCA_API_SECRET_KEY?.trim();
  if (key && secret) return { mode, key, secret };
}

export function parseAlpacaSessions(payload: unknown, code: string, feed: Feed, cutoff: Date, delayed: boolean) {
  const data = payload as Record<string, unknown> | null;
  const series = data?.bars as Record<string, unknown> | undefined;
  if (typeof code !== "string" || !usStockSymbolPattern.test(code) || !series || typeof series !== "object"
    || Array.isArray(series) || Object.keys(series).some(key => key !== code)
    || (data?.feed !== undefined && data.feed !== feed) || (data?.currency !== undefined && data.currency !== "USD")
    || (data?.timeframe !== undefined && data.timeframe !== "5Min")
    || (data?.adjustment !== undefined && data.adjustment !== "raw")) throw new Error("Alpaca 行情口径不符");
  const rows = Object.hasOwn(series, code) ? series[code] : [];
  if (!Array.isArray(rows) || rows.length > 2500) throw new Error("Alpaca 数据格式异常");
  const bars: USSessionBar[] = [];
  const source = "Alpaca " + feed.toUpperCase() + (delayed ? "（延迟 15 分钟）" : "");
  for (const row of rows) {
    if ((row?.S !== undefined && row.S !== code) || (row?.symbol !== undefined && row.symbol !== code)
      || (row?.currency !== undefined && row.currency !== "USD")) throw new Error("Alpaca 证券不符");
    if (typeof row?.t !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:[0-5][05]:00(?:\.0{1,9})?Z$/.test(row.t)
      || (row.interpolated !== undefined && row.interpolated !== false)
      || (row.n !== undefined && (!Number.isSafeInteger(row.n) || row.n <= 0))) continue;
    const start = new Date(row.t);
    const local = classifySession(start, 5, cutoff);
    if (!local || start.toISOString().slice(0, 19) !== row.t.slice(0, 19)) continue;
    if (feed === "boats" && local.session !== "overnight") continue;
    // SIP overnight and Blue Ocean are different tapes. SIP's 23/5 session
    // starts at 21:00 ET, leaving the preceding hour to ATS venues.
    if (feed === "sip" && local.session === "overnight" && (start.valueOf() < Date.parse("2026-12-07T02:00:00Z")
      || (local.time >= "20:00" && local.time < "21:00"))) continue;
    const bar = { ...local, minutes: 5, source, at: start.toISOString(), open: row.o, high: row.h,
      low: row.l, close: row.c, volume: row.v };
    if (validSessionBar(bar, cutoff, code)) {
      bars.push(Number.isFinite(row.vw) && row.vw >= bar.low && row.vw <= bar.high ? { ...bar, vwap: row.vw } : bar);
    }
  }
  return bars;
}

export async function fetchAlpacaSessions(code: string, signal: AbortSignal, now: Date, feed: Feed,
  settings: Settings, startDate: string) {
  signal.throwIfAborted();
  if (typeof code !== "string" || !usStockSymbolPattern.test(code)) throw new Error("美股代码无效");
  if (Date.now() < retryAt) throw new Error("Alpaca 暂停重试");
  const delayed = settings.mode === "delayed";
  const cutoff = new Date(Math.floor((now.valueOf() - (delayed ? 900_000 : 0)) / 300_000) * 300_000);
  const url = new URL("https://data.alpaca.markets/v2/stocks/bars");
  // Inclusive end, no ticker remapping across name changes or adjusted volume.
  url.search = new URLSearchParams({ symbols: code, feed, timeframe: "5Min", adjustment: "raw", asof: "-",
    currency: "USD", sort: "asc", limit: "2500", start: startDate, end: new Date(cutoff.valueOf() - 1).toISOString() }).toString();
  const bars: USSessionBar[] = [];
  for (let page = 0; page < 3; page++) {
    const response = await fetch(url, { cache: "no-store", redirect: "manual", signal, headers: {
      Accept: "application/json", "APCA-API-KEY-ID": settings.key, "APCA-API-SECRET-KEY": settings.secret,
    } });
    if (!providerOk(response)) {
      if (response.status === 429) {
        const retry = response.headers.get("Retry-After");
        retryAt = Date.now() + (retry && /^\d+$/.test(retry) ? Math.min(300, Math.max(1, Number(retry))) : 60) * 1000;
      }
      throw new Error("Alpaca 行情暂不可用");
    }
    const body = JSON.parse(await readProviderText(response, 512 * 1024, signal));
    bars.push(...parseAlpacaSessions(body, code, feed, cutoff, delayed));
    const token = body.next_page_token;
    if (token == null) return bars;
    if (typeof token !== "string" || !token || token.length > 2048 || token === url.searchParams.get("page_token")) break;
    url.searchParams.set("page_token", token);
  }
  throw new Error("Alpaca 分页不完整");
}
