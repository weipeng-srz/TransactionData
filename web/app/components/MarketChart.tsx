"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import KlineViewportControls from "./KlineViewportControls";
import {
  bindKlineWheelGuard,
  getKlineWheelIntent,
  klineRangeLength,
  normalizeKlineRange,
  normalizeWheelDelta,
  panKlineRange,
  rangeForLatest,
  resolveKlineDragIntent,
  wheelDeltaToKlinePan,
  zoomKlineRange,
  type KlineDragIntent,
} from "../lib/klineViewport";
import type { Candle, DailyContext, IndicatorSet, LowerIndicator } from "../lib/market";
import { compactNumber, formatGuide, formatNumber, guideSymbol } from "../lib/market";
import type { ChartAnnotation, ChartEvent } from "../lib/research";
import type { HoldingRiskPlan } from "../lib/holdingRisk";

type OverlayKey = "ma5" | "ma10" | "ma20" | "ema" | "boll" | "vwap" | "nineTurn" | "guides";

type Props = {
  appearance: "light" | "dark";
  candles: Candle[];
  dailyContexts?: Record<string, DailyContext>;
  benchmarkCandles?: Candle[];
  benchmarkName?: string;
  indicators: IndicatorSet;
  overlays: Record<OverlayKey, boolean>;
  lowerIndicator: LowerIndicator;
  range: { from: number; to: number };
  resetVisible: number;
  events: ChartEvent[];
  annotations: ChartAnnotation[];
  holdingRiskPlan?: HoldingRiskPlan | null;
  onRangeChange: (range: { from: number; to: number }) => void;
  onHover: (index: number | null) => void;
};

type HoverState = { index: number; x: number; y: number; rangeEpoch: symbol } | null;
type Layout = {
  left: number;
  plotWidth: number;
  candleWidth: number;
  from: number;
  to: number;
  mainTop: number;
  mainBottom: number;
  priceMin: number;
  priceMax: number;
};

const chartPalettes = {
  light: {
  grid: "rgba(29, 29, 31, .09)",
  gridStrong: "rgba(29, 29, 31, .16)",
  text: "#86868b",
  textStrong: "#515154",
  up: "#f05d5e",
  down: "#1a9c5b",
  neutral: "#8e8e93",
  warning: "#ff9f0a",
  ma5: "#ff9f0a",
  ma10: "#0071e3",
  ma20: "#8e5bd9",
  ema12: "#e86a33",
  ema26: "#2aa876",
  boll: "#5e6ad2",
  bollMid: "#7b84dc",
  bollFill: "rgba(94, 106, 210, .055)",
  vwap: "#c04685",
  nineBuy: "#0071e3",
  nineSell: "#ff9f0a",
  contrast: "#ffffff",
  upFill: "rgba(240, 68, 68, .68)",
  downFill: "rgba(26, 156, 91, .68)",
  upGuide: "rgba(240, 68, 68, .48)",
  downGuide: "rgba(26, 156, 91, .48)",
  hover: "rgba(29, 29, 31, .32)",
  benchmark: "#00a6a6",
  },
  dark: {
  grid: "rgba(235, 235, 245, .1)",
  gridStrong: "rgba(235, 235, 245, .16)",
  text: "#8e8e93",
  textStrong: "#d1d1d6",
  up: "#ff6961",
  down: "#32d583",
  neutral: "#98989d",
  warning: "#ffb340",
  ma5: "#ffb340",
  ma10: "#2997ff",
  ma20: "#af85e8",
  ema12: "#ff805c",
  ema26: "#47c78a",
  boll: "#8992ff",
  bollMid: "#a9b0ff",
  bollFill: "rgba(137, 146, 255, .07)",
  vwap: "#e277b2",
  nineBuy: "#2997ff",
  nineSell: "#ffb340",
  contrast: "#111113",
  upFill: "rgba(255, 105, 97, .72)",
  downFill: "rgba(50, 213, 131, .72)",
  upGuide: "rgba(255, 105, 97, .55)",
  downGuide: "rgba(50, 213, 131, .55)",
  hover: "rgba(235, 235, 245, .38)",
  benchmark: "#64d2ff",
  },
};

function closeChangePct(first?: Candle, last?: Candle) {
  if (!first || !last || !Number.isFinite(first.close) || first.close <= 0
    || !Number.isFinite(last.close) || last.close <= 0) return null;
  const value = (last.close / first.close - 1) * 100;
  return Number.isFinite(value) ? value : null;
}

function candlePrice(value: number) {
  return Number.isFinite(value) && value > 0 ? formatNumber(value, value < 1 ? 4 : 3) : "—";
}

