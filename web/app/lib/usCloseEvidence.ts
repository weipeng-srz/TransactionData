import { equitySessionClose } from "./equitySessions.ts";
import type { HoldingDailyHistory, HoldingLevelQuote } from "./holdingDailyLevels.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { usMinuteSource } from "./usMinuteSession.ts";

type OfficialClose = {
  code: string;
  date: string;
  venue: string;
  price: number;
  publishedAt: string;
  reference: string;
};

// Listing evidence constrains the venue of a notice, never the price or its availability.
const knownListings = new Map([["MSOX:2026-12-22", "NYSE Arca"], ["SOXL:2026-12-24", "NYSE Arca"]]);
const venues = new Set(["NYSE", "NYSE Arca", "NYSE American", "Nasdaq", "Cboe BZX"]);

function localStamp(instant?: string) {
  if (!instant || !Number.isFinite(Date.parse(instant))) return "";
  const { date, time } = exchangeClock("US", new Date(instant));
  return date + " " + time;
}

// Input is a deployment-managed extract of primary-market notices, never a
// user request parameter. Only return the public fields for the requested symbol.
export function officialUSCloses(json: string | undefined, code: string, asOf: string): OfficialClose[] {
  if (!json || !asOf) return [];
  let rows: unknown;
  try { rows = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const records = new Map<string, OfficialClose | null>();
  for (const row of rows) {
    if (row?.code !== code || typeof row.date !== "string") continue;
    const { date, venue, price, publishedAt, reference } = row;
    const close = equitySessionClose("US", date);
    const expected = knownListings.get(code + ":" + date);
    if (!close || !venues.has(venue) || (expected && expected !== venue)
      || !Number.isFinite(price) || price <= 0 || price !== Number(price.toFixed(4))
      || typeof reference !== "string" || !reference.trim() || reference.length > 160 || /[\r\n]/.test(reference)
      || typeof publishedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(publishedAt)) continue;
    const stamp = localStamp(publishedAt);
    if (!stamp || new Date(publishedAt).toISOString() !== publishedAt.slice(0, -1) + ".000Z"
      || stamp < date + " " + close || stamp > asOf) continue;
    // Duplicate entries must be reconciled at the source, regardless of ordering.
    records.set(date, records.has(date) ? null : { code, date, venue, price, publishedAt, reference });
  }
  return [...records.values()].filter((item): item is OfficialClose => item !== null);
}

function samePrice(left: number, right: number) {
  return left.toFixed(4) === right.toFixed(4);
}

export function matchesUSDailyPrice(price: number, daily: number, digits?: number, field = "close") {
  if (![price, daily].every(n => Number.isFinite(n) && n > 0)) return false;
  if (samePrice(price, daily)) return true;
  if (digits !== 2 && digits !== 3) return false;
  // Compare in ten-thousandths of a dollar so half-cent ties round up
  // consistently. A coarse daily bar never relaxes quote vs exchange checks.
  const step = 10 ** (4 - digits);
  const ticks = Math.round(price * 10_000);
  const raw = Math.round(daily * 10_000);
  if (raw % step !== 0) return false;
  // At an exact half-step a provider can report either adjacent open/high/low.
  // Keep close comparisons directional, and limit that exception to sub-dollar quotes.
  if (field !== "close") return Math.abs(ticks - raw) <= step / 2;
  return price < 1 && Math.round(ticks / step) * step === raw;
}

export function disputedUSClose(history: HoldingDailyHistory | undefined, date: string) {
  const official = history?.officialCloses?.find(item => item.date === date);
  const bar = history?.bars.get(date);
  return Boolean(official && (!bar || !matchesUSDailyPrice(official.price, bar.close, bar.rawPriceDigits?.close)));
}

export function reviewUSCloseEvidence(
  history: HoldingDailyHistory | undefined, quote: HoldingLevelQuote | null,
  date: string, closeTime: string, asOf: string,
) {
  const target = date + " " + closeTime;
  if (asOf < target) return;
  const official = history?.officialCloses?.find(item => item.date === date && localStamp(item.publishedAt) <= asOf);
  const expected = knownListings.get((history?.code ?? quote?.code) + ":" + date);
  const bar = history?.priceBasis === "不复权" && history.observedAt >= target && history.observedAt <= asOf
    ? history.bars.get(date) : undefined;
  const daily = bar?.close;
  const sameDay = quote && quote.date === date && (!history?.code || !quote.code || quote.code === history.code);
  const fetched = localStamp(quote?.fetchedAt);
  const reported = sameDay && quote.time?.padEnd(8, ":00") === closeTime && fetched >= target && fetched <= asOf
    && quote.quoteKind !== "daily-close" && quote.quoteKind !== "daily-bar" ? quote.price ?? quote.priceReview?.price : undefined;
  const tail = sameDay && quote.minuteStatus === "ready" && usMinuteSource(quote.minuteSource) ? quote.minuteCandles?.at(-1) : undefined;
  const minuteAt = localStamp(quote?.minuteFetchedAt);
  const minute = tail && tail.time.padEnd(8, ":00") === closeTime && tail.volume > 0
    && minuteAt > target && minuteAt <= asOf ? tail.close : undefined;
  const entries = [
    ["常规报价", reported], ["原始日 K", daily], ["末分钟", minute], [official?.venue + " 官方收盘", official?.price],
  ] as const;
  const prices = entries.flatMap(([label, price]) =>
    price && Number.isFinite(price) && price > 0 ? [{ label, price }] : []);
  // A minute trade is evidence for the minute series only. It neither
  // certifies a close nor breaks a tie between contradictory closing feeds.
  const reference = official?.price ?? reported;
  const conflict = Boolean((official && reported && !samePrice(official.price, reported))
    || (reference && daily && !matchesUSDailyPrice(reference, daily, bar?.rawPriceDigits?.close)));
  // Settle only the valuation leg. A bad daily close remains disputed for
  // returns, charts, models and bars. Never patch a provider price in place.
  const valuationOnly = Boolean(conflict && official && reported && bar && quote && history?.code
    && official.code === history.code && quote.code === history.code && !quote.quoteRefreshFailed
    && quote.quoteKind === "delayed" && quote.price === reported && quote.volume && quote.volume > 0
    && bar.volume && bar.volume > 0 && samePrice(official.price, reported)
    && reported >= bar.low && reported <= bar.high
    && (["open", "high", "low"] as const).every(field => matchesUSDailyPrice(quote[field] ?? NaN,
      bar[field], bar.rawPriceDigits?.[field], field)));
  const resolution = valuationOnly ? "官方与常规报价一致，仅按常规报价估值，隔离异价日 K"
    : conflict ? official ? "官方记录未能验证常规报价，维持隔离" : "等待上市交易所证据，维持隔离"
    : official && reported && daily ? "三方收盘价一致" : "";
  const minuteDiffers = Boolean(minute && reference && !samePrice(minute, reference));
  const rounded = Boolean(!conflict && bar && reported && (["open", "high", "low", "close"] as const).some(field => {
    const value = field === "close" ? reported : quote?.[field];
    return value != null && !samePrice(value, bar[field]) && matchesUSDailyPrice(value, bar[field], bar.rawPriceDigits?.[field], field);
  }));
  const authority = official ? `${official.reference} · 发布于 ${official.publishedAt}`
    : conflict ? `${expected ?? "上市交易所"} 官方收盘价待核验` : "未提供交易所官方记录";
  const values = prices.map(item => item.label + " $" + item.price.toFixed(4));
  const detail = [...values, authority, resolution, conflict && fetched && "报价采集 " + fetched,
    conflict && bar && "日 K 采集 " + history?.observedAt, minuteDiffers && "末分钟与收盘价不同，分钟末根未确认"].filter(Boolean).join(" · ");
  return { date, conflict, official, detail, minuteDiffers, rounded, valuationOnly, resolution };
}
