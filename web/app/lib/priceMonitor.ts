import { exchangeClock, wasQuoteObserved } from "./quoteEvidence.ts";
import { equitySessionClose } from "./equitySessions.ts";
import type { PortfolioQuote } from "../features/portfolio/types.ts";
import type { StockMarket } from "./security.ts";

export const monitorKey = "ticklens.price-monitors.v1";
export type PriceRule = { role: "position" | "watch"; above?: number; below?: number };
type PriceEvent = { stamp: string; at: string; price: number; state: string };
export type Monitor = PriceRule & { history: PriceEvent[] };
export type Monitors = Record<string, Monitor>;

export function validRule(rule: PriceRule) {
  const positive = (n?: number) => n === undefined || (Number.isFinite(n) && n > 0);
  return positive(rule.above) && positive(rule.below)
    && (rule.role === "watch" ? !!rule.above && !rule.below : rule.role === "position"
      && (!!rule.above || !!rule.below) && (!rule.above || !rule.below || rule.below < rule.above));
}

export function readMonitors(raw: string | null): Monitors | null {
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
      Object.values(parsed as Monitors).every(item => validRule(item) && Array.isArray(item.history)
        && item.history.every(row => typeof row?.state === "string" && typeof row.stamp === "string"
          && typeof row.at === "string" && Number.isFinite(row.price)))) return parsed;
  } catch { /* A malformed record must not be overwritten by a fresh poll. */ }
  return null;
}

export function monitorState(rule: PriceRule, owned: boolean, market: StockMarket, quote?: PortfolioQuote, now = new Date()) {
  if ((rule.role === "position") !== owned) return "暂停 · 持仓身份已变";
  const clock = exchangeClock(market, now);
  const close = equitySessionClose(market, clock.date);
  const age = quote?.fetchedAt ? now.getTime() - Date.parse(quote.fetchedAt) : NaN;
  const minutes = (time: string) => +time.slice(0, 2) * 60 + +time.slice(3, 5);
  if (!close || clock.time < "09:31:00" || clock.time >= close
    || (market === "CN" && clock.time > "11:30:00" && clock.time < "13:00:00")) return "暂停 · 非盘中";
  if (!quote?.price || !wasQuoteObserved(quote, market) || quote.date !== clock.date || quote.quoteRefreshFailed
    || quote.realtimeFetch !== "ready" || quote.profitPending || quote.priceReview?.issue || quote.dailyHistoryRetained
    || quote.dailyFetch !== "ready" || !quote.dailyHistory?.dataAt || quote.dailyHistory.unverifiedDates?.length
    || quote.minuteFetch?.status !== "ready" || quote.minuteSignals?.date !== clock.date || !quote.minuteSignals.count
    || !Number.isFinite(age) || age < 0 || age > 120000 || minutes(clock.time) - minutes(quote.time) > 2
    || minutes(clock.time) - minutes(quote.minuteSignals.lastTime) > 2) return "暂停 · 行情待核验";
  if (rule.above && quote.price >= rule.above) return owned ? "达到加仓观察价" : "达到首次建仓观察价";
  if (rule.below && quote.price <= rule.below) return "达到减仓观察价";
  return "等待条件";
}

export function nextMonitor(rule: Monitor, owned: boolean, market: StockMarket, quote?: PortfolioQuote, now = new Date()) {
  const state = monitorState(rule, owned, market, quote, now);
  if (!quote?.price || state.startsWith("暂停")) return rule;
  const stamp = quote.date + " " + quote.time;
  const prior = rule.history[0];
  if (prior && (prior.stamp >= stamp || (prior.state === state && prior.stamp.startsWith(quote.date)))) return rule;
  return { ...rule, history: [{ state, price: quote.price, stamp, at: now.toISOString() }, ...rule.history].slice(0, 100) };
}
