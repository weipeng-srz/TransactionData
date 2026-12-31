"use client";

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { bindKlineWheelGuard, getKlineWheelIntent, klineRangeLength, normalizeWheelDelta, panKlineRange,
  rangeForLatest, resolveKlineDragIntent, wheelDeltaToKlinePan, zoomKlineRange, type KlineRange } from "../lib/klineViewport";
import { sessionNames, type USSessionBar } from "../lib/usSessionTypes";
import styles from "./USSessionChart.module.css";

type Props = { bars: USSessionBar[]; selected: number | undefined; onSelect: (index: number) => void };

const top = 33, floor = 187, baseline = 235, height = 266;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const colors = ["var(--apple-fall)", "var(--apple-secondary)", "var(--apple-rise)"];

// One slot per real observation. Irregular gaps are marked explicitly without
// synthesizing candles or letting a weekend consume the whole plot.
function plotModel(rows: USSessionBar[], width: number) {
  const high = Math.max(...rows.map(row => row.high));
  const low = Math.min(...rows.map(row => row.low));
  const maxVolume = Math.max(...rows.map(row => row.volume));
  const span = Math.max(high - low, high * 0.0002);
  const min = Math.max(0, low - (span - (high - low)) / 2);
  const digits = clamp(Math.ceil(-Math.log10(span / 4)) + 1, 2, 6);
  const right = Math.max(60, width - Math.max(54, (min + span).toFixed(Math.max(4, digits)).length * 7 + 12));
  const step = right / rows.length;
  const x = (i: number) => (i + 0.5) * step;
  const y = (price: number) => floor - (price - min) / span * (floor - top);
  const groups: { start: number; end: number; session: USSessionBar["session"] }[] = [];
  const gaps: number[] = [];
  // Batching by direction keeps SVG node count small, even in the all-session view.
  const paths = colors.map(color => ({ color, wicks: "", bodies: "", volume: "" }));
  rows.forEach((row, i) => {
    const group = groups.at(-1);
    if (group?.session === row.session) group.end = i + 1;
    else groups.push({ session: row.session, start: i, end: i + 1 });
    const prev = rows[i - 1];
    if (prev && Date.parse(row.at) - Date.parse(prev.at) > prev.minutes * 60000) gaps.push(i * step);
    const layer = paths[1 + Math.sign(row.close - row.open)];
    const xpos = x(i).toFixed(2);
    const a = y(Math.max(row.open, row.close)), b = y(Math.min(row.open, row.close));
    layer.wicks += `M${xpos} ${y(row.high).toFixed(2)}V${y(row.low).toFixed(2)}`;
    layer.bodies += `M${xpos} ${a.toFixed(2)}V${Math.max(a + 1, b).toFixed(2)}`;
    layer.volume += `M${xpos} ${baseline}v-${Math.max(1, row.volume / maxVolume * 30).toFixed(2)}`;
  });
  const ticks = Math.min(rows.length, Math.max(2, Math.floor(right / 72)));
  const labels = Array.from({ length: ticks }, (_, index) =>
    Math.round(index * (rows.length - 1) / Math.max(1, ticks - 1)));
  const grid = Array.from({ length: 5 }, (_, i) => min + i * span / 4);
  return { right, step, x, y, groups, grid, paths, gaps, digits, labels, rows };
}

