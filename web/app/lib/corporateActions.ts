import type { HoldingDailyHistory } from "./holdingDailyLevels.ts";
import type { StockHolding } from "./holdings.ts";
import type { DailyContext, TickRow } from "./market.ts";
import { previousEquitySessions } from "./equitySessions.ts";
import { holdingBasisDate } from "./holdingTrades.ts";
import type { StockMarket } from "./security.ts";
import { disputedUSClose, matchesUSDailyPrice } from "./usCloseEvidence.ts";

export type CorporateAction = {
  date: string;
  cash: number; // gross cash in quote currency per OLD share
  ratio: number; // new shares per OLD share
  source: "新浪美股复权" | "Cboe BZX" | "OCC 60438" | "Direxion" | "ProShares";
  scheduledPayDate?: string; // issuer schedule, never proof of a broker credit
};

// https://www.direxion.com/press-release/direxion-announces-income-distributions-for-december-2026
// https://public.flourish.studio/visualisation/31346424/ (Income, USD per share).
// Use the issuer's written US schedule for the pay date, not the embedded widget's date parser.
const decemberIncome = (cash: number): CorporateAction => ({
  date: "2026-12-29", cash, ratio: 1, source: "Direxion", scheduledPayDate: "2027-01-06",
});

// Exchange and issuer corrections supersede missing or subsequently backfilled events.
// https://www.cboe.com/us/equities/notices/newlistings/ — 2026-12-21 13:46:28 ET
const corrections: ReadonlyMap<string, CorporateAction[]> = new Map([
  ["LNOK", [{ date: "2026-12-21", cash: 3.77718462, ratio: 1, source: "Cboe BZX" }]],
  // https://infomemo.theocc.com/infomemos?number=60438 — gross short-term capital gain per MUU share.
  ["MUU", [{ date: "2026-12-10", cash: 0.49981, ratio: 1, source: "OCC 60438" }, decemberIncome(0.13033)]],
  ["SOXL", [decemberIncome(0.15176)]],
  ["ANTO", [decemberIncome(0.05265)]],
  // https://www.proshares.com/our-etfs/find-leveraged-and-inverse-etfs?product=Recent+Distributions
  // SKHU's issuer publishes six decimals. The December event is missing from the 2026-12-30 feed.
  ["SKHU", [
    { date: "2026-09-23", cash: 0.045061, ratio: 1, source: "ProShares", scheduledPayDate: "2026-09-29" },
    { date: "2026-12-23", cash: 0.114311, ratio: 1, source: "ProShares", scheduledPayDate: "2026-12-30" },
  ]],
]);

export function exchangeCorrections(code: string) {
  return corrections.get(code) ?? [];
}

export function rawDailyQuote(history: HoldingDailyHistory | undefined, date: string, priorDate?: string) {
  const bars = history?.priceBasis === "不复权" ? history.bars : undefined;
  const latest = bars?.get(date);
  const price = latest?.close ?? null;
  const market = history?.market ?? (/^\d{6}$/.test(history?.code ?? "") ? "CN" : "US");
  const consecutive = priorDate && priorDate === previousEquitySessions(market, date, 1)[0];
  const previousClose = consecutive && !(market === "US" && disputedUSClose(history, priorDate))
    ? bars?.get(priorDate)?.close ?? null : null;
  const change = price && previousClose ? price - previousClose : null;
  return {
    date, price, previousClose, change,
    changePct: change != null && previousClose ? change / previousClose * 100 : null,
    open: latest?.open ?? null, high: latest?.high ?? null, low: latest?.low ?? null,
  };
}

export function readCorporateAction(date: string, cells: Map<string, string>, code?: string): CorporateAction | undefined {
  const source = cells.get("权益来源");
  const cash = Number(cells.get("旧股派现") || NaN);
  const ratio = Number(cells.get("新旧股比") || NaN);
  if (source === "Direxion" || source === "ProShares") {
    const notice = code && exchangeCorrections(code).find(item => item.date === date && item.source === source);
    return notice && notice.cash === cash && notice.ratio === ratio ? { ...notice } : undefined;
  }
  if ((source !== "新浪美股复权" && source !== "Cboe BZX" && source !== "OCC 60438") || !Number.isFinite(cash) || cash < 0
    || !Number.isFinite(ratio) || ratio <= 0 || (!cash && ratio === 1)) return;
  return { date, cash, ratio, source };
}

