import { providerOk, readProviderText } from "./boundedText.ts";
import { dailyResponse } from "./dailyTransport.ts";
import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { issuerUSClose, supplementaryUSClose, type officialUSCloses } from "./usCloseEvidence.ts";
import { archivedUSGapEvidence } from "./usGapArchive.ts";
import { tencentUSListing } from "./usTencentListing.ts";
import type { USDailyRow } from "./usStockMarket.ts";

type Series = Map<string, USDailyRow>;
export type DamagedUSBar = { date: string; close?: number; digits?: number };
export type USAdjustmentEvidence = { raw: Series; adjusted: Series; archivedAt?: string; basisThrough?: string;
  provider?: "腾讯" | "东方财富" | "Robinhood + Stock Analysis" };

async function dailyListing(code: string, signal: AbortSignal) {
  const response = await fetch("https://qt.gtimg.cn/q=us" + encodeURIComponent(code), {
    cache: "no-store", redirect: "manual", signal,
    headers: { Referer: "https://gu.qq.com/", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" },
  });
  if (!providerOk(response)) throw new Error("美股补充日线证券查询失败");
  const listing = tencentUSListing(await readProviderText(response, 96 * 1024, signal, "gbk"), code);
  if (!listing) throw new Error("美股补充日线证券或币种未核验");
  const market = listing.suffix === ".OQ" ? 105 : listing.suffix === ".N" ? 106 : 107;
  return { id: market + "." + code, ...listing };
}

type Listing = Awaited<ReturnType<typeof dailyListing>>;

// This supplement never supplies a missing last print. For illiquid issues
// it can corroborate the last regular minute against a completed daily bar.
function closingProof(code: string, listing: Listing, row: USDailyRow, tencent: boolean) {
  const { fields } = listing;
  const fetched = new Date();
  const clock = exchangeClock("US", fetched);
  const decimal = (value: string) => /^\d+(?:\.\d{1,4})?$/.test(value) ? Number(value) : NaN;
  if ((!tencent && row.amountEstimated) || decimal(fields[3]) !== row.close || decimal(fields[6]) !== row.volume
    || decimal(fields[36]) !== row.volume || !(decimal(fields[37]) > 0)
    || decimal(fields[37]) / row.volume < row.low || decimal(fields[37]) / row.volume > row.high) return;
  if (tencent && (decimal(fields[5]) !== row.open || decimal(fields[33]) !== row.high || decimal(fields[34]) !== row.low)) return;
  return supplementaryUSClose(JSON.stringify({ code, date: row.date, updatedAt: fields[30], price: row.close,
    open: row.open, high: row.high, low: row.low, volume: row.volume, fetchedAt: fetched.toISOString(),
    provider: tencent ? "腾讯不复权日K与收盘报价" : "东方财富不复权日K + 腾讯收盘报价" }), code, clock.date + " " + clock.time);
}

// Transport fallback only. Refuse adjusted series and unordered/partial bars.
async function historicalTencentBars(listing: Listing, days: number, signal: AbortSignal): Promise<Series> {
  const symbol = "us" + listing.listing;
  const url = "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=" + encodeURIComponent(symbol) + ",day,,," + days;
  const response = await fetch(url, { cache: "no-store", redirect: "manual", signal, headers: { Referer: "https://gu.qq.com/" } });
  if (!providerOk(response)) throw new Error("腾讯历史收盘补证未取得");
  const payload = JSON.parse(await readProviderText(response, 512 * 1024, signal));
  const data = payload?.data?.[symbol];
  const ticker = data?.qt?.[symbol];
  if (payload?.code !== 0 || !Array.isArray(ticker) || ticker[2] !== listing.listing || ticker[35] !== "USD"
    || ![3, 5, 6, 30, 33, 34, 36, 37].every(index => ticker[index] === listing.fields[index])
    || !Array.isArray(data.day) || !data.day.length || data.day.length > days) throw new Error("腾讯历史补证身份未通过");
  const series: Series = new Map();
  let previous = "";
  for (const row of data.day) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !/^\d{4}-\d\d-\d\d$/.test(row[0])
      || row[0] <= previous || equitySessionClose("US", row[0]) === null
      || row.length < 6 || !row.slice(1, 6).every(value => typeof value === "string" && /^\d+\.\d{3}$/.test(value))) {
      throw new Error("腾讯历史补证日期或精度未通过");
    }
    const day = new Date(row[0]);
    if (!Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== row[0]
      || day.getUTCDay() === 0 || day.getUTCDay() === 6) throw new Error("腾讯历史补证交易日期无效");
    const [open, close, high, low, volume] = row.slice(1, 6).map(Number);
    if (![open, close, high, low].every(value => value > 0 && Number.isFinite(value)) || !Number.isSafeInteger(volume)
      || high < Math.max(open, close) || low > Math.min(open, close) || !Number.isSafeInteger(Math.round(close * volume * 10_000))) {
      throw new Error("腾讯历史补证量价异常");
    }
    previous = row[0];
    series.set(previous, { date: previous, open, high, low, close, volume, amount: close * volume,
      amountEstimated: true, rawPriceDigits: "3/3/3/3" });
  }
  return series;
}

