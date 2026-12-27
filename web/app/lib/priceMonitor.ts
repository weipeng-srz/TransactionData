import { exchangeClock, wasQuoteObserved } from "./quoteEvidence.ts";
import { equitySessionClose } from "./equitySessions.ts";
import type { PortfolioQuote } from "../features/portfolio/types.ts";
import { parseStockRoute, stockStorageKey, type StockMarket } from "./security.ts";
import { validMarketDay, validMarketTime } from "./cnMarketValidation.ts";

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
      Object.entries(parsed as Monitors).every(([id, item]) => {
        const security = parseStockRoute(id.slice(id.indexOf(":") + 1));
        return security && validRule(item) && id === item.role + ":" + stockStorageKey(security)
          && Array.isArray(item.history) && item.history.length <= 100
          && item.history.every((row, index) => typeof row?.state === "string" && typeof row.stamp === "string"
            && row.stamp[10] === " " && validMarketDay(row.stamp.slice(0, 10))
            && validMarketTime(row.stamp.slice(11) + (row.stamp.length === 16 ? ":00" : ""))
            && (!index || row.stamp < item.history[index - 1].stamp)
            && typeof row.at === "string" && validMarketDay(row.at.slice(0, 10)) && Number.isFinite(Date.parse(row.at))
            && Number.isFinite(row.price) && row.price > 0);
      })) return parsed;
  } catch { /* A malformed record must not be overwritten by a fresh poll. */ }
  return null;
}

export function monitorState(rule: PriceRule, owned: boolean, market: StockMarket, quote?: PortfolioQuote, now = new Date()) {
  if ((rule.role === "position") !== owned) return "暂停 · 持仓身份已变";
  const clock = exchangeClock(market, now);
  const close = equitySessionClose(market, clock.date);
  const age = quote?.fetchedAt ? now.getTime() - Date.parse(quote.fetchedAt) : NaN;
  // The chart and price can arrive separately. A fresh quote cannot re-date
  // the retained minute series used to qualify a monitor event.
  const minuteAt = quote?.minuteSignals?.minuteFetchedAt ?? quote?.minuteFetchedAt ?? quote?.minuteFetch?.updatedAt ?? quote?.fetchedAt;
  const minuteAge = minuteAt ? now.getTime() - Date.parse(minuteAt) : NaN;
  const minutes = (time: string) => +time.slice(0, 2) * 60 + +time.slice(3, 5);
  if (!close || clock.time < "09:31:00" || clock.time >= close
    || (market === "CN" && clock.time > "11:30:00" && clock.time < "13:00:00")) return "暂停 · 非盘中";
  if (!quote?.price || !wasQuoteObserved(quote, market) || quote.date !== clock.date || quote.quoteRefreshFailed
    || quote.realtimeFetch !== "ready" || quote.profitPending || quote.priceReview?.issue || quote.dailyHistoryRetained
    || quote.dailyFetch !== "ready" || !quote.dailyHistory?.dataAt || quote.dailyHistory.unverifiedDates?.length
    || quote.minuteFetch?.status !== "ready" || quote.minuteSignals?.date !== clock.date || quote.minuteSignals.minuteIssue
    || !Number.isInteger(quote.minuteSignals.count) || quote.minuteSignals.count <= 0
    || !Number.isFinite(minuteAge) || minuteAge < 0 || minuteAge > 120000
    || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::00)?$/.test(quote.minuteSignals.lastTime)
    || !Number.isFinite(age) || age < 0 || age > 120000 || minutes(clock.time) - minutes(quote.time) > 2
    || minutes(clock.time) - minutes(quote.minuteSignals.lastTime) > 2
    || minutes(quote.minuteSignals.lastTime) > minutes(clock.time) + (market === "CN" ? 1 : 0)) return "暂停 · 行情待核验";
  if (rule.above && quote.price >= rule.above) return owned ? "达到加仓观察价" : "达到首次建仓观察价";
  if (rule.below && quote.price <= rule.below) return "达到减仓观察价";
  return "等待条件";
}

export function nextMonitor(rule: Monitor, owned: boolean, market: StockMarket, quote?: PortfolioQuote, now = new Date()) {
  const state = monitorState(rule, owned, market, quote, now);
  if (!quote?.price || state.startsWith("暂停")) return rule;
  const stamp = quote.date + " " + quote.time;
  const prior = rule.history[0];
  if (prior && (prior.stamp > stamp || (prior.state === state && prior.stamp.startsWith(quote.date)))) return rule;
  // A later fetch can correct the same exchange timestamp. Replace that
  // event without recording duplicates or replaying an older quote.
  const corrected = prior?.stamp === stamp;
  if (corrected && Date.parse(quote.fetchedAt!) <= Date.parse(prior.at)) return rule;
  const history = corrected ? rule.history.slice(1) : rule.history;
  return { ...rule, history: [{ state, price: quote.price, stamp, at: now.toISOString() }, ...history].slice(0, 100) };
}
