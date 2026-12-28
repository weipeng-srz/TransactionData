import { providerOk, readProviderText } from "./boundedText.ts";
import type { StockIdentity } from "./security.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

// The directory is public and independent of individual searches. A missing listing never blocks lookup.
let cache: { until: number; exchanges: Map<string, string> } | undefined;

async function loadExchanges(signal: AbortSignal) {
  const response = await fetch("https://www.sec.gov/files/company_tickers_exchange.json", {
    headers: { "User-Agent": typeof process !== "undefined" && process.env?.SEC_USER_AGENT || "TrendSight contact@trendsight.dev" },
    signal,
  });
  if (!providerOk(response)) throw new Error("交易所目录暂不可用");
  const body = JSON.parse(await readProviderText(response, 4 * 1024 * 1024, signal)) as { fields: string[]; data: string[][] };
  if (!Array.isArray(body?.fields)) throw new Error("交易所目录格式异常");
  const symbol = body.fields.indexOf("ticker");
  const venue = body.fields.indexOf("exchange");
  if (symbol < 0 || venue < 0 || !Array.isArray(body.data)) throw new Error("交易所目录字段缺失");
  const exchanges = new Map<string, string>();
  for (const row of body.data) {
    if (Array.isArray(row) && typeof row[symbol] === "string" && typeof row[venue] === "string" && row[symbol] && row[venue]) {
      exchanges.set(row[symbol].toUpperCase(), row[venue]);
    }
  }
  if (!exchanges.size) throw new Error("交易所目录为空");
  return exchanges;
}

export async function withUSExchange(matches: StockIdentity[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!matches.length) return [];
  // Worker requests cannot share in-flight I/O. Only publish completed reads,
  // and never let a late timeout discard another request's healthy directory.
  if (!cache || cache.until <= Date.now()) {
    const deadline = createRequestDeadline(signal, 1800);
    try {
      const exchanges = await deadline.run(() => loadExchanges(deadline.signal));
      cache = { until: Date.now() + 21_600_000, exchanges };
    } catch {
      signal?.throwIfAborted();
      if (!cache || cache.until <= Date.now()) cache = { until: Date.now() + 60_000, exchanges: new Map() };
    } finally {
      deadline.dispose();
    }
  }
  return matches.map((item) => ({ ...item, exchange: cache?.exchanges.get(item.code.replace(".", "-")) }));
}
