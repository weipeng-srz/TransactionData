import { cnTradingMinutePhase, clockMinuteOfDay } from "./cnTradingSession.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { currencyOf, marketOf, stockStorageKey, type StockMarket } from "./security.ts";
import { attributeDay, dayTradeContribution } from "./holdingTrades.ts";
export { attributeDay };
import type { StockHoldings } from "./holdings.ts";
import type { QuoteCrossCheck } from "./quoteCrossCheck.ts";

export type ProfitEvidence = {
  profitPending?: string;
  dailyFetch?: string;
  dailyHistoryRetained?: boolean;
  quoteKind?: "delayed" | "daily-close" | "daily-bar";
};

export type QuoteEvidence = ProfitEvidence & {
  code?: string;
  crossCheck?: QuoteCrossCheck;
  minuteSource?: string;
  minuteCandles?: readonly { time: string; close: number; volume: number }[];
  minuteStatus?: "ready" | "empty" | "error";
  minuteFetchedAt?: string;
  priceReview?: import("./corporateActions.ts").PriceReview;
  date: string;
  time: string;
  price: number | null;
  previousClose: number | null;
  source: string;
  quoteRefreshFailed?: boolean;
  fetchedAt?: string;
  status?: string;
};

const clocks = {
  CN: new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hourCycle: "h23" }),
  US: new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short", timeStyle: "medium", hourCycle: "h23" }),
};

// Reuse only the formatted wall clock. Actual freshness comparisons still
// use the original millisecond timestamps. A UTC key also distinguishes the
// two occurrences of a local time when New York leaves daylight saving.
const clockParts = { CN: new Map<number, string[]>(), US: new Map<number, string[]>() };

export function exchangeClock(market: StockMarket, now = new Date()) {
  const cache = clockParts[market];
  const stamp = now.valueOf();
  const second = Math.floor(stamp / 1000);
  let parts = cache.get(second);
  if (!parts) {
    parts = clocks[market].format(stamp).split(" ");
    if (cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(second, parts);
  }
  const [date, time] = parts;
  return { date, time };
}

export function hasQuotePrice(quote: QuoteEvidence | undefined): quote is QuoteEvidence & { price: number } {
  return Boolean(quote && quote.price != null && Number.isFinite(quote.price) && quote.price > 0);
}

export function wasQuoteObserved(quote: QuoteEvidence, market: StockMarket): boolean {
  if (!hasQuotePrice(quote) || quote.crossCheck?.status === "conflict" || !quote.date || !/^\d{2}:\d{2}(?::[0-5]\d)?$/.test(quote.time)
    || clockMinuteOfDay(quote.time) == null || !quote.fetchedAt
    || quote.quoteKind === "daily-bar" || quote.quoteKind === "daily-close") return false;
  const fetched = new Date(quote.fetchedAt);
  if (!Number.isFinite(fetched.valueOf())) return false;
  const clock = exchangeClock(market, fetched);
  return `${clock.date} ${clock.time}` >= `${quote.date} ${quote.time.length === 5 ? quote.time + ":00" : quote.time}`;
}

function validQuoteClock(quote: QuoteEvidence, market: StockMarket, now: Date, clock = exchangeClock(market, now)) {
  const date = new Date(quote.date + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== quote.date || quote.date > clock.date) return false;
  if (equitySessionClose(market, quote.date) === null) return false;
  if (quote.fetchedAt && !(Date.parse(quote.fetchedAt) <= now.getTime())) return false;
  if (quote.quoteKind === "daily-close" || quote.quoteKind === "daily-bar") return true;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(quote.time)) return false;
  return (quote.date < clock.date || quote.time <= clock.time) && (!quote.fetchedAt || wasQuoteObserved(quote, market));
}

