import type { Candle, GuidePoint, IndicatorSet } from "./market.ts";
import { priorSignalVolume } from "./dailySignalInputs.ts";

export type GuideSetup = "超跌反弹" | "趋势回踩" | "放量突破" | "过热观察" | "动能转弱" | "放量破位";
type Inputs = Pick<IndicatorSet, "ma5" | "ma20" | "volumeMa5" | "rsi" | "bollLower" |
  "macdHist" | "k" | "d" | "nineTurn" | "atr14">;
type BenchmarkIssue = "missing" | "provisional";
type V3Guide = GuidePoint & { benchmarkIssue?: BenchmarkIssue };
export const v3CooldownBars = 3;

export function v3BenchmarkIssue(guide: V3Guide | null): BenchmarkIssue | null {
  return guide?.type === "buy" && guide.confidence === "watch" ? guide.benchmarkIssue ?? null : null;
}

// Return the broken level so an escalation can carry the same evidence as a formal S3.
export function v3BrokenLow(bars: readonly Candle[], i: number, volumeRatio: number) {
  if (i < 10 || !(volumeRatio >= 1.5) || !Number.isFinite(volumeRatio) || !(bars[i].close > 0)) return null;
  const low = Math.min(...bars.slice(i - 10, i).map(bar => bar.low));
  return bars[i].close < low ? low : null;
}

// Compare identical stock/benchmark endpoints. A missing session cannot be filled with a later quote.
function relativeContext(bars: Candle[], i: number, benchmark: Map<string, Candle>) {
  const start = bars[i - 20], end = bars[i];
  const from = benchmark.get(start.date), to = benchmark.get(end.date);
  if (!from || !to || from.provisional || to.provisional ||
      ![from.close, to.close, start.close, end.close].every(price => Number.isFinite(price) && price > 0)) return null;
  const market = (to.close / from.close - 1) * 100;
  const relative = (end.close / start.close - 1) * 100 - market;
  return { market, relative, label: `近20期基准 ${market.toFixed(1)}%，个股相对强度 ${relative.toFixed(1)} 个百分点` };
}

