import type { ScreenerMarket, ScreenerStrategyEvidence } from "./screenerTypes.ts";

export type StrategySample = { security: string; date: string; return1: number; return3: number; mfe3: number; mae3: number };
export type StrategySamples = Record<string, StrategySample[]>;

export function summarizeStrategySamples(market: ScreenerMarket, samples: StrategySamples, historyWindowDays = 90): ScreenerStrategyEvidence[] {
  const order = market === "CN" ? ["趋势突破", "放量上涨"] : ["Momentum", "突破新高", "Gap Up", "放量上涨", "强势股"];
  return order.flatMap((strategy) => {
    const values = samples[strategy] ?? [];
    if (!values.length) return [];
    return [{
      strategy,
      sampleSize: values.length,
      securityCount: new Set(values.map((item) => item.security)).size,
      firstEvent: values.reduce((earliest, item) => item.date < earliest ? item.date : earliest, values[0].date),
      lastEvent: values.reduce((latest, item) => item.date > latest ? item.date : latest, values[0].date),
      winRate1D: round(values.filter((item) => item.return1 > 0).length / values.length * 100, 1),
      medianReturn1D: round(median(values.map((item) => item.return1)), 2),
      averageReturn3D: round(average(values.map((item) => item.return3)), 2),
      averageMfe3D: round(average(values.map((item) => item.mfe3)), 2),
      averageMae3D: round(average(values.map((item) => item.mae3)), 2),
      window: `本次候选证券近 ${historyWindowDays} 个交易日`,
      methodology: "滚动识别同一规则信号，统计触发后的未扣费收益，单样本按正负50%缩尾；属于当前候选样本验证，不等同全市场回测。",
    }];
  });
}

function average(values: number[]): number { return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0; }
function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : average([sorted[middle - 1], sorted[middle]]);
}
function round(value: number, digits: number): number { const factor = 10 ** digits; return Math.round(value * factor) / factor; }

// A historical event belongs to exactly one scored security and trading date per strategy.
export function validStrategySamples(samples: StrategySamples, scored: ReadonlySet<string>, through: string, market: ScreenerMarket = "US") {
  if (!samples || typeof samples !== "object" || Array.isArray(samples)) return false;
  return Object.entries(samples).every(([name, events]) => {
    const seen = new Set<string>();
    return (market === "CN" ? ["趋势突破", "放量上涨"] : ["Momentum", "突破新高", "Gap Up", "放量上涨", "强势股"]).includes(name)
      && Array.isArray(events) && events.every(event => {
        if (!event || !scored.has(event.security) || !/^\d{4}-\d\d-\d\d$/.test(event.date)
          || !Number.isFinite(Date.parse(event.date)) || !new Date(event.date).toISOString().startsWith(event.date)
          || !through || event.date > through
          || ![event.return1, event.return3, event.mfe3, event.mae3].every(n => Number.isFinite(n) && Math.abs(n) <= 50)
          || event.mfe3 < 0 || event.mae3 > 0) return false;
        const key = event.security + "|" + event.date;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  });
}
