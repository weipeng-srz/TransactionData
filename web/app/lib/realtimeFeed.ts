import { exchangeClock, preferIncomingQuote } from "./quoteEvidence.ts";
import { minuteRefreshIssue, type MinuteIssue } from "./minuteQuality.ts";
import type { PortfolioRealtimeSnapshot, RealtimeSnapshot } from "./realtimeMarket.ts";
import { marketOf, stockStorageKey, type StockMarket } from "./security.ts";
import { visibleCnMinute } from "./signalEvidence.ts";

type Security = { code: string; market?: StockMarket };
export type RealtimeView = {
  quote: RealtimeSnapshot | null;
  minutes: PortfolioRealtimeSnapshot | null;
  quoteStale: boolean;
  minutesStale: boolean;
  minuteIssue?: MinuteIssue;
  partialMinutes?: boolean;
  issue: string;
};
type Listener = (view: RealtimeView, incoming: PortfolioRealtimeSnapshot | null, startedAt: number) => void;
type Pending = {
  promise: Promise<PortfolioRealtimeSnapshot>;
  controller: AbortController;
  readers: number;
};

async function fetchSnapshot(stock: Security, signal: AbortSignal, fetchImpl: typeof fetch) {
  const cn = marketOf(stock) === "CN";
  const response = await fetchImpl(cn ? "/api/realtime-market" : "/api/us-stock-realtime", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: stock.code, ...(cn ? { includeMinuteFallback: true } : {}) }),
    cache: "no-store",
    signal,
  });
  const body = await response.json() as PortfolioRealtimeSnapshot | { error?: string };
  if (!body || typeof body !== "object") throw new Error("行情响应无效");
  if (!response.ok || !("code" in body)) throw new Error(("error" in body && body.error) || "实时行情获取失败");
  if (body.code !== stock.code) throw new Error("实时行情股票代码不匹配");
  if (!Array.isArray(body.minuteCandles) || typeof body.date !== "string" || !Number.isFinite(Date.parse(body.fetchedAt))
    || ("quoteUnavailable" in body ? !cn || !body.minuteCandles.length
      : !Array.isArray(body.bids) || !Array.isArray(body.asks) || typeof body.time !== "string"
        || ![body.price, body.open, body.high, body.low, body.volume, body.amount, body.change, body.changePct, body.previousClose].every(Number.isFinite)
        || body.price <= 0 || body.previousClose <= 0)) {
    throw new Error("行情快照字段缺失");
  }
  if (cn && body.minuteCandles.length) {
    // A future provider row cannot become the cache watermark and block the next legitimate bar.
    const stamp = "minuteFetchedAt" in body && body.minuteFetchedAt || body.fetchedAt;
    const clock = Number.isFinite(Date.parse(stamp)) ? exchangeClock("CN", new Date(stamp)) : null;
    const bars = body.minuteCandles.filter((bar) => clock && typeof bar?.time === "string"
      && visibleCnMinute(body.date, bar.time, clock, true) && Number.isFinite(bar.close) && bar.close > 0);
    if (bars.length !== body.minuteCandles.length) {
      if (bars.length) return { ...body, minuteCandles: bars };
      if ("quoteUnavailable" in body) throw new Error("分钟数据时点无法核验");
      return { ...body, minuteCandles: [], minuteStatus: "error" as const };
    }
  }
  return body;
}

