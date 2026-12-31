import { formatGuide, formatNumber, type Candle, type IndicatorSet, type LowerIndicator } from "./market.ts";
import { chartLines, oscillatorReadings } from "./chartPresentation.ts";
import { klineRangeLength, rangeForLatest, type KlineRange } from "./klineViewport.ts";

// Keep absolute indices so clipping and finality filters never change the
// previous-close basis or restart a rolling calculation at the left edge.
export function chartExportPlan(candles: Candle[], window: KlineRange | null, includeProvisional: boolean) {
  const { from, to } = !window ? { from: 0, to: candles.length - 1 }
    : window.to >= candles.length ? rangeForLatest(candles.length, klineRangeLength(window)) : window;
  const indices: number[] = [];
  for (let i = Math.max(0, from); i <= to; i++) {
    if (candles[i] && (includeProvisional || !candles[i].provisional)) indices.push(i);
  }
  return { indices, first: candles[indices[0]]?.key, last: candles[indices[indices.length - 1]]?.key };
}

type Column = { name: string; value: (index: number) => string };
type Layers = Record<typeof chartLines[number]["layer"] | "nineTurn" | "guides", boolean>;

export function chartIndicatorColumns(indicators: IndicatorSet, layers: Layers, lower: LowerIndicator) {
  const columns: Column[] = [];
  for (const { key, label, layer } of chartLines) {
    // VWAP is always included in the base file with market-specific units.
    if (!layers[layer] || key === "vwap") continue;
    columns.push({
      name: layer === "boll" && !label.startsWith("BOLL") ? "BOLL " + label : label,
      value(index) {
        const price = indicators[key][index];
        return price != null && Number.isFinite(price)
          ? formatNumber(price, price < 1 ? 4 : 3).replaceAll(",", "") : "";
      },
    });
  }
  if (layers.nineTurn) columns.push({ name: "九转", value(index) {
    const turn = indicators.nineTurn[index];
    return turn ? (turn.direction === "buy" ? "下跌" : "上涨") + turn.count : "";
  } });
  if (layers.guides) columns.push({ name: "B/S", value(index) {
    const guide = indicators.guidePoints[index];
    return guide ? formatGuide(guide) : "";
  } });
  if (lower === "KDJ" || lower === "RSI") {
    for (const [i, { label }] of oscillatorReadings(indicators, lower, 0).entries()) {
      columns.push({ name: lower === "RSI" ? "RSI(14)" : "KDJ " + label,
        value: index => oscillatorReadings(indicators, lower, index)[i].value?.toFixed(3) ?? "" });
    }
  } else {
    const series = lower === "VOL"
      ? { MV5: indicators.volumeMa5, MV10: indicators.volumeMa10 }
      : { DIF: indicators.macdDif, DEA: indicators.macdDea, MACD: indicators.macdHist };
    for (const [name, values] of Object.entries(series)) {
      columns.push({ name, value(index) {
        const value = values[index];
        return value != null && Number.isFinite(value) ? String(value) : "";
      } });
    }
  }
  return columns;
}
