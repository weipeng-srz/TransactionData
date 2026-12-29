import { buildDailyTradesCsv } from "../../lib/dailyTrades.ts";
import { parsePivotFile } from "../../lib/tradePivot.ts";

export function pivotSample() {
  return ["600000", "000001"].map((code, symbol) => {
    const request = { code, date: "2026-12-22", name: symbol ? "样本乙" : "样本甲", previousClose: null };
    const trades = Array.from({ length: 243 }, (_, i) => {
      const minute = i === 0 ? 565 : i <= 120 ? 569 + i : i <= 238 ? 659 + i : [900, 901, 905, 930][i - 239];
      const time = String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0") + ":00";
      const price = 10 + symbol * 3;
      const volumeLots = i % 17 === 0 ? 5400 : i % 11 === 0 ? 3050 : 80 + (i * 67) % 1800;
      return { time, price, volumeLots, priceChange: null, amount: price * volumeLots * 100,
        sideCode: i % 7 === 0 ? "M" : (i + symbol) % 5 < 3 ? "B" : "S", tradeCount: null };
    });
    const csv = buildDailyTradesCsv(request, {
      code, trades, previousClose: null, recordKind: "aggregate", source: "TrendSight 模拟样本",
      granularity: "合成切片", amountBasis: "模拟金额", tradeCountBasis: "未提供",
    });
    return parsePivotFile(csv, "模拟样本");
  });
}
