import { knownIndexSourceTime, type FearGaugeQuote, type GlobalIndexQuote, type ShanghaiIndexCandle, type summarizeIndexBreadth } from "../../lib/globalIndexes.ts";
import { knownUSCashTime, openBreadthMaxAgeMs, type USIndexSessionQuote } from "../../lib/usMarketIndexes.ts";

export function fearTone(value: number | undefined) { return (value ?? 0) >= 40 ? "is-high" : (value ?? 0) >= 30 ? "is-watch" : "is-calm"; }
export function tone(value: number | undefined) { return (value ?? 0) > 0 ? "is-up" : (value ?? 0) < 0 ? "is-down" : "is-flat"; }
export function signedPercent(value: number) { return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`; }
export function compactIndexName(value: string) { return value.replace("加拿大 ", "").replace("澳大利亚 ", "").replace("巴西 ", "").replace("英国", "").replace("德国 ", "").replace("法国 ", "").replace("印度 ", ""); }
export function formatPrice(value: number) { return new Intl.NumberFormat("zh-CN", { minimumFractionDigits: value >= 10_000 ? 0 : 2, maximumFractionDigits: 2 }).format(value); }

export function quoteClock(quote: GlobalIndexQuote) {
  if (quote.timestampKind !== "quote") return `当地采集 ${quote.date} ${quote.time}`;
  const zone = quote.region === "A股" || quote.id === "hsi" ? " UTC+8"
    : knownIndexSourceTime(quote) == null ? " · 源时区未提供" : "";
  return `源时间 ${quote.date} ${quote.time}${zone}`;
}

export function cashSourceStamp(quote?: GlobalIndexQuote | USIndexSessionQuote) {
  if (!quote) return "";
  if ("cashUpdatedAt" in quote) return quote.cashUpdatedAt ? `现货 ${quote.cashUpdatedAt}` : "现货源时间未知";
  return quote.timestampKind === "quote" ? `现货${quoteClock(quote)}` : "现货源时间未知";
}

export function gaugeSource(gauge: FearGaugeQuote) {
  const source = `${gauge.source} · ${gauge.updatedAt}`;
  if (gauge.id !== "us-vix" || gauge.source.includes("纽约采集") || /(?:Z|[+-]\d\d:\d\d)$/.test(gauge.updatedAt)) return source;
  return source + " · 源时区未提供";
}

function elapsedLabel(ms: number) {
  if (ms < 60_000) return "不足 1 分钟";
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

export type CashEvidence = {
  stamp: string;
  collection: string;
  status: string;
  age?: string;
  issue?: string;
  statusMissing?: boolean;
  reason: string;
};

/** All cash views use the same collection phase, current phase and breadth decision. */
export function cashEvidence(
  id: string, timezone: string, quote: GlobalIndexQuote | USIndexSessionQuote | undefined,
  breadth: Pick<ReturnType<typeof summarizeIndexBreadth>, "includedIds" | "staleOpenIds" | "expiredIds" | "statuses">,
  fetchedAt: string, checkedAt: number, retained: boolean, pending: string,
): CashEvidence {
  const stamp = cashSourceStamp(quote);
  if (!fetchedAt) return { stamp, status: pending, collection: "", reason: pending };
  const collected = new Date(fetchedAt);
  const now = Math.max(checkedAt, collected.getTime());
  const phase = breadth.statuses?.get(id);
  const captured = quote && ("phase" in quote ? quote.phase : quote.marketStatus);
  const collection = `当地采集 ${localCollectionTime(fetchedAt, timezone)}${captured ? " · 采集时" + captured : ""}`;
  if (!phase || !breadth.includedIds || !breadth.staleOpenIds || !breadth.expiredIds) {
    return { stamp, collection, status: "当前时段待核验", reason: "市场状态缺失", statusMissing: true };
  }
  const included = breadth.includedIds.has(id);
  const stale = breadth.staleOpenIds.has(id);
  const epoch = quote && (stale || retained) && ("phase" in quote ? knownUSCashTime(quote, collected) : knownIndexSourceTime(quote));
  const known = typeof epoch === "number" && epoch <= collected.getTime();
  const expired = breadth.expiredIds.has(id) || (known && now - epoch >= openBreadthMaxAgeMs);
  const reason = !quote ? "缺少现货报价" : included ? "已计入"
    : !stale ? phase : stamp === "现货源时间未知" ? "源时间未知"
      : expired ? "已过期（满 20 分钟）" : "源时刻或交易时段待核验";
  const status = `当前${phase}${stale ? "" : included ? " · 计入开市广度" : " · 未计入开市广度"}`;
  const issue = stale ? `报价时刻待核验，未计入开市广度 · ${reason}` : !quote ? reason : undefined;
  const age = !retained || !quote ? undefined : known
    ? `沿用报价 · 距源时间 ${elapsedLabel(now - epoch)}`
    : `沿用快照 · 距采集 ${elapsedLabel(now - collected.getTime())} · 源延迟未知`;
  return { stamp, collection, status, issue, age, reason };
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
