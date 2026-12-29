import { validMarketDay } from "./cnMarketValidation.ts";
import { cnMinuteBarWindow } from "./cnTradingSession.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { exchangeClock, preferIncomingQuote, unresolvedQuoteConflict } from "./quoteEvidence.ts";
import { minuteRefreshIssue, type MinuteIssue } from "./minuteQuality.ts";
import type { PortfolioRealtimeSnapshot, RealtimeSnapshot } from "./realtimeMarket.ts";
import { marketOf, stockStorageKey, type StockMarket } from "./security.ts";
import { visibleCnMinute } from "./signalEvidence.ts";
import { usableUSMinute, usMinuteOffset, usMinuteSources } from "./usMinuteSession.ts";

type Security = { code: string; market?: StockMarket };
// One complete round of 200 holdings and 50 watchlist entries plus open charts.
const maxSharedSnapshots = 256;
export type RealtimeView = {
  quote: RealtimeSnapshot | null;
  minutes: PortfolioRealtimeSnapshot | null;
  quoteStale: boolean;
  minutesStale: boolean;
  minuteIssue?: MinuteIssue;
  partialMinutes?: boolean;
  issue: string;
};
// A new consumer may have no prior series against which to detect a truncated response.
export type SharedRealtimeSnapshot = PortfolioRealtimeSnapshot & { sharedMinuteIssue?: "gap" | "regressed" };
type Listener = (view: RealtimeView, incoming: SharedRealtimeSnapshot | null, startedAt: number) => void;
type Pending = {
  promise: Promise<SharedRealtimeSnapshot>;
  controller: AbortController;
  readers: number;
};

async function fetchSnapshot(stock: Security, signal: AbortSignal, fetchImpl: typeof fetch) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await fetchOnce(stock, signal, fetchImpl);
    } catch (error) {
      if (attempt >= 2 || signal.aborted || !(error instanceof TransientQuoteError || error instanceof TypeError)) throw error;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 250 * 2 ** attempt);
        function abort() { clearTimeout(timer); reject(signal.reason); }
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }
}

class TransientQuoteError extends Error {}

class QuoteBackoff extends Error {
  readonly until: number;
  constructor(status: number, header: string | null) {
    super("行情暂不可用 HTTP " + status);
    const now = Date.now();
    const delay = header && /^\d+$/.test(header) ? Number(header) * 1000
      : header && header.endsWith("GMT") ? Date.parse(header) - now : NaN;
    this.until = now + (Number.isSafeInteger(delay) ? Math.max(0, delay) : 15_000);
  }
}

// Date.parse alone coerces arrays and accepts local dates without a time zone.
function validCapture(stamp: unknown): stamp is string {
  return typeof stamp === "string" && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(stamp)
    && validMarketDay(stamp.slice(0, 10)) && Number.isFinite(Date.parse(stamp));
}

async function fetchOnce(stock: Security, signal: AbortSignal, fetchImpl: typeof fetch) {
  const market = marketOf(stock);
  const cn = market === "CN";
  const response = await fetchImpl(cn ? "/api/realtime-market" : "/api/us-stock-realtime", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TrendSight-Snapshot": "shared" },
    body: JSON.stringify({ code: stock.code, ...(cn ? { includeMinuteFallback: true } : {}) }),
    cache: "no-store",
    signal,
  });
  if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
    void response.body?.cancel().catch(() => {});
    const retryAfter = response.headers?.get?.("Retry-After") ?? null;
    if (response.status === 429 || retryAfter != null) throw new QuoteBackoff(response.status, retryAfter);
    throw new TransientQuoteError("行情暂不可用 HTTP " + response.status);
  }
  const body = await response.json() as PortfolioRealtimeSnapshot | { error?: string };
  if (!body || typeof body !== "object") throw new Error("行情响应无效");
  if (!response.ok || !("code" in body)) throw new Error(("error" in body && body.error) || "实时行情获取失败");
  if (body.code !== stock.code) throw new Error("实时行情股票代码不匹配");
  const responseMarket = response.headers?.get?.("X-TrendSight-Market");
  if ((responseMarket && responseMarket !== market) || ("market" in body && body.market !== market)) {
    throw new Error("实时行情市场不匹配");
  }
  if (typeof body.date !== "string" || !validCapture(body.fetchedAt)
    || ("quoteUnavailable" in body ? !cn || body.quoteUnavailable !== true || body.minuteStatus !== "ready"
      || !Array.isArray(body.minuteCandles) || !body.minuteCandles.length
      : !Array.isArray(body.bids) || !Array.isArray(body.asks) || typeof body.time !== "string"
        || ![body.price, body.open, body.high, body.low, body.volume, body.amount, body.change, body.changePct, body.previousClose].every(Number.isFinite)
        || body.price <= 0 || body.previousClose <= 0 || !Number.isSafeInteger(body.volume)
        || body.volume < 0 || body.amount < 0 || (!body.volume && body.amount > 0))) {
    throw new Error("行情快照字段缺失");
  }
  // Invalid dates would become the shared watermark and reject later good quotes as regressions.
  // Untimed US quotes and daily fallback prices deliberately have no intraday clock.
  const captured = exchangeClock(market, new Date(body.fetchedAt));
  if ((cn || body.date) && (!validMarketDay(body.date)
    || body.date > captured.date || equitySessionClose(market, body.date) === null)) throw new Error("实时行情日期无法核验");
  if ("time" in body && (cn || body.time) && (!body.date || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(body.time)
    || (body.date === captured.date && body.time > captured.time))) {
    throw new Error("实时报价时间无法核验");
  }
  return validateMinutes(body, market);
}

