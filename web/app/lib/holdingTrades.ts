import type { StockHolding } from "./holdings.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { equitySessionClose } from "./equitySessions.ts";
import type { StockMarket } from "./security.ts";

export type HoldingTrade = {
  date: string;
  side: "buy" | "sell";
  shares: number;
  price: number;
  before: number;
  priorCost: number;
  openingUnverified?: true;
  priorBalanceDate?: string;
};
export type TradeDraft = { mode: "balance" | "open" | "buy" | "sell"; date: string };

export function initialTrade(market: StockMarket, existing: boolean): TradeDraft {
  return { mode: existing ? "balance" : "open", date: exchangeClock(market).date };
}

// A later fill does not reconcile old inventory after a split. A legacy
// trade chain still establishes that its first fill predates subsequent events.
export function holdingBasisDate(holding: StockHolding, market: StockMarket) {
  const first = holding.trades?.[0];
  if (first) return first.priorBalanceDate && first.priorBalanceDate < first.date ? first.priorBalanceDate : first.date;
  return Number.isFinite(Date.parse(holding.updatedAt)) ? exchangeClock(market, new Date(holding.updatedAt)).date : "";
}

// A backdated increment cannot establish what was held before a later
// unexplained balance. The next session can use the resulting share count.
export function unverifiedOpening(holding: Pick<StockHolding, "trades">, date: string) {
  const first = holding.trades?.[0];
  return Boolean(first?.openingUnverified && first.date <= date && date <= (first.priorBalanceDate ?? first.date));
}

// Suppress cancellation at machine precision, without rounding gains to cents
// or losing a genuine eight-decimal cash event in a large portfolio.
export function cleanProfit(value: number, basis: number) {
  return Math.abs(value) <= Math.min(8 * Number.EPSILON * basis, 1e-9) ? 0 : value;
}

function afterTrade(fill: HoldingTrade) {
  const shares = fill.before + (fill.side === "buy" ? fill.shares : -fill.shares);
  const cost = fill.side === "sell" ? fill.priorCost
    : (fill.priorCost * fill.before + fill.price * fill.shares) / shares;
  return { shares, cost };
}

export function validTrades(value: unknown, shares: number, cost: number, market: StockMarket, through: string): value is HoldingTrade[] {
  if (!Array.isArray(value) || !value.length) return false;
  let last: HoldingTrade | undefined;
  for (const row of value) {
    if (!row || typeof row.date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(row.date) || row.date > through
      || !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date
      || !equitySessionClose(market, row.date) || !["buy", "sell"].includes(row.side)
      || !Number.isInteger(row.shares) || row.shares <= 0 || row.shares > 1e12
      || !Number.isInteger(row.before) || row.before < 0 || row.before > 1e12
      || (row.openingUnverified !== undefined && (row.openingUnverified !== true || last || !row.before))
      || (row.priorBalanceDate !== undefined && (last || !row.before || typeof row.priorBalanceDate !== "string"
        || !/^\d{4}-\d\d-\d\d$/.test(row.priorBalanceDate) || !Number.isFinite(Date.parse(row.priorBalanceDate))
        || new Date(row.priorBalanceDate).toISOString().slice(0, 10) !== row.priorBalanceDate || row.priorBalanceDate > through
        || (row.priorBalanceDate >= row.date) !== Boolean(row.openingUnverified)))
      || !Number.isFinite(row.price) || row.price <= 0 || row.price > 1e9
      || !Number.isFinite(row.priorCost) || row.priorCost > 1e9 || (row.before ? row.priorCost <= 0 : row.priorCost !== 0)
      || (row.side === "sell" && row.shares >= row.before)) return false;
    if (last && (row.date < last.date || row.before !== afterTrade(last).shares || row.priorCost !== afterTrade(last).cost)) return false;
    last = row;
  }
  return !!last && shares === afterTrade(last).shares && cost === afterTrade(last).cost;
}

export function recordTrade(prior: StockHolding | null | undefined, draft: TradeDraft, shares: number, price: number,
  market: StockMarket, now = new Date()): Pick<StockHolding, "shares" | "cost" | "trades"> {
  if (!Number.isInteger(shares) || shares <= 0 || shares > 1e12 || !Number.isFinite(price) || price <= 0 || price > 1e9)
    throw new Error("请输入有效的成交股数和价格");
  if (draft.mode === "balance") {
    if (prior?.trades && (shares !== prior.shares || price !== prior.cost)) throw new Error("已有流水，请选择加仓或减仓记录变动");
    return { shares, cost: price, trades: prior?.trades };
  }
  if (draft.mode === "open" && prior?.trades?.length) throw new Error("已有成交流水，不能重复建仓");
  const base = draft.mode === "open" ? undefined : prior;
  if (draft.mode !== "open" && !base) throw new Error("缺少原持仓");
  if (draft.mode === "sell" && shares >= (base?.shares ?? 0)) throw new Error("减仓数量须小于当前持股数，清空持仓请单独操作");
  // An incremental fill cannot explain an undated balance entered on or
  // after the trade day. Remember that fact before updatedAt is replaced.
  const priorBalanceDate = base && !base.trades?.length ? holdingBasisDate(base, market) : "";
  const fill: HoldingTrade = {
    date: draft.date, side: draft.mode === "sell" ? "sell" : "buy", shares, price,
    before: base?.shares ?? 0, priorCost: base?.cost ?? 0,
    ...(priorBalanceDate ? { priorBalanceDate } : {}),
    ...(priorBalanceDate && priorBalanceDate >= draft.date ? { openingUnverified: true } : {}),
  };
  const trades = [...(base?.trades ?? []), fill];
  const result = afterTrade(fill);
  if (result.shares > 1e12 || !validTrades(trades, result.shares, result.cost, market, exchangeClock(market, now).date))
    throw new Error("请核对成交日期、数量和价格，须按交易日顺序录入，不能晚于市场当天");
  return { ...result, trades };
}

// Cash-flow identity: ending inventory + sale proceeds − purchases − prior
// inventory at prior close. Only overnight shares receive ex-date cash.
export function attributeDay(holding: Pick<StockHolding, "shares" | "trades">, date: string, price: number, previous: number, change: number) {
  if (unverifiedOpening(holding, date) || holding.trades?.some(fill => fill.date > date)) return null;
  const fills = holding.trades?.filter(fill => fill.date === date) ?? [];
  const overnight = fills[0]?.before ?? holding.shares;
  let bought = 0, sold = 0, purchases = 0, proceeds = 0, realized = 0;
  for (const fill of fills) {
    if (fill.side === "buy") {
      bought += fill.shares;
      purchases += fill.price * fill.shares;
    } else {
      sold += fill.shares;
      proceeds += fill.price * fill.shares;
      realized += (fill.price - fill.priorCost) * fill.shares;
    }
  }
  const profit = overnight * change + (bought - sold) * price - purchases + proceeds;
  const basis = overnight * previous + purchases;
  return { overnight, bought, sold, purchases, proceeds, realized, profit: cleanProfit(profit, basis), basis };
}