function MarketChart({
  appearance,
  candles,
  dailyContexts,
  benchmarkCandles = [],
  benchmarkName = "沪深300",
  indicators,
  overlays,
  lowerIndicator,
  range: requestedRange,
  resetVisible,
  events,
  annotations,
  holdingRiskPlan = null,
  onRangeChange,
  onHover,
}: Props) {
  const colors = chartPalettes[appearance];
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => bindKlineWheelGuard(canvasRef.current), []);
  const layoutRef = useRef<Layout | null>(null);
  const dragRef = useRef<{
    x: number;
    y: number;
    from: number;
    to: number;
    pointerId: number;
    pointerType: string;
    intent: KlineDragIntent;
  } | null>(null);
  const [size, setSize] = useState({ width: 960, height: 560 });
  const [hover, setHover] = useState<HoverState>(null);
  const [isDragging, setIsDragging] = useState(false);
  // A provisional final bar can disappear before the parent updates its viewport.
  const range = useMemo(() => {
    if (requestedRange.to >= candles.length) return rangeForLatest(candles.length, klineRangeLength(requestedRange));
    if (requestedRange.from < 0 || requestedRange.to < requestedRange.from) return normalizeKlineRange(requestedRange, candles.length);
    return requestedRange;
  }, [candles.length, requestedRange]);
  const rangeSignature = `${range.from}:${range.to}:${candles.length}:${candles[range.from]?.key ?? ""}:${candles[range.to]?.key ?? ""}`;
  const rangeEpoch = useMemo(() => Symbol(`market-chart-range:${rangeSignature}`), [rangeSignature]);

  useEffect(() => {
    if (!wrapRef.current) return;
    const observer = new ResizeObserver(([entry]) => {
      setSize({ width: Math.max(1, entry.contentRect.width), height: Math.max(1, entry.contentRect.height) });
    });
    observer.observe(wrapRef.current);
    return () => observer.disconnect();
  }, []);

  const visible = useMemo(
    () => candles.slice(Math.max(0, range.from), Math.min(candles.length, range.to + 1)),
    [candles, range],
  );
  const eventsByDate = useMemo(() => {
    const grouped = new Map<string, ChartEvent[]>();
    events.forEach((event) => grouped.set(event.date, [...(grouped.get(event.date) ?? []), event]));
    return grouped;
  }, [events]);
  const normalizedBenchmark = useMemo(() => {
    if (!benchmarkCandles.length) return [];
    const byDate = new Map(benchmarkCandles
      .filter(candle => Number.isFinite(candle.close) && candle.close > 0)
      .map((candle) => [candle.date, candle]));
    const basePrimary = candles.find((candle) => byDate.has(candle.date) && Number.isFinite(candle.close) && candle.close > 0);
    const baseBenchmark = basePrimary ? byDate.get(basePrimary.date) : null;
    if (!basePrimary || !baseBenchmark) return [];
    return candles.map((candle) => {
      const benchmark = byDate.get(candle.date);
      return benchmark ? basePrimary.close * (benchmark.close / baseBenchmark.close) : null;
    });
  }, [benchmarkCandles, candles]);
  const benchmarkVisible = normalizedBenchmark.length > 0 && visible.some((_, index) => index > 0
    && Number.isFinite(normalizedBenchmark[range.from + index - 1])
    && Number.isFinite(normalizedBenchmark[range.from + index]));

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(size.width * dpr);
    canvas.height = Math.round(size.height * dpr);
    canvas.style.width = `${size.width}px`;
    canvas.style.height = `${size.height}px`;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, size.width, size.height);

    if (visible.length === 0) {
      layoutRef.current = null;
      context.fillStyle = colors.text;
      context.font = "13px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.fillText("没有可显示的 K 线数据", 24, 40);
      return;
    }

    const left = 12;
    const right = 72;
    const plotWidth = size.width - left - right;
    const mainTop = 34;
    const mainBottom = Math.round(size.height * 0.67);
    const lowerTop = mainBottom + 42;
    const lowerBottom = size.height - 34;
    const candleWidth = plotWidth / visible.length;

    const priceValues = visible.flatMap((candle) => [candle.high, candle.low]);
    const addOverlayValues = (values: Array<number | null>) => {
      for (let index = range.from; index <= range.to; index += 1) {
        const value = values[index];
        if (value !== null && Number.isFinite(value)) priceValues.push(value);
      }
    };
    if (overlays.ma5) addOverlayValues(indicators.ma5);
    if (overlays.ma10) addOverlayValues(indicators.ma10);
    if (overlays.ma20) addOverlayValues(indicators.ma20);
    if (overlays.ema) {
      addOverlayValues(indicators.ema12);
      addOverlayValues(indicators.ema26);
    }
    if (overlays.boll) {
      addOverlayValues(indicators.bollUpper);
      addOverlayValues(indicators.bollLower);
    }
    if (overlays.vwap) addOverlayValues(indicators.vwap);
    if (benchmarkVisible) addOverlayValues(normalizedBenchmark);
    const holdingLines = (holdingRiskPlan?.lines ?? []).filter((line) => Number.isFinite(line.price) && line.price > 0);
    const candleMin = Math.min(...priceValues);
    const candleMax = Math.max(...priceValues);
    const holdingScaleBuffer = Math.max(candleMax - candleMin, candleMax * 0.04) * 0.5;
    priceValues.push(...holdingLines.map((line) => line.price).filter((price) => price >= candleMin - holdingScaleBuffer && price <= candleMax + holdingScaleBuffer));
    let priceMin = Math.min(...priceValues);
    let priceMax = Math.max(...priceValues);
    const padding = Math.max((priceMax - priceMin) * 0.09, priceMax * 0.004);
    priceMin -= padding;
    priceMax += padding;

    const xFor = (localIndex: number) => left + candleWidth * (localIndex + 0.5);
    const yForPrice = (price: number) => mainTop + ((priceMax - price) / (priceMax - priceMin)) * (mainBottom - mainTop);
    const globalToLocal = (globalIndex: number) => globalIndex - range.from;

    context.lineWidth = 1;
    context.strokeStyle = colors.grid;
    context.fillStyle = colors.text;
    context.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "left";
    for (let step = 0; step <= 5; step += 1) {
      const y = mainTop + ((mainBottom - mainTop) / 5) * step;
      context.beginPath();
      context.moveTo(left, y + 0.5);
      context.lineTo(left + plotWidth, y + 0.5);
      context.stroke();
      const value = priceMax - ((priceMax - priceMin) / 5) * step;
      context.fillText(value.toFixed(value < 1 ? 4 : 3), left + plotWidth + 9, y + 4);
    }
    for (let step = 0; step <= 6; step += 1) {
      const x = left + (plotWidth / 6) * step;
      context.beginPath();
      context.moveTo(x + 0.5, mainTop);
      context.lineTo(x + 0.5, lowerBottom);
      context.stroke();
    }

    if (overlays.boll) {
      const upperPoints: Array<[number, number]> = [];
      const lowerPoints: Array<[number, number]> = [];
      for (let index = range.from; index <= range.to; index += 1) {
        const upper = indicators.bollUpper[index];
        const lower = indicators.bollLower[index];
        if (upper !== null && lower !== null) {
          const x = xFor(globalToLocal(index));
          upperPoints.push([x, yForPrice(upper)]);
          lowerPoints.push([x, yForPrice(lower)]);
        }
      }
      if (upperPoints.length > 1) {
        context.beginPath();
        upperPoints.forEach(([x, y], index) => (index ? context.lineTo(x, y) : context.moveTo(x, y)));
        [...lowerPoints].reverse().forEach(([x, y]) => context.lineTo(x, y));
        context.closePath();
        context.fillStyle = colors.bollFill;
        context.fill();
      }
    }

    visible.forEach((candle, localIndex) => {
      const x = xFor(localIndex);
      const openY = yForPrice(candle.open);
      const closeY = yForPrice(candle.close);
      const highY = yForPrice(candle.high);
      const lowY = yForPrice(candle.low);
      const color = candle.close > candle.open ? colors.up : candle.close < candle.open ? colors.down : colors.neutral;
      context.strokeStyle = color;
      context.fillStyle = color;
      context.beginPath();
      context.moveTo(x + 0.5, highY);
      context.lineTo(x + 0.5, lowY);
      context.stroke();
      const bodyWidth = Math.max(1, Math.min(candleWidth * 0.62, 12));
      const bodyTop = Math.min(openY, closeY);
      const bodyHeight = Math.max(1.2, Math.abs(closeY - openY));
      if (candle.close >= candle.open) {
        context.fillRect(x - bodyWidth / 2, bodyTop, bodyWidth, bodyHeight);
      } else {
        context.strokeRect(x - bodyWidth / 2, bodyTop, bodyWidth, bodyHeight);
      }
    });

    const drawLine = (values: Array<number | null>, color: string, width = 1.2, dashed = false) => {
      context.beginPath();
      context.strokeStyle = color;
      context.lineWidth = width;
      context.setLineDash(dashed ? [4, 4] : []);
      let started = false;
      for (let index = range.from; index <= range.to; index += 1) {
        const value = values[index];
        if (value === null || !Number.isFinite(value)) {
          started = false;
          continue;
        }
        const x = xFor(globalToLocal(index));
        const y = yForPrice(value);
        if (!started) {
          context.moveTo(x, y);
          started = true;
        } else {
          context.lineTo(x, y);
        }
      }
      context.stroke();
      context.setLineDash([]);
      context.lineWidth = 1;
    };

    if (overlays.ma5) drawLine(indicators.ma5, colors.ma5);
    if (overlays.ma10) drawLine(indicators.ma10, colors.ma10);
    if (overlays.ma20) drawLine(indicators.ma20, colors.ma20);
    if (overlays.ema) {
      drawLine(indicators.ema12, colors.ema12, 1, true);
      drawLine(indicators.ema26, colors.ema26, 1, true);
    }
    if (overlays.boll) {
      drawLine(indicators.bollUpper, colors.boll, 1, true);
      drawLine(indicators.bollMid, colors.bollMid, 1);
      drawLine(indicators.bollLower, colors.boll, 1, true);
    }
    if (overlays.vwap) drawLine(indicators.vwap, colors.vwap, 1.15, true);
    if (benchmarkVisible) drawLine(normalizedBenchmark, colors.benchmark, 1.45, true);

    // Distant holdings get an explicit off-scale marker, never a clamped price
    // line that could misrepresent the level or flatten the visible candles.
    const sortedHoldingLines = [...holdingLines].sort((a, b) => b.price - a.price);
    const labelPositions = sortedHoldingLines.map((line) => Math.min(mainBottom - 9, Math.max(mainTop + 9, yForPrice(line.price))));
    for (let index = 1; index < labelPositions.length; index += 1) labelPositions[index] = Math.max(labelPositions[index], labelPositions[index - 1] + 22);
    if (labelPositions.length) labelPositions[labelPositions.length - 1] = Math.min(labelPositions.at(-1)!, mainBottom - 9);
    for (let index = labelPositions.length - 2; index >= 0; index -= 1) labelPositions[index] = Math.min(labelPositions[index], labelPositions[index + 1] - 22);
    for (const [index, line] of sortedHoldingLines.entries()) {
      const color = line.kind === "take-profit" ? colors.up : line.kind === "stop-loss" ? colors.down : colors.ma10;
      const y = yForPrice(line.price);
      context.save();
      context.strokeStyle = color;
      context.lineWidth = 1.3;
      context.setLineDash(line.kind === "cost" ? [3, 5] : [8, 4]);
      const offScale = y < mainTop ? "↑ " : y > mainBottom ? "↓ " : "";
      if (!offScale) {
        context.beginPath();
        context.moveTo(left, y);
        context.lineTo(left + plotWidth, y);
        context.stroke();
      }
      context.setLineDash([]);
      const labelY = labelPositions[index];
      const text = `${offScale}${line.label} ${formatNumber(line.price, line.price < 1 ? 6 : 3)}${offScale ? "（区间外）" : ""}`;
      context.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
      const labelWidth = context.measureText(text).width + 12;
      context.fillStyle = colors.contrast;
      context.globalAlpha = 0.92;
      context.fillRect(left + 3, labelY - 9, labelWidth, 18);
      context.globalAlpha = 1;
      context.fillStyle = color;
      context.textAlign = "left";
      context.fillText(text, left + 9, labelY + 3.5);
      context.restore();
    }

    const renderedEventDates = new Set<string>();
    visible.forEach((candle, localIndex) => {
      const dayEvents = eventsByDate.get(candle.date);
      if (!dayEvents?.length || renderedEventDates.has(candle.date)) return;
      renderedEventDates.add(candle.date);
      const x = xFor(localIndex);
      const primary = dayEvents[0];
      const color = primary.kind === "report" ? colors.ma5 : primary.kind === "dividend" ? colors.ma20 : primary.tone === "up" ? colors.up : primary.tone === "down" ? colors.down : colors.ma10;
      context.fillStyle = color;
      context.beginPath();
      context.arc(x, mainTop + 10, 7, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = colors.contrast;
      context.textAlign = "center";
      context.font = "800 8px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.fillText(dayEvents.length > 1 ? String(dayEvents.length) : primary.kind === "report" ? "F" : primary.kind === "dividend" ? "D" : "N", x, mainTop + 13);
    });

    const renderedAnnotationDates = new Set<string>();
    visible.forEach((candle, localIndex) => {
      const annotation = annotations.find((item) => item.date === candle.date);
      if (!annotation || renderedAnnotationDates.has(candle.date)) return;
      renderedAnnotationDates.add(candle.date);
      const x = xFor(localIndex);
      const annotationPrice = annotation.price != null && Number.isFinite(annotation.price) ? annotation.price : candle.close;
      const y = yForPrice(Math.max(priceMin, Math.min(priceMax, annotationPrice)));
      context.strokeStyle = colors.benchmark;
      context.setLineDash([2, 4]);
      context.beginPath();
      context.moveTo(x, mainTop);
      context.lineTo(x, mainBottom);
      context.stroke();
      context.setLineDash([]);
      context.fillStyle = colors.benchmark;
      context.beginPath();
      context.arc(x, y, 7, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = colors.contrast;
      context.textAlign = "center";
      context.font = "800 8px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.fillText("A", x, y + 3);
    });

    if (overlays.nineTurn) {
      context.textAlign = "center";
      context.font = "700 9px ui-monospace, SFMono-Regular, Menlo, monospace";
      for (let index = range.from; index <= range.to; index += 1) {
        const mark = indicators.nineTurn[index];
        if (!mark) continue;
        const candle = candles[index];
        const x = xFor(globalToLocal(index));
        const y = mark.direction === "buy" ? yForPrice(candle.low) + 13 : yForPrice(candle.high) - 7;
        context.fillStyle = mark.direction === "buy" ? colors.nineBuy : colors.nineSell;
        if (mark.completed) {
          context.beginPath();
          context.arc(x, y - 3, 7, 0, Math.PI * 2);
          context.fill();
          context.fillStyle = colors.contrast;
        }
        context.fillText(String(mark.count), x, y);
      }
    }

    if (overlays.guides) {
      for (let index = range.from; index <= range.to; index += 1) {
        const guide = indicators.guidePoints[index];
        if (!guide) continue;
        const candle = candles[index];
        const x = xFor(globalToLocal(index));
        const anchor = guide.type === "buy" ? yForPrice(candle.low) + 23 : yForPrice(candle.high) - 23;
        context.globalAlpha = candle.provisional ? 0.58 : 1;
        context.fillStyle = guide.confidence === "watch" ? colors.warning : guide.type === "buy" ? colors.up : colors.down;
        context.beginPath();
        if (guide.type === "buy") {
          context.moveTo(x, anchor - 8);
          context.lineTo(x - 5, anchor);
          context.lineTo(x + 5, anchor);
        } else {
          context.moveTo(x, anchor + 8);
          context.lineTo(x - 5, anchor);
          context.lineTo(x + 5, anchor);
        }
        context.closePath();
        context.fill();
        context.textAlign = "center";
        context.font = "800 8px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.fillText(guideSymbol(guide), x, guide.type === "buy" ? anchor + 10 : anchor - 4);
        context.globalAlpha = 1;
      }
    }

    context.strokeStyle = colors.grid;
    context.beginPath();
    context.moveTo(left, lowerTop - 18);
    context.lineTo(left + plotWidth, lowerTop - 18);
    context.stroke();
    context.fillStyle = colors.textStrong;
    context.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "left";
    context.fillText(lowerIndicator === "VOL" ? "VOL · MV5 / MV10" : lowerIndicator, left, lowerTop - 24);

    const drawLowerLine = (
      values: Array<number | null>,
      color: string,
      min: number,
      max: number,
      width = 1.15,
    ) => {
      context.beginPath();
      context.strokeStyle = color;
      context.lineWidth = width;
      let started = false;
      for (let index = range.from; index <= range.to; index += 1) {
        const value = values[index];
        if (value === null || !Number.isFinite(value)) {
          started = false;
          continue;
        }
        const x = xFor(globalToLocal(index));
        const y = lowerTop + ((max - value) / Math.max(max - min, 0.000001)) * (lowerBottom - lowerTop);
        if (!started) {
          context.moveTo(x, y);
          started = true;
        } else context.lineTo(x, y);
      }
      context.stroke();
      context.lineWidth = 1;
    };

    if (lowerIndicator === "VOL") {
      // Moving averages include bars to the left of the visible window.
      const maxVolume = visible.reduce((peak, candle, offset) => {
        const index = range.from + offset;
        return Math.max(peak, candle.volume, indicators.volumeMa5[index] ?? 0, indicators.volumeMa10[index] ?? 0);
      }, 1);
      visible.forEach((candle, localIndex) => {
        const height = (candle.volume / maxVolume) * (lowerBottom - lowerTop);
        context.fillStyle = candle.close >= candle.open ? colors.upFill : colors.downFill;
        context.fillRect(
          xFor(localIndex) - Math.max(1, candleWidth * 0.25),
          lowerBottom - height,
          Math.max(1, candleWidth * 0.5),
          height,
        );
      });
      drawLowerLine(indicators.volumeMa5, colors.ma5, 0, maxVolume, 1.1);
      drawLowerLine(indicators.volumeMa10, colors.ma10, 0, maxVolume, 1.1);
      context.fillStyle = colors.text;
      context.fillText(compactNumber(maxVolume), left + plotWidth + 8, lowerTop + 4);
      context.fillText("0", left + plotWidth + 8, lowerBottom + 3);
    } else if (lowerIndicator === "MACD") {
      const values = [
        ...indicators.macdDif.slice(range.from, range.to + 1),
        ...indicators.macdDea.slice(range.from, range.to + 1),
        ...indicators.macdHist.slice(range.from, range.to + 1),
      ];
      const max = Math.max(...values, 0.01);
      const min = Math.min(...values, -0.01);
      const zeroY = lowerTop + (max / (max - min)) * (lowerBottom - lowerTop);
      context.strokeStyle = colors.grid;
      context.beginPath();
      context.moveTo(left, zeroY);
      context.lineTo(left + plotWidth, zeroY);
      context.stroke();
      for (let index = range.from; index <= range.to; index += 1) {
        const value = indicators.macdHist[index];
        const y = lowerTop + ((max - value) / (max - min)) * (lowerBottom - lowerTop);
        context.fillStyle = value >= 0 ? colors.upFill : colors.downFill;
        context.fillRect(xFor(globalToLocal(index)) - 1.5, Math.min(y, zeroY), 3, Math.max(1, Math.abs(y - zeroY)));
      }
      drawLowerLine(indicators.macdDif, colors.ma5, min, max);
      drawLowerLine(indicators.macdDea, colors.ma10, min, max);
    } else if (lowerIndicator === "RSI") {
      drawThresholds(context, left, plotWidth, lowerTop, lowerBottom, [30, 70], 0, 100, colors.gridStrong);
      drawLowerLine(indicators.rsi, colors.ma10, 0, 100, 1.4);
      drawLowerAxis(context, left + plotWidth + 8, lowerTop, lowerBottom, [100, 70, 30, 0], 0, 100, colors.text);
    } else {
      const j = indicators.j.slice(range.from, range.to + 1).filter(Number.isFinite);
      const min = Math.min(-20, ...j);
      const max = Math.max(120, ...j);
      drawThresholds(context, left, plotWidth, lowerTop, lowerBottom, [20, 80], min, max, colors.gridStrong);
      drawLowerLine(indicators.k, colors.ma5, min, max);
      drawLowerLine(indicators.d, colors.ma10, min, max);
      drawLowerLine(indicators.j, colors.ma20, min, max);
      drawLowerAxis(context, left + plotWidth + 8, lowerTop, lowerBottom, [100, 80, 20, 0], min, max, colors.text);
    }

    context.fillStyle = colors.text;
    context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "center";
    const labelWidth = context.measureText(visible[0].label).width;
    const labelCount = Math.min(6, visible.length, Math.max(1, Math.floor(plotWidth / (labelWidth + 12))));
    for (let step = 0; step < labelCount; step += 1) {
      const localIndex = Math.round((step / Math.max(labelCount - 1, 1)) * (visible.length - 1));
      const candle = visible[localIndex];
      const labelX = Math.max(4 + labelWidth / 2, xFor(localIndex));
      context.fillText(candle.label, labelX, size.height - 10);
    }

    const last = visible[visible.length - 1];
    const lastY = yForPrice(last.close);
    context.strokeStyle = last.change === 0 ? colors.neutral : last.change > 0 ? colors.upGuide : colors.downGuide;
    context.setLineDash([3, 3]);
    context.beginPath();
    context.moveTo(left, lastY);
    context.lineTo(left + plotWidth, lastY);
    context.stroke();
    context.setLineDash([]);
    context.fillStyle = last.change === 0 ? colors.neutral : last.change > 0 ? colors.up : colors.down;
    context.fillRect(left + plotWidth + 4, lastY - 9, 62, 18);
    context.fillStyle = colors.contrast;
    context.textAlign = "center";
    context.font = "700 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.fillText(last.close.toFixed(last.close < 1 ? 4 : 3), left + plotWidth + 35, lastY + 3.5);

    if (hover && hover.rangeEpoch === rangeEpoch && hover.index >= range.from && hover.index <= range.to) {
      const localIndex = hover.index - range.from;
      const candle = candles[hover.index];
      const x = xFor(localIndex);
      const y = yForPrice(candle.close);
      context.strokeStyle = colors.hover;
      context.setLineDash([4, 4]);
      context.beginPath();
      context.moveTo(x, mainTop);
      context.lineTo(x, lowerBottom);
      context.moveTo(left, y);
      context.lineTo(left + plotWidth, y);
      context.stroke();
      context.setLineDash([]);
    }

    layoutRef.current = { left, plotWidth, candleWidth, from: range.from, to: range.to, mainTop, mainBottom, priceMin, priceMax };
  }, [annotations, benchmarkVisible, candles, colors, eventsByDate, holdingRiskPlan, hover, indicators, lowerIndicator, normalizedBenchmark, overlays, range, rangeEpoch, size, visible]);

  useEffect(() => {
    draw();
  }, [draw]);

  useEffect(() => {
    if (!hover) return;
    if (hover.rangeEpoch !== rangeEpoch || !candles[hover.index]) onHover(null);
  }, [candles, hover, onHover, rangeEpoch]);

  const updateHover = (clientX: number, clientY: number) => {
    const layout = layoutRef.current;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!layout || !rect) return;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < layout.left || x > layout.left + layout.plotWidth) {
      if (hover) {
        setHover(null);
        onHover(null);
      }
      return;
    }
    const localIndex = Math.max(0, Math.min(layout.to - layout.from, Math.floor((x - layout.left) / layout.candleWidth)));
    const index = layout.from + localIndex;
    if (hover?.rangeEpoch === rangeEpoch && hover.index === index) {
      const crossedMidline = (hover.x < size.width / 2) !== (x < size.width / 2);
      if (crossedMidline) setHover({ ...hover, x, y });
      return;
    }
    setHover({ index, x, y, rangeEpoch });
    onHover(index);
  };

  const shiftRange = (delta: number) => {
    onRangeChange(panKlineRange(range, candles.length, delta));
  };

  const hoveredCandle = hover
    && hover.rangeEpoch === rangeEpoch
    && hover.index >= range.from
    && hover.index <= range.to
    ? candles[hover.index]
    : null;
  const hoverDigits = hoveredCandle && hoveredCandle.close < 1 ? 4 : 3;
  const estimatedAmount = hoveredCandle && !hoveredCandle.time && dailyContexts?.[hoveredCandle.date]?.amountEstimated;
  const hoveredGuide = hover ? indicators.guidePoints[hover.index] : null;
  const hoveredEvent = hoveredCandle ? eventsByDate.get(hoveredCandle.date)?.[0] : null;
  const hoverTone = hoveredCandle?.change && hoveredCandle.change !== 0
    ? hoveredCandle.change > 0 ? "is-up" : "is-down"
    : "";
  const latestCandle = candles.at(-1);
  const changeToLatestPct = hoveredCandle && !hoveredCandle.time ? closeChangePct(hoveredCandle, latestCandle) : null;
  const firstVisible = visible[0];
  const lastVisible = visible.at(-1);
  const visibleChange = visible.length > 1 ? closeChangePct(firstVisible, lastVisible) : null;
  const atLatest = range.to >= candles.length - 1;

  return (
    <div className="market-chart-frame">
      <div className="market-chart-control-dock">
        <div className="chart-window-info">
          {firstVisible && lastVisible && <div className="chart-window-stats">
            <span>{firstVisible.key}{visible.length > 1 && ` → ${lastVisible.key}`}</span>
            <span title="按图表价格计算，末根收价除以首根收价再减一">首末收价涨跌 <strong className={visibleChange ? visibleChange > 0 ? "is-up" : "is-down" : ""}>
              {visibleChange == null ? "—" : `${visibleChange > 0 ? "+" : ""}${formatNumber(visibleChange, 2)}%`}
            </strong></span>
            {lastVisible.provisional && <span>末根未定稿</span>}
            <button type="button" disabled={atLatest} onClick={() => onRangeChange(rangeForLatest(candles.length, visible.length))}
              title="保留当前显示根数，移动到最新一根">回到最新</button>
          </div>}
          {benchmarkCandles.length > 0 && (benchmarkVisible
            ? <div className="chart-benchmark-label">青色虚线 · {benchmarkName}归一化走势</div>
            : <div>当前区间缺少 {benchmarkName} 连续对照数据</div>)}
          <div className="chart-hint">Ctrl/⌘ + 滚轮缩放 · Shift + 滚轮或横向拖动平移 · 双击复位</div>
        </div>
        <div className="market-chart-control-actions">
          <div className="chart-pan-controls" role="group" aria-label="K线平移控制">
            <button className="chart-nudge chart-nudge-left" type="button" disabled={range.from <= 0} onClick={() => shiftRange(-Math.max(1, Math.round((range.to - range.from) * 0.25)))} aria-label="向前移动图表">
              ‹
            </button>
            <button className="chart-nudge chart-nudge-right" type="button" disabled={atLatest} onClick={() => shiftRange(Math.max(1, Math.round((range.to - range.from) * 0.25)))} aria-label="向后移动图表">
              ›
            </button>
          </div>
          <KlineViewportControls className="is-inline" range={range} total={candles.length} minVisible={10} resetVisible={resetVisible} onRangeChange={onRangeChange} />
        </div>
      </div>
      <div className={`chart-stage ${isDragging ? "is-dragging" : ""}`} ref={wrapRef}>
        <canvas
        ref={canvasRef}
        role="img"
        aria-describedby={hoveredCandle ? "chart-accessible-summary chart-day-tooltip" : "chart-accessible-summary"}
        aria-label={`K线图，共 ${candles.length} 根，${candles.length ? `当前显示第 ${range.from + 1} 到 ${range.to + 1} 根` : "暂无可显示 K 线"}；悬停或使用左右方向键可逐根查看开高低收、成交量与成交额，按 Escape 清除明细；按住 Ctrl 或 Command 并滚轮缩放，Shift 加滚轮或横向拖动平移，双击复位；叠加 ${events.length} 个新闻或财务事件、${annotations.length} 个研究标注${holdingRiskPlan?.lines.length ? `；${holdingRiskPlan.lines.map((line) => `${line.label} ${formatNumber(line.price, 3)}`).join("，")}` : ""}`}
        tabIndex={0}
        style={{ touchAction: "pan-y pinch-zoom" }}
        onPointerDown={(event) => {
          if (event.pointerType === "mouse" && event.button !== 0) return;
          const intent = event.pointerType === "touch" ? "pending" : "horizontal";
          dragRef.current = {
            x: event.clientX,
            y: event.clientY,
            from: range.from,
            to: range.to,
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            intent,
          };
          if (intent === "horizontal") {
            event.currentTarget.setPointerCapture(event.pointerId);
            setIsDragging(true);
            setHover(null);
            onHover(null);
          }
        }}
        onPointerMove={(event) => {
          if (dragRef.current && layoutRef.current) {
            if (dragRef.current.pointerId !== event.pointerId) return;
            if (dragRef.current.intent === "pending") {
              dragRef.current.intent = resolveKlineDragIntent(
                event.clientX - dragRef.current.x,
                event.clientY - dragRef.current.y,
              );
              if (dragRef.current.intent === "horizontal") {
                event.currentTarget.setPointerCapture(event.pointerId);
                setIsDragging(true);
                setHover(null);
                onHover(null);
              }
            }
            if (dragRef.current.intent !== "horizontal") return;
            const candleDelta = Math.round((dragRef.current.x - event.clientX) / layoutRef.current.candleWidth);
            onRangeChange(panKlineRange({ from: dragRef.current.from, to: dragRef.current.to }, candles.length, candleDelta));
          } else {
            updateHover(event.clientX, event.clientY);
          }
        }}
        onPointerUp={(event) => {
          const gesture = dragRef.current;
          const pointerType = gesture?.pointerType;
          dragRef.current = null;
          setIsDragging(false);
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
          if (pointerType !== "touch" || gesture?.intent === "pending") updateHover(event.clientX, event.clientY);
        }}
        onPointerCancel={() => { dragRef.current = null; setIsDragging(false); }}
        onLostPointerCapture={() => { dragRef.current = null; setIsDragging(false); }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch" && !dragRef.current) {
            setHover(null);
            onHover(null);
          }
        }}
        onBlur={() => { setHover(null); onHover(null); }}
        onWheel={(event) => {
          const wheelIntent = getKlineWheelIntent(event);
          if (wheelIntent === "page") return;
          if (!event.defaultPrevented) return;
          const layout = layoutRef.current;
          if (!layout) return;
          const wheelDelta = wheelIntent === "pan" && Math.abs(event.deltaX) > Math.abs(event.deltaY)
            ? event.deltaX
            : event.deltaY;
          const delta = normalizeWheelDelta(wheelDelta, event.deltaMode, size.height);
          if (wheelIntent === "pan") {
            const candleDelta = wheelDeltaToKlinePan(delta, range.to - range.from + 1);
            if (candleDelta) onRangeChange(panKlineRange(range, candles.length, candleDelta));
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const pointerX = (event.clientX - rect.left) * (size.width / Math.max(rect.width, 1));
          const anchorRatio = (pointerX - layout.left) / Math.max(layout.plotWidth, 1);
          onRangeChange(zoomKlineRange({
            range,
            total: candles.length,
            deltaY: delta,
            anchorRatio,
            minVisible: 10,
          }));
        }}
        onDoubleClick={() => onRangeChange(rangeForLatest(candles.length, resetVisible))}
        onKeyDown={(event) => {
          const inspect = (index: number) => {
            const layout = layoutRef.current;
            const x = layout ? layout.left + (index - range.from + 0.5) * layout.candleWidth : 0;
            setHover({ index, x, y: 0, rangeEpoch });
            onHover(index);
          };
          if (event.key === "Escape") {
            setHover(null);
            onHover(null);
          } else if (event.key === "Home" || event.key === "End") {
            if (!visible.length) return;
            event.preventDefault();
            inspect(event.key === "Home" ? range.from : range.to);
          } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            if (!candles.length) return;
            event.preventDefault();
            const current = hover?.rangeEpoch === rangeEpoch ? hover.index : range.to;
            const index = Math.max(range.from, Math.min(range.to, current + (event.key === "ArrowRight" ? 1 : -1)));
            inspect(index);
          } else if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            onRangeChange(zoomKlineRange({ range, total: candles.length, deltaY: -120, anchorRatio: 1, minVisible: 10 }));
          } else if (event.key === "-") {
            event.preventDefault();
            onRangeChange(zoomKlineRange({ range, total: candles.length, deltaY: 120, anchorRatio: 1, minVisible: 10 }));
          } else if (event.key === "0") {
            event.preventDefault();
            onRangeChange(rangeForLatest(candles.length, resetVisible));
          }
        }}
        />
        {hover && hoveredCandle ? (
          <div
            id="chart-day-tooltip"
            role="tooltip"
            className={`chart-float chart-day-tooltip ${hover.x < size.width / 2 ? "is-edge-end" : "is-edge-start"}`}
            style={hover.x < size.width / 2 ? { right: size.width < 420 ? 84 : 112 } : { left: 44 }}
          >
            <header>
              <div>
                <span>{hoveredCandle.key}</span>
                <small>{hoveredCandle.time ? "分时 K 线明细" : "日 K 明细"}{estimatedAmount && " · 成交额估算"}</small>
              </div>
              <div>
                <strong>{candlePrice(hoveredCandle.close)}</strong>
                <em className={hoverTone}>{hoveredCandle.change >= 0 ? "+" : ""}{formatNumber(hoveredCandle.change, hoverDigits)} · {hoveredCandle.changePct >= 0 ? "+" : ""}{formatNumber(hoveredCandle.changePct, 2)}%</em>
              </div>
            </header>
            <dl className="chart-day-stats">
              <div><dt>开盘</dt><dd>{candlePrice(hoveredCandle.open)}</dd></div>
              <div><dt>最高</dt><dd>{candlePrice(hoveredCandle.high)}</dd></div>
              <div><dt>最低</dt><dd>{candlePrice(hoveredCandle.low)}</dd></div>
              <div><dt>收盘</dt><dd>{candlePrice(hoveredCandle.close)}</dd></div>
              <div><dt>成交量</dt><dd>{compactNumber(hoveredCandle.volume)}</dd></div>
              <div><dt>成交额</dt><dd>{estimatedAmount && "约 "}{compactNumber(hoveredCandle.amount)}</dd></div>
              <div><dt>均价</dt><dd>{hoveredCandle.volume > 0 ? (estimatedAmount ? "约 " : "") + candlePrice(hoveredCandle.vwap) : "—"}</dd></div>
              <div><dt>换手率</dt><dd>{hoveredCandle.turnoverPct == null ? "—" : `${formatNumber(hoveredCandle.turnoverPct, 2)}%`}</dd></div>
            </dl>
            {!hoveredCandle.time ? (
              <dl className="chart-day-return">
                <dt>距今涨跌幅<small>截至 {latestCandle?.date ?? "—"}</small></dt>
                <dd className={changeToLatestPct === null || changeToLatestPct === 0 ? "" : changeToLatestPct > 0 ? "is-up" : "is-down"}>
                  {changeToLatestPct === null ? "—" : `${changeToLatestPct > 0 ? "+" : ""}${formatNumber(changeToLatestPct, 2)}%`}
                </dd>
              </dl>
            ) : null}
            {hoveredGuide || hoveredEvent ? (
              <footer className="chart-day-meta">
                {hoveredGuide ? <span className="chart-day-guide" style={hoveredGuide.confidence === "watch" ? { color: "var(--apple-warning)" } : undefined}>信号 {formatGuide(hoveredGuide)} {hoveredGuide.setup}{candles[hover.index]?.provisional ? " · 形成中" : ""}</span> : null}
                {hoveredEvent ? <small className="chart-event-detail">{hoveredEvent.label}</small> : null}
              </footer>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function marketChartPropsEqual(previous: Props, next: Props): boolean {
  const annotationsMatch = previous.annotations.length === next.annotations.length
    && previous.annotations.every((annotation, index) => annotation === next.annotations[index]);
  return previous.appearance === next.appearance
    && previous.candles === next.candles
    && previous.dailyContexts === next.dailyContexts
    && previous.benchmarkCandles === next.benchmarkCandles
    && previous.benchmarkName === next.benchmarkName
    && previous.indicators === next.indicators
    && previous.overlays === next.overlays
    && previous.lowerIndicator === next.lowerIndicator
    && previous.range.from === next.range.from
    && previous.range.to === next.range.to
    && previous.resetVisible === next.resetVisible
    && previous.events === next.events
    && previous.holdingRiskPlan === next.holdingRiskPlan
    && annotationsMatch
    && previous.onRangeChange === next.onRangeChange
    && previous.onHover === next.onHover;
}

export default memo(MarketChart, marketChartPropsEqual);

function drawThresholds(
  context: CanvasRenderingContext2D,
  left: number,
  width: number,
  top: number,
  bottom: number,
  thresholds: number[],
  min: number,
  max: number,
  color: string,
) {
  context.strokeStyle = color;
  context.setLineDash([3, 4]);
  for (const threshold of thresholds) {
    const y = top + ((max - threshold) / (max - min)) * (bottom - top);
    context.beginPath();
    context.moveTo(left, y);
    context.lineTo(left + width, y);
    context.stroke();
  }
  context.setLineDash([]);
}

function drawLowerAxis(
  context: CanvasRenderingContext2D,
  x: number,
  top: number,
  bottom: number,
  values: number[],
  min: number,
  max: number,
  color: string,
) {
  context.fillStyle = color;
  context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
  context.textAlign = "left";
  values.forEach((value) => {
    const y = top + ((max - value) / (max - min)) * (bottom - top);
    context.fillText(String(value), x, y + 3);
  });
}
