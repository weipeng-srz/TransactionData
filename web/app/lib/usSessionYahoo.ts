import { providerOk, readProviderText } from "./boundedText.ts";
import { getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { usStockSymbolPattern } from "./security.ts";
import { classifySession, validSessionBar } from "./usSessionClock.ts";
import type { USSessionBar } from "./usSessionTypes.ts";

const minutes = 5;
let retryAt = 0;
const fields = ["open", "high", "low", "close", "volume"] as const;
type YahooChart = {
  chart?: {
    error?: unknown;
    result?: {
      meta?: Record<string, unknown>;
      timestamp?: number[];
      indicators?: { quote?: Partial<Record<typeof fields[number], number[]>>[] };
    }[];
  };
};

function yahooSymbol(code: string) {
  if (typeof code !== "string" || !usStockSymbolPattern.test(code)) throw new Error("美股证券代码无效");
  return code.replaceAll(".", "-");
}

// Yahoo's chart timestamps are interval starts. Its live quote can also be
// appended with a non-grid timestamp. Neither that print nor zero-volume
// extended rows provide a complete candle, even when OHLC is populated.
export function parseYahooSessions(data: YahooChart, code: string, now: Date): USSessionBar[] {
  const symbol = yahooSymbol(code);
  const chart = data?.chart;
  if (chart?.error || !Array.isArray(chart?.result) || chart.result.length !== 1) {
    throw new Error("Yahoo Finance 未返回唯一行情");
  }
  const { meta, timestamp, indicators } = chart.result[0] ?? {};
  if (meta?.symbol !== symbol || meta.currency !== "USD" || meta.exchangeTimezoneName !== "America/New_York"
    || meta.dataGranularity !== "5m" || (meta.instrumentType !== "EQUITY" && meta.instrumentType !== "ETF")) {
    throw new Error("Yahoo Finance 证券、币种或时间口径不符");
  }
  const quotes = indicators?.quote;
  if (!Array.isArray(timestamp) || timestamp.length > 1500 || !Array.isArray(quotes) || quotes.length !== 1
    || fields.some(field => !Array.isArray(quotes[0]?.[field]) || quotes[0][field]?.length !== timestamp.length)) {
    throw new Error("Yahoo Finance 分钟数据列不完整");
  }
  const session = getHoldingDailySession("US", now);
  if (!session) return [];
  const prior = previousEquitySessions("US", session.date, 1)[0];
  const values = quotes[0];
  const bars: USSessionBar[] = [];
  for (let i = 0; i < timestamp.length; i++) {
    const stamp = timestamp[i];
    if (!Number.isSafeInteger(stamp) || stamp <= 0 || (i > 0 && stamp <= timestamp[i - 1])) {
      throw new Error("Yahoo Finance 分钟时间戳重复或异常");
    }
    if (stamp % (60 * minutes)) continue;
    const start = new Date(stamp * 1000);
    const period = classifySession(start, minutes, now);
    if (!period || period.session === "overnight" || (period.date !== session.date && period.date !== prior)
      || (period.session !== "regular" && meta.hasPrePostMarketData !== true)) continue;
    const bar = { ...period, at: start.toISOString(), minutes, source: "Yahoo Finance",
      open: values.open![i], high: values.high![i], low: values.low![i], close: values.close![i], volume: values.volume![i] };
    if (validSessionBar(bar, now, code)) bars.push(bar);
  }
  return bars;
}

export async function fetchYahooSessions(code: string, signal: AbortSignal, now: Date): Promise<USSessionBar[]> {
  signal.throwIfAborted();
  const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(yahooSymbol(code))
    + "?range=5d&interval=5m&includePrePost=true";
  if (Date.now() < retryAt) throw new Error("Yahoo Finance 暂停重试");
  const guard = createRequestDeadline(signal, 1900);
  try {
    return await guard.run(async () => {
      const response = await fetch(url, { cache: "no-store", redirect: "manual", signal: guard.signal,
        headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" } });
      if (!providerOk(response)) {
        // Regional denials and rate limits are shared across tickers. Never
        // cache quote data or request handles while waiting for recovery.
        if (response.status === 403 || response.status === 429) {
          const delay = response.headers.get("Retry-After");
          const seconds = delay && /^\d+$/.test(delay) ? Math.max(1, Math.min(300, Number(delay))) : 60;
          retryAt = Math.max(retryAt, Date.now() + seconds * 1000);
        }
        throw new Error("Yahoo Finance 分钟行情暂不可用");
      }
      const raw = await readProviderText(response, 128 * 1024, guard.signal);
      return parseYahooSessions(JSON.parse(raw), code, now);
    });
  } finally { guard.dispose(); }
}
