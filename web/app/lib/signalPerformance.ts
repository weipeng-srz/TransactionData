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
  dailyIssue?: "unfinished" | "provisional" | "volume" | "close";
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

function dailyPath(path: Candle[], truncated: boolean): Pick<SignalSample, "outcome" | "dailyIssue"> {
  if (path.length < 11) return { outcome: null, dailyIssue: truncated ? "provisional" : "unfinished" };
  if (path.some(row => !Number.isFinite(row.volume) || row.volume <= 0)) return { outcome: null, dailyIssue: "volume" };
  const outcome = observedPath(path.map(row => row.close), path[10].date);
  return outcome ? { outcome } : { outcome: null, dailyIssue: "close" };
}

export function dailySignalSamples(candles: Candle[], guides: Array<GuidePoint | null>, market: StockMarket): SignalSample[] {
  const boundary = candles.findIndex(row => row.provisional);
  const final = boundary < 0 ? candles : candles.slice(0, boundary);
  return collectGuideSignals(guides.slice(0, final.length)).flatMap(({ index, guide }) => {
    if (guide.type !== "buy" || !Number.isInteger(guide.score) || guide.score < 3) return [];
    const path = final.slice(index, index + 11);
    return [{
      date: path[0].date, market, score: guide.score, industry: "", volatility: trailingVolatility(final, index),
      ...dailyPath(path, boundary >= 0),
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

type SettlementDay = { endDate: string; count: number; wins: number };

// At a tie on the oldest included date, split the remaining weight evenly
// across that entire day's observations. No ticker or input order wins a tie.
function priorWinRate(days: SettlementDay[], cursor: number) {
  let count = 0;
  let wins = 0;
  for (let i = cursor - 1; i >= 0 && count < 20; i--) {
    const day = days[i];
    const weight = Math.min(day.count, 20 - count);
    wins += day.wins * weight / day.count;
    count += weight;
  }
  return count >= 5 ? wins / count : null;
}

function validateGroup(samples: SignalSample[]) {
  const missing = { unfinished: 0, provisional: 0, volume: 0, close: 0, date: 0 };
  const completed = samples.flatMap(({ date, outcome, dailyIssue }) => {
    if (dailyIssue) missing[dailyIssue]++;
    if (outcome && outcome.endDate < date) missing.date++;
    return outcome && outcome.endDate >= date ? [{ date, outcome }] : [];
  });
  // Canonical addition order keeps even floating-point means and Brier scores reproducible.
  completed.sort((a, b) => a.date.localeCompare(b.date) || a.outcome.returnPct - b.outcome.returnPct);
  const settled = completed.map(row => row.outcome).sort((a, b) => a.endDate.localeCompare(b.endDate));
  const days: SettlementDay[] = [];
  for (const { endDate, returnPct } of settled) {
    if (days.at(-1)?.endDate !== endDate) days.push({ endDate, count: 0, wins: 0 });
    const day = days[days.length - 1];
    day.count++;
    if (returnPct > 0) day.wins++;
  }
  const validation: Outcome[] = [];
  let cursor = 0;
  let squaredError = 0;
  for (const { date, outcome } of completed) {
    // Freeze before the session, including for minute observations settling today.
    while (cursor < days.length && days[cursor].endDate < date) cursor++;
    const probability = priorWinRate(days, cursor);
    if (probability == null) continue;
    squaredError += (probability - Number(outcome.returnPct > 0)) ** 2;
    validation.push(outcome);
  }
  return {
    total: samples.length, missing, all: metrics(settled), validation: metrics(validation),
    brier: validation.length ? squaredError / validation.length : null,
  };
}

export function summarizeSignalPerformance(samples: SignalSample[], breakdown: Breakdown) {
  const groups = new Map<string, SignalSample[]>();
  for (const sample of samples) {
    const dimension = breakdown === "score" ? "" : " · " + (sample[breakdown] || "未知");
    const score = sample.score >= 6 ? "6+" : sample.score;
    const key = (sample.market === "CN" ? "A 股" : "美股") + " B" + score + dimension;
    const group = groups.get(key) ?? [];
    group.push(sample);
    groups.set(key, group);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
    .map(([name, group]) => ({ name, ...validateGroup(group) }));
}