function invalidMinutes(body: PortfolioRealtimeSnapshot): RealtimeSnapshot {
  if ("quoteUnavailable" in body) throw new Error("分钟数据时点或数值无法核验");
  // Do not pass corrupt metadata to portfolio coverage or advance its clock.
  return {
    ...body, minuteCandles: [], minuteStatus: "error",
    minuteFetchedAt: undefined,
    minuteSource: typeof body.minuteSource === "string" ? body.minuteSource : undefined,
    noTradeMinutes: undefined, minuteSupplement: undefined, minuteBackupNote: undefined,
  };
}

function validateMinutes(body: PortfolioRealtimeSnapshot, market: StockMarket): PortfolioRealtimeSnapshot {
  const stamp = "minuteFetchedAt" in body && body.minuteFetchedAt !== undefined ? body.minuteFetchedAt : body.fetchedAt;
  if (!Array.isArray(body.minuteCandles) || !validCapture(stamp)
    || (body.minuteStatus !== undefined && !["ready", "empty", "error"].includes(body.minuteStatus))
    || (body.minuteSource !== undefined && typeof body.minuteSource !== "string")
    || ("minuteBackupNote" in body && body.minuteBackupNote !== undefined && typeof body.minuteBackupNote !== "string")) {
    return invalidMinutes(body);
  }
  const clock = exchangeClock(market, new Date(stamp));
  // Zero-volume evidence refers to completed intervals, including CN gaps
  // verified by Tencent. It never supplies the missing signal candle.
  const validSlots = (slots: unknown): slots is string[] => Array.isArray(slots)
    && new Set(slots).size === slots.length && slots.every(time =>
      typeof time === "string" && /^\d{2}:\d{2}$/.test(time)
      && (market === "CN" ? cnMinuteBarWindow(time) != null : usMinuteOffset(body.date, time) != null)
      && body.date + " " + time + ":00" <= clock.date + " " + clock.time);
  if ("noTradeMinutes" in body && body.noTradeMinutes !== undefined) {
    if (!validSlots(body.noTradeMinutes)) return invalidMinutes(body);
    const noTrade = new Set(body.noTradeMinutes);
    if (body.minuteCandles.some(bar => bar?.volume > 0 && typeof bar.time === "string"
      && noTrade.has(bar.time.slice(0, 5)))) return invalidMinutes(body);
  }
  if ("minuteSupplement" in body && body.minuteSupplement !== undefined) {
    const extra = body.minuteSupplement;
    if (!extra || market !== "US" || body.minuteSource !== usMinuteSources.supplemented
      || !validSlots(extra.traded) || !validSlots(extra.noTrade)
      || !validCapture(extra.primaryFetchedAt) || !validCapture(extra.fetchedAt)
      || Date.parse(extra.primaryFetchedAt) > Date.parse(extra.fetchedAt)
      || Date.parse(extra.fetchedAt) !== Date.parse(stamp)) return invalidMinutes(body);
    const traded = new Set(body.minuteCandles.filter(bar => bar?.volume > 0).map(bar => bar.time));
    const zero = new Set(body.noTradeMinutes);
    if (extra.traded.some(time => !traded.has(time)) || extra.noTrade.some(time => !zero.has(time))) {
      return invalidMinutes(body);
    }
  }
  if (!body.minuteCandles.length) return body;
  const malformed = body.minuteCandles.some(bar => !bar || typeof bar.time !== "string"
    || ![bar.open, bar.high, bar.low, bar.close, bar.volume, bar.amount].every(Number.isFinite)
    || bar.low <= 0 || bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close)
    || bar.volume < 0 || bar.amount < 0);
  // Future rows must not set the watermark ahead of the next legitimate bar.
  const bars = malformed ? [] : body.minuteCandles.filter(bar => market === "CN"
    ? visibleCnMinute(body.date, bar.time, clock, true)
    : usableUSMinute(body.date, bar, clock));
  // A chart can sort and deduplicate rows for display. The portfolio must not
  // turn those same ambiguous observations into confirmed B/S signals.
  if (!bars.length || bars.some((bar, i) => i > 0 && bars[i - 1].time.slice(0, 5) >= bar.time.slice(0, 5))) {
    return invalidMinutes(body);
  }
  return bars.length === body.minuteCandles.length ? body : { ...body, minuteCandles: bars };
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
  const conflict = quote?.crossCheck?.status === "conflict";
  return {
    quote, minutes, quoteStale: quoteStale || conflict, minutesStale, minuteIssue: minutesStale ? minuteIssue : undefined,
    partialMinutes: Boolean(minuteIssue && minutes && !good),
    issue: conflict ? quote.crossCheck?.detail || "多源报价冲突" : issue || (quoteStale ? "报价未取得" : ""),
  };
}

