"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import KlineViewportControls from "./KlineViewportControls";
import {
  bindKlineWheelGuard,
  cancelKlineDrag,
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
import type { Candle, DailyContext, GuidePoint, IndicatorSet, LowerIndicator, NineTurnMark } from "../lib/market";
import { compactNumber, formatGuide, formatNumber, guideSymbol } from "../lib/market";
import type { ChartAnnotation, ChartEvent } from "../lib/research";
import type { HoldingRiskPlan } from "../lib/holdingRisk";
import { chartEventGroups, chartLines, lowerAxisTicks, oscillatorReadings } from "../lib/chartPresentation";

type OverlayKey = "ma5" | "ma10" | "ma20" | "ema" | "boll" | "vwap" | "nineTurn" | "guides";
const eventLabels = { news: "新闻", report: "财报", dividend: "分红" };

type Props = {
  appearance: "light" | "dark";
  security: string;
  period: string;
  priceBasis: string;
  priceOnly?: boolean;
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

type HoverState = { index: number; x: number; y: number; rangeEpoch: symbol; event?: ChartEvent; keyboard?: boolean } | null;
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
    grid: "#e4ebf3",
    gridStrong: "#c4d1e1",
    text: "#526680",
    textStrong: "#273e5d",
    up: "#c72f47",
    down: "#087a5e",
    neutral: "#5b708b",
    warning: "#ad5c08",
    ma5: "#af6900",
    ma10: "#2454d6",
    ma20: "#8150c6",
    ema12: "#ce531a",
    ema26: "#078267",
    boll: "#5262be",
    bollMid: "#7773b6",
    bollFill: "rgba(82, 98, 190, .065)",
    vwap: "#ae337a",
    nineBuy: "#2454d6",
    nineSell: "#a95b08",
    contrast: "#ffffff",
    upFill: "rgba(199, 47, 71, .65)",
    downFill: "rgba(8, 122, 94, .65)",
    upGuide: "rgba(199, 47, 71, .55)",
    downGuide: "rgba(8, 122, 94, .55)",
    hover: "#526680",
    selection: "rgba(36, 84, 214, .08)",
    benchmark: "#087e8f",
  },
  dark: {
    grid: "#23334a",
    gridStrong: "#405673",
    text: "#a4b6d0",
    textStrong: "#d6e4fa",
    up: "#ff8095",
    down: "#4ad6a7",
    neutral: "#a3b6cf",
    warning: "#ffc162",
    ma5: "#ffc162",
    ma10: "#85b0ff",
    ma20: "#c19af8",
    ema12: "#ff9568",
    ema26: "#62d6b3",
    boll: "#94a7ff",
    bollMid: "#bebeff",
    bollFill: "rgba(148, 167, 255, .075)",
    vwap: "#ed97c9",
    nineBuy: "#85b0ff",
    nineSell: "#ffc162",
    contrast: "#131f32",
    upFill: "rgba(255, 128, 149, .72)",
    downFill: "rgba(74, 214, 167, .72)",
    upGuide: "rgba(255, 128, 149, .58)",
    downGuide: "rgba(74, 214, 167, .58)",
    hover: "#bed0e9",
    selection: "rgba(144, 180, 255, .11)",
    benchmark: "#55cfe3",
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

function macdValue(value: number) {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (Math.abs(value) < 0.0001) return value.toExponential(1);
  return value.toFixed(Math.abs(value) < 0.01 ? 4 : 3);
}

type CandleMarker = { index: number; priority: number } & ({ guide: GuidePoint } | { turn: NineTurnMark });

function candleMarkers(
  indicators: IndicatorSet, overlays: Props["overlays"], range: Props["range"], candleWidth: number,
) {
  const markers: CandleMarker[] = [];
  for (let index = range.from; index <= range.to; index++) {
    const guide = overlays.guides && indicators.guidePoints[index];
    const turn = overlays.nineTurn && indicators.nineTurn[index];
    if (guide) markers.push({ index, guide, priority: guide.confidence === "watch" ? 2 : 0 });
    if (turn && (turn.completed || candleWidth >= 10)) markers.push({ index, turn, priority: turn.completed ? 1 : 3 });
  }
  return markers.sort((a, b) => a.priority - b.priority);
}

function MarketChart({
  appearance,
  security, period, priceBasis, priceOnly = false,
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
  const activeLines = useMemo(() => chartLines.filter(line => overlays?.[line.layer]), [overlays]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => bindKlineWheelGuard(canvasRef.current), []);
  const layoutRef = useRef<Layout | null>(null);
  const dragRef = useRef<{
    x: number;
    y: number;
    from: number;
    to: number;
    lastRange: Props["range"];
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
      // Hidden workspace panels stay mounted. Keep the last usable bitmap until
      // the expanded chart has a real size again.
      if (entry.contentRect.width <= 0 || entry.contentRect.height <= 0) return;
      const next = { width: Math.max(1, entry.contentRect.width), height: Math.max(1, entry.contentRect.height) };
      setSize(current => current.width === next.width && current.height === next.height ? current : next);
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
  const eventGroups = useMemo(() => chartEventGroups(visible, eventsByDate, size.width), [visible, eventsByDate, size.width]);
  const [eventDate, setEventDate] = useState("");
  const eventDialog = useRef<HTMLDialogElement>(null);
  const openEvents = eventGroups.find(group => group.items[0].event.date === eventDate);
  useEffect(() => {
    const dialog = eventDialog.current;
    if (openEvents && !dialog?.open) dialog?.showModal();
    else if (!openEvents && dialog?.open) dialog.close();
  }, [openEvents]);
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

  // Keep an 80 px oscillator plot below the 44 px legend and above the 34 px date axis.
  const oscillator = !priceOnly && (lowerIndicator === "KDJ" || lowerIndicator === "RSI");
  const mainBottom = priceOnly ? size.height - 34
    : Math.min(Math.round(size.height * 0.65), oscillator ? size.height - 158 : size.height);
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(size.width * dpr);
    const height = Math.round(size.height * dpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, size.width, size.height);

    if (visible.length === 0) {
      layoutRef.current = null;
      context.fillStyle = colors.text;
      context.textAlign = "left";
      context.font = "13px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.fillText("没有可显示的 K 线数据", 24, 40);
      return;
    }

    const left = 12;
    const right = size.width < 420 ? 68 : 82;
    const plotWidth = Math.max(1, size.width - left - right);
    const mainTop = eventsByDate.size ? 32 : 16;
    const lowerTop = priceOnly ? mainBottom : mainBottom + 44;
    const lowerBottom = size.height - 34;
    const candleWidth = plotWidth / visible.length;

    const priceValues = visible.flatMap((candle) => [candle.high, candle.low]);
    const addOverlayValues = (values: Array<number | null>) => {
      for (let index = range.from; index <= range.to; index += 1) {
        const value = values[index];
        if (value !== null && Number.isFinite(value)) priceValues.push(value);
      }
    };
    for (const line of activeLines) {
      if (line.key !== "bollMid") addOverlayValues(indicators[line.key]);
    }
    if (benchmarkVisible) addOverlayValues(normalizedBenchmark);
    const holdingLines = (holdingRiskPlan?.lines ?? []).filter((line) => Number.isFinite(line.price) && line.price > 0);
    const candleMin = Math.min(...priceValues);
    const candleMax = Math.max(...priceValues);
    const holdingScaleBuffer = Math.max(candleMax - candleMin, candleMax * 0.04) * 0.5;
    priceValues.push(...holdingLines.map((line) => line.price).filter((price) => price >= candleMin - holdingScaleBuffer && price <= candleMax + holdingScaleBuffer));
    let priceMin = Math.min(...priceValues);
    let priceMax = Math.max(...priceValues);
    const markers = candleMarkers(indicators, overlays, range, candleWidth);
    // Reserve room above and below extreme wicks for a guide and a completed nine.
    const markerInset = markers.length ? (overlays.guides ? (overlays.nineTurn ? 44 : 25) : 19) : 0;
    const paddingRatio = markerInset / Math.max(mainBottom - mainTop - markerInset * 2, 1);
    const padding = Math.max((priceMax - priceMin) * Math.max(0.09, paddingRatio), priceMax * 0.004);
    priceMin -= padding;
    priceMax += padding;

    const xFor = (localIndex: number) => left + candleWidth * (localIndex + 0.5);
    const yForPrice = (price: number) => mainTop + ((priceMax - price) / (priceMax - priceMin)) * (mainBottom - mainTop);
    const globalToLocal = (globalIndex: number) => globalIndex - range.from;

    const last = visible[visible.length - 1];
    const lastY = yForPrice(last.close);
    const inspected = hover && hover.rangeEpoch === rangeEpoch && hover.index >= range.from && hover.index <= range.to
      ? candles[hover.index] : null;
    const inspectedX = inspected && hover ? xFor(globalToLocal(hover.index)) : 0;
    if (inspected) {
      const column = Math.min(28, Math.max(6, candleWidth));
      context.fillStyle = colors.selection;
      context.fillRect(inspectedX - column / 2, mainTop, column, lowerBottom - mainTop);
    }

    context.lineWidth = 1;
    context.strokeStyle = colors.grid;
    context.fillStyle = colors.text;
    context.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "left";
    for (let step = 0; step <= 5; step += 1) {
      const y = mainTop + ((mainBottom - mainTop) / 5) * step;
      context.beginPath();
      context.moveTo(left, Math.round(y) + 0.5);
      context.lineTo(left + plotWidth, Math.round(y) + 0.5);
      context.stroke();
      if (Math.abs(y - lastY) < 20) continue;
      const value = priceMax - ((priceMax - priceMin) / 5) * step;
      context.fillText(value.toFixed(value < 1 ? 4 : 3), left + plotWidth + 9, y + 4, right - 14);
    }
    const gridColumns = Math.min(8, Math.max(2, Math.round(plotWidth / 150)));
    context.setLineDash([3, 4]);
    for (let step = 0; step <= gridColumns; step += 1) {
      const x = Math.round(left + (plotWidth / gridColumns) * step);
      context.beginPath();
      context.moveTo(x + 0.5, mainTop);
      context.lineTo(x + 0.5, mainBottom);
      context.moveTo(x + 0.5, lowerTop);
      context.lineTo(x + 0.5, lowerBottom);
      context.stroke();
    }
    context.setLineDash([]);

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
      const wickX = Math.floor(x) + 0.5;
      context.moveTo(wickX, highY);
      context.lineTo(wickX, lowY);
      context.stroke();
      const bodyWidth = Math.max(1, Math.min(candleWidth * 0.68, 16));
      const bodyTop = Math.min(openY, closeY);
      const bodyHeight = Math.max(1.2, Math.abs(closeY - openY));
      if (candle.close >= candle.open || bodyWidth < 3) {
        context.fillRect(x - bodyWidth / 2, bodyTop, bodyWidth, bodyHeight);
      } else {
        context.fillStyle = colors.contrast;
        context.fillRect(x - bodyWidth / 2, bodyTop, bodyWidth, bodyHeight);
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

    for (const line of activeLines) {
      drawLine(indicators[line.key], colors[line.color], line.layer === "boll" ? 1.1 : 1.5, line.dashed);
    }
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
      context.font = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace";
      const labelWidth = context.measureText(text).width + 12;
      context.fillStyle = colors.contrast;
      context.globalAlpha = 0.92;
      context.fillRect(left + 3, labelY - 9, labelWidth, 18);
      context.globalAlpha = 1;
      context.fillStyle = color;
      context.textAlign = "left";
      context.fillText(text, left + 9, labelY + 4, Math.max(1, plotWidth - 12));
      context.restore();
    }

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
      context.font = "700 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.fillText("A", x, y + 3);
    });

    // Never shift a signal to a neighbouring bar. Try nearby vertical slots in
    // priority order, leaving any crowded details available in the inspection card.
    const occupied: { x: number; y: number; halfWidth: number; halfHeight: number }[] = [];
    context.textAlign = "center";
    for (const marker of markers) {
      const { index } = marker;
      const candle = candles[index];
      const x = xFor(globalToLocal(index));
      const guide = "guide" in marker ? marker.guide : null;
      const turn = "turn" in marker ? marker.turn : null;
      const buy = (guide?.type ?? turn?.direction) === "buy";
      const direction = buy ? 1 : -1;
      const wick = yForPrice(buy ? candle.low : candle.high);
      const label = guide ? guideSymbol(guide) : String(turn?.count);
      context.font = `${guide ? 800 : 700} 11px ui-monospace, SFMono-Regular, Menlo, monospace`;
      const halfWidth = guide ? Math.max(5.5, context.measureText(label).width / 2 + 1) : turn?.completed ? 8 : 5;
      const halfHeight = guide ? 11 : turn?.completed ? 8 : 7;
      const nearby = occupied.filter(box => Math.abs(box.x - x) < box.halfWidth + halfWidth);
      let y = wick + direction * (halfHeight + 3);
      // Completed turns can need a third slot when two nearby signals share a high.
      const limit = turn?.completed ? 68 : 55;
      while (Math.abs(y - wick) <= limit && nearby.some(box => Math.abs(box.y - y) < box.halfHeight + halfHeight)) y += direction * 2;
      if (y - halfHeight < mainTop || y + halfHeight > mainBottom || Math.abs(y - wick) > limit) continue;
      occupied.push({ x, y, halfWidth, halfHeight });
      if (guide) {
        context.globalAlpha = candle.provisional ? 0.58 : 1;
        context.fillStyle = guide.confidence === "watch" ? colors.warning : buy ? colors.up : colors.down;
        context.beginPath();
        context.moveTo(x, y - direction * 9);
        context.lineTo(x - 5, y - direction * 2);
        context.lineTo(x + 5, y - direction * 2);
        context.closePath();
        context.fill();
        context.fillText(label, x, y + direction * 5 + 4);
        context.globalAlpha = 1;
      } else {
        context.fillStyle = buy ? colors.nineBuy : colors.nineSell;
        if (turn?.completed) {
          context.beginPath();
          context.arc(x, y, 7, 0, Math.PI * 2);
          context.fill();
          context.fillStyle = colors.contrast;
        }
        context.fillText(label, x, y + 4);
      }
    }

    // The oscillator title stays on canvas, with the live values alongside it.
    if (!priceOnly && lowerIndicator !== "MACD") {
      context.fillStyle = colors.textStrong;
      context.font = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textAlign = "left";
      context.fillText(lowerIndicator, left, lowerTop - 17);
      const lowerKeys = lowerIndicator === "VOL" ? ["MV5", "MV10"] : [];
      let legendX = left + context.measureText(lowerIndicator).width + 16;
      for (const [index, label] of lowerKeys.entries()) {
        const color = [colors.ma5, colors.ma10, colors.ma20][index];
        if (legendX + context.measureText(label).width + 20 > left + plotWidth) break;
        context.fillStyle = color;
        context.fillRect(legendX, lowerTop - 22, 12, 2);
        context.fillText(label, legendX + 16, lowerTop - 17);
        legendX += context.measureText(label).width + 30;
      }
    }

    const drawLowerLine = (
      values: Array<number | null>,
      color: string,
      min: number,
      max: number,
      width = 1.4,
      first = 0,
    ) => {
      context.beginPath();
      context.strokeStyle = color;
      context.lineWidth = width;
      let started = false;
      for (let index = Math.max(first, range.from); index <= range.to; index += 1) {
        const value = values[index];
        if (value === null || !Number.isFinite(value)) {
          started = false;
          continue;
        }
        const x = xFor(globalToLocal(index));
        const y = lowerTop + ((max - value) / (max - min)) * (lowerBottom - lowerTop);
        if (!started) {
          context.moveTo(x, y);
          started = true;
        } else context.lineTo(x, y);
      }
      context.stroke();
      context.lineWidth = 1;
      if (oscillator && inspected && hover && hover.index >= first) {
        const value = values[hover.index];
        if (value == null || !Number.isFinite(value)) return;
        const y = lowerTop + ((max - value) / (max - min)) * (lowerBottom - lowerTop);
        context.fillStyle = color;
        context.beginPath();
        context.arc(inspectedX, y, 3, 0, 2 * Math.PI);
        context.fill();
      }
    };

    const lower = priceOnly ? null : lowerIndicator;
    if (lower === "VOL") {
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
      drawLowerLine(indicators.volumeMa5, colors.ma5, 0, maxVolume);
      drawLowerLine(indicators.volumeMa10, colors.ma10, 0, maxVolume);
      context.fillStyle = colors.text;
      context.fillText(compactNumber(maxVolume), left + plotWidth + 8, lowerTop + 4, right - 12);
      context.fillText("0", left + plotWidth + 8, lowerBottom + 3);
    } else if (lower === "MACD") {
      // Calculate only the scale from the visible window. The signal series
      // retain their full history when the user zooms or pans.
      const { macdDif, macdDea, macdHist } = indicators;
      let peak = 0;
      for (const series of [macdDif, macdDea, macdHist]) {
        for (let index = range.from; index <= range.to; index++) {
          if (Number.isFinite(series[index])) peak = Math.max(peak, Math.abs(series[index]));
        }
      }
      const limit = peak * 1.08 || 0.01;
      const zeroY = (lowerTop + lowerBottom) / 2;
      const pixelsPerUnit = (lowerBottom - lowerTop) / (2 * limit);
      const barWidth = Math.min(14, candleWidth * 0.64);
      for (let index = range.from; index <= range.to; index++) {
        const value = macdHist[index];
        if (!Number.isFinite(value) || value === 0) continue;
        context.fillStyle = value > 0 ? colors.upFill : colors.downFill;
        context.fillRect(xFor(globalToLocal(index)) - barWidth / 2, zeroY, barWidth, -value * pixelsPerUnit);
      }
      context.strokeStyle = colors.neutral;
      context.beginPath();
      context.moveTo(left, zeroY);
      context.lineTo(left + plotWidth, zeroY);
      context.stroke();
      context.fillStyle = colors.text;
      context.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textAlign = "left";
      for (const tick of [limit, 0, -limit]) {
        context.fillText(macdValue(tick), left + plotWidth + 8, zeroY - tick * pixelsPerUnit + 4, right - 12);
      }
      drawLowerLine(macdDif, colors.ma5, -limit, limit, 1.8);
      drawLowerLine(macdDea, colors.ma10, -limit, limit, 1.8);
      if (inspected && hover) {
        for (const [series, color] of [[macdDif, colors.ma5], [macdDea, colors.ma10]] as const) {
          const value = series[hover.index];
          if (!Number.isFinite(value)) continue;
          context.fillStyle = color;
          context.beginPath();
          context.arc(inspectedX, zeroY - value * pixelsPerUnit, 3, 0, 2 * Math.PI);
          context.fill();
        }
      }
    } else if (lower === "RSI") {
      drawThresholds(context, left, plotWidth, lowerTop, lowerBottom, [30, 70], 0, 100, colors.gridStrong);
      drawLowerLine(indicators.rsi, colors.ma10, 0, 100, 1.4);
      drawLowerAxis(context, left + plotWidth + 8, lowerTop, lowerBottom, [100, 70, 30, 0], 0, 100, colors.text);
    } else if (lower === "KDJ") {
      const j = indicators.j.slice(Math.max(range.from, 8), range.to + 1).filter(Number.isFinite);
      const min = Math.min(-20, ...j);
      const max = Math.max(120, ...j);
      drawThresholds(context, left, plotWidth, lowerTop, lowerBottom, [20, 80], min, max, colors.gridStrong);
      drawLowerLine(indicators.k, colors.ma5, min, max, 1.4, 8);
      drawLowerLine(indicators.d, colors.ma10, min, max, 1.4, 8);
      drawLowerLine(indicators.j, colors.ma20, min, max, 1.4, 8);
      drawLowerAxis(context, left + plotWidth + 8, lowerTop, lowerBottom, [100, 80, 20, 0], min, max, colors.text);
    }

    context.fillStyle = colors.text;
    context.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "center";
    const labelWidth = context.measureText(visible[0].label).width;
    const labelCount = Math.min(8, visible.length, Math.max(1, Math.floor(plotWidth / (labelWidth + 22))));
    const dateWidth = inspected ? context.measureText(inspected.key).width + 16 : 0;
    const dateX = Math.max(dateWidth / 2 + 2, Math.min(inspectedX, size.width - dateWidth / 2 - 2));
    for (let step = 0; step < labelCount; step += 1) {
      const localIndex = Math.round((step / Math.max(labelCount - 1, 1)) * (visible.length - 1));
      const candle = visible[localIndex];
      const labelX = Math.max(4 + labelWidth / 2, xFor(localIndex));
      if (inspected && Math.abs(labelX - dateX) < (dateWidth + labelWidth) / 2 + 4) continue;
      context.fillText(candle.label, labelX, size.height - 10);
    }

    context.strokeStyle = last.change === 0 ? colors.neutral : last.change > 0 ? colors.upGuide : colors.downGuide;
    context.setLineDash([3, 3]);
    context.beginPath();
    context.moveTo(left, lastY);
    context.lineTo(left + plotWidth, lastY);
    context.stroke();
    context.setLineDash([]);
    context.fillStyle = last.change === 0 ? colors.neutral : last.change > 0 ? colors.up : colors.down;
    context.beginPath();
    context.roundRect(left + plotWidth + 4, lastY - 11, right - 8, 22, 4);
    context.fill();
    context.fillStyle = colors.contrast;
    context.textAlign = "center";
    context.font = "700 12px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.fillText(last.close.toFixed(last.close < 1 ? 4 : 3), size.width - right / 2, lastY + 4, right - 14);

    if (inspected) {
      const y = yForPrice(inspected.close);
      context.strokeStyle = colors.hover;
      context.setLineDash([4, 4]);
      context.beginPath();
      context.moveTo(inspectedX, mainTop);
      context.lineTo(inspectedX, lowerBottom);
      context.moveTo(left, y);
      context.lineTo(left + plotWidth, y);
      context.stroke();
      context.setLineDash([]);
      context.fillStyle = colors.textStrong;
      context.strokeStyle = colors.contrast;
      context.lineWidth = 1.5;
      context.beginPath();
      context.arc(inspectedX, y, 4, 0, Math.PI * 2);
      context.fill();
      context.stroke();
      context.beginPath();
      context.roundRect(dateX - dateWidth / 2, size.height - 25, dateWidth, 22, 4);
      context.fill();
      context.fillStyle = colors.contrast;
      context.fillText(inspected.key, dateX, size.height - 10);
    }

    layoutRef.current = { left, plotWidth, candleWidth, from: range.from, to: range.to, mainTop, mainBottom, priceMin, priceMax };
  }, [activeLines, annotations, benchmarkVisible, candles, colors, eventsByDate, holdingRiskPlan, hover, indicators, lowerIndicator, mainBottom, normalizedBenchmark, oscillator, overlays, priceOnly, range, rangeEpoch, size, visible]);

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
      if (crossedMidline || hover.keyboard) setHover({ ...hover, x, y, keyboard: false });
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
  const hoveredGuide = hover && !priceOnly ? indicators.guidePoints[hover.index] : null;
  const hoveredTurn = hover && overlays?.nineTurn ? indicators.nineTurn[hover.index] : null;
  const hoveredEvent = hoveredCandle ? hover?.event && events.includes(hover.event) ? hover.event
    : eventsByDate.get(hoveredCandle.date)?.[0] : null;
  const hoverTone = hoveredCandle?.change && hoveredCandle.change !== 0
    ? hoveredCandle.change > 0 ? "is-up" : "is-down"
    : "";
  const latestCandle = candles.at(-1);
  const changeToLatestPct = hoveredCandle && !hoveredCandle.time ? closeChangePct(hoveredCandle, latestCandle) : null;
  const firstVisible = visible[0];
  const lastVisible = visible.at(-1);
  const visibleChange = visible.length > 1 ? closeChangePct(firstVisible, lastVisible) : null;
  const atLatest = range.to >= candles.length - 1;
  const reading = hoveredCandle ?? lastVisible;
  const readingIndex = hoveredCandle && hover ? hover.index : range.to;
  const showMacd = !priceOnly && lowerIndicator === "MACD" && !!reading;
  const histogram = showMacd ? indicators.macdHist[readingIndex] : 0;
  const oscillatorParams = lowerIndicator === "KDJ" ? "(9,3,3)" : "(14)";

  return (
    <div className="market-chart-frame" data-lower-indicator={priceOnly ? undefined : lowerIndicator}>
      <div className="market-chart-control-dock">
        <div className="chart-window-info">
          {firstVisible && lastVisible && <div className="chart-window-stats">
            <span>{firstVisible.key}{visible.length > 1 && ` → ${lastVisible.key}`}</span>
            <span title="按图表价格计算，末根收价除以首根收价再减一">首末收价涨跌 <strong className={visibleChange ? visibleChange > 0 ? "is-up" : "is-down" : ""}>
              {visibleChange == null ? "—" : `${visibleChange > 0 ? "+" : ""}${formatNumber(visibleChange, 2)}%`}
            </strong></span>
            {lastVisible.provisional && <span className="chart-forming">末根未定稿</span>}
            <button type="button" disabled={atLatest} onClick={() => onRangeChange(rangeForLatest(candles.length, visible.length))}
              title="保留当前显示根数，移动到最新一根">回到最新</button>
          </div>}
          {benchmarkCandles.length > 0 && (benchmarkVisible
            ? <div className="chart-benchmark-label">青色虚线 · {benchmarkName}归一化走势</div>
            : <div>当前区间缺少 {benchmarkName} 连续对照数据</div>)}
          <div className="chart-hint">Ctrl/⌘ + 滚轮缩放 · Shift + 滚轮或横拖平移 · 双击复位 · ← → 逐根查看{overlays?.nineTurn ? "九转计数" : ""}</div>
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
          <div className="chart-quick-range" role="group" aria-label="常用区间">
            {[20, 60, 120, 250, 0].map(count => (
              <button type="button" key={count} disabled={!candles.length}
                aria-pressed={atLatest && (count ? visible.length === count : visible.length === candles.length)}
                onClick={() => onRangeChange(rangeForLatest(candles.length, count || candles.length))}>
                {!count ? "全部" : firstVisible?.time ? count + "根" : count === 250 ? "1年" : count + "日"}
              </button>
            ))}
          </div>
        </div>
      </div>
      {reading && activeLines.length > 0 && (
        <div className="chart-line-readings" role="group" aria-label={`${reading.key} 主图指标`}>
          <span>{reading.key}</span>
          {activeLines.map(({ key, label, color, dashed }) => {
            const value = key === "vwap" && !(reading.volume > 0) ? null : indicators[key][readingIndex];
            const estimated = key === "vwap" && !reading.time && dailyContexts?.[reading.date]?.amountEstimated;
            return <span key={key}>
              <i aria-hidden="true" style={{ borderColor: colors[color], borderStyle: dashed ? "dashed" : "solid" }} />
              {label} <b>{value == null || !Number.isFinite(value) ? "—" : (estimated ? "约 " : "") + formatNumber(value, value < 1 ? 4 : 3)}</b>
            </span>;
          })}
        </div>
      )}
      {security && <div className="chart-identity">
        <strong><i aria-hidden="true" />TrendSight · {security}</strong>
        <span>{period} · {priceBasis}</span><span>截至 {lastVisible?.key ?? "—"}</span>
      </div>}
      <div className="chart-inspection">
        <div className={`chart-stage ${isDragging ? "is-dragging" : ""}`} ref={wrapRef}
          style={{ "--price-bottom": `${mainBottom}px` } as CSSProperties}>
        <canvas
        ref={canvasRef}
        role="img"
        aria-describedby={[!priceOnly && "chart-accessible-summary", showMacd && "chart-macd-readings", oscillator && reading && "chart-oscillator-readings", hoveredCandle && "chart-day-tooltip"].filter(Boolean).join(" ")}
        aria-label={`K线图，共 ${candles.length} 根，${candles.length ? `当前显示第 ${range.from + 1} 到 ${range.to + 1} 根` : "暂无可显示 K 线"}；悬停或使用左右方向键可逐根查看开高低收、成交量与成交额，按 Escape 清除明细；按住 Ctrl 或 Command 并滚轮缩放，Shift 加滚轮或横向拖动平移，双击复位；叠加 ${events.length} 个新闻或财务事件、${annotations.length} 个研究标注${holdingRiskPlan?.lines.length ? `；${holdingRiskPlan.lines.map((line) => `${line.label} ${formatNumber(line.price, 3)}`).join("，")}` : ""}`}
        tabIndex={0}
        style={{ touchAction: "pan-y pinch-zoom" }}
        onPointerDown={(event) => {
          if (event.isPrimary === false || dragRef.current) return;
          if (event.pointerType === "mouse" && event.button !== 0) return;
          const intent = event.pointerType === "touch" ? "pending" : "horizontal";
          dragRef.current = {
            x: event.clientX,
            y: event.clientY,
            from: range.from,
            to: range.to,
            lastRange: range,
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
          if (dragRef.current ? dragRef.current.pointerId !== event.pointerId : event.pointerType === "touch") return;
          if (dragRef.current && layoutRef.current) {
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
            const next = panKlineRange(dragRef.current, candles.length, candleDelta);
            // Several pixels can map to one candle, especially at either boundary.
            const last = dragRef.current.lastRange;
            if (next.from === last.from && next.to === last.to) return;
            dragRef.current.lastRange = next;
            onRangeChange(next);
          } else {
            updateHover(event.clientX, event.clientY);
          }
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          const gesture = dragRef.current;
          const pointerType = gesture?.pointerType;
          dragRef.current = null;
          setIsDragging(false);
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
          if (pointerType !== "touch" || gesture?.intent === "pending") updateHover(event.clientX, event.clientY);
        }}
        onPointerCancel={(event) => cancelKlineDrag(event.pointerId, dragRef, setIsDragging)}
        onLostPointerCapture={(event) => cancelKlineDrag(event.pointerId, dragRef, setIsDragging)}
        onPointerLeave={(event) => {
          // A previous keyboard selection can leave the canvas focused during a later mouse hover.
          if (event.pointerType !== "touch" && !dragRef.current && !hover?.keyboard && !hover?.event) {
            setHover(null);
            onHover(null);
          }
        }}
        onBlur={(event) => {
          // On phones the detail card sits above the indicator buttons. Hiding
          // it on pointerdown would move the target before the click arrives.
          if (event.relatedTarget instanceof Element && event.relatedTarget.closest(".chart-footer-controls")) return;
          setHover(null);
          onHover(null);
        }}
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
          if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
          const inspect = (index: number) => {
            const layout = layoutRef.current;
            const x = layout ? layout.left + (index - range.from + 0.5) * layout.candleWidth : 0;
            setHover({ index, x, y: 0, rangeEpoch, keyboard: true });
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
        {eventGroups.map(({ x, items }) => {
          const { event } = items[0];
          const label = items.length > 1 ? items.length : { news: "N", dividend: "D", report: "F" }[event.kind];
          const background = event.kind === "report" ? colors.ma5 : event.kind === "dividend" ? colors.ma20
            : event.tone === "up" ? colors.up : event.tone === "down" ? colors.down : colors.ma10;
          return <button key={event.date} className="chart-event-marker" type="button" style={{ left: x }}
            aria-label={`${event.date} 起 · ${items.length} 条事件 · ${[...new Set(items.map(item => eventLabels[item.event.kind]))].join("、")}`}
            aria-haspopup="dialog" onClick={() => setEventDate(event.date)}>
            <span style={{ background, color: colors.contrast }}>{label}</span>
          </button>;
        })}
        <dialog className="chart-marker-list" ref={eventDialog} aria-label="图表事件明细" onClose={() => setEventDate("")}>
          <header>图表事件 · {openEvents?.items.length} 条
            <button type="button" onClick={() => eventDialog.current?.close()}>关闭</button>
          </header>
          {openEvents?.items.map(({ x, offset, event }, i) => (
            <button type="button" key={i} onClick={() => {
              eventDialog.current?.close();
              canvasRef.current?.focus({ preventScroll: true });
              const index = range.from + offset;
              setHover({ index, x, y: 0, rangeEpoch, event });
              onHover(index);
            }}>
              <strong>{event.date} · {eventLabels[event.kind]}</strong>
              <span>{event.label}</span>
            </button>
          ))}
        </dialog>
        {oscillator && reading && (
          <div className="chart-macd-readings chart-oscillator-readings" id="chart-oscillator-readings"
            role="group" data-candle={reading.key} aria-label={`${reading.key} ${lowerIndicator}${oscillatorParams} 副图`}>
            <strong><span>{oscillatorParams}</span></strong>
            {oscillatorReadings(indicators, lowerIndicator, readingIndex).map(({ label, color, value }) =>
              <span key={label} data-metric={label}><i aria-hidden="true" style={{ background: colors[color] }} />
                {label} <b>{value == null ? "—" : value.toFixed(3)}</b>
              </span>)}
            <span className="chart-macd-date">{reading.key}</span>
          </div>
        )}
        {showMacd ? (
          <div className="chart-macd-readings" id="chart-macd-readings" role="group" data-candle={reading.key} aria-label={`${reading.key} MACD 副图`}>
            <strong>MACD <span>(12,26,9)</span></strong>
            <span data-metric="DIF"><i aria-hidden="true" style={{ background: colors.ma5 }} />DIF <b>{macdValue(indicators.macdDif[readingIndex])}</b></span>
            <span data-metric="DEA"><i aria-hidden="true" style={{ background: colors.ma10 }} />DEA <b>{macdValue(indicators.macdDea[readingIndex])}</b></span>
            <span data-metric="HIST">
              <i aria-hidden="true" />柱值 <b className={histogram > 0 ? "is-up" : histogram < 0 ? "is-down" : ""}>{macdValue(histogram)}</b>
            </span>
            <span className="chart-macd-date">{reading.key}</span>
          </div>
        ) : null}
        </div>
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
                <small>{hoveredCandle.time ? "分时 K 线明细" : "日 K 明细"}{estimatedAmount && !priceOnly && " · 成交额估算"}</small>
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
              {!priceOnly && <>
              <div><dt>成交量</dt><dd>{compactNumber(hoveredCandle.volume)}</dd></div>
              <div><dt>成交额</dt><dd>{estimatedAmount && "约 "}{compactNumber(hoveredCandle.amount)}</dd></div>
              <div><dt>均价</dt><dd>{hoveredCandle.volume > 0 ? (estimatedAmount ? "约 " : "") + candlePrice(hoveredCandle.vwap) : "—"}</dd></div>
              <div><dt>换手率</dt><dd>{hoveredCandle.turnoverPct == null ? "—" : `${formatNumber(hoveredCandle.turnoverPct, 2)}%`}</dd></div>
              </>}
            </dl>
            {!hoveredCandle.time ? (
              <dl className="chart-day-return">
                <dt>距今涨跌幅<small>截至 {latestCandle?.date ?? "—"}</small></dt>
                <dd className={changeToLatestPct === null || changeToLatestPct === 0 ? "" : changeToLatestPct > 0 ? "is-up" : "is-down"}>
                  {changeToLatestPct === null ? "—" : `${changeToLatestPct > 0 ? "+" : ""}${formatNumber(changeToLatestPct, 2)}%`}
                </dd>
              </dl>
            ) : null}
            {hoveredGuide || hoveredTurn || hoveredEvent ? (
              <footer className="chart-day-meta">
                {hoveredGuide ? <span className="chart-day-guide" style={hoveredGuide.confidence === "watch" ? { color: "var(--apple-warning)" } : undefined}>信号 {formatGuide(hoveredGuide)} {hoveredGuide.setup}{candles[hover.index]?.provisional ? " · 形成中" : ""}</span> : null}
                {hoveredTurn ? <span className="chart-day-guide">九转 · {hoveredTurn.direction === "buy" ? "下跌" : "上涨"} {hoveredTurn.count}{hoveredTurn.completed ? " · 完成" : ""}</span> : null}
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
    && previous.security === next.security && previous.period === next.period
    && previous.priceBasis === next.priceBasis && previous.priceOnly === next.priceOnly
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

const layerNames = {
  ma5: "MA5", ma10: "MA10", ma20: "MA20", ema: "EMA", boll: "BOLL", vwap: "VWAP", nineTurn: "九转", guides: "B/S",
};

// A separate chart viewport keeps temporary zoom, layers and selection out of
// saved research views. A modal also works when element fullscreen is unavailable.
export function ExpandedMarketChart({ mode, quote, onExit, ...chart }: Props & {
  mode: "focus" | "full" | null;
  quote: string;
  onExit: () => void;
}) {
  const focus = mode === "focus";
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [range, setRange] = useState(chart.range);
  const [lower, setLower] = useState(chart.lowerIndicator);
  const [layers, setLayers] = useState(() => focus
    ? Object.fromEntries(Object.keys(layerNames).map(key => [key, false])) as Props["overlays"]
    : chart.overlays);
  const [settings, setSettings] = useState(false);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const nativeTarget = document.fullscreenElement;
    const check = () => {
      if (nativeTarget && document.fullscreenElement !== nativeTarget) dialog.close();
    };
    document.addEventListener("fullscreenchange", check);
    return () => document.removeEventListener("fullscreenchange", check);
  }, []);
  return (
    <dialog ref={dialogRef} className="expanded-market-chart" aria-label={focus ? "专注看价" : "全屏研究图表"}
      onClose={onExit}>
      <header>
        <strong>{chart.security} · {chart.period}</strong>
        {!focus && <button type="button" aria-expanded={settings} aria-controls="expanded-chart-settings"
          onClick={() => setSettings(current => !current)}>指标</button>}
        <button type="button" onClick={() => dialogRef.current?.close()}>{focus ? "退出专注" : "退出全屏"}</button>
      </header>
      <p>{quote}</p>
      {!focus && <div id="expanded-chart-settings" hidden={!settings}>
        <div role="group" aria-label="主图指标">
          {(Object.keys(layerNames) as OverlayKey[]).map(key =>
            <button type="button" key={key} aria-pressed={layers[key]}
              onClick={() => setLayers(current => ({ ...current, [key]: !current[key] }))}>{layerNames[key]}</button>)}
        </div>
        <div role="group" aria-label="副图指标">
          {(["VOL", "MACD", "KDJ", "RSI"] as const).map(indicator =>
            <button type="button" key={indicator} aria-pressed={lower === indicator}
              onClick={() => setLower(indicator)}>{indicator}</button>)}
        </div>
      </div>}
      <MarketChart {...chart} priceOnly={focus} overlays={layers} lowerIndicator={lower}
        events={focus ? [] : chart.events} annotations={focus ? [] : chart.annotations}
        holdingRiskPlan={focus ? null : chart.holdingRiskPlan} benchmarkCandles={focus ? [] : chart.benchmarkCandles}
        range={range} onRangeChange={setRange} onHover={() => {}} />
    </dialog>
  );
}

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
  context.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
  context.textAlign = "left";
  for (const { value, y } of lowerAxisTicks(values, top, bottom, min, max)) {
    context.fillText(String(value), x, y + 3);
  }
}