function parseSeries(body: string, id: string, days: number): Series {
  const { rc, data } = JSON.parse(body);
  if (rc !== 0 || !data || typeof data.market !== "number" || typeof data.code !== "string" || data.market + "." + data.code !== id
    || !Array.isArray(data.klines) || !data.klines.length || data.klines.length > days
    || !Number.isInteger(data.decimal) || data.decimal < 2 || data.decimal > 4) throw new Error("美股补充日线证券或精度不符");
  const scale = data.decimal;
  const pricePattern = new RegExp("^\\d+\\.\\d{" + scale + "}$");
  const rows: Series = new Map();
  let previous = "";
  for (const line of data.klines) {
    const fields: string[] = line.split(",");
    const [date, o, c, h, l, v, a] = fields;
    const day = new Date(date);
    if (fields.length !== 7 || !/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== date
      || day.getUTCDay() === 0 || day.getUTCDay() === 6 || equitySessionClose("US", date) === null || date <= previous
      || ![o, c, h, l].every(field => pricePattern.test(field)) || !/^\d+$/.test(v)) {
      throw new Error("美股补充日线日期或价量格式异常");
    }
    const [open, close, high, low, volume] = [o, c, h, l, v].map(Number);
    if (![open, close, high, low].every(value => Number.isFinite(value) && value > 0)
      || low > Math.min(open, close) || high < Math.max(open, close) || !Number.isSafeInteger(volume)) {
      throw new Error("美股补充日线价量异常");
    }
    // Some thinly traded ETFs report dollar turnover outside the regular
    // session's own range. Treat such totals as unavailable, never as VWAP.
    const reported = /^\d+(?:\.\d{1,4})?$/.test(a) ? Number(a) : NaN;
    const half = 0.5 / 10 ** scale;
    const usable = reported > 0 && reported / volume >= low - half && reported / volume <= high + half;
    const amount = usable ? reported : close * volume;
    if (!Number.isSafeInteger(Math.round(amount * 10_000))) throw new Error("美股补充日线金额异常");
    rows.set(date, { date, open, close, high, low, volume, amount,
      rawPriceDigits: [scale, scale, scale, scale].join("/"), ...(!usable ? { amountEstimated: true } : {}) });
    previous = date;
  }
  return rows;
}

