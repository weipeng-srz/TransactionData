"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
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
  const { appearance } = useAppearance();
  const [selected, setSelected] = useState("");
  const hasData = series.some(item => item.values.some(value => value != null && Number.isFinite(value)));
  const period = selected && labels.includes(selected) ? selected : labels.at(-1) ?? "";
  const selectedIndex = labels.indexOf(period);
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
    const draw = () => drawChart(canvas, labels, series, leftUnit, rightUnit, height, selectedIndex, appearance === "dark");
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [labels, series, leftUnit, rightUnit, height, selectedIndex, appearance]);

  if (!labels.length || !hasData) return <p className={styles.unavailable}>所选期间没有可绘制的{ariaLabel}数据</p>;

  return (
    <div className={`financial-chart-shell ${styles.chart}`}>
      <div className={styles.readout}>
        <select value={period} aria-label={`${ariaLabel} · 报告期`} onChange={event => setSelected(event.target.value)}>
          {labels.map(label => <option key={label} value={label}>{label}</option>)}
        </select>
        <dl aria-label={`${period} 财务数据`}>
          {series.map(item => {
            const value = item.values[selectedIndex];
            const unit = item.axis === "right" ? rightUnit : leftUnit;
            return <div key={item.key}>
              <dt><i aria-hidden="true" data-kind={item.kind} style={{ backgroundColor: item.color }} />{item.label}</dt>
              <dd>{formatReading(value, unit)}</dd>
            </div>;
          })}
        </dl>
      </div>
      <canvas ref={canvasRef} style={{ height }} role="img" aria-label={ariaLabel}
        onPointerMove={event => { if (event.pointerType === "mouse") inspectPeriod(event); }}
        onPointerDown={inspectPeriod} />
    </div>
  );
}

function chartMargins(series: FinancialChartSeries[]) {
  return { top: 12, right: series.some(item => item.axis === "right") ? 55 : 20, bottom: 32, left: 60 };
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

  const axisColor = dark ? "#b6becb" : "#526173";
  context.fillStyle = dark ? "rgba(71, 156, 255, .16)" : "rgba(0, 113, 227, .09)";
  context.fillRect(x(selectedIndex) - slotWidth / 2, margin.top, slotWidth, plotHeight);
  context.font = '10px "SFMono-Regular", Menlo, monospace';
  context.textBaseline = "middle";
  for (let tick = 0; tick <= 4; tick += 1) {
    const ratio = tick / 4;
    const gridY = margin.top + ratio * plotHeight;
    context.strokeStyle = "rgba(137, 158, 181, 0.13)";
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(margin.left, gridY);
    context.lineTo(width - margin.right, gridY);
    context.stroke();
    context.fillStyle = axisColor;
    context.textAlign = "right";
    context.fillText(formatAxis(leftRange.max - ratio * (leftRange.max - leftRange.min), leftUnit), margin.left - 7, gridY, margin.left - 8);
    if (hasRightAxis) {
      context.textAlign = "left";
      context.fillText(formatAxis(rightRange.max - ratio * (rightRange.max - rightRange.min), rightUnit), width - margin.right + 7, gridY, margin.right - 8);
    }
  }

  const barSeries = series.filter((item) => item.kind === "bar");
  const barGroupWidth = Math.min(slotWidth * 0.68, 54);
  const barStep = barGroupWidth / Math.max(1, barSeries.length);
  const barWidth = Math.max(1, barStep - Math.min(2, barStep * 0.2));
  barSeries.forEach((item, seriesIndex) => {
    const axis = item.axis ?? "left";
    const zeroY = y(0, axis);
    item.values.forEach((value, index) => {
      if (value == null || !Number.isFinite(value)) return;
      const valueY = y(value, axis);
      const left = x(index) - barGroupWidth / 2 + (seriesIndex + 0.5) * barStep - barWidth / 2;
      context.fillStyle = item.color;
      context.strokeStyle = colorWithAlpha(item.color, 0.9);
      context.lineWidth = 1;
      context.beginPath();
      context.rect(left, Math.min(zeroY, valueY), barWidth, Math.max(1, Math.abs(zeroY - valueY)));
      context.fill();
      context.stroke();
    });
  });

  series.filter((item) => item.kind === "line").forEach((item) => {
    const axis = item.axis ?? "left";
    context.strokeStyle = item.color;
    context.lineWidth = 1.8;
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
      context.fillStyle = dark ? "#1c1c1e" : "#ffffff";
      context.strokeStyle = item.color;
      context.lineWidth = 1.5;
      context.beginPath();
      context.arc(x(index), y(value, axis), 2.8, 0, Math.PI * 2);
      context.fill();
      context.stroke();
    });
  });

  context.fillStyle = axisColor;
  context.textAlign = "center";
  context.textBaseline = "top";
  const widestLabel = Math.max(...labels.map(label => context.measureText(label).width));
  const labelStep = Math.max(1, Math.ceil((widestLabel + 8) / slotWidth));
  labels.forEach((label, index) => {
    if ((labels.length - index - 1) % labelStep !== 0) return;
    context.fillText(label, Math.min(x(index), width - widestLabel / 2 - 1), height - margin.bottom + 10);
  });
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
  if (min === max) {
    const padding = Math.abs(min || 1) * 0.12;
    min -= padding;
    max += padding;
  } else {
    const padding = (max - min) * 0.1;
    if (!hasBars || min < 0) min -= padding;
    if (!hasBars || max > 0) max += padding;
  }
  return { min, max };
}

function formatAxis(value: number, unit: string): string {
  if (unit === "%") return `${formatCompact(value)}%`;
  const absolute = Math.abs(value);
  if (unit === "USD") {
    if (absolute >= 1_000_000_000) return `$${formatCompact(value / 1_000_000_000)}B`;
    if (absolute >= 1_000_000) return `$${formatCompact(value / 1_000_000)}M`;
    if (absolute >= 1_000) return `$${formatCompact(value / 1_000)}K`;
    return `$${formatCompact(value)}`;
  }
  if (unit !== "元") return formatCompact(value);
  if (absolute >= 100_000_000) return `${formatCompact(value / 100_000_000)}亿`;
  if (absolute >= 10_000) return `${formatCompact(value / 10_000)}万`;
  return formatCompact(value);
}

function formatCompact(value: number): string {
  const absolute = Math.abs(value);
  const digits = absolute >= 100 ? 0 : absolute >= 10 ? 1 : 2;
  return value.toFixed(digits).replace(/\.0+$|(?<=\.[0-9])0+$/, "");
}

function colorWithAlpha(color: string, alpha: number): string {
  const hex = color.replace("#", "");
  if (hex.length !== 6) return color;
  const red = Number.parseInt(hex.slice(0, 2), 16);
  const green = Number.parseInt(hex.slice(2, 4), 16);
  const blue = Number.parseInt(hex.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}
