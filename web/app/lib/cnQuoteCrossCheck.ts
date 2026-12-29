import { parseCnStockCode, validCnPrices, validMarketTime } from "./cnMarketValidation.ts";
import { equitySessionClose, equitySessionLabel, getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";
import type { QuoteCrossCheck, QuoteObservation } from "./quoteCrossCheck.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";

type QuoteFields = Pick<RealtimeSnapshot, "code" | "date" | "time" | "fetchedAt" | "price" | "previousClose" |
  "open" | "high" | "low" | "volume" | "amount" | "volumeStep" | "amountStep" | "limits">;

/** Keep only the two quote observations, never duplicate minute series or the order book. */
export function cnObservation(q: QuoteFields, provider: string): QuoteObservation {
  const { code, date, time, fetchedAt, price, previousClose, open, high, low, volume, amount } = q;
  return { provider, code, date, time, fetchedAt, price, previousClose, open, high, low, volume,
    ...(provider === "腾讯" && q.limits ? { limits: q.limits } : {}),
    amount: amount > 0 ? amount : null, volumeStep: q.volumeStep ?? 1, amountStep: q.amountStep ?? 0.01 };
}

function comparableClock(quote: QuoteObservation, now: number) {
  const capture = Date.parse(quote.fetchedAt);
  const stamp = Date.parse(quote.date + "T" + quote.time + "+08:00");
  if (!validMarketTime(quote.time) || !/(?:Z|[+-]\d\d:\d\d)$/.test(quote.fetchedAt)
    || !(stamp <= capture && capture <= now && now - capture <= 30_000)) return false;
  if (quote.time >= "15:00:00") return true;
  const session = equitySessionLabel("CN", quote.date, quote.time);
  if (quote.time < "09:25:00" || session === "开盘前" || session === "午休") return false;
  // A stopped lunch clock stays at 11:30. Never compare yesterday's intraday cache.
  const noon = Date.parse(quote.date + "T11:30:00+08:00");
  const current = now > noon && now < noon + 90 * 60_000 ? noon : now;
  return current - stamp <= 120_000 && now < Date.parse(quote.date + "T15:00:00+08:00");
}

export function compareCNQuotes(primary: QuoteObservation, secondary: QuoteObservation, now = new Date()): QuoteCrossCheck {
  const result = (status: QuoteCrossCheck["status"], detail: string) => ({ primary, secondary, status, detail });
  const skip = (reason: string) => result("incomparable", reason);
  const providers = new Set([primary.provider, secondary.provider]);
  if (!primary.code || parseCnStockCode(primary.code) !== primary.code || primary.code !== secondary.code
    || !providers.has("新浪") || !providers.has("腾讯")) {
    return skip("无法核对同一证券的两家独立报价");
  }
  if (primary.date !== secondary.date) return skip("新浪与腾讯报价交易日不同");
  const session = Number.isFinite(now.valueOf()) && getHoldingDailySession("CN", now);
  if (!session || !equitySessionClose("CN", primary.date)) return skip("报价交易日未核实");
  const expected = session.date === session.localDate && session.localTime < "09:25:00"
    ? previousEquitySessions("CN", session.date, 1)[0] : session.date;
  if (primary.date !== expected || ![primary, secondary].every(q => comparableClock(q, now.valueOf()))) {
    return skip("报价过期或来源时刻与采集时刻不符");
  }
  if (![primary, secondary].every(q => q.previousClose != null && Number.isFinite(q.previousClose) && q.previousClose > 0
    && Number.isSafeInteger(q.volume) && q.volume > 0 && validCnPrices(q.open, q.high, q.low, q.price))) {
    return skip("报价缺少有效成交量、前收或开高低");
  }

  const qq = primary.provider === "腾讯" ? primary : secondary;
  const volumeTolerance = qq.volumeStep === 100 ? 50 : 0;
  const amountTolerance = qq.amountStep === 10_000 ? 5_000 : 1;
  const volumeMatches = Math.abs(primary.volume - secondary.volume) <= volumeTolerance;
  const amountDifference = primary.amount != null && secondary.amount != null && primary.amount > 0 && secondary.amount > 0
    ? Math.abs(primary.amount - secondary.amount) : null;
  const amountMatches = amountDifference != null && amountDifference <= amountTolerance;
  // Different vendors can timestamp successive trades a few seconds apart.
  // Only compare across that skew when both cumulative counters prove the same cut.
  const sameCounters = volumeMatches && amountMatches && qq.amountStep !== 10_000;
  const bothClosed = primary.time >= "15:00:00" && secondary.time >= "15:00:00";
  const skew = Math.abs(Date.parse(primary.date + "T" + primary.time + "+08:00") - Date.parse(secondary.date + "T" + secondary.time + "+08:00"));
  if (!bothClosed && skew && (skew > 5_000 || !sameCounters
    || equitySessionLabel("CN", primary.date, primary.time) !== equitySessionLabel("CN", secondary.date, secondary.time))) {
    return skip("盘中报价阶段、时点或累计量额未对齐");
  }
  if (bothClosed && (primary.time > "15:00:59" || secondary.time > "15:00:59") && !sameCounters) {
    return skip("盘后累计量额未对齐，不能认定同一收盘时点");
  }

  const fields = { price: "现价", previousClose: "前收", open: "开盘", high: "最高", low: "最低" } as const;
  const differences: string[] = [];
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    if (primary[key] !== secondary[key]) differences.push(fields[key]);
  }
  if (!volumeMatches) differences.push("成交量");
  if (amountDifference != null && !amountMatches) differences.push("成交额");
  if (differences.length) return result("conflict", "新浪与腾讯" + differences.join("、") + "冲突");
  if (amountDifference == null) return skip("价格与成交量一致，缺少可核对的成交额");
  // Two feeds can agree on the same wrong unit. Check each independently:
  // even with native rounding, turnover must be attainable within the daily range.
  for (const q of [primary, secondary]) {
    const shares = q === qq ? volumeTolerance : 0;
    const yuan = q === qq ? amountTolerance : 0.01;
    if (q.amount == null || q.amount + yuan < (q.volume - shares) * q.low
      || q.amount - yuan > (q.volume + shares) * q.high) {
      return skip("累计量额推算的成交均价超出当日高低价，无法核实单位或统计口径");
    }
  }
  return result("matched", "新浪与腾讯原始价、前收、开高低及累计量额在来源精度内相符" +
    (qq.amountStep === 10_000 ? "（腾讯金额按万元取整）" : ""));
}
