import { minuteRefreshIssue } from "./minuteQuality.ts";
import { describeQuote, exchangeClock, wasQuoteObserved } from "./quoteEvidence.ts";
import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import { freshCandidateCapture } from "./screenerAssessment.ts";
import type { PortfolioRealtimeSnapshot } from "./realtimeMarket.ts";
import type { ScreenerOpportunity } from "./screenerTypes.ts";

export function checkCandidate(stock: ScreenerOpportunity, snapshot: PortfolioRealtimeSnapshot, now = new Date()) {
  if (stock.market !== "CN" || snapshot.code !== stock.symbol || "quoteUnavailable" in snapshot
    || !wasQuoteObserved(snapshot, "CN")) return { ready: false, reason: "未取得可核验的同证券报价" };
  const day = exchangeClock("CN", now);
  const status = describeQuote(snapshot, "CN", day.date, now);
  const candles = snapshot.minuteCandles;
  const minuteAt = Date.parse(snapshot.minuteFetchedAt || snapshot.fetchedAt);
  const age = now.getTime() - minuteAt;
  const last = candles.at(-1)?.time ?? "";
  const issue = minuteRefreshIssue(snapshot, "CN");
  const aligned = stock.audit.evaluationDate === day.date && stock.plan.reference?.through === previousEquitySessions("CN", day.date, 1)[0];
  const reason = snapshot.date !== day.date || !equitySessionClose("CN", day.date)
    || (stock.quoteEvidence?.tradeDate && stock.quoteEvidence.tradeDate !== day.date)
    || (stock.audit.evaluationDate ? !aligned : snapshot.date !== stock.audit.lastBarDate)
    ? "报价、评分日或当前交易日不一致"
    : !freshCandidateCapture(stock.quoteEvidence?.capturedAt, now) ? "评分报价采集时点未知或已过期"
    : status.kind !== "available" || snapshot.marketStatus !== "交易中" || day.time >= "14:57:00"
      || day.time < "09:31:00" || (day.time > "11:30:00" && day.time < "13:00:00")
      || Date.parse(snapshot.fetchedAt) > now.getTime() || now.getTime() - Date.parse(snapshot.fetchedAt) >= 120000
      ? "非连续交易时段或报价已延迟"
    : issue || !Number.isFinite(age) || age < 0 || age >= 120000 || snapshot.minuteStatus !== "ready" || candles[0]?.time !== "09:31"
      || last > exchangeClock("CN", new Date(minuteAt + 60000)).time.slice(0, 5) ? "分钟 K 缺失、倒退或延迟"
    : snapshot.volume <= 0 || snapshot.amount <= 0 || snapshot.price <= 0 ? "无有效成交"
    : stock.limitStatus?.state !== "not-listed" || stock.limitStatus.date !== day.date ? "涨停状态未排除"
    : !snapshot.asks?.some(level => level.price > 0 && level.volume > 0) ? "无有效卖盘，暂不列入候选"
    : "";
  return { ready: !reason, reason, price: snapshot.price, time: snapshot.time, date: snapshot.date,
    validUntil: Math.min(minuteAt, Date.parse(snapshot.fetchedAt)) + 120_000,
    session: snapshot.marketStatus, source: snapshot.source, last, count: candles.length, minuteSource: snapshot.minuteSource };
}

export type CandidateCheck = ReturnType<typeof checkCandidate>;
