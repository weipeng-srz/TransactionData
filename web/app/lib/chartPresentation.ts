import type { Candle, IndicatorSet, LowerIndicator } from "./market.ts";
import type { RealtimeGuidePoint } from "./realtimeSignals.ts";
import type { ChartEvent } from "./research.ts";

export function candleTones(candle?: Pick<Candle, "open" | "close" | "changePct">) {
  const tone = (value: number) => !value || !Number.isFinite(value) ? "is-flat" : value > 0 ? "is-up" : "is-down";
  return {
    body: tone(candle ? candle.close - candle.open : 0),
    returnPct: tone(candle?.changePct ?? 0),
  };
}

// Match the axis, reference lines and series to the same vertical scale.
export function lowerAxisTicks(values: number[], top: number, bottom: number, min: number, max: number) {
  const ticks: Array<{ value: number; y: number }> = [];
  // These scales put the alert thresholds between the two conventional bounds.
  for (const value of [...values.slice(1, -1), values[0], values[values.length - 1]]) {
    const y = top + ((max - value) / (max - min)) * (bottom - top);
    if (ticks.every((tick) => Math.abs(tick.y - y) >= 14)) ticks.push({ value, y });
  }
  return ticks.sort((a, b) => a.y - b.y);
}

export const oscillatorSeries = {
  KDJ: [
    { key: "k", label: "K", color: "ma5" },
    { key: "d", label: "D", color: "ma10" },
    { key: "j", label: "J", color: "ma20" },
  ],
  RSI: [{ key: "rsi", label: "RSI", color: "ma10" }],
} as const;

export function oscillatorReadings(indicators: IndicatorSet, indicator: LowerIndicator, index: number) {
  if (indicator !== "RSI" && indicator !== "KDJ") return [];
  return oscillatorSeries[indicator].map(({ key, label, color }) => {
    // K and D are seeded from 50 for the signal engine. Wait for all nine
    // observations before publishing a complete KDJ window in chart or CSV.
    const value = indicator === "KDJ" && index < 8 ? null : indicators[key][index];
    return { label, color, value: value != null && Number.isFinite(value) ? value : null };
  });
}

// The first item anchors each group. Comparing with the previous item would
// collapse an arbitrarily long dense sequence into one marker at the far left.
function groupMarkers<T extends { x: number }>(items: T[], spacing: number) {
  const groups: Array<{ x: number; items: T[] }> = [];
  for (const item of items) {
    const previous = groups.at(-1);
    if (previous && item.x - previous.x < spacing) previous.items.push(item);
    else groups.push({ x: item.x, items: [item] });
  }
  return groups;
}

export function chartEventGroups(
  visible: { date: string }[], events: Map<string, ChartEvent[]>, width: number,
) {
  const plotWidth = Math.max(1, width - 12 - (width < 420 ? 68 : 82));
  return groupMarkers(visible.flatMap(({ date }, offset) => {
    if (visible[offset - 1]?.date === date) return [];
    const x = 12 + (offset + 0.5) * plotWidth / visible.length;
    return (events.get(date) ?? []).map(event => ({ x, offset, event }));
  }), 26);
}

export function minuteGuideState(guide: RealtimeGuidePoint) {
  return guide.provisional ? "形成中" : guide.confidence === "watch" ? "观察" : "已确认";
}

export function minuteGuideGroups(
  entries: { index: number; candle: { time: string; low: number; high: number } }[],
  guides: (RealtimeGuidePoint | null)[],
  plot: { x: (i: number) => number; y: (v: number) => number; top: number; priceBottom: number },
) {
  // Keep opposite directions distinct. Place sell groups above all their
  // highs and buy groups below all their lows, never at a synthetic time.
  return (["sell", "buy"] as const).flatMap(side => {
    const buy = side === "buy";
    const matches = entries.flatMap(({ index, candle }, i) => {
      const guide = guides[index];
      return guide?.type === side ? [{ x: plot.x(i), y: plot.y(buy ? candle.low : candle.high),
        index, time: candle.time, guide, state: minuteGuideState(guide) }] : [];
    });
    return groupMarkers(matches, 40).map(({ x, items }) => {
      const ys = items.map(item => item.y);
      const y = buy ? Math.min(plot.priceBottom - 13, Math.max(...ys) + 20)
        : Math.max(plot.top + 13, Math.min(...ys) - 20);
      const state = items.every(item => item.state === items[0].state) ? items[0].state : "混合";
      return { side, x, y, items, state };
    });
  }).sort((a, b) => a.x - b.x);
}

// The same definitions drive the plotted lines and the matching live legend.
export const chartLines = [
  { layer: "ma5", key: "ma5", label: "MA5", color: "ma5", dashed: false },
  { layer: "ma10", key: "ma10", label: "MA10", color: "ma10", dashed: false },
  { layer: "ma20", key: "ma20", label: "MA20", color: "ma20", dashed: false },
  { layer: "ema", key: "ema12", label: "EMA12", color: "ema12", dashed: true },
  { layer: "ema", key: "ema26", label: "EMA26", color: "ema26", dashed: true },
  { layer: "boll", key: "bollUpper", label: "BOLL 上轨", color: "boll", dashed: true },
  { layer: "boll", key: "bollMid", label: "中轨", color: "bollMid", dashed: false },
  { layer: "boll", key: "bollLower", label: "下轨", color: "boll", dashed: true },
  { layer: "vwap", key: "vwap", label: "VWAP", color: "vwap", dashed: true },
] as const;
