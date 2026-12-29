import { validCnPrices } from "./cnMarketValidation.ts";
import { equitySessionClose, equitySessionLabel, isObservedRegularClose, previousEquitySessions } from "./equitySessions.ts";
import { minuteRefreshIssue } from "./minuteQuality.ts";
import { candidateFiveMinuteCloses } from "./minuteSignalContext.ts";
import { exchangeClock, wasQuoteObserved } from "./quoteEvidence.ts";
import type { SharedRealtimeSnapshot } from "./realtimeFeed.ts";
import { cnListVenue } from "./screenerAssessment.ts";
import type { ScreenerOpportunity } from "./screenerTypes.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

type RequestQuote = (stock: { market: "CN"; code: string }, signal: AbortSignal) => Promise<SharedRealtimeSnapshot>;

function session(date: string, now: Date) {
  const clock = exchangeClock("CN", now);
  if (clock.date !== date || !equitySessionClose("CN", date)) return;
  if (clock.time >= "15:00:00") return "close";
  if (equitySessionLabel("CN", date, clock.time) === "连续竞价") return "live";
}

// Keep the scored price immutable. A fresh observation is not a new ranking,
// a check of tradability, or a reason to resurrect an invalidated entry plan.
function review(stock: ScreenerOpportunity, date: string, snapshot: SharedRealtimeSnapshot | null, now: Date) {
  const unavailable = (reason: string) => ({ status: "unavailable" as const, reason, quote: null });
  const status = session(date, now);
  if (!status) return unavailable("仅在同一交易日连续竞价或收盘后核对");
  if (cnListVenue(stock.symbol) === "bj") return unavailable("北交所暂无独立行情核对");
  if (!snapshot || "quoteUnavailable" in snapshot || snapshot.code !== stock.symbol || snapshot.date !== date)
    return unavailable("未取得同证券同日报价");
  if (snapshot.crossCheck?.status === "conflict") return unavailable("多源报价冲突");
  const { price, volume, amount, time, source, fetchedAt, minuteSource, minuteFetchedAt = fetchedAt, minuteCandles } = snapshot;
  const at = Date.parse(date + "T" + time + "+08:00");
  const end = Date.parse(date + (time < "13:00" ? "T11:30:01" : "T14:57:00") + "+08:00");
  const validUntil = Math.min(end, at + 120_000);
  const captured = Date.parse(stock.quoteEvidence?.capturedAt ?? "");
  if (!wasQuoteObserved(snapshot, "CN") || snapshot.quoteKind || !(Date.parse(fetchedAt) <= now.getTime())
    || Date.parse(fetchedAt) < captured || (stock.quoteEvidence?.time && time < stock.quoteEvidence.time)
    || (status === "close" ? !isObservedRegularClose(snapshot, "CN", exchangeClock("CN", now))
      : !(at <= now.getTime() && now.getTime() < validUntil)
        || snapshot.marketStatus !== "交易中" || equitySessionLabel("CN", date, time) !== "连续竞价"))
    return unavailable(status === "close" ? "收盘报价待核验" : "报价时点异常或已过期");
  if (!validCnPrices(snapshot.open, snapshot.high, snapshot.low, price) || !Number.isSafeInteger(volume) || volume <= 0)
    return unavailable("无有效成交");
  const average = amount / volume;
  const vwap = Number.isFinite(average) && average >= snapshot.low && average <= snapshot.high ? average : null;
  const minuteAge = now.getTime() - Date.parse(minuteFetchedAt);
  const through = status === "close" ? "15:00" : time.slice(0, 5);
  const last = minuteCandles.at(-1);
  const valid = !snapshot.sharedMinuteIssue && snapshot.minuteStatus === "ready"
    && !minuteRefreshIssue(snapshot, "CN") && minuteCandles[0]?.time === "09:31"
    && minuteAge >= 0 && (status === "close" ? Date.parse(minuteFetchedAt) >= Date.parse(date + "T15:00:00+08:00")
      && last?.time === "15:00" && last.volume > 0 && last.close === price : minuteAge < 120_000);
  const closes = valid ? candidateFiveMinuteCloses({ date, closed: status === "close", candles: minuteCandles }, through) : null;
  const breakout = stock.plan.breakoutPrice;
  const issue = !valid ? "分钟线不完整、延迟或收盘价不符"
    : !closes ? "等待两根连续完整的 5 分钟 K"
    : stock.audit.evaluationDate !== date || stock.plan.reference?.through !== previousEquitySessions("CN", date, 1)[0]
      || !(Number.isFinite(breakout) && breakout > 0) ? "评分日或突破位待核验"
    : !(captured >= Date.parse(date + "T00:00:00+08:00") && captured < Date.parse(date + "T" + closes[0].time + ":00+08:00"))
      ? "缺少评分报价之后的两次收价"
    : "";
  return { status, reason: issue, quote: {
    date, time, price, source, fetchedAt, validUntil: status === "live"
      ? new Date(valid ? Math.min(validUntil, Date.parse(minuteFetchedAt) + 120_000) : validUntil).toISOString() : null,
    volume, amount: Number.isFinite(amount) && amount > 0 ? amount : null, vwap,
    estimated: !!snapshot.amountEstimated || (snapshot.amountStep ?? 0) > 1 || (snapshot.volumeStep ?? 1) > 1,
    crossCheck: snapshot.crossCheck?.status ?? "unavailable", minuteSource, minuteFetchedAt, closes,
    breakout, confirmed: !issue && closes ? price > breakout && closes.every(bar => bar.price > breakout) : null,
  } };
}

export type Finalist = ReturnType<typeof review> & { symbol: string; name: string; scorePrice: number };

// Bound both fan-out and wall time. Review every result at the same instant,
// including the ones returned before the slowest symbol finished.
export async function refreshFinalists(stocks: ScreenerOpportunity[], date: string, signal: AbortSignal,
  request: RequestQuote): Promise<Finalist[]> {
  signal.throwIfAborted();
  const targets = stocks.slice(0, 12);
  const snapshots = new Map<string, SharedRealtimeSnapshot>();
  const deadline = createRequestDeadline(signal, 18_000);
  const queue = targets.filter(stock => stock.market === "CN" && ["sh", "sz"].includes(cnListVenue(stock.symbol) ?? "")
    && (!stock.quoteEvidence?.tradeDate || stock.quoteEvidence.tradeDate === date));
  async function run() {
    while (!deadline.signal.aborted && queue.length && session(date, new Date())) {
      const code = queue.shift()!.symbol;
      const snapshot = await deadline.run(() => request({ code, market: "CN" }, deadline.signal)).catch(() => null);
      if (snapshot) snapshots.set(code, snapshot);
    }
  }
  try {
    await Promise.all(Array.from({ length: 3 }, run));
    signal.throwIfAborted();
    const now = new Date();
    return targets.map(stock => ({
      symbol: stock.symbol, name: stock.name, scorePrice: stock.price,
      ...review(stock, date, snapshots.get(stock.symbol) ?? null, now),
    }));
  } finally { deadline.dispose(); }
}
