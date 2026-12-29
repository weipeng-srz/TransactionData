import { providerOk, readProviderText } from "./boundedText.ts";
import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { tencentUSListing } from "./usTencentListing.ts";
import type { USDailyRow } from "./usStockMarket.ts";

type Series = Map<string, USDailyRow>;
export type DamagedUSBar = { date: string; close?: number; digits?: number };
export type USAdjustmentEvidence = { raw: Series; adjusted: Series };

async function dailyListing(code: string, signal: AbortSignal) {
  const response = await fetch("https://qt.gtimg.cn/q=us" + encodeURIComponent(code), {
    cache: "no-store", redirect: "manual", signal,
    headers: { Referer: "https://gu.qq.com/", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" },
  });
  if (!providerOk(response)) throw new Error("美股补充日线证券查询失败");
  const listing = tencentUSListing(await readProviderText(response, 96 * 1024, signal, "gbk"), code);
  if (!listing) throw new Error("美股补充日线证券或币种未核验");
  const market = listing.suffix === ".OQ" ? 105 : listing.suffix === ".N" ? 106 : 107;
  return market + "." + code;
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
  const response = await fetch(url, { cache: "no-store", redirect: "manual", signal,
    headers: { Referer: "https://quote.eastmoney.com/", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" } });
  if (!providerOk(response)) throw new Error("美股补充日线服务不可用");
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

// Repair only historical bars, in whole, without changing the observed
// latest bar, its capture time, or the screener and fallback quote paths.
export async function supplementUSHistory(
  code: string, days: number, original: USDailyRow[], damaged: DamagedUSBar[], actionDates: Set<string> | null, signal?: AbortSignal,
) {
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
  const needsBasis = (rows: USDailyRow[]) => actionDates && rows.some((row, i) =>
    i > 0 && !actionDates.has(row.date) && largeUSGap(rows[i - 1], row));
  if (!needsBars && !needsBasis(original)) return unresolved();
  if (damage.some(item => item.date >= latest.date || merged.has(item.date))) return unresolved();

  const deadline = createRequestDeadline(signal, 3500);
  try {
    const { id, raw } = await deadline.run(async () => {
      const id = await dailyListing(code, deadline.signal);
      return { id, raw: await fetchSeries(id, days, false, deadline.signal) };
    });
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
    const rows = [...merged.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-days);
    for (const row of rows) if (row === raw.get(row.date)) supplements.add(row.date);
    const adjusted = needsBasis(rows)
      ? await deadline.run(() => fetchSeries(id, days, true, deadline.signal)).catch(() => undefined) : undefined;
    signal?.throwIfAborted();
    return { rows, supplements, evidence: adjusted ? { raw, adjusted } : undefined };
  } catch {
    signal?.throwIfAborted();
    return unresolved();
  } finally {
    deadline.dispose();
  }
}
