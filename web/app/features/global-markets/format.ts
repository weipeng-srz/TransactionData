import type { GlobalIndexQuote, ShanghaiIndexCandle } from "../../lib/globalIndexes";

export function fearTone(value: number | undefined) { return (value ?? 0) >= 40 ? "is-high" : (value ?? 0) >= 30 ? "is-watch" : "is-calm"; }
export function tone(value: number | undefined) { return (value ?? 0) > 0 ? "is-up" : (value ?? 0) < 0 ? "is-down" : "is-flat"; }
export function signedPercent(value: number) { return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`; }
export function compactIndexName(value: string) { return value.replace("加拿大 ", "").replace("澳大利亚 ", "").replace("巴西 ", "").replace("英国", "").replace("德国 ", "").replace("法国 ", "").replace("印度 ", ""); }
export function formatPrice(value: number) { return new Intl.NumberFormat("zh-CN", { minimumFractionDigits: value >= 10_000 ? 0 : 2, maximumFractionDigits: 2 }).format(value); }

export function quoteClock(quote: GlobalIndexQuote) {
  return `${quote.timestampKind === "quote" ? "源时间" : "当地采集"} ${quote.date} ${quote.time}`;
}

export function shanghaiSource(quote?: GlobalIndexQuote) {
  if (!quote) return "暂无快照";
  return `新浪财经 · ${quoteClock(quote)} · 原值 ${quote.priceDigits == null ? quote.price : quote.price.toFixed(quote.priceDigits)}${quote.timestampKind === "quote" ? "" : "（源时间未知）"}`;
}

export function shanghaiHistorySource(candle?: ShanghaiIndexCandle) {
  if (!candle) return "暂无趋势数据";
  return `搜狐财经 · ${candle.date} 日 K · 原值 ${candle.closeDigits == null ? candle.close : candle.close.toFixed(candle.closeDigits)}`;
}

export function localCollectionTime(fetchedAt: string, timeZone: string) {
  const date = new Date(fetchedAt);
  return Number.isNaN(date.getTime()) ? "采集时刻未知" : new Intl.DateTimeFormat("zh-CN", {
    timeZone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(date);
}
