import { minuteRefreshIssue } from "./minuteQuality.ts";
import { describeQuote, exchangeClock, wasQuoteObserved } from "./quoteEvidence.ts";
import { equitySessionClose, equitySessionLabel, previousEquitySessions } from "./equitySessions.ts";
import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { freshCandidateCapture, isBeijingListing, usCandidateQuoteDeadline } from "./screenerAssessment.ts";
import { usScoreDate } from "./screenerSession.ts";
import type { PortfolioRealtimeSnapshot } from "./realtimeMarket.ts";
import type { ScreenerOpportunity } from "./screenerTypes.ts";

export function checkCandidate(stock: ScreenerOpportunity, snapshot: PortfolioRealtimeSnapshot, now = new Date()) {
  if (isBeijingListing(stock)) return { ready: false, reason: "北交所暂不支持独立行情核验" };
  if (snapshot.code !== stock.symbol || "quoteUnavailable" in snapshot) {
    return { ready: false, reason: "未取得可核验的同证券报价" };
  }
  if (snapshot.crossCheck?.status === "conflict") return { ready: false, reason: snapshot.crossCheck.detail || "多源报价冲突" };
  if (stock.market === "US") {
    const scoreDate = usScoreDate(now);
    const { date, time, price, source, fetchedAt, crossCheck } = snapshot;
    const quoteUntil = usCandidateQuoteDeadline(date, time, now);
    if (!scoreDate || stock.audit.lastBarDate !== scoreDate || stock.quoteEvidence?.tradeDate !== scoreDate
      || !freshCandidateCapture(stock.quoteEvidence?.capturedAt, now)) {
      return { ready: false, reason: "评分日未对齐最近完整交易日或采集过期" };
    }
    if (!quoteUntil || !source || !wasQuoteObserved(snapshot, "US") || snapshot.marketStatus !== "交易中"
      || Date.parse(fetchedAt) > now.getTime() || !(snapshot.volume > 0) || !(snapshot.amount > 0)) {
      return { ready: false, reason: "未取得两分钟内的美股常规盘成交报价" };
    }
    // A split or other discontinuity can make yesterday's price levels inapplicable.
    if (stock.price !== snapshot.previousClose) return { ready: false, reason: "常规盘前收与评分日收盘价不符，价格口径待核验" };
    const secondary = crossCheck?.secondary;
    if (crossCheck?.status !== "matched" || !secondary || crossCheck.primary.code !== stock.symbol
      || crossCheck.primary.price !== price || crossCheck.primary.date !== date || crossCheck.primary.time !== time
      || secondary.code !== stock.symbol || secondary.date !== date || secondary.volume !== snapshot.volume
      || secondary.time.slice(0, 5) !== time.slice(0, 5) || !(Date.parse(secondary.fetchedAt) <= now.getTime())) {
      return { ready: false, reason: "美股同分钟同累计股数双源核验未通过" };
    }
    const validUntil = Math.min(quoteUntil, usCandidateQuoteDeadline(date, secondary.time, now));
    if (!validUntil) return { ready: false, reason: "美股交叉核验时点已过期或异常" };
    return { ready: true, reason: "", price, date, time, validUntil, session: "常规盘 · 延时报价", source };
  }
  if (!wasQuoteObserved(snapshot, "CN")) return { ready: false, reason: "未取得可核验的同证券报价" };
  const day = exchangeClock("CN", now);
  const status = describeQuote(snapshot, "CN", day.date, now);
  const candles = snapshot.minuteCandles;
  const minuteAt = Date.parse(snapshot.minuteFetchedAt || snapshot.fetchedAt);
  const age = now.getTime() - minuteAt;
  const last = candles.at(-1)?.time ?? "";
  const issue = minuteRefreshIssue(snapshot, "CN");
  const quoteMinute = clockMinuteOfDay(snapshot.time);
  const currentMinute = clockMinuteOfDay(day.time);
  const aligned = stock.audit.evaluationDate === day.date && stock.plan.reference?.through === previousEquitySessions("CN", day.date, 1)[0];
  const reason = snapshot.date !== day.date || !equitySessionClose("CN", day.date)
    || (stock.quoteEvidence?.tradeDate && stock.quoteEvidence.tradeDate !== day.date)
    || (stock.audit.evaluationDate ? !aligned : snapshot.date !== stock.audit.lastBarDate)
    ? "报价、评分日或当前交易日不一致"
    : !freshCandidateCapture(stock.quoteEvidence?.capturedAt, now) ? "评分报价采集时点未知或已过期"
    : status.kind !== "available" || snapshot.marketStatus !== "交易中" || day.time < "09:31:00"
      || equitySessionLabel("CN", day.date, day.time) !== "连续竞价"
      || equitySessionLabel("CN", day.date, snapshot.time) !== "连续竞价"
      || quoteMinute == null || currentMinute == null || currentMinute - quoteMinute > 2
      || Date.parse(snapshot.fetchedAt) > now.getTime() || now.getTime() - Date.parse(snapshot.fetchedAt) >= 120000
      ? "非连续交易时段或报价已延迟"
    : issue || !Number.isFinite(age) || age < 0 || age >= 120000 || snapshot.minuteStatus !== "ready" || candles[0]?.time !== "09:31"
      || last > exchangeClock("CN", new Date(minuteAt + 60000)).time.slice(0, 5) ? "分钟 K 缺失、倒退或延迟"
    : ![snapshot.volume, snapshot.amount, snapshot.price].every(value => Number.isFinite(value) && value > 0) ? "无有效成交"
    : stock.limitStatus?.state !== "not-listed" || stock.limitStatus.date !== day.date ? "涨停状态未排除"
    : !snapshot.asks?.some(level => Number.isFinite(level.price) && level.price > 0
      && Number.isFinite(level.volume) && level.volume > 0) ? "无有效卖盘，暂不列入候选"
    : "";
  return { ready: !reason, reason, price: snapshot.price, time: snapshot.time, date: snapshot.date,
    validUntil: Math.min(minuteAt, Date.parse(snapshot.fetchedAt)) + 120_000,
    session: snapshot.marketStatus, source: snapshot.source, last, count: candles.length, minuteSource: snapshot.minuteSource };
}

export type CandidateCheck = ReturnType<typeof checkCandidate> & {
  firstStop?: { date: string; time: string; price: number };
};

// Only carry a breach within the same scoring snapshot. A later bounce does
// not reset its plan, and a failed check must never promote the previous quote.
export function recordCandidateCheck(stock: ScreenerOpportunity, check: CandidateCheck, previous?: CandidateCheck): CandidateCheck {
  if (previous?.firstStop) return { ...check, firstStop: previous.firstStop };
  const { date, time, price } = check;
  if (!check.ready || !date || !time || price == null || !(price > 0 && price <= stock.plan.stopPrice)) return check;
  return { ...check, firstStop: { date, time, price } };
}
