import type { Candle } from "./market.ts";
import type { StudyView } from "./studyView.ts";
import type { HoldingDailyHistory } from "./holdingDailyLevels.ts";

type Inputs = {
  view: Pick<StudyView, "code" | "market" | "timeframe" | "range" | "isDemo" | "savedAt">;
  candles: readonly Pick<Candle, "key" | "date" | "close" | "provisional">[];
  history?: Pick<HoldingDailyHistory, "code" | "market" | "source" | "observedAt">;
  live?: { date: string; source: string; time: string };
  priceBasis?: string;
  ready: boolean;
  cached: boolean;
  pending: boolean;
  temporary: boolean;
};

// Project only the public chart fields at dialog open. Account state, view
// titles, study parameters and the annotated chart canvas never reach the PNG.
export function publicStudyImage({ view, candles, history, live, priceBasis, ready, pending, temporary, cached }: Inputs) {
  const { code, market, timeframe, savedAt, isDemo, range } = view;
  const matched = isDemo || (history?.code === code && history.market === market);
  const bars = matched ? candles.slice(range.from, range.to + 1) : [];
  const last = bars.at(-1);
  const paused = pending || !matched || (!isDemo && !ready) || !last
    || bars.some(bar => !Number.isFinite(bar.close) || bar.close <= 0);
  const quote = !isDemo && timeframe === "1d" && live && live.date === last?.date ? live : undefined;
  const warnings = [
    isDemo && "演示行情",
    cached && "只读缓存",
    (temporary || cached || paused || last?.provisional) && "暂评",
    paused ? "行情未就绪或待核验，暂停引用价格" : last?.provisional && "末根 K 线未定稿",
  ].filter(Boolean).join(" · ");
  const source = isDemo ? "演示行情" : matched && history?.source || "来源未提供";
  return {
    code, market, savedAt, timeframe,
    start: bars[0]?.key ?? "", end: last?.key ?? "",
    prices: paused ? [] : bars.map(bar => bar.close),
    basis: matched ? priceBasis || "价格口径未标明" : "价格口径待核验",
    source: quote ? source + " · " + quote.source : source,
    observedAt: !isDemo && matched && history?.observedAt || "未提供",
    quoteAt: quote ? quote.date + " " + quote.time : "",
    warnings,
  };
}

export type StudyImage = ReturnType<typeof publicStudyImage>;

export function drawStudyImage(canvas: HTMLCanvasElement, image: StudyImage) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法绘制图片");
  canvas.width = 1280;
  canvas.height = 1040;
  context.scale(2, 2);
  const { market, timeframe, prices, warnings } = image;
  const us = market === "US";
  const timeZone = us ? "美东" : "北京";
  const price = (n: number) => n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: us ? 4 : 3 });
  function text(value: string, x: number, y: number, font: string, color: string, width = 570) {
    if (!context) return;
    context.font = font + ' system-ui, "PingFang SC", sans-serif';
    context.fillStyle = color;
    context.fillText(value, x, y, width);
  }
  const navy = "#172d4d";
  const slate = "#435973";
  const blue = "#1d55be";
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, 640, 520);
  text("TrendSight  /  研究快照", 32, 38, "700 17px", blue);
  text(`生成  ${image.savedAt}`, 345, 38, "500 14px", slate, 265);
  text(`${image.code}   ${us ? "美股 · USD" : "A 股 · CNY"}`, 32, 87, "700 28px", navy, 338);
  const last = prices.at(-1);
  if (last != null) text("期末价  " + price(last), 382, 87, "700 23px", navy, 225);
  const label = timeframe === "1d" ? "日 K" : timeframe.replace("m", " 分钟");
  text(`${label} · 收盘价走势 · ${image.basis}`, 32, 119, "500 16px", slate);
  context.fillStyle = "#f2f6fc";
  context.fillRect(32, 138, 576, 193);
  if (prices.length) {
    const high = Math.max(...prices);
    const low = Math.min(...prices);
    const x = (i: number) => prices.length > 1 ? 48 + i / (prices.length - 1) * 448 : 272;
    const y = (value: number) => high === low ? 234 : 310 - (value - low) / (high - low) * 151;
    for (const level of new Set([high, (high + low) / 2, low])) {
      context.fillStyle = "#d7e2f3";
      context.fillRect(46, y(level), 455, 1);
      text(price(level), 510, y(level) + 5, "500 14px", slate, 90);
    }
    context.strokeStyle = blue;
    context.lineWidth = 2;
    context.lineJoin = "round";
    context.beginPath();
    prices.forEach((value, i) => i ? context.lineTo(x(i), y(value)) : context.moveTo(x(i), y(value)));
    context.stroke();
    context.fillStyle = blue;
    context.beginPath();
    context.arc(x(prices.length - 1), y(prices[prices.length - 1]), 4, 0, 2 * Math.PI);
    context.fill();
  } else {
    text("行情未就绪或待核验，未绘制价格", 159, 243, "600 19px", slate);
  }
  text(`${image.start || "—"}   至   ${image.end || "—"}   ·   ${timeZone}时间`, 32, 360, "500 16px", navy);
  text("来源  " + image.source, 32, 395, "500 15px", slate);
  text(`采集（${timeZone}） ${image.observedAt}` + (image.quoteAt ? "  ·  报价 " + image.quoteAt : ""), 32, 421, "500 15px", slate);
  text(warnings || "按当前公开行情生成", 32, 459, "650 17px", warnings ? "#9b3e0d" : navy);
  text("静态快照，价格不会更新。仅供研究参考。", 32, 493, "500 14px", slate);
}
