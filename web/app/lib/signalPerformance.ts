import type { Candle, GuidePoint } from "./market.ts";
import { collectGuideSignals } from "./research.ts";
import type { StockMarket } from "./security.ts";

type Outcome = { endDate: string; returnPct: number; drawdownPct: number };
export type SignalSample = {
  market: StockMarket;
  date: string;
  score: number;
  industry: string;
  volatility: string;
  outcome: Outcome | null;
};
export type Breakdown = "score" | "industry" | "volatility";

// The running peak must precede the trough. No intrabar high/low ordering is assumed.
export function observedPath(prices: number[], endDate: string): Outcome | null {
  if (prices.length < 2 || prices.some(price => !Number.isFinite(price) || price <= 0)) return null;
  let peak = prices[0];
  let drawdownPct = 0;
  for (const price of prices) {
    peak = Math.max(peak, price);
    drawdownPct = Math.min(drawdownPct, (price / peak - 1) * 100);
  }
  return { endDate, returnPct: (prices[prices.length - 1] / prices[0] - 1) * 100, drawdownPct };
}

function trailingVolatility(candles: Candle[], index: number) {
  if (index < 20) return "";
  const closes = candles.slice(index - 20, index + 1).map(row => row.close);
  if (closes.some(value => !Number.isFinite(value) || value <= 0)) return "";
  const changes = closes.slice(1).map((close, i) => close / closes[i] - 1);
  const mean = changes.reduce((sum, r) => sum + r, 0) / changes.length;
  const deviation = Math.sqrt(changes.reduce((sum, r) => sum + (r - mean) ** 2, 0) / changes.length);
  return deviation >= 0.02 ? "波动 ≥ 2%" : "波动 < 2%";
}

export function dailySignalSamples(candles: Candle[], guides: Array<GuidePoint | null>, market: StockMarket): SignalSample[] {
  const boundary = candles.findIndex(row => row.provisional);
  const final = boundary < 0 ? candles : candles.slice(0, boundary);
  return collectGuideSignals(guides.slice(0, final.length)).flatMap(({ index, guide }) => {
    if (guide.type !== "buy" || ![3, 4, 5].includes(guide.score)) return [];
    const path = final.slice(index, index + 11);
    return [{
      date: path[0].date, market, score: guide.score, industry: "", volatility: trailingVolatility(final, index),
      outcome: path.length === 11 && path.every(row => row.volume > 0)
        ? observedPath(path.map(row => row.close), path[10].date) : null,
    }];
  });
}

function metrics(rows: Outcome[]) {
  const count = rows.length;
  return {
    count,
    mean: count ? rows.reduce((sum, row) => sum + row.returnPct, 0) / count : null,
    winRate: count ? rows.filter(row => row.returnPct > 0).length * 100 / count : null,
    worstDrawdown: count ? rows.reduce((worst, row) => Math.min(worst, row.drawdownPct), 0) : null,
  };
}

// A day's forecasts are frozen before that session. Outcomes closing today
// or later cannot participate, even when the signal itself is much older.
function validateGroup(samples: SignalSample[]) {
  const completed = samples.flatMap(({ date, outcome }) => outcome ? [{ date, outcome }] : [])
    .sort((a, b) => a.date.localeCompare(b.date));
  const settled = completed.map(row => row.outcome).sort((a, b) => a.endDate.localeCompare(b.endDate));
  const validation: Outcome[] = [];
  let cursor = 0;
  let squaredError = 0;
  for (const { date, outcome } of completed) {
    while (cursor < settled.length && settled[cursor].endDate < date) cursor++;
    if (cursor < 5) continue;
    const prior = settled.slice(Math.max(cursor - 20, 0), cursor);
    const probability = prior.filter(row => row.returnPct > 0).length / prior.length;
    squaredError += (probability - Number(outcome.returnPct > 0)) ** 2;
    validation.push(outcome);
  }
  return {
    total: samples.length, all: metrics(settled), validation: metrics(validation),
    brier: validation.length ? squaredError / validation.length : null,
  };
}

export function summarizeSignalPerformance(samples: SignalSample[], breakdown: Breakdown) {
  const groups = new Map<string, SignalSample[]>();
  for (const sample of samples) {
    const dimension = breakdown === "score" ? "" : " · " + (sample[breakdown] || "未知");
    const key = (sample.market === "CN" ? "A 股" : "美股") + " B" + sample.score + dimension;
    const group = groups.get(key) ?? [];
    group.push(sample);
    groups.set(key, group);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
    .map(([name, group]) => ({ name, ...validateGroup(group) }));
}
