"use client";

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { AppSelect, SelectOption } from "./AppSelect";
import { useAppearance } from "./AppearanceProvider";
import styles from "./FinancialChart.module.css";

export type FinancialChartSeries = {
  key: string;
  label: string;
  values: Array<number | null>;
  color: string;
  kind: "bar" | "line";
  axis?: "left" | "right";
  dashed?: boolean;
};

// FinancialDashboard supplies bright series colors for dark backgrounds.
// Keep swatches, strokes and bars identical on the light surface as well.
const lightInks: Record<string, string> = {
  "#63c7ff": "#2861cd",
  "#f3b760": "#ae6200",
  "#c38cff": "#7747bb",
  "#ff8f70": "#bb4236",
};

export default function FinancialChart({
  labels,
  series,
  leftUnit = "元",
  rightUnit = "%",
  height = 230,
  ariaLabel,
}: {
  labels: string[];
  series: FinancialChartSeries[];
  leftUnit?: string;
  rightUnit?: string;
  height?: number;
  ariaLabel: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tap = useRef<{ id: number; x: number; y: number } | null>(null);
  const { appearance } = useAppearance();
  const plottedSeries = useMemo(() => appearance === "dark" ? series : series.map(item => ({
    ...item, color: lightInks[item.color] ?? item.color,
  })), [appearance, series]);
  const [selected, setSelected] = useState("");
  const [highlight, setHighlight] = useState("");
  const emphasis = series.length > 1 && series.some(item => item.key === highlight) ? highlight : "";
  const hasData = series.some(item => item.values.some(value => value != null && Number.isFinite(value)));
  const period = selected && labels.includes(selected) ? selected : labels.at(-1) ?? "";
  const selectedIndex = labels.indexOf(period);
  const parent = series.find(item => item.key === "net-margin")?.values[selectedIndex];
  const adjusted = series.find(item => item.key === "deduct-margin")?.values[selectedIndex];
  // A scroll or pinch can begin on the plot. Only a completed tap selects a period.
  const isTap = (event: PointerEvent<HTMLCanvasElement>) => {
    const start = tap.current;
    return start && start.id === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8;
  };
  const cancelTap = (event: PointerEvent<HTMLCanvasElement>) => {
    if (tap.current?.id === event.pointerId) tap.current = null;
  };
  const inspectPeriod = (event: PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const { left, right } = chartMargins(series);
    const plotWidth = rect.width - left - right;
    if (plotWidth <= 0) return;
    const slot = Math.floor((event.clientX - rect.left - left) / plotWidth * labels.length);
    setSelected(labels[Math.max(0, Math.min(labels.length - 1, slot))]);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => drawChart(canvas, labels, plottedSeries, leftUnit, rightUnit, height, selectedIndex, appearance === "dark", emphasis);
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [labels, plottedSeries, leftUnit, rightUnit, height, selectedIndex, appearance, emphasis]);

  if (!labels.length || !hasData) return <p className={styles.unavailable}>所选期间没有可绘制的{ariaLabel}数据</p>;

  return (
    <div className={`financial-chart-shell ${styles.chart}`}>
      <div className={styles.readout}>
        <AppSelect value={period} aria-label={`${ariaLabel} · 报告期`} onChange={event => setSelected(event.target.value)}>
          {labels.map(label => <SelectOption key={label} value={label}>{label}</SelectOption>)}
        </AppSelect>
        <dl aria-label={`${period} 财务数据`}>
          {plottedSeries.map(item => {
            const value = item.values[selectedIndex];
            const unit = item.axis === "right" ? rightUnit : leftUnit;
            const legend = <><i aria-hidden="true" data-kind={item.kind} data-dashed={item.dashed} style={{ color: item.color }} />{item.label}</>;
            return <div key={item.key}>
              <dt>{series.length === 1 ? legend : <button type="button" aria-pressed={emphasis === item.key}
                disabled={!item.values.some(value => value != null && Number.isFinite(value))}
                title={emphasis === item.key ? "再次选择恢复全部" : "突出" + item.label}
                onClick={() => setHighlight(emphasis === item.key ? "" : item.key)}>{legend}</button>}</dt>
              <dd>{formatReading(value, unit)}</dd>
            </div>;
          })}
        </dl>
        {parent != null && adjusted != null && <div className={styles.difference} aria-live="polite">
          {period} · 归母净利率 − 扣非净利率 = {formatReading(parent - adjusted, "个百分点")}
        </div>}
        {emphasis && <button className={styles.reset} type="button" onClick={() => setHighlight("")}>恢复全部</button>}
      </div>
      <canvas ref={canvasRef} style={{ height }} role="img" tabIndex={0}
        aria-label={`${ariaLabel} · ${period}，按左右方向键查看相邻报告期，Home 和 End 跳到首末期`}
        onKeyDown={event => {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          const target = { Home: 0, End: labels.length - 1, ArrowLeft: selectedIndex - 1, ArrowRight: selectedIndex + 1 };
          if (!Object.hasOwn(target, event.key)) return;
          event.preventDefault();
          setSelected(labels[Math.max(0, Math.min(labels.length - 1, target[event.key as keyof typeof target]))]);
        }}
        onPointerDown={event => {
          if (event.pointerType !== "touch") return inspectPeriod(event);
          tap.current = event.isPrimary ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
        }}
        onPointerMove={event => {
          if (event.pointerType === "mouse") inspectPeriod(event);
          else if (!isTap(event)) cancelTap(event);
        }}
        onPointerUp={event => {
          if (isTap(event)) inspectPeriod(event);
          cancelTap(event);
        }}
        onPointerCancel={cancelTap}
        onLostPointerCapture={cancelTap} />
    </div>
  );
}

function chartMargins(series: FinancialChartSeries[]) {
  return { top: 12, right: series.some(item => item.axis === "right") ? 55 : 14, bottom: 34, left: 60 };
}

function formatReading(value: number | null, unit: string) {
  if (value == null || !Number.isFinite(value)) return "—";
  const number = value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (unit === "USD") return `$${number}`;
  if (unit === "指数") return number;
  return `${number}${unit === "%" ? "" : " "}${unit}`;
}

function drawChart(
  canvas: HTMLCanvasElement,
  labels: string[],
  series: FinancialChartSeries[],
  leftUnit: string,
  rightUnit: string,
  height: number,
  selectedIndex: number,
  dark: boolean,
  highlight = "",
) {
  const width = canvas.clientWidth;
  if (!width) return;
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const context = canvas.getContext("2d");
  if (!context) return;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);

  const hasRightAxis = series.some(item => item.axis === "right" && item.values.some(value => value != null));
  const margin = chartMargins(series);
  const plotWidth = Math.max(1, width - margin.left - margin.right);
  const plotHeight = Math.max(1, height - margin.top - margin.bottom);
  const leftRange = rangeFor(series.filter((item) => (item.axis ?? "left") === "left"));
  const rightRange = rangeFor(series.filter((item) => item.axis === "right"));
  const y = (value: number, axis: "left" | "right") => {
    const range = axis === "right" ? rightRange : leftRange;
    return margin.top + ((range.max - value) / (range.max - range.min)) * plotHeight;
  };
  const slotWidth = plotWidth / Math.max(1, labels.length);
  const x = (index: number) => margin.left + slotWidth * (index + 0.5);

  const axisColor = dark ? "#a4b6d0" : "#526680";
  const emphasis = dark ? "#90b4ff" : "#2454d6";
  context.fillStyle = dark ? "rgba(144, 180, 255, .105)" : "rgba(36, 84, 214, .07)";
  context.fillRect(x(selectedIndex) - slotWidth / 2, margin.top, slotWidth, plotHeight);
  context.font = '12px system-ui, sans-serif';
  context.textBaseline = "middle";
  const divisions = 4;
  const leftStep = (leftRange.max - leftRange.min) / divisions;
  const rightStep = (rightRange.max - rightRange.min) / divisions;
  const barSeries = series.filter((item) => item.kind === "bar");
  const baseline = (axis: "left" | "right") => barSeries.some(item => (item.axis ?? "left") === axis) ? y(0, axis) : null;
  const leftZero = baseline("left");
  const rightZero = baseline("right");
  for (let tick = 0; tick <= divisions; tick += 1) {
    const ratio = tick / divisions;
    const gridY = margin.top + ratio * plotHeight;
    context.strokeStyle = dark ? "#2b3b53" : "#e1e9f3";
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(margin.left, gridY);
    context.lineTo(width - margin.right, gridY);
    context.stroke();
    context.fillStyle = axisColor;
    context.textAlign = "right";
    if (leftZero == null || Math.abs(gridY - leftZero) >= 14) {
      context.fillText(formatAxis(leftRange.max - tick * leftStep, leftUnit, leftStep), margin.left - 7, gridY, margin.left - 8);
    }
    if (hasRightAxis && (rightZero == null || Math.abs(gridY - rightZero) >= 14)) {
      context.textAlign = "left";
      context.fillText(formatAxis(rightRange.max - tick * rightStep, rightUnit, rightStep), width - margin.right + 7, gridY, margin.right - 8);
    }
  }

  for (const axis of ["left", "right"] as const) {
    const zero = axis === "left" ? leftZero : rightZero;
    if (zero == null || (axis === "right" && !hasRightAxis)) continue;
    context.fillStyle = dark ? "#617898" : "#a5b5cb";
    context.fillRect(margin.left, zero, plotWidth, 1);
    context.fillStyle = axisColor;
    context.textAlign = axis === "left" ? "right" : "left";
    context.fillText(axis === "left" ? formatAxis(0, leftUnit, leftStep) : formatAxis(0, rightUnit, rightStep),
      axis === "left" ? margin.left - 7 : width - margin.right + 7, zero, margin[axis] - 8);
  }
  const barGroupWidth = Math.min(slotWidth * 0.68, 54);
  const barStep = barGroupWidth / Math.max(1, barSeries.length);
  const barWidth = Math.max(1, barStep - Math.min(2, barStep * 0.2));
  barSeries.forEach((item, seriesIndex) => {
    context.globalAlpha = highlight && item.key !== highlight ? .2 : 1;
    const axis = item.axis ?? "left";
    const zeroY = y(0, axis);
    item.values.forEach((value, index) => {
      if (value == null || !Number.isFinite(value)) return;
      const valueY = y(value, axis);
      const left = x(index) - barGroupWidth / 2 + (seriesIndex + 0.5) * barStep - barWidth / 2;
      const barHeight = Math.max(1, Math.abs(zeroY - valueY));
      const radius = Math.min(4, barWidth / 2, barHeight / 2);
      context.fillStyle = index === selectedIndex ? item.color : colorWithAlpha(item.color, .68);
      context.beginPath();
      context.roundRect(left, Math.min(zeroY, valueY), barWidth, barHeight,
        value >= 0 ? [radius, radius, 0, 0] : [0, 0, radius, radius]);
      context.fill();
    });
  });

  // Paint the emphasized line last so a coincident series cannot obscure it.
  const lines = series.filter(item => item.kind === "line");
  if (highlight) lines.sort((a, b) => Number(a.key === highlight) - Number(b.key === highlight));
  lines.forEach((item) => {
    context.globalAlpha = highlight && item.key !== highlight ? .2 : 1;
    const axis = item.axis ?? "left";
    context.strokeStyle = item.color;
    context.lineWidth = item.key === highlight ? 3 : 2;
    context.lineJoin = "round";
    context.setLineDash(item.dashed ? [5, 4] : []);
    context.beginPath();
    let started = false;
    item.values.forEach((value, index) => {
      if (value == null || !Number.isFinite(value)) {
        started = false;
        return;
      }
      if (!started) context.moveTo(x(index), y(value, axis));
      else context.lineTo(x(index), y(value, axis));
      started = true;
    });
    context.stroke();
    context.setLineDash([]);
    item.values.forEach((value, index) => {
      if (value == null || !Number.isFinite(value)) return;
      const active = index === selectedIndex;
      const surface = dark ? "#131f32" : "#ffffff";
      context.fillStyle = active ? item.color : surface;
      context.strokeStyle = active ? surface : item.color;
      context.lineWidth = active ? 2 : 1.5;
      context.beginPath();
      context.arc(x(index), y(value, axis), active ? 4.8 : 2.8, 0, Math.PI * 2);
      context.fill();
      context.stroke();
    });
  });

  context.globalAlpha = 1;
  context.fillStyle = axisColor;
  context.textAlign = "center";
  context.textBaseline = "top";
  const widestLabel = Math.max(...labels.map(label => context.measureText(label).width));
  const labelStep = Math.max(1, Math.ceil((widestLabel + 10) / slotWidth));
  const labelX = (index: number) => Math.min(x(index), width - widestLabel / 2 - 2);
  labels.forEach((label, index) => {
    if (Math.abs(labelX(index) - labelX(selectedIndex)) < widestLabel + 8) return;
    if ((labels.length - index - 1) % labelStep !== 0) return;
    context.fillText(label, labelX(index), height - margin.bottom + 10);
  });
  context.fillStyle = emphasis;
  context.font = "650 12px system-ui, sans-serif";
  context.fillText(labels[selectedIndex], labelX(selectedIndex), height - margin.bottom + 10, widestLabel);
}