// Keep the two original observations separate. A quote must never re-date old minute bars or confirm their close.
function updateView(previous: RealtimeView | undefined, incoming: PortfolioRealtimeSnapshot | null, issue: string, market: StockMarket): RealtimeView {
  const quoteStale = !incoming || "quoteUnavailable" in incoming;
  const lastQuote = previous?.quote ?? null;
  const changedDay = incoming && lastQuote && incoming.date !== lastQuote.date;
  const quote = !quoteStale ? incoming : changedDay ? null : lastQuote;
  const retained = previous?.minutes;
  const day = quote?.date || incoming?.date || retained?.date;
  const sameDay = retained?.date === day ? retained ?? null : null;
  const good = previous?.partialMinutes ? null : sameDay;
  const minuteIssue = incoming ? minuteRefreshIssue(incoming, market, good ? {
    date: good.date, firstTime: good.minuteCandles[0].time, lastTime: good.minuteCandles.at(-1)!.time,
    minuteFetchedAt: "minuteFetchedAt" in good && good.minuteFetchedAt || good.fetchedAt,
  } : undefined) : "error";
  // A first response with gaps is display-only. Its end time must not block
  // a subsequent complete series that ends a little earlier.
  const partial = minuteIssue === "gap" || minuteIssue === "delayed" || minuteIssue === "no-trade" || minuteIssue === "supplemented" ? incoming : null;
  const minutes = minuteIssue ? good ?? partial ?? sameDay : incoming;
  const minutesStale = Boolean(minuteIssue && (minutes || !incoming || incoming.minuteStatus));
  return {
    quote, minutes, quoteStale, minutesStale, minuteIssue: minutesStale ? minuteIssue : undefined,
    partialMinutes: Boolean(minuteIssue && minutes && !good),
    issue: issue || (quoteStale ? "报价未取得" : ""),
  };
}

// Browser memory only. Nothing here includes a position, account, signal history or user preference.
export function createRealtimeFeed(fetchImpl: typeof fetch = fetch, timeoutMs = 25_000) {
  const cache = new Map<string, RealtimeView>();
  const listeners = new Map<string, Set<Listener>>();
  const pending = new Map<string, Pending>();

  function start(stock: Security, key: string): Pending {
    const controller = new AbortController();
    const startedAt = Date.now();
    const publish = (incoming: PortfolioRealtimeSnapshot | null, issue = "") => {
      const view = updateView(cache.get(key), incoming, issue, marketOf(stock));
      cache.delete(key);
      cache.set(key, view);
      if (cache.size > 128) cache.delete(cache.keys().next().value!);
      listeners.get(key)?.forEach((listener) => listener(view, incoming, startedAt));
    };
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    const timeout = setTimeout(() => controller.abort(new DOMException("报价超时", "TimeoutError")), timeoutMs);
    const promise = Promise.race([fetchSnapshot(stock, controller.signal, fetchImpl), aborted]).then((snapshot) => {
      controller.signal.throwIfAborted();
      const previous = cache.get(key);
      if (snapshot.date < (previous?.minutes?.date ?? previous?.quote?.date ?? "")
        || (!("quoteUnavailable" in snapshot) && !preferIncomingQuote(previous?.quote ?? undefined, snapshot))) {
        throw new Error("报价时点倒退");
      }
      publish(snapshot);
      return snapshot;
    }).catch((error) => {
      if (!controller.signal.aborted || controller.signal.reason?.name === "TimeoutError") {
        publish(null, error instanceof Error ? error.message : "行情刷新失败");
      }
      throw error;
    }).finally(() => {
      clearTimeout(timeout);
      if (pending.get(key)?.controller === controller) pending.delete(key);
    });
    const request = { promise, controller, readers: 0 };
    pending.set(key, request);
    return request;
  }

  return {
    read(stock: Security): RealtimeView | undefined {
      const cached = cache.get(stockStorageKey(stock));
      if (!cached) return;
      // Even a recent cache hit is display-only until the next successful observation.
      return { ...cached, quoteStale: true, minutesStale: true, issue: cached.issue || "正在核验上次快照" };
    },
    subscribe(stock: Security, listener: Listener) {
      const key = stockStorageKey(stock);
      const subscribers = listeners.get(key) ?? new Set<Listener>();
      subscribers.add(listener);
      listeners.set(key, subscribers);
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) listeners.delete(key);
      };
    },
    async request(stock: Security, signal: AbortSignal): Promise<PortfolioRealtimeSnapshot> {
      signal.throwIfAborted();
      const key = stockStorageKey(stock);
      const request = pending.get(key) ?? start(stock, key);
      request.readers++;
      // Leaving one screen must not cancel the other screen's in-flight request.
      return new Promise((resolve, reject) => {
        const leave = () => {
          if (--request.readers === 0) {
            if (pending.get(key) === request) pending.delete(key);
            request.controller.abort();
          }
          reject(signal.reason);
        };
        signal.addEventListener("abort", leave, { once: true });
        request.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
      });
    },
  };
}

export const realtimeFeed = createRealtimeFeed();
