import { providerOk, readProviderText } from "./boundedText.ts";
import { cnStockVenue } from "./cnMarketValidation.ts";
import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { minuteCoverage } from "./minuteCoverage.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";

const label = (minute: number) => String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");

// A flat cumulative counter between two verified anchors can explain an
// isolated missing slot. It cannot provide OHLC, certify a close or fill a K.
export function explainCNGap(quote: RealtimeSnapshot, gaps: string[], body: string) {
  const symbol = cnStockVenue(quote.code) + quote.code;
  const snapshot = JSON.parse(body)?.data?.[symbol]?.data;
  if (!snapshot || snapshot.date !== quote.date.replaceAll("-", "") || !Array.isArray(snapshot.data)
    || snapshot.data.length > 400) return quote;
  const counters = new Map<string, { price: number; volume: number; amount: number }>();
  for (const row of snapshot.data) {
    if (typeof row !== "string" || !/^\d{4} \d+(?:\.\d+)? \d+ \d+(?:\.\d+)?$/.test(row)) continue;
    const [stamp, price, volume, amount] = row.split(" ");
    const time = stamp.slice(0,2) + ":" + stamp.slice(2);
    if (counters.has(time)) return quote;
    counters.set(time, { price: Number(price), volume: Number(volume), amount: Number(amount) });
  }
  const bars = new Map(quote.minuteCandles.map(bar => [bar.time, bar]));
  const zero = gaps.filter(time => {
    const i = clockMinuteOfDay(time);
    if (i == null || bars.has(time)) return false;
    const before = counters.get(label(i - 1)), current = counters.get(time), after = counters.get(label(i + 1));
    const left = bars.get(label(i - 1)), right = bars.get(label(i + 1));
    return before && current && after && left && right && left.volume > 0 && right.volume > 0
      && before.price === left.close && after.price === right.close && current.price === before.price
      && before.volume > 0 && before.amount > 0 && current.volume === before.volume && current.amount === before.amount
      && after.volume > current.volume && after.amount > current.amount;
  });
  if (!zero.length) return quote;
  return { ...quote, noTradeMinutes: zero,
    minuteBackupNote: "腾讯同日分时 " + zero.join("、") + " 累计量额未变，仅供查看，未补造 K 线" };
}

export async function checkCNMinuteEvidence(quote: RealtimeSnapshot, signal: AbortSignal) {
  if (quote.minuteStatus !== "ready" || quote.minuteCandles.length < 2) return quote;
  const gaps = minuteCoverage("CN", quote)?.gaps;
  if (!gaps?.length) return quote;
  const guard = createRequestDeadline(signal, 1800);
  try {
    const symbol = cnStockVenue(quote.code) + quote.code;
    const url = new URL("https://web.ifzq.gtimg.cn/appstock/app/minute/query");
    url.searchParams.set("code", symbol);
    return await guard.run(async () => {
      const response = await fetch(url, { signal: guard.signal, cache: "no-store", headers: { Referer: "https://gu.qq.com/" } });
      if (!providerOk(response)) return quote;
      const body = await readProviderText(response, 512 * 1024, guard.signal);
      return explainCNGap(quote, gaps, body);
    });
  } catch {
    signal.throwIfAborted();
    return quote;
  } finally { guard.dispose(); }
}