// Cached CSVs can predate an issuer correction. Keep their raw prices available,
// but never run a model across a cash event missing from the adjusted series.
export function checkUSDistributionScale(code: string, rows: TickRow[], contexts: Map<string, DailyContext>) {
  const first = rows[0].date, last = rows[rows.length - 1].date;
  const notices = exchangeCorrections(code).filter(item => item.date > first && item.date <= last);
  if (!notices.length) return;
  const closes = new Map(rows.map(row => [row.date, row]));
  for (const notice of notices) {
    const date = notice.date;
    const day = contexts.get(date) ?? { date };
    const prior = closes.get(previousEquitySessions("US", date, 1)[0]);
    const current = closes.get(date);
    const reference = prior && (prior.rawPrice - notice.cash) / notice.ratio;
    const expected = reference && current?.adjustmentFactor && reference / current.adjustmentFactor;
    // The CSV writer rounds chart points to eight decimals. Check the factor
    // ratio and actual chart price, including any later cumulative adjustments.
    const consistent = expected && expected > 0 && prior?.adjustmentFactor
      && Math.abs(prior.rawPrice / prior.adjustmentFactor - expected) < 1e-8
      && rows.every(row => (row.date !== date && row.date !== prior.date)
        || (row.adjustmentFactor && Math.abs(row.price - row.rawPrice / row.adjustmentFactor) < 1e-8));
    contexts.set(date, { ...day, action: { ...notice }, ...(!consistent ? { actionUnverified: true } : {}) });
  }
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

export function matchesPreviousPrice(
  market: StockMarket, history: HoldingDailyHistory | undefined, date: string, price: number,
) {
  const previous = history?.bars.get(date);
  if (!previous) return false;
  if (market !== "US") return Math.abs(previous.close - price) < 0.00011;
  const official = history?.officialCloses?.find(item => item.date === date && (!history.code || item.code === history.code));
  return official ? matchesUSDailyPrice(price, official.price)
    : matchesUSDailyPrice(price, previous.close, previous.rawPriceDigits?.close);
}

// An exchange-adjusted reference may be rounded by the quote provider, e.g.
// a cash-adjusted 5.46281538 is published as 5.46. Require actual rounding.
export function matchesEventReference(price: number, reference: number) {
  const units = Math.round(reference * 1e8);
  return price === reference || [100, 1000, 10000].some(scale =>
    price === Math.round(units / (1e8 / scale)) / scale);
}

export function reviewPrice(
  code: string, market: StockMarket, quote: { code?: string; price: number | null; date: string; previousClose: number | null },
  history?: HoldingDailyHistory, holding?: StockHolding,
): PriceReview | undefined {
  const { date, price, previousClose } = quote;
  if (!price) return;
  if ((quote.code && quote.code !== code) || (history?.code && history.code !== code)) {
    return { price, splitPending: false, valuationBlocked: true, issue: "报价或日 K 证券不匹配，暂停估值" };
  }
  const actions = history?.actions ?? [];
  const action = (market === "US" ? exchangeCorrections(code).find(item => item.date === date) : undefined)
    ?? actions.find(item => item.date === date);
  const updated = holding ? holdingBasisDate(holding, market) : "";
  // Never multiply pre-split prices by new shares or post-split prices by
  // old shares. Missing dates cannot establish a reconciled share basis.
  const crosses = (day: string) => Boolean(holding && (!updated || !date || (day > updated) !== (day > date)));
  const splitPending = actions.some(item => item.ratio !== 1 && crosses(item.date));
  const unresolved = history?.unverifiedDates?.some(crosses);
  // Only an unknown share basis prevents multiplying the raw price by recorded shares.
  // A mismatch in yesterday's reference price invalidates returns independently.
  const valuationBlocked = splitPending || Boolean(unresolved);
  const issue = splitPending ? date && date < updated ? "报价早于拆合股，等待更新后估值" : "拆合股后请对账股数和成本，暂停持仓估值"
    : unresolved ? "持仓期间股数口径待核验，暂停持仓估值" : "";
  if (!date) return issue ? { price, splitPending, valuationBlocked, issue } : undefined;
  const priorDate = previousEquitySessions(market, date, 1)[0];
  const previous = history?.bars.get(priorDate);
  if (market === "US" && previous && disputedUSClose(history, priorDate)) {
    return { price, splitPending, valuationBlocked, issue: issue || "前收与独立收盘记录冲突，暂停当日收益核算" };
  }
  if (!previous && priorDate && history && history.dataAt > priorDate && [...history.bars.keys()].some(day => day < priorDate)) {
    return { price, splitPending, valuationBlocked, issue: issue || "缺少前一交易日原始收盘价" };
  }
  const currentFactor = history?.bars.get(date)?.factor ?? (history?.liveContext?.date === date ? history.liveContext.factor : undefined);
  const factorChanged = previous?.factor && currentFactor && previous.factor !== currentFactor;
  const mismatch = previous && previousClose && !matchesPreviousPrice(market, history, priorDate, previousClose);
  const gap = previousClose && Math.abs(price / previousClose - 1) >= 0.3;
  if (!action && !factorChanged && !issue && !gap && !mismatch && !history?.unverifiedDates?.includes(date)) return;
  if (!action) {
    return { price, splitPending, valuationBlocked, issue: issue || (factorChanged
      ? "复权因子变化，缺少派现或股数明细" : mismatch ? "原始前收与报价基准不一致"
        : gap ? "异常跳空，权益事件待核验" : "权益事件待核验") };
  }
  if (history?.unverifiedDates?.includes(date)) {
    return { price, action, splitPending, valuationBlocked, issue: issue || "权益事件与日 K 复权口径待核验" };
  }
  const official = market === "US" ? history?.officialCloses?.find(item => item.date === priorDate && item.code === code) : undefined;
  let rawPrevious = history?.priceBasis === "不复权" ? official?.price ?? previous?.close : undefined;
  // A sub-dollar quote may carry more digits than the raw daily bar. Use
  // them only when the quote cannot also represent the adjusted reference.
  if (market === "US" && rawPrevious && previousClose && !official && !mismatch && previousClose !== rawPrevious) {
    if (matchesUSDailyPrice(previousClose * action.ratio + action.cash, rawPrevious, previous?.rawPriceDigits?.close)) {
      return { price, action, splitPending, valuationBlocked, issue: issue || "权益事件前收精度不足" };
    }
    rawPrevious = previousClose;
  }
  const result = rawPrevious ? actionReturn(price, rawPrevious, action) : null;
  // Feeds may use either the actual close or the exchange's adjusted reference.
  if (!previous || !rawPrevious || !result || !previousClose || (mismatch && !matchesEventReference(previousClose, result.reference))) {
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
