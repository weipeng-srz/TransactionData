import type { HoldingDailyHistory } from "./holdingDailyLevels.ts";
import type { StockHolding } from "./holdings.ts";
import { previousEquitySessions } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { StockMarket } from "./security.ts";

export type CorporateAction = {
  date: string;
  cash: number; // gross cash in quote currency per OLD share
  ratio: number; // new shares per OLD share
  source: "新浪美股复权" | "Cboe BZX";
};

// Exchange corrections take precedence over a missing or subsequently backfilled event.
// https://www.cboe.com/us/equities/notices/newlistings/ — 2026-12-21 13:46:28 ET
const corrections: ReadonlyMap<string, CorporateAction[]> = new Map([
  ["LNOK", [{ date: "2026-12-21", cash: 3.77718462, ratio: 1, source: "Cboe BZX" }]],
]);

export function exchangeCorrections(code: string) {
  return corrections.get(code) ?? [];
}

export function rawDailyQuote(history: HoldingDailyHistory | undefined, date: string, priorDate?: string) {
  const bars = history?.priceBasis === "不复权" ? history.bars : undefined;
  const latest = bars?.get(date);
  const price = latest?.close ?? null;
  const previousClose = priorDate ? bars?.get(priorDate)?.close ?? null : null;
  const change = price && previousClose ? price - previousClose : null;
  return {
    date, price, previousClose, change,
    changePct: change != null && previousClose ? change / previousClose * 100 : null,
    open: latest?.open ?? null, high: latest?.high ?? null, low: latest?.low ?? null,
  };
}

export function readCorporateAction(date: string, cells: Map<string, string>): CorporateAction | undefined {
  const source = cells.get("权益来源");
  const cash = Number(cells.get("旧股派现") || NaN);
  const ratio = Number(cells.get("新旧股比") || NaN);
  if ((source !== "新浪美股复权" && source !== "Cboe BZX") || !Number.isFinite(cash) || cash < 0
    || !Number.isFinite(ratio) || ratio <= 0 || (!cash && ratio === 1)) return;
  return { date, cash, ratio, source };
}

export function actionReturn(price: number, rawPrevious: number, action: CorporateAction) {
  if (![price, rawPrevious, action.ratio].every(n => Number.isFinite(n) && n > 0)
    || !Number.isFinite(action.cash) || action.cash < 0 || action.cash >= rawPrevious) return null;
  const reference = (rawPrevious - action.cash) / action.ratio;
  const change = price * action.ratio + action.cash - rawPrevious;
  if (!(reference > 0) || !Number.isFinite(reference) || !Number.isFinite(change)) return null;
  return {
    rawPct: (price / rawPrevious - 1) * 100,
    reference, adjustedPct: (price / reference - 1) * 100,
    change, totalPct: change / rawPrevious * 100,
  };
}

export type PriceReview = {
  action?: CorporateAction;
  result?: NonNullable<ReturnType<typeof actionReturn>>;
  rawPrevious?: number;
  price: number;
  issue: string;
  splitPending: boolean;
  valuationBlocked: boolean;
};

export function reviewPrice(
  code: string, market: StockMarket, quote: { price: number | null; date: string; previousClose: number | null },
  history?: HoldingDailyHistory, holding?: StockHolding,
): PriceReview | undefined {
  const { date, price, previousClose } = quote;
  if (!price || !date) return;
  const actions = history?.actions ?? [];
  const action = (market === "US" ? exchangeCorrections(code).find(item => item.date === date) : undefined)
    ?? actions.find(item => item.date === date);
  const updated = holding && Number.isFinite(Date.parse(holding.updatedAt)) ? exchangeClock(market, new Date(holding.updatedAt)).date : "";
  const splitPending = Boolean(updated && actions.some(item => item.ratio !== 1 && item.date > updated && item.date <= date));
  const unresolved = updated && history?.unverifiedDates?.some(day => day > updated && day <= date);
  // Only an unknown share basis prevents multiplying the raw price by recorded shares.
  // A mismatch in yesterday's reference price invalidates returns independently.
  const valuationBlocked = splitPending || Boolean(unresolved);
  const issue = splitPending ? "拆合股后请对账股数和成本，暂停持仓估值" : unresolved ? "持仓期间股数口径待核验，暂停持仓估值" : "";
  const previous = history?.bars.get(previousEquitySessions(market, date, 1)[0]);
  const currentFactor = history?.bars.get(date)?.factor ?? (history?.liveContext?.date === date ? history.liveContext.factor : undefined);
  const factorChanged = previous?.factor && currentFactor && previous.factor !== currentFactor;
  const mismatch = previous && previousClose && Math.abs(previous.close - previousClose) > 0.0101;
  const gap = previousClose && Math.abs(price / previousClose - 1) >= 0.3;
  if (!action && !factorChanged && !issue && !gap && !mismatch && !history?.unverifiedDates?.includes(date)) return;
  if (!action) {
    return { price, splitPending, valuationBlocked, issue: issue || (factorChanged
      ? "复权因子变化，缺少派现或股数明细" : mismatch ? "原始前收与报价基准不一致"
        : gap ? "异常跳空，权益事件待核验" : "权益事件待核验") };
  }
  const rawPrevious = history?.priceBasis === "不复权" ? previous?.close : undefined;
  const result = rawPrevious ? actionReturn(price, rawPrevious, action) : null;
  // Feeds may use either the actual close or the exchange's adjusted reference.
  if (!rawPrevious || !result || !previousClose || Math.min(Math.abs(previousClose - rawPrevious), Math.abs(previousClose - result.reference)) > 0.0101) {
    return { price, action, splitPending, valuationBlocked, issue: issue || "权益事件前收待核对" };
  }
  return { price, action, result, rawPrevious, splitPending, valuationBlocked, issue: issue || (action.ratio !== 1 ? "拆合日仅展示每旧股理论回报" : "") };
}

export function sessionPriceChange(quote: {
  price: number | null; previousClose: number | null; priceReview?: PriceReview; quoteRefreshFailed?: boolean;
}) {
  if (quote.priceReview?.issue || quote.quoteRefreshFailed || !quote.price || !quote.previousClose
    || !Number.isFinite(quote.price) || !Number.isFinite(quote.previousClose) || quote.price < 0 || quote.previousClose < 0) return null;
  return quote.priceReview?.result?.change ?? (quote.price - quote.previousClose);
}