function rangeFor(series: FinancialChartSeries[]) {
  const values = series.flatMap((item) => item.values.filter((value): value is number => value != null && Number.isFinite(value)));
  if (!values.length) return { min: 0, max: 1 };
  const hasBars = series.some((item) => item.kind === "bar");
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (hasBars) {
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  // Equivalent ratios may differ by a few floating-point steps across reports.
  const scale = Math.max(1, Math.abs(min), Math.abs(max));
  const tolerance = 8 * Number.EPSILON * scale;
  if (max - min <= tolerance) {
    const padding = Math.max(0.02, Math.abs(min || 1) * 0.12);
    min -= padding;
    max += padding;
  } else {
    // Keep four intervals distinct at formatCompact's eight-decimal limit,
    // including when the tick labels are expressed in millions or billions.
    const padding = Math.max((max - min) * 0.1, scale * 4e-8);
    if (!hasBars || min < 0) min -= padding;
    if (!hasBars || max > 0) max += padding;
  }
  return { min, max };
}

function formatAxis(value: number, unit: string, step: number): string {
  const compact = (scale: number) => formatCompact(value / scale, step / scale);
  if (unit === "%") return `${compact(1)}%`;
  const absolute = Math.abs(value);
  if (unit === "USD") {
    if (absolute >= 1_000_000_000) return `$${compact(1_000_000_000)}B`;
    if (absolute >= 1_000_000) return `$${compact(1_000_000)}M`;
    if (absolute >= 1_000) return `$${compact(1_000)}K`;
    return `$${compact(1)}`;
  }
  if (unit !== "元") return compact(1);
  if (absolute >= 100_000_000) return `${compact(100_000_000)}亿`;
  if (absolute >= 10_000) return `${compact(10_000)}万`;
  return compact(1);
}

function formatCompact(value: number, step: number): string {
  const absolute = Math.abs(value);
  const standard = absolute >= 100 ? 0 : absolute >= 10 ? 1 : 2;
  const digits = Math.min(8, Math.max(standard, Math.ceil(-Math.log10(step))));
  const label = value.toFixed(digits).replace(/\.0+$|(?<=\.[0-9])0+$/, "");
  return label === "-0" ? "0" : label;
}

function colorWithAlpha(color: string, alpha: number): string {
  const hex = color.replace("#", "");
  if (hex.length !== 6) return color;
  const red = Number.parseInt(hex.slice(0, 2), 16);
  const green = Number.parseInt(hex.slice(2, 4), 16);
  const blue = Number.parseInt(hex.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}
