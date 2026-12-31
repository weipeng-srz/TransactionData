import { evidenceDate } from "./monitorEarnings.ts";
import type { evaluateHolding } from "./monitorMarket.ts";
import type { StockMarket } from "./security.ts";

type Capture = ReturnType<typeof evaluateHolding>["snapshot"];
type Mark = Pick<Capture, "date" | "time" | "source" | "fetchedAt" | "price" | "rawPrice" | "previousClose" | "changePct"
  | "quoteKind" | "volume" | "amount" | "profit" | "estimatedProfit" | "profitIssue" | "risk" | "earnings" | "attribution">;
type Settlement = {
  version: number; reason: string; capturedAt: string; review?: string; disputedAt?: string;
  volumeDisputedAt?: string; amountDisputedAt?: string;
  mark: Mark; close: Capture["evidence"]["close"];
  proofs: Pick<Capture["evidence"], "valuation" | "dayProfit" | "distribution" | "crossCheck">;
  previous?: { version: number; capturedAt: string; price: number | null; profit: number | null; volume: number | null };
};
type Stored = Capture & { settlement?: Settlement };

// Keep the independently checked pair as a unit. In particular a new quote
// cannot borrow yesterday's history, an older factor, or a different book.
export function settleCapture(s: Capture, prior: Settlement | undefined, market: StockMarket, now: Date, regressed: boolean) {
  const day = evidenceDate(market, now);
  let last = prior?.mark.date === day ? prior : undefined;
  if (!day || s.date !== day || regressed) return last;
  const { close, crossCheck, valuation, dayProfit, distribution } = s.evidence;
  const at = Date.parse(s.fetchedAt ?? "");
  const old = last?.mark;
  if (!(at <= now.valueOf()) || (old && at < Date.parse(old.fetchedAt!))) return last;
  const conflict = close.conflict || crossCheck?.status === "conflict" || s.risk?.priceReview?.valuationBlocked;
  const checked = close.priceVerified && s.quality.valuation === "verified" && s.price != null && s.price > 0
    && !s.risk.quoteRefreshFailed && s.volume != null && s.volume > 0;
  const revised = last && old && (s.price !== old.price || s.previousClose !== old.previousClose
    || (s.profit != null && s.profit !== old.profit) || close.daily?.volume !== last.close.daily?.volume
    || close.daily?.amount !== last.close.daily?.amount || close.daily?.open !== last.close.daily?.open
    || close.daily?.high !== last.close.daily?.high || close.daily?.low !== last.close.daily?.low);
  const newer = !last || (at > Date.parse(last.disputedAt ?? last.mark.fetchedAt!)
    && (s.risk.history?.observedAt ?? "") >= (last.mark.risk.history?.observedAt ?? ""));
  // A new mismatch in just one total must not erase the independent
  // price, attribution or the last agreed figures. A timeout cannot clear it.
  if (last && checked && newer && close.verified) {
    const volumeDisputedAt = close.volumeFinal ? undefined : last.close.volumeFinal && close.daily?.volume && s.volume
      ? s.fetchedAt : last.volumeDisputedAt;
    const amountDisputedAt = close.amountFinal ? undefined : last.close.amountFinal && close.daily?.amount && s.amount
      ? s.fetchedAt : last.amountDisputedAt;
    last = { ...last, volumeDisputedAt, amountDisputedAt };
  }
  const changedPrice = old && s.price != null && s.price !== old.price;
  const dailyChanged = last?.close.daily && close.daily && close.daily.observedAt && close.daily.observedAt >= (last.close.daily.observedAt ?? "")
    && (["open","high","low","close"] as const).some(k => close.daily![k] !== last.close.daily![k]);
  const disputed = conflict || (dailyChanged && !close.verified) || (changedPrice && (!checked || !newer))
    || (old && s.risk?.priceReview?.issue && s.risk.dailyFetch === "ready" && close.verified);
  if (last && disputed) return { ...last, disputedAt: s.fetchedAt,
    review: "待复核 · " + ((crossCheck?.status === "conflict" && crossCheck.detail) || s.risk.priceReview?.issue || (close.conflict ? close.reason : "收盘依据变化")) };
  if (conflict || !checked || !newer) return last;
  if (last && last.close.verified && !close.verified) return last;
  if (last && !changedPrice && !last.review && ((last.close.volumeFinal && !close.volumeFinal)
    || (last.close.amountFinal && !close.amountFinal))) return last;
  if (last && !revised && !last.review && last.close.verified === close.verified && !(close.volumeFinal && !last.close.volumeFinal)
    && !(close.amountFinal && !last.close.amountFinal)) return last;
  if (last && !changedPrice && old?.profit != null && s.profit == null) return last;
  if (last?.review && last.proofs.crossCheck?.status === "matched" && crossCheck?.status !== "matched") return last;
  const { date, time, source, fetchedAt, price, rawPrice, previousClose, changePct, quoteKind, volume, amount,
    profit, estimatedProfit, profitIssue, risk, earnings, attribution } = s;
  const mark = { date, time, source, fetchedAt, price, rawPrice, previousClose, changePct, quoteKind, volume, amount,
    profit, estimatedProfit, profitIssue, risk, earnings, attribution };
  return { version: (last?.version ?? 0) + 1, reason: !last ? "首次核验" : last.review ? "冲突后重新核验" : "后续独立收盘证据修订",
    volumeDisputedAt: last?.volumeDisputedAt, amountDisputedAt: last?.amountDisputedAt,
    capturedAt: now.toISOString(), mark, close, proofs: { valuation, dayProfit, distribution, crossCheck },
    previous: last && { version: last.version, capturedAt: last.capturedAt, price: last.mark.price,
      profit: last.mark.profit, volume: last.mark.volume } } satisfies Settlement;
}

