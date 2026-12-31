import { calculateHoldingMetrics, maxHoldings, portfolioIdentity, validPortfolioTime, type HoldingsCsvImport, type StockHoldings } from "./holdings.ts";
import { attributeDay } from "./holdingTrades.ts";
import { provisionalProfitReason, type ProfitEvidence } from "./quoteEvidence.ts";
import {
  currencyOf,
  marketOf,
  stockStorageKey,
  type StockCurrency,
  type StockMarket,
} from "./security.ts";

export type WatchlistStock = {
  code: string;
  name: string;
  market?: StockMarket;
  currency?: StockCurrency;
  addedAt: string;
};

type PortfolioAmounts = {
  costValue: number;
  marketValue: number;
  profit: number;
  profitPct: number;
  dayProfit: number | null;
  dayDate?: string;
};

export type CurrencyPortfolioTotals = PortfolioAmounts & {
  pricedCost: number;
  priced: number;
  missing: string[];
};

export type PortfolioTotals = PortfolioAmounts & {
  tracked: number;
  positioned: number;
  byCurrency: Record<StockCurrency, CurrencyPortfolioTotals>;
};

export const maxWatchlistSize = 50;

export function planHoldingImport(csv: HoldingsCsvImport, holdings: StockHoldings, watchlist: WatchlistStock[]) {
  const rejected = [...(csv.rejected ?? [])];
  const watched = new Set(watchlist.map(stockStorageKey));
  const available = Math.max(0, maxWatchlistSize - watched.size);
  let slots = Math.max(0, maxHoldings - Object.keys(holdings).length);
  const rows = csv.stocks.flatMap((stock) => {
    const key = stockStorageKey(stock);
    if (csv.conflicts?.[key] || csv.blockedKeys?.includes(key)) return [];
    const previous = holdings[key];
    if (!previous && !slots) {
      rejected.push(`${key}：已达到 ${maxHoldings} 只持仓上限`);
      return [];
    }
    if (!previous) slots--;
    return [{ key, stock, previous, holding: csv.holdings[key] }];
  });
  const candidates = rows.filter(({ key }) => !watched.has(key));
  return {
    rows, rejected, available, additions: rows.filter(({ previous }) => !previous).length,
    watch: candidates.slice(0, available), skipped: candidates.slice(available),
  };
}

export function parseWatchlist(value: unknown): WatchlistStock[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const stocks: WatchlistStock[] = [];

  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const item = candidate as Partial<WatchlistStock>;
    const identity = portfolioIdentity(item);
    if (!identity) continue;
    const { code, market, currency } = identity;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const addedAt = item.addedAt;
    if (
      !name
      || name.length > 40
      || !validPortfolioTime(addedAt)
      || seen.has(stockStorageKey({ code, market }))
    ) continue;
    seen.add(stockStorageKey({ code, market }));
    stocks.push(market === "US" ? { code, name, market, currency, addedAt } : { code, name, addedAt });
    if (stocks.length >= maxWatchlistSize) break;
  }
  return stocks;
}

export function upsertWatchlistStock(current: WatchlistStock[], stock: WatchlistStock): WatchlistStock[] {
  const normalized = parseWatchlist([stock])[0];
  if (!normalized) return current;
  const key = stockStorageKey(normalized);
  return [normalized, ...current.filter((item) => stockStorageKey(item) !== key)].slice(0, maxWatchlistSize);
}

/** Rendering may skip legacy invalid rows. Never persist a truncated view as the new list. */
export function readWatchlistForEdit(raw: string | null): WatchlistStock[] {
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    const stocks = parseWatchlist(value);
    if (Array.isArray(value) && stocks.length === value.length) return stocks;
  } catch { /* Return the same recovery message without including personal data. */ }
  throw new Error("自选记录不完整，未写入。请先备份并核对账户数据。");
}

export function prepareWatchlistAddition(raw: string | null, stock: WatchlistStock) {
  const current = readWatchlistForEdit(raw);
  const existed = current.some((item) => stockStorageKey(item) === stockStorageKey(stock));
  if (!existed && current.length >= maxWatchlistSize) throw new Error("自选已满，请移出一只后再添加。");
  const updated = upsertWatchlistStock(current, stock);
  if (updated === current) throw new Error("证券记录无效，未加入自选。");
  return { updated, existed };
}

