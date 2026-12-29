import type { PortfolioRealtimeSnapshot } from "./realtimeMarket.ts";
import { createRealtimeFeed, realtimeFeed } from "./realtimeFeed.ts";
import { stockStorageKey } from "./security.ts";
import type { WatchlistStock } from "./watchlist.ts";

type QuoteHandlers = {
  onQuote: (stock: WatchlistStock, snapshot: PortfolioRealtimeSnapshot) => void;
  onError: (stock: WatchlistStock) => void;
};

const maxConcurrentQuotes = 8;

export function createPortfolioRealtimePoller({
  fetchImpl,
  timeoutMs,
}: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
  const feed = fetchImpl || timeoutMs != null ? createRealtimeFeed(fetchImpl, timeoutMs) : realtimeFeed;
  const active = new Map<string, AbortController>();
  const started = new Map<string, number>();
  // CN, US and visibility-change ticks use the same FIFO. Reserve the key
  // while queued so another tick cannot fill a second queue with duplicates.
  const queued = new Map<string, { start: () => void; cancel: () => void }>();

  function drain() {
    while (active.size < maxConcurrentQuotes && queued.size) {
      const [key, job] = queued.entries().next().value!;
      queued.delete(key);
      job.start();
    }
    if (!active.size) started.clear();
  }

  async function run(key: string, stock: WatchlistStock, handlers: QuoteHandlers) {
    const controller = new AbortController();
    active.set(key, controller);
    started.set(key, Date.now());
    try {
      const snapshot = await feed.request(stock, controller.signal);
      if (!controller.signal.aborted) handlers.onQuote(stock, snapshot);
    } catch {
      if (!controller.signal.aborted) handlers.onError(stock);
    } finally {
      if (active.get(key) === controller) {
        active.delete(key);
        drain();
      }
    }
  }

  return {
    async refresh(stocks: WatchlistStock[], handlers: QuoteHandlers): Promise<void> {
      const now = Date.now();
      // While a slow symbol is outstanding, other symbols can start their next
      // tick. Collapse immediate duplicate ticks without sharing controllers.
      const overlapping = active.size > 0;
      const jobs: Promise<void>[] = [];
      for (const stock of stocks) {
        const key = stockStorageKey(stock);
        if (active.has(key) || queued.has(key) || (overlapping && now - (started.get(key) ?? -Infinity) < 4000)) continue;
        jobs.push(new Promise<void>(resolve => queued.set(key, {
          start: () => resolve(run(key, stock, handlers)), cancel: resolve,
        })));
      }
      drain();
      await Promise.allSettled(jobs);
    },
    abort() {
      for (const job of queued.values()) job.cancel();
      queued.clear();
      for (const controller of active.values()) controller.abort();
      active.clear();
      started.clear();
    },
  };
}