// Projection only. Retained marks never feed signal evaluation or advance
// quote/minute watermarks. Keep the failed attempt visible to diagnostics.
export function projectSettlement(data: Stored, market: StockMarket, now: Date) {
  const { settlement, ...current } = data;
  if (!settlement || settlement.mark.date !== evidenceDate(market, now)
    || !(Date.parse(settlement.capturedAt) <= now.valueOf())) return current;
  const { mark, proofs, close, ...audit } = settlement;
  const released = !audit.review;
  const disputedTotals = Boolean(audit.volumeDisputedAt || audit.amountDisputedAt);
  const retained = released && (disputedTotals || current.quality.valuation !== "verified" || current.price !== mark.price
    || (close.volumeFinal && !current.evidence.close.volumeFinal) || (close.amountFinal && !current.evidence.close.amountFinal)
    || current.profit !== mark.profit || (close.verified && !current.evidence.close.verified));
  const latest = { date: current.date, time: current.time, fetchedAt: current.fetchedAt, price: current.price,
    volume: current.volume, amount: current.amount, quality: current.quality, close: current.evidence.close, profitIssue: current.profitIssue };
  const settlementStatus = { ...audit, date: mark.date, retained, price: mark.price, profit: mark.profit,
    priceVerified: released && close.priceVerified, dailyFinal: released && close.verified,
    volumeFinal: released && close.volumeFinal && !audit.volumeDisputedAt,
    amountFinal: released && close.amountFinal && !audit.amountDisputedAt, attributionVerified: !mark.attribution.issue,
    profitVerified: released && mark.profit != null, historicalClose: close, source: mark.source,
    volumeIssue: audit.volumeDisputedAt ? "后续报价与日 K 股数不符，待复核" : close.volumeFinal ? null : !close.verified || !close.daily?.volume ? "日 K 或成交量未定稿" : "报价与日 K 股数不符，待复核",
    amountIssue: audit.amountDisputedAt ? "后续报价与日 K 成交额不符，待复核" : close.amountFinal ? null : !close.verified || !mark.amount || !close.daily?.amount
      ? "缺少两份可核对的实际成交额" : "报价与日 K 成交额不符，待复核",
    fetchedAt: mark.fetchedAt, time: mark.time, previousClose: mark.previousClose, volume: mark.volume, amount: mark.amount };
  if (!released) return { ...current, latest, settlementStatus, price: null, profit: null, estimatedProfit: null,
    profitIssue: audit.review, quality: { ...current.quality, valuation: "unavailable", dayProfit: "unavailable",
      minuteSignal: false, dailySignal: false, issues: [...current.quality.issues, audit.review] } };
  if (!retained) return { ...current, latest, settlementStatus };
  return { ...current, ...mark, latest, settlementStatus,
    volume: audit.volumeDisputedAt ? null : mark.volume, amount: audit.amountDisputedAt ? null : mark.amount,
    evidence: { ...current.evidence, ...proofs, close: { ...close,
      volumeFinal: settlementStatus.volumeFinal, amountFinal: settlementStatus.amountFinal } },
    quality: { ...current.quality, valuation: "verified", dayProfit: mark.profit != null ? "verified"
      : mark.estimatedProfit != null ? "provisional" : "unavailable", minuteSignal: false, dailySignal: false } };
}