// Positions remain visible even when the security is not on the watchlist.
// Do not apply the watchlist's 50-item cap to the independently stored holdings.
export function buildPortfolioStocks(watchlist: WatchlistStock[], holdings: StockHoldings): WatchlistStock[] {
  const stocks = watchlist.map(stock => {
    const name = holdings[stockStorageKey(stock)]?.name;
    return name && name !== stock.name ? { ...stock, name } : stock;
  });
  const seen = new Set(stocks.map(stockStorageKey));
  for (const holding of Object.values(holdings)) {
    const key = stockStorageKey(holding);
    if (seen.has(key)) continue;
    seen.add(key);
    stocks.push({
      code: holding.code,
      name: holding.name || holding.code,
      ...(marketOf(holding) === "US" ? { market: "US" as const, currency: "USD" as const } : {}),
      addedAt: holding.updatedAt,
    });
  }
  return stocks;
}

export function calculatePortfolioTotals(
  watchlist: WatchlistStock[],
  holdings: StockHoldings,
  quotes: Record<string, ProfitEvidence & { price?: number | null; change?: number | null; date?: string; quoteRefreshFailed?: boolean }>,
): PortfolioTotals {
  let positioned = 0;
  const byCurrency: Record<StockCurrency, CurrencyPortfolioTotals> = {
    CNY: { costValue: 0, marketValue: 0, profit: 0, profitPct: 0, dayProfit: 0, pricedCost: 0, priced: 0, missing: [] },
    USD: { costValue: 0, marketValue: 0, profit: 0, profitPct: 0, dayProfit: 0, pricedCost: 0, priced: 0, missing: [] },
  };

  const portfolioStocks = buildPortfolioStocks(watchlist, holdings);
  for (const stock of portfolioStocks) {
    const key = stockStorageKey(stock);
    const holding = holdings[key];
    if (!holding) continue;
    positioned += 1;
    const quote = quotes[key];
    const currency = currencyOf(stock);
    const currencyTotals = byCurrency[currency];
    currencyTotals.costValue += holding.shares * holding.cost;
    const metrics = calculateHoldingMetrics(holding.shares, holding.cost, quote?.price && quote.price > 0 ? quote.price : null);
    if (!metrics) {
      currencyTotals.missing.push(stock.code);
      currencyTotals.dayProfit = null;
      continue;
    }
    currencyTotals.priced++;
    currencyTotals.pricedCost += metrics.costValue;
    currencyTotals.marketValue += metrics.marketValue;
    currencyTotals.profit += metrics.profit;
    if (quote?.date && !quote.quoteRefreshFailed && !provisionalProfitReason(quote) && quote.change != null && Number.isFinite(quote.change)
      && (!currencyTotals.dayDate || currencyTotals.dayDate === quote.date) && currencyTotals.dayProfit != null) {
      currencyTotals.dayDate = quote.date;
      const attribution = attributeDay(holding, quote.date, quote.price!, quote.price! - quote.change, quote.change);
      currencyTotals.dayProfit = attribution ? currencyTotals.dayProfit + attribution.profit : null;
    } else currencyTotals.dayProfit = null;
  }

  for (const totals of Object.values(byCurrency)) {
    totals.profitPct = totals.pricedCost > 0 ? (totals.profit / totals.pricedCost) * 100 : 0;
  }
  const { costValue, marketValue, profit, profitPct, dayProfit } = byCurrency.CNY;
  return { tracked: portfolioStocks.length, positioned, costValue, marketValue, profit, profitPct, dayProfit, byCurrency };
}

export function convertPortfolioTotalsToCny(
  totals: Record<StockCurrency, PortfolioAmounts & { pricedCost?: number }>,
  usdCny: number,
): PortfolioAmounts | null {
  if (!Number.isFinite(usdCny) || usdCny <= 0 || usdCny >= 20) return null;
  const costValue = totals.CNY.costValue + totals.USD.costValue * usdCny;
  const pricedCost = (totals.CNY.pricedCost ?? totals.CNY.costValue) + (totals.USD.pricedCost ?? totals.USD.costValue) * usdCny;
  const marketValue = totals.CNY.marketValue + totals.USD.marketValue * usdCny;
  const profit = totals.CNY.profit + totals.USD.profit * usdCny;
  const active = Object.values(totals).filter(item => item.costValue > 0);
  const dayProfit = active.length && active.every(item => item.dayDate && item.dayDate === active[0].dayDate && item.dayProfit != null)
    ? (totals.CNY.dayProfit ?? 0) + (totals.USD.dayProfit ?? 0) * usdCny : null;
  return {
    costValue,
    marketValue,
    profit,
    profitPct: pricedCost > 0 ? (profit / pricedCost) * 100 : 0,
    dayProfit,
  };
}
