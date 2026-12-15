import type { StockIdentity } from "./security.ts";

// The directory is public and independent of individual searches. A missing listing never blocks lookup.
let cache: { until: number; exchanges: Map<string, string> } | undefined;
let loading: Promise<Map<string, string>> | undefined;

async function loadExchanges() {
  const response = await fetch("https://www.sec.gov/files/company_tickers_exchange.json", {
    headers: { "User-Agent": typeof process !== "undefined" && process.env?.SEC_USER_AGENT || "TrendSight contact@trendsight.dev" },
    signal: AbortSignal.timeout(1800),
  });
  if (!response.ok) throw new Error("交易所目录暂不可用");
  const body = await response.json() as { fields: string[]; data: string[][] };
  const symbol = body.fields.indexOf("ticker");
  const venue = body.fields.indexOf("exchange");
  const exchanges = new Map<string, string>();
  for (const row of body.data) if (row[symbol] && row[venue]) exchanges.set(row[symbol], row[venue]);
  cache = { until: Date.now() + 21600000, exchanges };
  return exchanges;
}

export async function withUSExchange(matches: StockIdentity[]) {
  if (!matches.length) return [];
  if (!cache || cache.until < Date.now()) {
    loading ??= loadExchanges().catch(() => {
      cache = { until: Date.now() + 60000, exchanges: new Map() };
      return cache.exchanges;
    }).finally(() => { loading = undefined; });
    await loading;
  }
  return matches.map((item) => ({ ...item, exchange: cache?.exchanges.get(item.code.replace(".", "-")) }));
}
