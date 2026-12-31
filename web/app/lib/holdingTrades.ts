import type { StockHolding } from "./holdings.ts";
import { parseHoldingInputs } from "./holdingInputs.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import type { StockMarket } from "./security.ts";

export type HoldingTrade = {
  executionId?: string;
  date: string;
  side: "buy" | "sell";
  shares: number;
  price: number;
  before: number;
  priorCost: number;
  openingUnverified?: true;
  priorBalanceDate?: string;
};
// A broker balance is an observation between fills, never a synthetic fill.
export type BalanceChange = {
  date: string;
  priorBalanceDate?: string;
  afterTrades: number;
  before: number;
  priorCost: number;
  shares: number;
  cost: number;
};
export type TradeDraft = {
  mode: "balance" | "open" | "buy" | "sell" | "included";
  date: string;
  openingShares?: string;
  openingCost?: string;
};

type DayPosition = Pick<StockHolding, "trades" | "balanceChanges" | "market"> & { updatedAt?: string };
type TradeResult = Pick<StockHolding, "shares" | "cost" | "trades" | "balanceChanges">;

export function initialTrade(market: StockMarket, existing: boolean): TradeDraft {
  return { mode: existing ? "balance" : "open", date: exchangeClock(market).date };
}

// A later fill does not reconcile old inventory after a split. A legacy
// trade chain still establishes that its first fill predates subsequent events.
export function holdingBasisDate(holding: StockHolding, market: StockMarket) {
  const first = holding.trades?.[0];
  if (first) return first.priorBalanceDate && first.priorBalanceDate < first.date ? first.priorBalanceDate : first.date;
  const preserved = costOnlyBasis(holding);
  if (preserved) return preserved;
  return Number.isFinite(Date.parse(holding.updatedAt)) ? exchangeClock(market, new Date(holding.updatedAt)).date : "";
}

// A later cost entry changes updatedAt without establishing new inventory.
// Do not infer the preceding date from the first correction of a legacy book.
function costOnlyBasis(holding: DayPosition) {
  const changes = holding.balanceChanges;
  return changes?.[0]?.priorBalanceDate && changes.every(change => change.before === change.shares)
    ? changes[0].priorBalanceDate : undefined;
}

// A backdated increment cannot establish what was held before a later
// unexplained balance. The next session can use the resulting share count.
export function unverifiedOpening(holding: DayPosition, date: string) {
  if (holding.balanceChanges?.some(row => row.before !== row.shares && row.date >= date)) return true;
  const first = holding.trades?.[0];
  // Includes balances saved before explicit reconciliation records existed.
  if (!first && holding.updatedAt && (!Number.isFinite(Date.parse(holding.updatedAt))
    || (costOnlyBasis(holding) ?? exchangeClock(holding.market ?? "CN", new Date(holding.updatedAt)).date) >= date)) return true;
  return Boolean(first?.openingUnverified && first.date <= date && date <= (first.priorBalanceDate ?? first.date));
}

export function positionDayEvidence(holding: StockHolding, date: string) {
  if (!date) return { basis: "unknown", issue: "报价交易日待核对" };
  const fills = holding.trades?.filter(fill => fill.date === date) ?? [];
  const gaps = holding.balanceChanges?.filter(change => change.date === date && change.before !== change.shares) ?? [];
  const unexplainedShares = gaps.length ? gaps.reduce((sum, change) => sum + change.shares - change.before, 0) : null;
  const quantity = unexplainedShares == null ? "" : `（净差 ${unexplainedShares > 0 ? "+" : ""}${unexplainedShares} 股）`;
  const issue = gaps.length ? `余额变化缺少成交流水${quantity}，当日盈亏待核对`
    : holding.trades?.some(fill => fill.date > date) ? "报价早于最近成交，等待更新"
    : unverifiedOpening(holding, date) ? "成交前余额缺少流水，当日盈亏待核对" : undefined;
  return {
    basis: issue ? "unexplained" : fills.length ? "fills" : "prior-balance",
    issue, unexplainedShares, confirmedFills: fills.length,
    bought: fills.reduce((n, fill) => n + (fill.side === "buy" ? fill.shares : 0), 0),
    sold: fills.reduce((n, fill) => n + (fill.side === "sell" ? fill.shares : 0), 0),
  };
}

