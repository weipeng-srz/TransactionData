import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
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
const knownListings = new Map([["MSOX:2026-12-22", "NYSE Arca"], ["SOXL:2026-12-24", "NYSE Arca"], ["AXTC:2026-12-24", "Cboe BZX"]]);
const venues = new Set(["NYSE", "NYSE Arca", "NYSE American", "Nasdaq", "Cboe BZX"]);

// Dated issuer observations are neither NAVs nor exchange notices. The time
// bounds first use, not the issuer's (unknown) publication time. An additional
// complete unadjusted provider bar must agree before any historical repair.
const issuerRecords = [
  { code: "SOXL", date: "2026-12-24", provider: "Direxion", price: 38.77, volumeThousands: 114507,
    observedAt: "2026-12-29 04:44:00", reference: "https://www.direxion.com/product/daily-semiconductor-bull-bear-3x-etfs" },
];

export function issuerUSClose(code: string | undefined, date: string, asOf: string) {
  return issuerRecords.find(row => row.code === code && row.date === date && row.observedAt <= asOf);
}

// Two independent fields are needed here. Never invent a trade time from
// the Tencent post-close update or from the Eastmoney acquisition clock.
export function supplementaryUSClose(json: string | undefined, code: string, asOf: string) {
  if (!json || !asOf) return;
  try {
    const item = JSON.parse(json);
    if (item?.code !== code || !["东方财富不复权日K + 腾讯收盘报价", "腾讯不复权日K与收盘报价"].includes(item.provider)
      || typeof item.date !== "string") return;
    const { date, price, volume, open, high, low, updatedAt, fetchedAt } = item;
    const close = equitySessionClose("US", date);
    const observedAt = typeof fetchedAt === "string" && localStamp(fetchedAt);
    if (!close || !observedAt || observedAt > asOf || new Date(fetchedAt).toISOString() !== fetchedAt
      || localStamp(new Date(Date.parse(fetchedAt) - 20 * 60_000).toISOString()) < date + " " + close
      || typeof updatedAt !== "string" || !/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(updatedAt)
      || updatedAt.slice(0, 10) !== date || updatedAt < date + " " + close || updatedAt > observedAt
      || !Number.isSafeInteger(volume) || volume <= 0 || ![price, open, high, low].every(n =>
        Number.isFinite(n) && n > 0 && n === Number(n.toFixed(4)))
      || high < Math.max(open, price) || low > Math.min(open, price)) return;
    return { code, date: String(date), price: Number(price), volume: Number(volume), open: Number(open),
      high: Number(high), low: Number(low), updatedAt, observedAt, fetchedAt: String(fetchedAt), provider: String(item.provider) };
  } catch { return; }
}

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

// A secondary provider's completed session is corroboration, never a listing
// exchange notice. Keep the source timestamp, even when the last print is early.
export function publicUSClose(json: string | undefined, code: string, asOf: string) {
  if (!json || !asOf) return;
  try {
    const row = JSON.parse(json);
    if (row?.provider !== "Yahoo Finance" || row.code !== code || typeof row.date !== "string") return;
    const { date, time, open, high, low, price, volume, fetchedAt } = row;
    const close = equitySessionClose("US", date);
    const observedAt = typeof fetchedAt === "string" && localStamp(fetchedAt);
    if (!close || typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)
      || time < lastRegularMinute(close) || time > close || !observedAt || observedAt > asOf
      || new Date(fetchedAt).toISOString() !== fetchedAt
      || localStamp(new Date(Date.parse(fetchedAt) - 20 * 60_000).toISOString()) < date + " " + close
      || !Number.isSafeInteger(volume) || volume <= 0
      || ![open, high, low, price].every(n => Number.isFinite(n) && n > 0 && n === Number(n.toFixed(4)))
      || high < Math.max(open, price) || low > Math.min(open, price)) return;
    return { code, date: String(date), time, price: Number(price), open: Number(open), high: Number(high),
      low: Number(low), volume: Number(volume), observedAt, fetchedAt: String(fetchedAt), provider: "Yahoo Finance" };
  } catch { return; }
}