// Browser memory only. Nothing here includes a position, account, signal history or user preference.
export function createRealtimeFeed(fetchImpl: typeof fetch = fetch, timeoutMs = 25_000) {
  const cache = new Map<string, RealtimeView>();
  const listeners = new Map<string, Set<Listener>>();
  const pending = new Map<string, Pending>();
  const backoffs = new Map<string, QuoteBackoff>();

  function start(stock: Security, key: string): Pending {
    const controller = new AbortController();
    const startedAt = Date.now();
    const publish = (incoming: PortfolioRealtimeSnapshot | null, issue = "") => {
      const view = updateView(cache.get(key), incoming, issue, marketOf(stock));
      cache.delete(key);
      cache.set(key, view);
      // Keep the timestamp and same-day chart of an actively viewed stock.
      if (cache.size > maxSharedSnapshots) {
        let oldest = cache.keys().next().value!;
        for (const candidate of cache.keys()) {
          if (!listeners.has(candidate)) { oldest = candidate; break; }
        }
        cache.delete(oldest);
      }
      const shared: SharedRealtimeSnapshot | null = incoming && (view.minuteIssue === "gap" || view.minuteIssue === "regressed")
        ? { ...incoming, sharedMinuteIssue: view.minuteIssue } : incoming;
      listeners.get(key)?.forEach((listener) => listener(view, shared, startedAt));
      return shared;
    };
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    const timeout = setTimeout(() => controller.abort(new DOMException("报价超时", "TimeoutError")), timeoutMs);
    const paused = backoffs.get(key);
    // Leaving a screen can cancel the reader before catch() runs. Keep an
    // active pause in place even if every reader leaves in this tick.
    if (paused && paused.until <= startedAt) backoffs.delete(key);
    const load = paused && paused.until > startedAt ? Promise.reject<PortfolioRealtimeSnapshot>(paused)
      : fetchSnapshot(stock, controller.signal, fetchImpl);
    const promise = Promise.race([load, aborted]).then((snapshot) => {
      controller.signal.throwIfAborted();
      const previous = cache.get(key);
      if (!("quoteUnavailable" in snapshot) && unresolvedQuoteConflict(previous?.quote ?? undefined, snapshot)) {
        throw new Error("多源报价冲突尚待核验");
      }
      if (snapshot.date < (previous?.minutes?.date ?? previous?.quote?.date ?? "")
        || (!("quoteUnavailable" in snapshot) && !preferIncomingQuote(previous?.quote ?? undefined, snapshot))) {
        throw new Error("报价时点倒退");
      }
      return publish(snapshot)!;
    }).catch((error) => {
      if (!controller.signal.aborted || controller.signal.reason?.name === "TimeoutError") {
        if (error instanceof QuoteBackoff && error !== paused && error.until > Date.now()) {
          if (backoffs.size >= maxSharedSnapshots) backoffs.delete(backoffs.keys().next().value!);
          backoffs.set(key, error);
        }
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
    async request(stock: Security, signal: AbortSignal): Promise<SharedRealtimeSnapshot> {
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
