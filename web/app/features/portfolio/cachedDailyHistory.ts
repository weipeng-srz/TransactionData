import { readCachedText } from "../../lib/browserCache.ts";
import { parseCnStockCode } from "../../lib/cnMarketValidation.ts";
import { parseCsvRecords } from "../../lib/csv.ts";
import { equitySessionClose } from "../../lib/equitySessions.ts";
import { readHoldingDailyHistory } from "../../lib/holdingDailyLevels.ts";
import { parseMarketCsv } from "../../lib/market.ts";
import { exchangeClock } from "../../lib/quoteEvidence.ts";
import { createRequestDeadline } from "../../lib/requestDeadline.ts";
import { usStockSymbolPattern, type StockMarket } from "../../lib/security.ts";

function parseDailyEntry(text: string, cachedAt: string, code: string, market: StockMarket) {
  const dataset = parseMarketCsv(text);
  if (dataset.skipped || dataset.codes.length !== 1 || dataset.codes[0] !== code) return;
  const source = `${market === "US" ? "新浪美股" : "新浪公开行情"} · ${dataset.dataLevel}`;
  const history = readHoldingDailyHistory(dataset, code, market, source, cachedAt, text);
  // Each accepted daily bar accounts for four distinct synthetic OHLC points.
  if (history.priceBasis !== "不复权" || history.bars.size * 4 !== dataset.rows.length || !history.observedAt) return;
  const [metadata] = parseCsvRecords(text.split(/\r?\n/, 1)[0]);
  const stamps = metadata.filter(cell => cell.startsWith("采集时间="));
  if (stamps.length !== 1) return;
  if (market === "CN") {
    // The exchange clock is second-resolution. Keep the provider's ISO milliseconds here.
    if (Date.parse(stamps[0].slice("采集时间=".length)) > Date.parse(cachedAt)) return;
  } else {
    const receipt = exchangeClock(market, new Date(cachedAt));
    if (history.observedAt > `${receipt.date} ${receipt.time}`) return;
  }
  const observedDate = history.observedAt.slice(0, 10);
  if (history.dataAt > observedDate || Object.keys(dataset.dailyContexts).some(date => date > observedDate)) return;
  for (const date of history.bars.keys()) {
    // Long detail histories extend beyond the supported holiday calendars.
    const close = equitySessionClose(market, date);
    if (close === null || (close === undefined && [0, 6].includes(new Date(date).getUTCDay()))) return;
  }
  return history;
}

export async function readCachedPortfolioDailyHistory(code: string, market: StockMarket) {
  if (!code || (market === "CN" ? parseCnStockCode(code) !== code : !usStockSymbolPattern.test(code))) return;
  const endpoint = market === "US" ? "/api/us-stock-data" : "/api/local-stock-data";
  // A stalled or damaged detail CSV must not discard a valid portfolio entry, or vice versa.
  const deadline = createRequestDeadline(undefined, 2_000);
  try {
    const entries = await Promise.allSettled([1250, 180].map(async (days) => {
      const payload = { code, days, ...(market === "CN" ? { kind: "stock" } : {}) };
      const entry = await deadline.run(() => readCachedText(endpoint, payload));
      return entry && parseDailyEntry(entry.text, entry.cachedAt, code, market);
    }));
    return entries.flatMap(entry => entry.status === "fulfilled" && entry.value ? [entry.value] : [])
      .sort((left, right) => Math.min(21, right.bars.size) - Math.min(21, left.bars.size)
        || right.dataAt.localeCompare(left.dataAt) || right.observedAt.localeCompare(left.observedAt))[0];
  } finally {
    deadline.dispose();
  }
}
