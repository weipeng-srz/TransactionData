import { readCachedText } from "../../lib/browserCache.ts";
import { readHoldingDailyHistory } from "../../lib/holdingDailyLevels.ts";
import { parseMarketCsv } from "../../lib/market.ts";
import type { StockMarket } from "../../lib/security.ts";

export async function readCachedPortfolioDailyHistory(code: string, market: StockMarket) {
  const endpoint = market === "US" ? "/api/us-stock-data" : "/api/local-stock-data";
  // The longer entry is written by the security detail, the shorter by the portfolio.
  const entries = await Promise.all([1250, 180].map((days) => readCachedText(endpoint, {
    code, days, ...(market === "CN" ? { kind: "stock" } : {}),
  })));
  return entries.flatMap((entry) => {
    if (!entry) return [];
    const dataset = parseMarketCsv(entry.text);
    if (dataset.codes[0] !== code) return [];
    const source = `${market === "US" ? "新浪美股" : "新浪公开行情"} · ${dataset.dataLevel}`;
    const history = readHoldingDailyHistory(dataset, code, market, source, entry.cachedAt, entry.text);
    return history.priceBasis === "不复权" && history.bars.size && history.observedAt ? [history] : [];
  }).sort((left, right) => Math.min(21, right.bars.size) - Math.min(21, left.bars.size)
    || right.dataAt.localeCompare(left.dataAt) || right.observedAt.localeCompare(left.observedAt))[0];
}
