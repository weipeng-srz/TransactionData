import { providerOk, readProviderText } from "./boundedText.ts";
import { dailyReviewSession } from "./holdingDailyLevels.ts";
import type { QuoteCrossCheck, QuoteObservation } from "./quoteCrossCheck.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { matchesUSDailyPrice } from "./usCloseEvidence.ts";
import { tencentUSListing } from "./usTencentListing.ts";

const prices = ["open", "high", "low", "price"] as const;
const labels = ["开盘价", "最高价", "最低价", "常规价"];

function decimal(raw: unknown) {
  return typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
}

function validRange(q: QuoteObservation) {
  return Number.isSafeInteger(q.volume) && q.volume > 0
    && prices.every(k => Number.isFinite(q[k]) && q[k] > 0)
    && q.low <= Math.min(q.open, q.price) && q.high >= Math.max(q.open, q.price);
}

async function getText(url: string, signal: AbortSignal, encoding = "utf-8") {
  signal.throwIfAborted();
  const response = await fetch(url, { cache: "no-store", redirect: "manual", signal,
    headers: { Referer: "https://gu.qq.com/", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" } });
  if (!providerOk(response)) throw new Error("腾讯美股校验源暂不可用");
  return readProviderText(response, 96 * 1024, signal, encoding);
}

// The two tapes need not have identical turnover. Each reported USD total
// must still imply an average within its own rounded trading range. Sina
// reports four decimals, Tencent can round prices and truncate whole USD.
function impossibleTurnover(q: QuoteObservation, high?: string, low?: string) {
  if (q.amount == null) return false;
  const halfStep = (value?: string) => {
    const digits = value?.split(".")[1]?.length;
    return digits === 2 ? 0.005 : digits === 3 ? 0.0005 : 0.00005;
  };
  const unit = q.amountStep ?? 0.0001;
  return q.amount + unit < (q.low - halfStep(low)) * q.volume
    || q.amount - unit > (q.high + halfStep(high)) * q.volume;
}

type TencentClose = { ticker: string[]; stamp: string[] };

// A third digit of zero does not prove padding. Both Tencent quote copies
// must describe this exact bar at an explicit two-decimal scale. They are
// evidence of precision only, never additional sources of the closing price.
function paddedCents(primary: QuoteObservation, secondary: QuoteObservation, raw: string[], { ticker, stamp }: TencentClose) {
  const regular = primary.usRawPrices;
  if (!regular || primary.price !== secondary.price || primary.price < 1 || ticker[30] !== stamp[30]
    || ![ticker, stamp].every(row => decimal(row[6]) === secondary.volume && decimal(row[36]) === secondary.volume)) return;
  const columns = { open: 5, high: 33, low: 34, price: 3 };
  for (const [i, field] of prices.entries()) {
    const value = ticker[columns[field]];
    if (!/^\d{1,10}\.\d{4}$/.test(regular[field]) || decimal(regular[field]) !== primary[field]
      || !/^\d{1,10}\.\d{2}$/.test(value) || value !== stamp[columns[field]] || value + "0" !== raw[i]) return;
  }
  for (const row of [ticker, stamp]) {
    const amount = decimal(row[37]);
    if (amount > 0 && impossibleTurnover({ ...secondary, amount, amountStep: 1 }, row[33], row[34])) return;
  }
  return { regular, columns, ticker };
}

function compare(primary: QuoteObservation, secondary: QuoteObservation, raw: string[], settled?: TencentClose): QuoteCrossCheck {
  const settlement: QuoteCrossCheck["settlement"] = settled ? {
    listing: settled.stamp[2], updatedAt: settled.stamp[30], rounding: [], ohlc: "matched",
    close: primary.price === secondary.price ? "matched" : "rounded",
  } : undefined;
  const result = (status: QuoteCrossCheck["status"], detail: string) => ({ status, primary, secondary, detail, settlement });
  if (!validRange(secondary)) return { status: "unavailable", primary, detail: "腾讯美股量价字段异常" };
  const ratio = Math.max(primary.volume, secondary.volume) / Math.min(primary.volume, secondary.volume);
  // A regular print can differ between consolidated tapes. Do not convert
  // shares to lots or infer a common last trade from a minute stamp alone.
  if (!settled && (primary.time.slice(0, 5) !== secondary.time.slice(0, 5) || primary.volume !== secondary.volume)) {
    return result("incomparable", "美股常规报价的分钟或累计股数不同，不能确认同一笔");
  }
  const proof = settled && ratio <= 1.01 && paddedCents(primary, secondary, raw, settled);
  const differences = prices.flatMap((key, i) => {
    // Only an explicit source scale can explain rounding. No tolerance
    // based on display precision, percentage moves or adjusted prices.
    const digits = raw[i].split(".")[1]?.length;
    if (matchesUSDailyPrice(primary[key], secondary[key], digits, key === "price" ? "close" : key)) return [];
    if (settlement && proof && key !== "price") {
      // Explicit, directional rounding in integer USD ten-thousandths.
      // No half-cent epsilon, no change to intraday, close or sub-dollar rules.
      const regular = proof.regular[key];
      const ticks = Number(regular.replace(".", ""));
      const quote = proof.ticker[proof.columns[key]];
      if (Math.floor((ticks + 50) / 100) === Number(quote.replace(".", ""))) {
        settlement.rounding.push({ field: key, regular, daily: raw[i], quote });
        return [];
      }
    }
    if (settlement && key === "price") settlement.close = "conflict";
    return [labels[i]];
  });
  if (settlement) settlement.ohlc = differences.length ? "conflict" : settlement.rounding.length ? "rounding-candidate" : "matched";
  // Only compare previous-close fields from the two current quotes. A
  // previous raw K-line can be on the other side of a stock split.
  if (!settled && primary.previousClose != null && secondary.previousClose != null
    && !matchesUSDailyPrice(primary.previousClose, secondary.previousClose, raw[4].split(".")[1]?.length)) differences.push("前收");
  if (differences.length) return result("conflict", "新浪与腾讯美股" + differences.join("、") + "冲突，暂停估值与信号");
  if (impossibleTurnover(primary)) return result("conflict", "新浪美股成交额与股数、日内价格区间不符，单位待核");
  if (impossibleTurnover(secondary, raw[1], raw[2])) return result("conflict", "腾讯美股成交额与股数、日内价格区间不符，单位待核");
  if (ratio >= 10) return result("conflict", "美股同日收盘成交量相差一个数量级以上，股数单位待核");
  if (ratio > 1.01) return result("incomparable", "美股收盘价可比，累计股数差异超过 1%，成交量口径待核");
  if (settlement?.ohlc === "rounding-candidate") {
    const names = settlement.rounding.map(item => labels[prices.indexOf(item.field)]).join("、");
    return result("matched", "新浪与腾讯常规收盘价一致，" + names + "为舍入候选（腾讯两位报价与三位日 K 补零相符）"
      + (ratio > 1 ? "，两源股数有差异" : "") + "。收盘可供估值，日收益和 B/S 仍须独立核验开高低收");
  }
  const rounded = prices.some(k => primary[k].toFixed(4) !== secondary[k].toFixed(4));
  return result("matched", (settled ? "新浪常规收盘与腾讯不复权日 K " : "新浪与腾讯同分钟同累计股数，")
    + (rounded ? "在来源精度内相符" : "价格相符") + (ratio > 1 ? "，两源股数有差异" : "") + "，仅作交叉核对");
}

// Tencent's quote can carry a timestamp after the close. Use its listing ID
// to fetch the unadjusted daily bar. Only that bar supplies the second close.
// The embedded extended session (pandata) is never an input.
async function compareTencent(primary: QuoteObservation, close: string, settled: boolean, signal: AbortSignal): Promise<QuoteCrossCheck> {
  const { code, date } = primary;
  const unavailable = (detail: string): QuoteCrossCheck => ({ status: "unavailable", primary, detail });
  const body = await getText("https://qt.gtimg.cn/q=us" + encodeURIComponent(code), signal, "gbk");
  const identity = tencentUSListing(body, code);
  if (!identity) return unavailable("腾讯美股证券、交易场所或币种未核实");
  const { fields, listing } = identity;

  if (settled) {
    const symbol = "us" + listing;
    const url = "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=" + encodeURIComponent(symbol) + ",day,,,3";
    const payload = JSON.parse(await getText(url, signal));
    const data = payload?.data?.[symbol];
    const day = data?.day;
    const stamp = data?.qt?.[symbol];
    const last = Array.isArray(day) && day.at(-1);
    const now = new Date();
    const clock = exchangeClock("US", now);
    if (payload?.code !== 0 || !Array.isArray(last) || last[0] !== date
      || day.filter((r: unknown) => Array.isArray(r) && r[0] === date).length !== 1
      || !Array.isArray(stamp) || stamp[2] !== listing || stamp[35] !== "USD"
      || typeof stamp[30] !== "string" || !/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(stamp[30])
      || stamp[30].slice(0, 10) !== date || stamp[30] < date + " " + close || stamp[30] > clock.date + " " + clock.time) {
      return unavailable("腾讯美股不复权日 K 缺少同日收盘后更新证据");
    }
    const raw = [last[1], last[3], last[4], last[2]];
    const [open, high, low, price] = raw.map(decimal);
    return compare(primary, {
      code, date, time: "", fetchedAt: now.toISOString(), provider: "腾讯美股不复权日 K",
      price, open, high, low, volume: decimal(last[5]), amount: null, previousClose: null, volumeStep: 1,
    }, raw, { ticker: fields, stamp });
  }

  const now = new Date();
  const clock = exchangeClock("US", now);
  const stamp = fields[30] ?? "";
  const time = stamp.slice(11);
  if (stamp.slice(0, 11) !== date + " " || !/^\d\d:[0-5]\d:[0-5]\d$/.test(time)
    || time < "09:30:00" || time >= close || stamp > clock.date + " " + clock.time) {
    return { status: "incomparable", primary, detail: "腾讯美股未提供同日常规盘报价时刻" };
  }
  const raw = [fields[5], fields[33], fields[34], fields[3], fields[4]];
  const [open, high, low, price] = raw.map(decimal);
  const volume = decimal(fields[6]), amount = decimal(fields[37]), previousClose = decimal(fields[4]);
  if (volume !== decimal(fields[36]) || !Number.isFinite(previousClose) || previousClose <= 0) return unavailable("腾讯美股前收或股数未核实");
  return compare(primary, {
    code, date, time, fetchedAt: now.toISOString(), provider: "腾讯美股常规报价", price, open, high, low,
    volume, amount: Number.isFinite(amount) && amount > 0 ? amount : null, previousClose, volumeStep: 1, amountStep: 1,
  }, raw);
}

export async function crossCheckUSQuote(quote: RealtimeSnapshot, signal: AbortSignal): Promise<QuoteCrossCheck> {
  signal.throwIfAborted();
  const { code, date, time, fetchedAt, price, open, high, low, volume, previousClose } = quote;
  const primary = { provider: quote.source, code, date, time, fetchedAt, price, open, high, low, usRawPrices: quote.usRawPrices,
    volume, previousClose, amount: quote.amountEstimated ? null : quote.amount, volumeStep: 1 };
  const skip = (detail: string): QuoteCrossCheck => ({ status: "incomparable", primary, detail });
  const captured = new Date(fetchedAt);
  const session = Number.isFinite(captured.valueOf()) && dailyReviewSession("US", captured);
  if (!session || quote.quoteKind !== "delayed" || !quote.source.startsWith("新浪美股常规时段")
    || captured.getTime() > Date.now() || session.date !== date || !validRange(primary)
    || !/^\d\d:[0-5]\d:00$/.test(time) || time < "09:30:00" || time > session.closeTime
    || date + time > session.localDate + session.localTime) return skip("美股主源无可比的常规盘量价与时刻");
  const settled = session.localDate > date || session.localTime >= session.closeTime;
  const delayed = exchangeClock("US", new Date(captured.getTime() - 20 * 60_000));
  if (settled && (time !== session.closeTime || delayed.date + delayed.time < date + session.closeTime)) {
    return skip("等待美股正式收盘时刻的常规报价和收盘满 20 分钟后的日 K");
  }
  if (!settled && date + time < delayed.date + delayed.time) return skip("美股主源时刻落后超过 20 分钟");
  const guard = createRequestDeadline(signal, 1900);
  try {
    return await guard.run(() => compareTencent(primary, session.closeTime, settled, guard.signal));
  } catch {
    signal.throwIfAborted();
    return { status: "unavailable", primary, detail: "腾讯美股校验源未取得，保留新浪原始报价" };
  } finally {
    guard.dispose();
  }
}
