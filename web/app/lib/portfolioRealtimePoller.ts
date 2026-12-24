import type { PortfolioRealtimeSnapshot } from "./realtimeMarket.ts";
import { createRealtimeFeed, realtimeFeed } from "./realtimeFeed.ts";
import { stockStorageKey } from "./security.ts";
import type { WatchlistStock } from "./watchlist.ts";

type QuoteHandlers = {
  onQuote: (stock: WatchlistStock, snapshot: PortfolioRealtimeSnapshot) => void;
  onError: (stock: WatchlistStock) => void;
};

export function createPortfolioRealtimePoller({
  fetchImpl,
  timeoutMs,
}: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
  const feed = fetchImpl || timeoutMs != null ? createRealtimeFeed(fetchImpl, timeoutMs) : realtimeFeed;
  const active = new Map<string, AbortController>();
  const started = new Map<string, number>();

  return {
    async refresh(stocks: WatchlistStock[], handlers: QuoteHandlers): Promise<void> {
      const now = Date.now();
      // While a slow symbol is outstanding, other symbols can start their next
      // tick. Collapse immediate duplicate ticks without sharing controllers.
      const overlapping = active.size > 0;
      await Promise.allSettled(stocks.map(async stock => {
        const key = stockStorageKey(stock);
        if (active.has(key) || (overlapping && now - (started.get(key) ?? -Infinity) < 4000)) return;
        const controller = new AbortController();
        active.set(key, controller);
        started.set(key, now);
        try {
          const snapshot = await feed.request(stock, controller.signal);
          if (!controller.signal.aborted) handlers.onQuote(stock, snapshot);
        } catch {
          if (!controller.signal.aborted) handlers.onError(stock);
        } finally {
          if (active.get(key) === controller) active.delete(key);
          if (!active.size) started.clear();
        }
      }));
    },
    abort() {
      for (const controller of active.values()) controller.abort();
      active.clear();
      started.clear();
    },
  };
}