function lastRegularMinute(close: string) {
  return String(Number(close.slice(0, 2)) - 1).padStart(2, "0") + ":59:00";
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

const fields = ["open", "high", "low"] as const;

function matchingPublicClose(history: HoldingDailyHistory | undefined, date: string, asOf?: string) {
  const secondary = history?.publicClose?.date === date ? history.publicClose : history?.priorPublicCloses?.find(item => item.date === date);
  const bar = history?.bars.get(date);
  return secondary && bar && secondary.code === history?.code && (!asOf || secondary.observedAt <= asOf)
    && fields.every(field => matchesUSDailyPrice(secondary[field], bar[field], bar.rawPriceDigits?.[field], field))
    ? secondary : undefined;
}

export function disputedUSClose(history: HoldingDailyHistory | undefined, date: string) {
  const official = history?.officialCloses?.find(item => item.date === date && (!history.code || item.code === history.code));
  const independent = official ?? matchingPublicClose(history, date);
  const bar = history?.bars.get(date);
  const issuer = !official && history && date < history.dataAt && issuerUSClose(history.code, date, history.observedAt);
  return Boolean((issuer && issuer.price !== bar?.close)
    || (independent && (!bar || !matchesUSDailyPrice(independent.price, bar.close, bar.rawPriceDigits?.close))));
}

export function reviewUSCloseEvidence(
  history: HoldingDailyHistory | undefined, quote: HoldingLevelQuote | null,
  date: string, closeTime: string, asOf: string,
) {
  const target = date + " " + closeTime;
  if (asOf < target) return;
  const official = history?.officialCloses?.find(item => item.date === date && (!history.code || item.code === history.code)
    && localStamp(item.publishedAt) <= asOf);
  const secondary = history?.publicClose?.date === date && history.publicClose.code === history.code
    && history.publicClose.observedAt <= asOf ? history.publicClose : undefined;
  const expected = knownListings.get((history?.code ?? quote?.code) + ":" + date);
  const bar = history?.priceBasis === "不复权" && history.observedAt >= target && history.observedAt <= asOf
    ? history.bars.get(date) : undefined;
  const daily = bar?.close;
  const sameDay = quote && quote.date === date && (!history?.code || !quote.code || quote.code === history.code);
  const fetched = localStamp(quote?.fetchedAt);
  const quoteTime = quote?.time?.padEnd(8, ":00");
  const regular = sameDay && fetched >= target && fetched <= asOf
    && quote.quoteKind !== "daily-close" && quote.quoteKind !== "daily-bar" ? quote.price ?? quote.priceReview?.price : undefined;
  const reported = quoteTime === closeTime ? regular : undefined;
  const lastPrint = quoteTime === lastRegularMinute(closeTime) ? regular : undefined;
  const observed = reported ?? lastPrint;
  const alternative = history?.supplementaryClose;
  const lateProof = !official && !secondary && lastPrint && bar && alternative && alternative.code === history?.code
    && alternative.date === date && alternative.observedAt <= asOf && alternative.price === lastPrint
    && alternative.price === bar.close && fields.every(field => matchesUSDailyPrice(
      alternative[field], bar[field], bar.rawPriceDigits?.[field], field))
    && quote?.volume && Math.max(quote.volume, alternative.volume) / Math.min(quote.volume, alternative.volume) <= 1.01
    ? alternative : undefined;
  const supported = official ?? (bar && matchingPublicClose(history, date, asOf)) ?? lateProof;
  // An independent completed session can verify an illiquid final print.
  // Never change its timestamp or treat that print as the final minute bar.
  const corroborated = Boolean(supported && bar && quote && history?.code && supported.code === history.code
    && quote.code === history.code && !quote.quoteRefreshFailed && quote.quoteKind === "delayed"
    && quote.price && quote.price === regular && Number.isFinite(quote.volume) && (quote.volume ?? 0) > 0
    && Number.isFinite(bar.volume) && (bar.volume ?? 0) > 0
    && samePrice(supported.price, quote.price) && quote.price >= bar.low && quote.price <= bar.high
    && fields.every(field => matchesUSDailyPrice(quote[field] ?? NaN, bar[field], bar.rawPriceDigits?.[field], field)));
  const independentClose = Boolean(lastPrint && corroborated && bar
    && matchesUSDailyPrice(lastPrint, bar.close, bar.rawPriceDigits?.close));
  const tail = sameDay && quote.minuteStatus === "ready" && usMinuteSource(quote.minuteSource) ? quote.minuteCandles?.at(-1) : undefined;
  const minuteAt = localStamp(quote?.minuteFetchedAt);
  const minute = tail && tail.time.padEnd(8, ":00") === closeTime && tail.volume > 0
    && minuteAt > target && minuteAt <= asOf ? tail.close : undefined;
  const entries = [
    [`${quote?.source || "常规报价"} ${quoteTime} price`, observed],
    ["新浪原始日 K close", daily], [`${quote?.minuteSource} 末分钟 close`, minute],
    [official?.venue + " 官方收盘", official?.price], ["Yahoo Finance 日线 close", secondary?.price],
  ] as const;
  const prices = entries.flatMap(([label, price]) =>
    price && Number.isFinite(price) && price > 0 ? [{ label, price }] : []);
  // A minute trade is evidence for the minute series only. It neither
  // certifies a close nor breaks a tie between contradictory closing feeds.
  const reference = official?.price ?? reported ?? supported?.price;
  const conflict = Boolean((reference && observed && !samePrice(reference, observed))
    || (reference && daily && !matchesUSDailyPrice(reference, daily, bar?.rawPriceDigits?.close)));
  // Settle only the valuation leg. A bad daily close remains disputed for
  // returns, charts, models and bars. Never patch a provider price in place.
  const valuationOnly = Boolean(conflict && reported && corroborated);
  const authorityName = official ? "交易所官方收盘" : lateProof?.provider ?? "Yahoo Finance 公开收盘";
  const resolution = valuationOnly ? authorityName + "与常规报价一致，仅按常规报价估值，隔离异价日 K"
    : independentClose ? authorityName + "、常规末笔与日 K 一致，保留原报价时刻"
    : conflict ? "收盘证据未能交叉核对，维持隔离"
    : official && reported && daily ? "官方收盘、常规报价和原始日 K 一致" : "";
  const minuteDiffers = Boolean(minute && reference && !samePrice(minute, reference));
  const rounded = Boolean(!conflict && bar && reported && (["open", "high", "low", "close"] as const).some(field => {
    const value = field === "close" ? reported : quote?.[field];
    return value != null && !samePrice(value, bar[field]) && matchesUSDailyPrice(value, bar[field], bar.rawPriceDigits?.[field], field);
  }));
  const authority = official ? `${official.reference} · 发布于 ${official.publishedAt}`
    : conflict ? `${expected ?? "上市交易所"} 官方收盘价待核验` : "未提供交易所官方记录";
  const priorDate = previousEquitySessions("US", date, 1)[0];
  const issuer = issuerUSClose(history?.code, priorDate, asOf);
  const prior = history?.bars.get(priorDate);
  const values = prices.map(item => item.label + " $" + item.price.toFixed(4));
  const detail = [...values, authority, resolution,
    issuer && prior && `${issuer.provider} ${priorDate} 市场收盘 $${issuer.price.toFixed(4)}，`
      + `原始前收${issuer.price === prior.close ? "与日 K 相符" : "与日 K 冲突"}，复核 ${issuer.observedAt} 美东`,
    lateProof && `腾讯更新 ${lateProof.updatedAt}，补证采集 ${lateProof.observedAt} 美东`,
    secondary && `Yahoo Finance 常规末笔 ${secondary.time}，采集 ${secondary.observedAt} 美东`,
    secondary && reference && !samePrice(secondary.price, reference) && "公开日线与优先证据不符，未采用",
    conflict && "交易所记录优先，公开日线仅作交叉核对，末分钟和盘后价不参与裁决",
    conflict && fetched && "报价采集 " + fetched,
    conflict && bar && "日 K 采集 " + history?.observedAt, minuteDiffers && "末分钟与收盘价不同，分钟末根未确认"].filter(Boolean).join(" · ");
  return { date, conflict, official, secondary, independentClose, detail, minuteDiffers, rounded, valuationOnly, resolution };
}