export function calculateV3Guides(
  bars: Candle[], v: Inputs, benchmark: readonly Candle[] = [],
  study: "daily" | "all-candidates" = "daily",
) {
  const byDate = new Map(benchmark.map(bar => [bar.date, bar]));
  const boundary = study === "all-candidates" ? bars.findIndex(bar => bar.provisional) : -1;
  const result: Array<V3Guide | null> = Array(bars.length).fill(null);
  const last = { buy: -Infinity, sell: -Infinity, b: -Infinity, s: -Infinity };
  for (let i = 20; i < bars.length; i++) {
    const bar = bars[i], prev = bars[i-1], ma = v.ma5[i], prevMa = v.ma5[i-1];
    const avg = priorSignalVolume(bars, i), rsi = v.rsi[i], prevRsi = v.rsi[i-1], lower = v.bollLower[i];
    if (ma == null || prevMa == null || !avg || !(bar.volume > 0) || !(bar.close > 0)) continue;
    const volume = bar.volume / avg;
    const history = bars.slice(i-20, i);
    const high = Math.max(...history.map(d => d.high));
    const rising = v.ma20[i] != null && v.ma20[i-5] != null && v.ma20[i]! > v.ma20[i-5]!;
    const weaker = v.macdHist[i] < v.macdHist[i-1] || (v.k[i] < v.d[i] && v.k[i-1] >= v.d[i-1]);
    const breakDown = v3BrokenLow(bars, i, volume) != null;
    const rollOver = prev.close >= prevMa && bar.close < ma && weaker;
    const nine = v.nineTurn[i];
    const hot = nine?.completed && nine.direction === "sell";
    const stretched = rsi != null && rsi >= 75 && (prevRsi == null || prevRsi < 75);
    const rsiTurn = prevRsi != null && rsi != null && prevRsi <= 35 && rsi > prevRsi;
    const lowerTurn = lower != null && bar.low <= lower && bar.close > bar.open;
    const regain = prev.close <= prevMa && bar.close > ma;
    const momentum = v.macdHist[i] > v.macdHist[i-1] || (v.k[i] > v.d[i] && v.k[i-1] <= v.d[i-1]);
    const breakout = bar.close > high && volume >= 1.5;
    const pullback = rising && prev.volume < (priorSignalVolume(bars, i - 1) ?? 0) && regain && bar.close > v.ma20[i]!;
    const rebound = (rsiTurn || lowerTurn) && ((rsiTurn && lowerTurn) || regain || momentum);
    let guide: V3Guide | null = null;
    const volumeLabel = `量比 ${volume.toFixed(2)}（对前5期均量）`;
    if (breakDown || rollOver) {
      guide = breakDown
        ? { type: "sell", setup: "放量破位", confidence: "risk", score: 3, reasons: ["放量破位", "收盘跌破此前10期低点", volumeLabel] }
        : { type: "sell", setup: "动能转弱", confidence: "risk", score: 2, reasons: ["动能转弱", "跌破MA5且MACD柱回落或KDJ死叉"] };
    } else if (breakout || pullback || rebound) {
      const setup = breakout ? "放量突破" : pullback ? "趋势回踩" : "超跌反弹";
      const context = relativeContext(bars, i, byDate);
      const provisional = byDate.get(bar.date)?.provisional || byDate.get(bars[i-20].date)?.provisional;
      const reasons: string[] = [setup];
      if (breakout) reasons.push("收盘突破此前20期高点");
      else if (pullback) reasons.push("MA20上行，前期缩量后重新站上MA5");
      else {
        if (rsiTurn) reasons.push("RSI超卖回升");
        if (lowerTurn) reasons.push("BOLL下轨承接");
        if (regain) reasons.push("站回MA5");
        if (momentum) reasons.push("MACD柱回升或KDJ金叉");
      }
      reasons.push(volumeLabel, context?.label ?? (provisional ? "同期基准未定稿，强度未核验" : "缺少同期基准，强度未核验"));
      const atr = v.atr14[i];
      if (atr != null) reasons.push(`ATR占收盘 ${(100 * atr / bar.close).toFixed(1)}%`);
      const strong = context != null && context.relative > 0;
      const weakMarket = context != null && context.market < 0 && !strong;
      // Keep trend candidates visible without promoting them to scored signals.
      const observe = study === "daily" && setup !== "超跌反弹";
      const forming = boundary >= 0 && i >= boundary;
      const watch = !context || forming || observe || volume < 1 || (setup === "超跌反弹" ? weakMarket : !strong);
      if (observe) reasons.push("研究候选，仅作观察");
      if (forming) reasons.push("个股日 K 尚未定稿");
      if (volume < 1) reasons.push("量能不足");
      if (weakMarket) reasons.push("基准下跌且未跑赢");
      else if (context && setup !== "超跌反弹" && !strong) reasons.push("相对强度未达标");
      guide = { type: "buy", setup, confidence: watch ? "watch" : "confirmed",
        score: watch ? 2 : 3 + Number(strong) + Number(volume >= 1.5), reasons };
      if (!context) guide.benchmarkIssue = provisional ? "provisional" : "missing";
    } else if (hot || stretched) {
      guide = { type: "sell", setup: "过热观察", confidence: "watch", score: 1,
        reasons: ["过热观察", hot ? "上涨九转完成" : "RSI上穿75"] };
    }
    if (!guide) continue;
    const key = guide.confidence === "watch" ? (guide.type === "buy" ? "b" : "s") : guide.type;
    if (i - last[key] < v3CooldownBars || i - last[guide.type] < v3CooldownBars) continue;
    result[i] = guide;
    last[key] = i;
  }
  return result;
}