export function describeQuote(quote: QuoteEvidence | undefined, market: StockMarket, newestDate = "", now = new Date()) {
  const zone = market === "CN" ? "北京时间" : "美东时间";
  if (quote?.crossCheck?.status === "conflict") {
    return { kind: "unverified", label: "多源报价冲突", stamp: `${quote.date} ${quote.time} · ${zone}`, source: quote.source } as const;
  }
  if (!hasQuotePrice(quote)) {
    const loading = !quote || quote.status === "idle" || quote.status === "loading";
    return { kind: loading ? "pending" : "missing", label: loading ? "报价加载中" : "未取得报价", stamp: "", source: quote?.source || "" } as const;
  }
  const stamp = quote.date ? `${quote.date} ${quote.time || (quote.quoteKind === "daily-close" ? "收盘" : quote.quoteKind === "daily-bar" ? "日 K" : "时间未提供")} · ${zone}` : "报价时间未核验";
  const source = quote.source;
  const clock = exchangeClock(market, now);
  if (!validQuoteClock(quote, market, now, clock)) return { kind: "unverified", label: "报价时间未核验", stamp, source } as const;
  const quoteMinute = clockMinuteOfDay(quote.time);
  const currentMinute = clockMinuteOfDay(clock.time);
  const phase = cnTradingMinutePhase(clock.time);
  // Freeze the morning cutoff at 11:30 during lunch and opening grace.
  // A quote that was already stale at 11:30 must not become fresh at noon.
  const lunch = clock.time > "11:30:00" && clock.time < "13:03:00";
  const lateCN = market === "CN" && quote.date === clock.date && quoteMinute !== null && currentMinute !== null
    && (lunch ? 11 * 60 + 30 : currentMinute) - quoteMinute > 2
    && (lunch || (phase === "morning" && currentMinute >= 9 * 60 + 33)
      || ((phase === "afternoon" || phase === "closing-auction") && currentMinute >= 13 * 60 + 3)
      || (currentMinute > 15 * 60 && quoteMinute < 15 * 60 && quote.quoteKind !== "daily-close"));
  if (quote.date < newestDate || lateCN || quote.quoteRefreshFailed) {
    return { kind: "stale", label: "旧价待更新", stamp, source } as const;
  }
  if (quote.date < clock.date) return { kind: "previous", label: "此前交易日", stamp, source } as const;
  if (quote.quoteKind === "daily-close" || (market === "CN" && quote.time.slice(0, 5) === "15:00"
    && clock.time >= "15:00:00" && wasQuoteObserved(quote, market))) {
    return { kind: "close", label: "收盘价", stamp, source } as const;
  }
  if (quote.quoteKind === "daily-bar") return { kind: "delayed", label: "日 K 报价", stamp, source } as const;
  if (quote.quoteKind === "delayed" || market === "US") return { kind: "delayed", label: "延时报价", stamp, source } as const;
  return { kind: "available", label: "有报价", stamp, source } as const;
}

export function buildQuoteCoverage<T extends { code: string; market?: StockMarket }>(
  stocks: readonly T[],
  quotes: Record<string, QuoteEvidence | undefined>,
  now = new Date(),
) {
  const dates: Record<StockMarket, string> = { CN: "", US: "" };
  for (const stock of stocks) {
    const market = marketOf(stock);
    const quote = quotes[stockStorageKey(stock)];
    if (hasQuotePrice(quote) && quote.date > dates[market] && (!quote.code || quote.code === stock.code)
      && validQuoteClock(quote, market, now)) dates[market] = quote.date;
  }
  return { dates, rows: stocks.map((stock) => {
    const key = stockStorageKey(stock);
    return { key, stock, ...describeQuote(quotes[key], marketOf(stock), dates[marketOf(stock)], now) };
  }) };
}

// Keep the displayed quote, but do not derive a fresh return or observation
// from an out-of-date trade. CN uses the same lunch/open grace as its label.
export function staleTradingQuote(quote: QuoteEvidence, market: StockMarket, now: Date) {
  const status = describeQuote(quote, market, "", now);
  if (status.kind === "stale" || status.kind === "unverified") return true;
  if (market !== "US") return false;
  const clock = exchangeClock(market, now);
  const close = equitySessionClose(market, quote.date);
  return Boolean(close && quote.date === clock.date && clock.time >= "09:30:00" && clock.time < close
    && (clockMinuteOfDay(clock.time) ?? 0) - (clockMinuteOfDay(quote.time) ?? 0) > 20);
}

// The display amount may be provisional. All aggregation paths also check its evidence.
export function provisionalProfitReason(quote: ProfitEvidence) {
  if (quote.profitPending) return quote.profitPending;
  if (quote.dailyFetch === "error") return "日 K 拉取失败";
  if (quote.dailyFetch === "delayed" || quote.dailyHistoryRetained) return "日 K 延迟，仅有历史快照";
  if (quote.dailyFetch && quote.dailyFetch !== "ready") return "日 K 加载中";
  if (quote.quoteKind === "daily-close" || quote.quoteKind === "daily-bar") return "日 K 回退价，缺少独立报价";
  return undefined;
}

export function sessionHoldingProfit(holding: Parameters<typeof attributeDay>[0], quote: QuoteEvidence | undefined) {
  if (!hasQuotePrice(quote) || quote.crossCheck?.status === "conflict" || !quote.date || quote.priceReview?.issue || quote.quoteRefreshFailed || quote.previousClose == null
    || !Number.isFinite(quote.previousClose) || quote.previousClose <= 0) return null;
  return attributeDay(holding, quote.date, quote.price, quote.previousClose,
    quote.priceReview?.result?.change ?? (quote.price - quote.previousClose))?.profit ?? null;
}