export default function USSessionChart({ bars, selected, onSelect }: Props) {
  const frame = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ id: number; x: number; y: number; horizontal: boolean } | null>(null);
  const [width, setWidth] = useState(320);
  const [zoom, setZoom] = useState<KlineRange | null>(null);
  const total = bars.length;
  const hasBars = total > 0;
  const following = selected === undefined;
  const index = clamp(selected ?? total - 1, 0, total - 1);
  // The panel preserves selection by timestamp. A rolling refresh can move
  // that timestamp past either edge without an explicit chart gesture.
  const range = zoom && zoom.to < total
    ? panKlineRange(zoom, total, index - clamp(index, zoom.from, zoom.to))
    : rangeForLatest(total, total);
  const { from, to } = range;
  const visible = klineRangeLength(range);
  const model = useMemo(() => total ? plotModel(bars.slice(from, to + 1), width) : null, [bars, from, to, total, width]);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver(entries => {
      const w = Math.floor(entries[0]?.contentRect.width ?? 0);
      if (w > 0) setWidth(w);
    });
    observer.observe(element);
    const release = bindKlineWheelGuard(element);
    return () => { release?.(); observer.disconnect(); };
  }, [hasBars]);

  if (!model) return null;
  const { x, y, right, step, grid, digits, paths, groups, gaps, labels, rows } = model;
  const bar = bars[index];
  const cursor = x(index - from), priceY = y(bar.close);
  const body = Math.min(18, Math.max(0.55, step * 0.72));
  const select = (next: number) => {
    const i = clamp(next, 0, total - 1);
    if (i < from || i > to) setZoom(panKlineRange(range, total, i - clamp(i, from, to)));
    else if (zoom && (zoom.from !== from || zoom.to !== to)) setZoom(visible < total ? range : null);
    // A correction can leave a previously pinned bar at the new right edge.
    if (i !== index || (!following && i === total - 1)) onSelect(i);
  };
  const move = (next: KlineRange) => {
    setZoom(klineRangeLength(next) < total ? next : null);
    if (index < next.from || index > next.to) onSelect(clamp(index, next.from, next.to));
  };
  const magnify = (deltaY: number, anchorRatio = (index - from) / Math.max(1, visible - 1)) =>
    move(zoomKlineRange({ range, total, deltaY, anchorRatio, minVisible: 8 }));
  const ratio = (clientX: number, element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    return clamp((clientX - box.left) * width / box.width / right, 0, 1);
  };
  const inspect = (event: PointerEvent<HTMLDivElement>) =>
    select(Math.min(to, from + Math.floor(ratio(event.clientX, event.currentTarget) * visible)));
  const cancel = (event: PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.id === event.pointerId) gesture.current = null;
  };
  const timeWidth = Math.min(88, right);
  const timeX = clamp(cursor, timeWidth / 2, right - timeWidth / 2);
  return <div className={styles.chart}>
    <div className={styles.frame} ref={frame} tabIndex={0} role="slider" aria-label="美股时段 K 线，左右键逐根查看，首尾键跳转"
      aria-valuemin={1} aria-valuemax={total} aria-valuenow={index + 1}
      aria-valuetext={`${bar.date} 美东 ${bar.time} ${sessionNames[bar.session]}，开 ${bar.open}，高 ${bar.high}，低 ${bar.low}，收 ${bar.close} 美元，成交 ${bar.volume} 股`}
      onKeyDown={event => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const keys: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: -1, ArrowUp: 1,
          Home: -index, End: total - index - 1, PageUp: visible, PageDown: -visible };
        if (!Object.hasOwn(keys, event.key)) return;
        event.preventDefault();
        select(index + keys[event.key]);
      }}
      onWheel={event => {
        const intent = getKlineWheelIntent(event);
        if (intent === "page") return;
        const delta = normalizeWheelDelta(event.deltaY || event.deltaX, event.deltaMode, height);
        if (intent === "zoom") magnify(delta, ratio(event.clientX, event.currentTarget));
        else move(panKlineRange(range, total, wheelDeltaToKlinePan(delta, visible)));
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) { gesture.current = null; return; }
        gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false };
        event.currentTarget.setPointerCapture(event.pointerId);
        if (event.pointerType === "mouse") inspect(event);
      }}
      onPointerMove={event => {
        const start = gesture.current;
        if (!start) {
          if (event.pointerType === "mouse" && !event.buttons) inspect(event);
          return;
        }
        if (start.id !== event.pointerId) return;
        if (!start.horizontal) {
          const intent = resolveKlineDragIntent(event.clientX - start.x, event.clientY - start.y);
          if (intent === "pending") return;
          if (intent === "vertical") return cancel(event);
          start.horizontal = true;
        }
        inspect(event);
      }}
      onPointerUp={event => {
        const start = gesture.current;
        if (start?.id !== event.pointerId) return;
        if (start.horizontal || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8) inspect(event);
        cancel(event);
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}>
      <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="none">
        {groups.map(({ session, start, end }) => {
          const w = (end - start) * step;
          return <g key={start} className={styles.band} data-session={session} transform={`translate(${start * step},0)`}>
            <rect width={w} height={baseline} fill="currentColor" opacity=".055" />
            <rect width={w} height="3" fill="currentColor" opacity=".8" />
            {start > 0 && <path d={`M0 3V${baseline}`} stroke="currentColor" opacity=".38" strokeDasharray="3 3" />}
            {w >= 30 && <text x={w / 2} y={18} textAnchor="middle">{sessionNames[session]}</text>}
          </g>;
        })}
        {grid.map(price => <g key={price}>
          <path d={`M0 ${y(price)}H${right}`} stroke="var(--apple-border-strong)" strokeDasharray="2 3" />
          {Math.abs(priceY - y(price)) > 16 && <text x={width - 4} y={y(price) + 4} textAnchor="end">{price.toFixed(digits)}</text>}
        </g>)}
        <path d={`M0 200H${right}M0 ${baseline}H${right}`} stroke="var(--apple-border-strong)" />
        <text x={width - 4} y={223} textAnchor="end">量 / 股</text>
        {paths.map(path => <g key={path.color} stroke={path.color} fill="none">
          <path d={path.wicks} strokeWidth={Math.min(1.1, body)} />
          <path d={path.bodies} strokeWidth={body} />
          <path d={path.volume} strokeWidth={body} opacity=".54" />
        </g>)}
        <path d={gaps.map(gap => `M${gap} 235v4`).join("")} stroke="var(--apple-warning)" strokeWidth="2" />
        {labels.map(i => {
          const stamp = clamp(x(i), 19, right - 19);
          return Math.abs(stamp - timeX) > timeWidth / 2 + 22 &&
            <text key={i} x={stamp} y={256} textAnchor="middle">{rows[i].time}</text>;
        })}
        <g className={styles.cursor}>
          <path d={`M${cursor} 23V240M0 ${priceY}H${right}`} stroke="currentColor" strokeDasharray="4 3" fill="none" />
          <circle cx={cursor} cy={priceY} r={3.5} fill="currentColor" stroke="var(--apple-surface)" />
          <rect x={right} y={priceY - 10} width={width - right} height="20" rx="4" fill="currentColor" />
          <text x={width - 4} y={priceY + 4} textAnchor="end">{bar.close.toFixed(Math.max(4, digits))}</text>
          <rect x={timeX - timeWidth / 2} y="241" width={timeWidth} height="21" rx="4" fill="currentColor" />
          <text x={timeX} y="256" textAnchor="middle">{timeWidth < 82 ? bar.time : bar.date.slice(5) + " " + bar.time}</text>
        </g>
      </svg>
    </div>
    <div className={styles.controls}>
      <span>{visible}/{total} 根 · 等距{gaps.length > 0 && <span className={styles.gap}>间隔 {gaps.length} 处</span>}</span>
      <div role="group" aria-label="时段图定位与缩放">
        <button type="button" className={styles.latest} disabled={following} onClick={() => select(total - 1)}>
          {following ? "跟随最新" : "回到最新"}
        </button>
        <button type="button" aria-label="缩小时段 K 线" disabled={visible >= total} onClick={() => magnify(220)}>−</button>
        <button type="button" aria-label="放大时段 K 线" disabled={visible <= 8} onClick={() => magnify(-220)}>＋</button>
        <button type="button" disabled={visible >= total} onClick={() => setZoom(null)}>复位</button>
      </div>
    </div>
    {visible < total && <input type="range" className={styles.scrubber} aria-label="平移时段 K 线"
      aria-valuetext={`第 ${from + 1} 至 ${to + 1} 根`} min={0} max={total - visible} value={from}
      onChange={event => move(panKlineRange(range, total, Number(event.target.value) - from))} />}
  </div>;
}