// Suppress cancellation at machine precision, without rounding gains to cents
// or losing a genuine eight-decimal cash event in a large portfolio.
export function cleanProfit(value: number, basis: number) {
  return Math.abs(value) <= Math.min(8 * Number.EPSILON * basis, 1e-9) ? 0 : value;
}

export function dayTradeContribution(activity: NonNullable<ReturnType<typeof attributeDay>>, price: number) {
  const value = (activity.bought - activity.sold) * price - activity.purchases + activity.proceeds;
  return cleanProfit(value, activity.purchases + activity.proceeds);
}

function afterTrade(fill: HoldingTrade) {
  const shares = fill.before + (fill.side === "buy" ? fill.shares : -fill.shares);
  const cost = fill.side === "sell" ? fill.priorCost
    : (fill.priorCost * fill.before + fill.price * fill.shares) / shares;
  return { shares, cost };
}

// Reconstruct every transition in order. Neither a malformed fill nor a
// changed ending balance can be hidden behind a later import.
export function validBalanceLedger(trades: HoldingTrade[], changes: BalanceChange[] | undefined,
  shares: number, cost: number, through: string) {
  if (changes !== undefined && (!Array.isArray(changes) || !changes.length)) return false;
  const updates = changes ?? [];
  let next = 0, date = "";
  let balance: { shares: number; cost: number } | undefined;
  for (let count = 0; count <= trades.length; count++) {
    while (next < updates.length && updates[next]?.afterTrades === count) {
      const row = updates[next++];
      const priorDate = row.priorBalanceDate;
      if (priorDate !== undefined && (count !== 0 || next !== 1 || row.before !== row.shares
        || typeof priorDate !== "string" || !/^\d{4}-\d\d-\d\d$/.test(priorDate) || priorDate > row.date
        || !Number.isFinite(Date.parse(priorDate)) || new Date(priorDate).toISOString().slice(0, 10) !== priorDate)) return false;
      if (typeof row.date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(row.date)
        || !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date
        || row.date > through || row.date < date
        || ![row.before, row.shares].every(n => Number.isInteger(n) && n > 0 && n <= 1e12)
        || ![row.priorCost, row.cost].every(n => Number.isFinite(n) && n > 0 && n <= 1e9)
        || (row.before === row.shares && row.priorCost === row.cost)
        || (balance && (row.before !== balance.shares || row.priorCost !== balance.cost))) return false;
      balance = row;
      date = row.date;
    }
    if (count === trades.length) break;
    const fill = trades[count];
    if (fill.date < date || (balance && (fill.before !== balance.shares || fill.priorCost !== balance.cost))) return false;
    balance = afterTrade(fill);
    if (balance.shares > 1e12) return false;
    date = fill.date;
  }
  return next === updates.length && !!balance && shares === balance.shares && cost === balance.cost;
}

export function validTrades(value: unknown, shares: number, cost: number, market: StockMarket, through: string,
  changes?: BalanceChange[]): value is HoldingTrade[] {
  if (!Array.isArray(value) || !value.length) return false;
  const seen = new Set<string>();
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
    if (row.executionId !== undefined) {
      const key = row.date + "/" + row.executionId;
      if (typeof row.executionId !== "string" || !/^[a-zA-Z0-9._-]{1,80}$/.test(row.executionId) || seen.has(key)) return false;
      seen.add(key);
    }
    last = row;
  }
  return validBalanceLedger(value, changes, shares, cost, through);
}

export function balanceUpdate(prior: StockHolding, shares: number, cost: number, date: string): TradeResult {
  const priorBalanceDate = !prior.trades?.length && !prior.balanceChanges?.length && prior.shares === shares
    ? holdingBasisDate(prior, prior.market ?? "CN") : undefined;
  const change = { date, afterTrades: prior.trades?.length ?? 0, before: prior.shares, priorCost: prior.cost, shares, cost,
    ...(priorBalanceDate ? { priorBalanceDate } : {}) };
  return { shares, cost, ...(prior.trades ? { trades: prior.trades } : {}),
    balanceChanges: [...(prior.balanceChanges ?? []), change] };
}

// Work through the current day's balance observations in order. A later cost
// correction must not hide a pending quantity or turn it into a netted fill.
export function pendingBalanceChange(holding: StockHolding) {
  const count = holding.trades?.length ?? 0;
  const changes = holding.balanceChanges;
  const latest = changes?.findLast(row => row.afterTrades === count && row.shares !== row.before);
  return latest && changes?.find(row => row.date === latest.date && row.afterTrades === count && row.shares !== row.before);
}