type SessionProfits = {
  date: string;
  positioned: number;
  priced: number;
  profit: number | null;
  byTrade?: number;
  tradeProfit?: number;
  provisional?: { code: string; profit: number; reason: string }[];
};

export function buildSessionProfits(holdings: StockHoldings, quotes: Record<string, QuoteEvidence | undefined>, dates: Record<StockMarket, string>) {
  const byMarket: Record<StockMarket, SessionProfits> = {
    CN: { date: dates.CN, positioned: 0, priced: 0, profit: null as number | null },
    US: { date: dates.US, positioned: 0, priced: 0, profit: null as number | null },
  };
  for (const [key, holding] of Object.entries(holdings)) {
    const bucket = byMarket[currencyOf(holding) === "USD" ? "US" : "CN"];
    bucket.positioned++;
    const quote = quotes[key];
    if (quote?.date !== bucket.date) continue;
    const profit = sessionHoldingProfit(holding, quote);
    if (profit == null) continue;
    const reason = provisionalProfitReason(quote);
    if (reason) {
      (bucket.provisional ??= []).push({ code: holding.code, profit, reason });
      continue;
    }
    bucket.priced++;
    bucket.profit = (bucket.profit ?? 0) + profit;
    if (holding.trades?.some(fill => fill.date === bucket.date) && quote.price != null && quote.previousClose != null) {
      const activity = attributeDay(holding, bucket.date, quote.price, quote.previousClose,
        quote.priceReview?.result?.change ?? (quote.price - quote.previousClose));
      if (!activity) continue;
      bucket.byTrade = (bucket.byTrade ?? 0) + 1;
      bucket.tradeProfit = (bucket.tradeProfit ?? 0) + dayTradeContribution(activity, quote.price);
    }
  }
  return byMarket;
}

export type QuoteCheckStamp = Pick<QuoteEvidence, "date" | "time" | "quoteKind"> & {
  crossCheck?: Pick<QuoteCrossCheck, "status">;
};

// A switch back from a CN fallback at 15:31 to the primary's 15:00
// regular close can bring newer evidence. Still compare acquisition times.
export function rechecksCnClose(priorTime: string, incoming: QuoteCheckStamp) {
  if (incoming.quoteKind || !priorTime || !incoming.time
    || (incoming.crossCheck?.status !== "conflict" && incoming.crossCheck?.status !== "matched")) return false;
  const close = equitySessionClose("CN", incoming.date);
  return !!close && priorTime.padEnd(8, ":00") >= close && incoming.time.padEnd(8, ":00") >= close;
}

// Retrieving just one side of the same disputed print is not a correction.
// A CN quote clock may advance after 15:00 without changing the regular close.
export function unresolvedQuoteConflict(previous: QuoteCheckStamp | undefined, incoming: QuoteCheckStamp) {
  if (!previous || previous.crossCheck?.status !== "conflict" || previous.date !== incoming.date
    || incoming.crossCheck?.status === "matched" || incoming.crossCheck?.status === "conflict") return false;
  const close = equitySessionClose(previous.quoteKind === "delayed" ? "US" : "CN", previous.date);
  const priorTime = previous.time.padEnd(8, ":00");
  return !incoming.time || incoming.time.padEnd(8, ":00") <= priorTime || Boolean(close && priorTime >= close);
}

export function preferIncomingQuote(current: QuoteEvidence | undefined, incoming: QuoteEvidence) {
  const received = Date.parse(incoming.fetchedAt ?? "");
  if (!hasQuotePrice(incoming) || (current?.code && incoming.code && current.code !== incoming.code)
    || (incoming.fetchedAt && !Number.isFinite(received)) || unresolvedQuoteConflict(current, incoming)) return false;
  if (!current || (!hasQuotePrice(current) && current.crossCheck?.status !== "conflict")) return true;
  if (incoming.date !== current.date) return incoming.date > current.date;
  if (Boolean(incoming.time) !== Boolean(current.time)) return Boolean(incoming.time);
  if (incoming.time && current.time) {
    const nextTime = incoming.time.padEnd(8, ":00");
    const lastTime = current.time.padEnd(8, ":00");
    const rechecked = rechecksCnClose(lastTime, incoming);
    if (nextTime < lastTime && !rechecked) return false;
    if (nextTime > lastTime && !rechecked && current.crossCheck?.status !== "conflict") return true;
  }
  const previous = Date.parse(current.fetchedAt ?? "");
  return !Number.isFinite(previous) || received >= previous;
}