async function fetchSeries(id: string, days: number, adjusted: boolean, signal: AbortSignal) {
  const url = new URL("https://push2his.eastmoney.com/api/qt/stock/kline/get");
  url.search = new URLSearchParams({ secid: id, klt: "101", fqt: adjusted ? "1" : "0", lmt: String(days),
    end: "20500101", fields1: "f1,f2,f3,f4,f5,f6", fields2: "f51,f52,f53,f54,f55,f56,f57" }).toString();
  const response = await dailyResponse(url, { cache: "no-store", redirect: "manual", signal,
    headers: { Referer: "https://quote.eastmoney.com/", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" } }, "supplement")
    .catch(() => undefined);
  signal.throwIfAborted();
  if (!response) return;
  if (!providerOk(response)) {
    if (response.status >= 500) return;
    throw new Error("美股补充日线服务不可用");
  }
  return parseSeries(await readProviderText(response, 512 * 1024, signal), id, days);
}

// Compare a historical source's explicit precision to the other feed's
// reported digits. This is never used for close verification or valuation.
function aligns(value: number, observed: number, digits = 4) {
  const units = Math.round(value * 10_000);
  return Math.abs(units - Math.round(observed * 10_000)) <= 10 ** (4 - digits) / 2;
}

// The same factor, derived entirely from known events, must independently
// explain both sides of a gap. Never derive a new factor from the jump.
export function confirmsUSGap(evidence: USAdjustmentEvidence, prior: USDailyRow, row: USDailyRow, factor: number) {
  if (previousEquitySessions("US", row.date, 1)[0] !== prior.date || !(factor > 0) || !Number.isFinite(factor)) return false;
  return [prior, row].every(bar => {
    const raw = evidence.raw.get(bar.date), adjusted = evidence.adjusted.get(bar.date);
    if (!raw || !adjusted || !bar.volume || !raw.volume || raw.volume !== adjusted.volume) return false;
    if (evidence.provider === "Robinhood + Stock Analysis" && (factor !== 1 || raw.volume !== bar.volume
      || raw.close !== adjusted.close || raw.open !== adjusted.open || raw.high !== adjusted.high
      || raw.low !== adjusted.low || raw.close !== bar.close)) return false;
    const digits = bar.rawPriceDigits?.split("/");
    const scale = Number(adjusted.rawPriceDigits?.split("/")[0]);
    return (["open", "high", "low", "close"] as const).every((key, index) =>
      aligns(raw[key], bar[key], Number(digits?.[index] ?? 4))
      && Number((raw[key] / factor).toFixed(scale)) === adjusted[key]);
  });
}

export function largeUSGap(prior: USDailyRow, current: USDailyRow) {
  return Math.abs(current.open / prior.close - 1) >= 0.3;
}

type CloseCorrection = {
  original: USDailyRow;
  issuer: NonNullable<ReturnType<typeof issuerUSClose>>;
  provider: "腾讯不复权日K" | "东方财富不复权日K";
  fetchedAt: string;
};

// Repair only historical bars, in whole, without changing the observed
// latest bar, its capture time, or the screener and fallback quote paths.
export async function supplementUSHistory(
  code: string, days: number, original: USDailyRow[], damaged: DamagedUSBar[], actionDates: Set<string> | null, signal?: AbortSignal,
  official: ReturnType<typeof officialUSCloses> = [], captured = new Date(), needClose = false,
): Promise<{ rows: USDailyRow[]; supplements: Set<string>; provider?: string; evidence?: USAdjustmentEvidence;
  corrections?: Map<string, CloseCorrection>; closing?: ReturnType<typeof supplementaryUSClose> }> {
  const latest = original.at(-1)!;
  // Count each observed date once, including damaged bars. Otherwise retaining
  // N good rows would pull damage from before the actual N-session window.
  const observed = new Set([...original, ...damaged].map(row => row.date));
  const first = [...observed].sort().slice(-days)[0];
  const damage = damaged.filter(row => row.date >= first);
  const dates = previousEquitySessions("US", latest.date, days - 1).filter(day => day >= first);
  const merged = new Map(original.map(row => [row.date, row]));
  const supplements = new Set<string>();
  const unresolved = () => {
    if (damage.length) throw new Error("美股日 K 价量异常：" + damage.at(-1)!.date);
    return { rows: original, supplements: new Set<string>(), evidence: undefined };
  };
  const needsBars = damage.length > 0 || dates.some(day => !merged.has(day));
  const archive = (id: string, current?: Series) => {
    const proof = archivedUSGapEvidence(id, captured, current);
    if (proof?.provider === "Robinhood + Stock Analysis" && (!actionDates || !proof.basisThrough
      || [...actionDates].some(day => day >= "2026-11-20" && day <= proof.basisThrough!)
      || official.some(row => proof.raw.has(row.date) && proof.raw.get(row.date)?.close !== row.price))) return;
    return proof;
  };
  const needsBasis = (rows: USDailyRow[]) => actionDates && rows.some((row, i) =>
    i > 0 && !actionDates.has(row.date) && largeUSGap(rows[i - 1], row));
  const clock = exchangeClock("US", captured);
  const candidates = original.flatMap(bar => {
    const issuer = issuerUSClose(code, bar.date, clock.date + " " + clock.time);
    if (!issuer || bar.date >= latest.date || !bar.volume || bar.close === issuer.price
      || official.some(row => row.date === bar.date && row.price !== issuer.price)) return [];
    return [{ bar, issuer }];
  });
  const closeOnly = !needsBars && !needsBasis(original) && !candidates.length;
  if (closeOnly && !needClose) return unresolved();
  if (damage.some(item => item.date >= latest.date || merged.has(item.date))) return unresolved();

  const deadline = createRequestDeadline(signal, 3500);
  try {
    const listing = await deadline.run(() => dailyListing(code, deadline.signal));
    const { id } = listing;
    const primary = closeOnly ? undefined : await deadline.run(() => fetchSeries(id, days, false, deadline.signal));
    // A contradictory answer must not invite a second provider to outvote it.
    if (!primary && !candidates.length && !needsBars) {
      // A historical gap and the regular last print have separate witnesses.
      // Keep the original OHLC and the same deadline for both checks.
      const evidence = closeOnly ? undefined : archive(id);
      if (!needClose) return { ...unresolved(), evidence };
      const series = await deadline.run(() => historicalTencentBars(listing, 2, deadline.signal)).catch(() => undefined);
      signal?.throwIfAborted();
      if (series && evidence) vetoConflictingGapBars(evidence, series, merged);
      const last = series && [...series.values()].at(-1);
      const closing = last?.date === latest.date && last.close === latest.close ? closingProof(code, listing, last, true) : undefined;
      return { ...unresolved(), evidence, closing };
    }
    const raw = primary ?? await deadline.run(() => historicalTencentBars(listing, days, deadline.signal));
    const provider = primary ? "东方财富不复权日K" : "腾讯不复权日K";
    const anchor = raw.get(latest.date);
    if (!anchor?.volume || !aligns(anchor.close, latest.close, Number(latest.rawPriceDigits?.split("/")[3] ?? 4))) return unresolved();
    for (const item of damage) {
      const bar = raw.get(item.date);
      if (!bar?.volume || (item.close && !aligns(bar.close, item.close, item.digits))) return unresolved();
    }
    for (const date of [...dates, ...damage.map(item => item.date)]) {
      const bar = raw.get(date);
      if (!merged.has(date) && bar?.volume) merged.set(date, bar);
    }
    const corrections = new Map<string, CloseCorrection>();
    for (const { bar, issuer } of candidates) {
      const replacement = raw.get(bar.date);
      if (!replacement?.volume || replacement.close !== issuer.price || Math.round(replacement.volume / 1000) !== issuer.volumeThousands
        || replacement.open !== bar.open || replacement.high !== bar.high || replacement.low !== bar.low
        || anchor.close !== latest.close || [...raw.keys()].at(-1) !== latest.date) continue;
      merged.set(bar.date, replacement);
      corrections.set(bar.date, { original: bar, issuer, provider, fetchedAt: new Date().toISOString() });
    }
    const rows = [...merged.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-days);
    for (const row of rows) if (row === raw.get(row.date)) supplements.add(row.date);
    const closing = closingProof(code, listing, anchor, !primary);
    const checkGaps = needsBasis(rows);
    const adjusted = primary && checkGaps
      ? await deadline.run(() => fetchSeries(id, days, true, deadline.signal)).catch(() => null) : undefined;
    signal?.throwIfAborted();
    const evidence: USAdjustmentEvidence | undefined = adjusted ? { raw, adjusted }
      : checkGaps && adjusted === undefined && !deadline.signal.aborted ? archive(id, primary) : undefined;
    if (evidence?.archivedAt && !primary) vetoConflictingGapBars(evidence, raw, merged);
    return { rows, supplements, provider, corrections, closing, evidence };
  } catch {
    signal?.throwIfAborted();
    return unresolved();
  } finally {
    deadline.dispose();
  }
}

// A newly observed contradiction overrides a previously complete pair.
function vetoConflictingGapBars(evidence: USAdjustmentEvidence, raw: Series, merged: Series) {
  for (const date of evidence.raw.keys()) {
    const live = raw.get(date), observed = merged.get(date);
    if (!live || !observed) continue;
    if (evidence.provider === "Robinhood + Stock Analysis" && live.volume !== observed.volume) {
      evidence.raw.delete(date);
      evidence.adjusted.delete(date);
      continue;
    }
    const digits = observed.rawPriceDigits?.split("/");
    if (!live.volume || !(["open", "high", "low", "close"] as const).every((field, i) =>
      aligns(live[field], observed[field], Number(digits?.[i] ?? 4)))) {
      evidence.raw.delete(date);
      evidence.adjusted.delete(date);
    }
  }
}