// The quantity and cost already include this fill. Only a user-confirmed
// opening balance or an existing ledger can establish the preceding shares.
function includedTrade(prior: StockHolding, draft: TradeDraft, shares: number, price: number,
  market: StockMarket, through: string): TradeResult {
  const trades = prior.trades ?? [];
  const changes = prior.balanceChanges ?? [];
  const gap = pendingBalanceChange(prior);
  const confirmed = trades.length > 0;
  const date = gap?.date ?? exchangeClock(market, new Date(prior.updatedAt)).date;
  if (draft.date !== date || (!gap && (confirmed || changes.length)))
    throw new Error("请核对当前余额对应的市场日期及成交流水顺序");
  const opening = parseHoldingInputs(draft.openingShares ?? "", draft.openingCost ?? "");
  if (!(confirmed && gap) && opening.error) throw new Error("隔夜余额 · " + opening.error);
  const before = confirmed && gap ? gap.before : opening.shares;
  const priorCost = confirmed && gap ? gap.priorCost : opening.cost;
  const target = gap ?? prior;
  if (gap && (gap.before !== before || gap.priorCost !== priorCost))
    throw new Error("隔夜股数或成本与待核对记录不符，不能用一笔成交覆盖其他差异");
  if (!(before > 0 && priorCost > 0) || Math.abs(target.shares - before) !== shares)
    throw new Error("请确认原持股和成本，成交股数须与余额差额一致。首次建仓请选择整笔补录");
  const priorBalanceDate = previousEquitySessions(market, draft.date, 1)[0];
  if (!confirmed && !priorBalanceDate) throw new Error("无法核对前一交易日，请核对成交日期");
  const fill: HoldingTrade = { date: draft.date, side: target.shares > before ? "buy" : "sell", before, priorCost, shares, price,
    ...(!confirmed ? { priorBalanceDate } : {}) };
  const balance = afterTrade(fill);
  const index = gap ? changes.indexOf(gap) : 0;
  const pending = changes.slice(0, index);
  if (balance.cost !== target.cost) pending.push({ date: draft.date, afterTrades: trades.length + 1,
    before: balance.shares, priorCost: balance.cost, shares: target.shares, cost: target.cost });
  for (const row of changes.slice(index + 1)) pending.push({ ...row, afterTrades: row.afterTrades + 1 });
  const next = [...trades, fill];
  const balanceChanges = pending.length ? pending : undefined;
  if (!validTrades(next, prior.shares, prior.cost, market, through, balanceChanges))
    throw new Error("请核对成交顺序、交易日期和原持仓成本");
  return { shares: prior.shares, cost: prior.cost, trades: next, balanceChanges };
}

export function recordTrade(prior: StockHolding | null | undefined, draft: TradeDraft, shares: number, price: number,
  market: StockMarket, now = new Date()): TradeResult {
  if (!Number.isInteger(shares) || shares <= 0 || shares > 1e12 || !Number.isFinite(price) || price <= 0 || price > 1e9)
    throw new Error("请输入有效的成交股数和价格");
  const through = exchangeClock(market, now).date;
  if (draft.mode === "included") {
    if (!prior) throw new Error("缺少已导入的持仓余额");
    return includedTrade(prior, draft, shares, price, market, through);
  }
  if (draft.mode === "balance") {
    if (prior?.trades && (shares !== prior.shares || price !== prior.cost)) throw new Error("已有流水，请选择加仓或减仓记录变动");
    if (prior && (shares !== prior.shares || price !== prior.cost)) return balanceUpdate(prior, shares, price, through);
    return { shares, cost: price, trades: prior?.trades, balanceChanges: prior?.balanceChanges };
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
  if (result.shares > 1e12 || !validTrades(trades, result.shares, result.cost, market, through, base?.balanceChanges))
    throw new Error("请核对成交日期、数量和价格，须按交易日顺序录入，不能晚于市场当天");
  return { ...result, trades, ...(base?.balanceChanges ? { balanceChanges: base.balanceChanges } : {}) };
}

// Cash-flow identity: ending inventory + sale proceeds − purchases − prior
// inventory at prior close. Only overnight shares receive ex-date cash.
export function attributeDay(holding: DayPosition & { shares: number }, date: string, price: number, previous: number, change: number) {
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
