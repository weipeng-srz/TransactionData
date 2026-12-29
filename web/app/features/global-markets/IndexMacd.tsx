import { useMemo } from "react";
import type { KlineRange } from "../../lib/klineViewport";
import { calculateMacd } from "../../lib/market";

type Props = {
  candles: readonly { date: string; close: number }[];
  range: KlineRange;
  activeIndex: number | null;
  width: number;
  left: number;
  right: number;
};

function reading(value: number) {
  return Math.abs(value) < .005 ? "0.00" : value.toFixed(2);
}

export default function IndexMacd({ candles, range, activeIndex, width, left, right }: Props) {
  // Keep the EMA seed and the preceding sessions when zooming or panning.
  const series = useMemo(() => {
    if (candles.some(({ close, date }, i) => !Number.isFinite(close) || close <= 0
      || !date || (i > 0 && date <= candles[i - 1].date))) return null;
    return calculateMacd(candles.map(candle => candle.close));
  }, [candles]);
  const start = Math.max(0, range.from);
  const end = Math.min(range.to, candles.length - 1);
  const count = end - start + 1;
  if (!series || count < 1) return (
    <div className="global-index-macd is-empty">
      <b>MACD (12,26,9)</b>
      <span>缺少有效的日线数据</span>
    </div>
  );

  const { macdDif, macdDea, macdHist } = series;
  const height = 124;
  const step = (width - left - right) / count;
  const x = (index: number) => left + (index - start + .5) * step;
  const barWidth = Math.min(10, step * .62);
  const indices = Array.from({ length: count }, (_, i) => i + start);
  const extent = indices.flatMap(i => [macdDif[i], macdDea[i], macdHist[i]]);
  const high = Math.max(0, ...extent);
  const low = Math.min(0, ...extent);
  const y = (value: number) => high === low ? height / 2 : 12 + (high - value) / (high - low) * (height - 24);
  const zero = y(0);
  const line = (values: number[]) => indices.map(i => `${i === start ? "M" : "L"}${x(i)},${y(values[i])}`).join(" ");
  const current = activeIndex == null ? end : Math.max(start, Math.min(end, start + activeIndex));

  return <div className="global-index-macd" role="group" aria-label="MACD (12,26,9)">
    <div className="global-macd-values">
      <b>MACD (12,26,9){current < 25 && <small>初始化中</small>}</b>
      <time>{candles[current].date}</time>
      <span className="macd-dif">DIF {reading(macdDif[current])}</span>
      <span className="macd-dea">DEA {reading(macdDea[current])}</span>
      <span className={macdHist[current] > 0 ? "is-up" : macdHist[current] < 0 ? "is-down" : ""}>柱 {reading(macdHist[current])}</span>
    </div>
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="MACD 柱、DIF 和 DEA">
      {[.25, .5, .75].map(ratio => {
        const gridX = left + (width - left - right) * ratio;
        return <line key={ratio} className="fear-grid-line is-vertical" x1={gridX} x2={gridX} y1={0} y2={height} />;
      })}
      <line className="macd-zero" x1={left} x2={width - right} y1={zero} y2={zero} />
      <text className="fear-axis-label" x={width - 5} y={zero} textAnchor="end">0</text>
      {[high, low].filter(value => Math.abs(y(value) - zero) > 18).map(value =>
        <text key={value} className="fear-axis-label" x={width - 5} y={y(value)} textAnchor="end">{reading(value)}</text>)}
      {indices.map(i => {
        const value = macdHist[i];
        if (value === 0) return null;
        return <rect key={i} className={value > 0 ? "is-up" : "is-down"} x={x(i) - barWidth / 2}
          y={Math.min(zero, y(value))} width={barWidth} height={Math.abs(zero - y(value))} fill="currentColor" />;
      })}
      <path className="macd-dif" d={line(macdDif)} />
      <path className="macd-dea" d={line(macdDea)} />
      {activeIndex != null && <line className="fear-crosshair" x1={x(current)} x2={x(current)} y1={0} y2={height} />}
    </svg>
  </div>;
}
