import type { PortfolioRealtimeSnapshot } from "./realtimeMarket.ts";
import { createRealtimeFeed, realtimeFeed } from "./realtimeFeed.ts";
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
  let activeController: AbortController | null = null;

  return {
    async refresh(stocks: WatchlistStock[], handlers: QuoteHandlers): Promise<void> {
      // A slow quote must survive the next polling tick; each quote can settle independently.
      if (activeController || stocks.length === 0) return;
      const controller = new AbortController();
      activeController = controller;
      try {
        await Promise.allSettled(stocks.map(async (stock) => {
          try {
            const snapshot = await feed.request(stock, controller.signal);
            if (!controller.signal.aborted) handlers.onQuote(stock, snapshot);
          } catch {
            if (!controller.signal.aborted) handlers.onError(stock);
          }
        }));
      } finally {
        if (activeController === controller) activeController = null;
      }
    },
    abort() {
      const controller = activeController;
      activeController = null;
      controller?.abort();
    },
  };
}
