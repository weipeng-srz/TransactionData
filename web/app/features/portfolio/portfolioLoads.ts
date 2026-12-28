import { createRequestDeadline } from "../../lib/requestDeadline.ts";
import type { WatchlistStock } from "../../lib/watchlist.ts";

/** Refill the next free slot instead of waiting for the slowest symbol in each group. */
export async function runPortfolioLoads(
  stocks: readonly WatchlistStock[], signal: AbortSignal, load: (stock: WatchlistStock) => Promise<void>,
) {
  let cursor = 0;
  const worker = async () => {
    while (!signal.aborted && cursor < stocks.length) {
      const stock = stocks[cursor++];
      // The stock's own request handler records its error. Continue with the next symbol.
      await load(stock).catch(() => {});
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, stocks.length) }, worker));
}

/** The deadline includes the response body and one transient retry, even if fetch ignores abort. */
export async function requestPortfolioText(
  endpoint: string, payload: object, signal: AbortSignal | undefined,
  { daily = false, timeoutMs = daily ? 25_000 : 15_000, retryDelayMs = 800, request = fetch }:
    { daily?: boolean; timeoutMs?: number; retryDelayMs?: number; request?: typeof fetch } = {},
) {
  const deadline = createRequestDeadline(signal, timeoutMs);
  try {
    return await deadline.run(async () => {
      for (let attempt = 0; ; attempt++) {
        deadline.signal.throwIfAborted();
        const retryable = daily && attempt === 0;
        try {
          const response = await request(endpoint, {
            method: "POST", headers: { "Content-Type": "application/json", ...(daily && { "X-TrendSight-Snapshot": "shared" }) }, body: JSON.stringify(payload),
            cache: "no-store", signal: deadline.signal,
          });
          if (response.ok) return await response.text();
          void response.body?.cancel().catch(() => {});
          // Respect explicit throttling, client errors and responses with a server-specified delay.
          if (!retryable || response.headers.has("Retry-After") || (response.status < 500 && response.status !== 408)) {
            throw new Error(`数据请求失败（HTTP ${response.status}）`);
          }
        } catch (error) {
          deadline.signal.throwIfAborted();
          if (!retryable || !(error instanceof TypeError)) throw error;
        }
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    });
  } finally {
    deadline.dispose();
  }
}
