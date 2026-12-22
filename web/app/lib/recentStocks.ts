import { cnStockCodePattern, isUSStockSymbol, normalizeUSSymbol, stockStorageKey, type StockMarket, type StockCurrency } from "./security.ts";

type RecentStock = {
  code: string;
  name: string;
  market?: StockMarket;
  currency?: StockCurrency;
  queriedAt: number;
};

export const recentStocksStorageKey = "ticklens.recent-stocks.v1";
const maxRecentStocks = 20;

function parseRecentStocks(value: unknown): RecentStock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const stock = item as Partial<RecentStock>;
    const market: StockMarket = stock.market === "US" ? "US" : "CN";
    const code = market === "US" ? normalizeUSSymbol(stock.code) : String(stock.code ?? "").trim();
    const name = String(stock.name ?? "").trim();
    const queriedAt = Number(stock.queriedAt);
    if (!(market === "US" ? isUSStockSymbol(code) : cnStockCodePattern.test(code)) || !name || !Number.isFinite(queriedAt)) return [];
    return [market === "US" ? { code, name, market, currency: "USD" as const, queriedAt } : { code, name, queriedAt }];
  }).slice(0, maxRecentStocks);
}

export function mergeRecentStocks(server: string, local: string): string {
  const parse = (raw: string) => {
    const value = JSON.parse(raw);
    const stocks = parseRecentStocks(value);
    if (!Array.isArray(value) || stocks.length !== value.length) throw new Error("最近浏览记录格式异常");
    return stocks;
  };
  const newest = new Map<string, RecentStock>();
  for (const stock of [...parse(server), ...parse(local)]) {
    const key = stockStorageKey(stock);
    const previous = newest.get(key);
    if (!previous || stock.queriedAt > previous.queriedAt) newest.set(key, stock);
  }
  return JSON.stringify([...newest.values()].sort((a, b) => b.queriedAt - a.queriedAt).slice(0, maxRecentStocks));
}
