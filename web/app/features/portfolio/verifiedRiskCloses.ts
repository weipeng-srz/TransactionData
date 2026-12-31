import { reviewPrice } from "../../lib/corporateActions.ts";
import { equitySessionClose, equitySessionLabel, previousEquitySessions } from "../../lib/equitySessions.ts";
import { verifyHoldingDailyClose } from "../../lib/holdingDailyLevels.ts";
import { positionDayEvidence } from "../../lib/holdingTrades.ts";
import { portfolioIdentity, type StockHolding } from "../../lib/holdings.ts";
import { exchangeClock, wasQuoteObserved } from "../../lib/quoteEvidence.ts";
import { disputedUSClose, supplementaryUSClose } from "../../lib/usCloseEvidence.ts";
import type { RiskQuote } from "./portfolioRisk.ts";
import type { PortfolioQuote } from "./types.ts";

// Independently observed USD regular closes, never NAV, after-hours, or a
// reconstructed price. See docs/us-price-verification.md for URLs and dates.
// Only a same-session regular print can also qualify for account valuation.
type Observation = {
  code: string; date: string; open: number; high: number; low: number;
  close: number; volume: number; observedAt: string;
  // The corresponding published two-decimal bar and its volume. Require an
  // exact fingerprint, not a global price tolerance or rounding rule.
  reported: number; reportedVolume: number;
  // A consolidated print can independently date a regular market close.
  print?: { at: string; previousClose: number; open: number; low: number;
    intraday: { time: string; price: number; secondaryTime: string; secondaryPrice: number } };
};
const records: readonly Observation[] = [
  // Robinhood regular, non-interpolated OHLCV + Stock Analysis historical
  // OHLCV + exact unadjusted previous_close in the next regular quote.
  { code: "SKHU", date: "2026-12-29", open: 7.18, high: 7.28, low: 6.64, close: 6.745,
    volume: 1317479, reported: 6.75, reportedVolume: 1317459, observedAt: "2026-12-31T05:48:00Z" },
  { code: "AXTC", date: "2026-12-29", open: 2.08, high: 2.28, low: 2.08, close: 2.097,
    volume: 3957, reported: 2.10, reportedVolume: 3957, observedAt: "2026-12-31T05:48:00Z" },
  // Stock Analysis closed quote and volume (also confirmed by Tencent).
  // Robinhood's consolidated print certifies time and price only.
  { code: "LNOK", date: "2026-12-30", open: 5.28, high: 5.31, low: 5.18, close: 5.2513,
    volume: 13720, reported: 5.25, reportedVolume: 13687, observedAt: "2026-12-31T05:48:00Z",
    print: { at: "2026-12-30T21:00:00Z", previousClose: 5.20, open: 5.275, low: 5.1813,
      intraday: { time: "14:55:00", price: 5.1813, secondaryTime: "14:55:58", secondaryPrice: 5.18 } } },
];

export type RiskProof = {
  date: string; source: string; observedAt: string; kind: "regular-close" | "historical-close" | "independent-history";
  first?: string; count?: number; differences?: string[];
  price: number; marketTime?: string;
};

export function verifiedRiskCloses(stock: StockHolding, view: RiskQuote, now: Date) {
  const history = view.dailyHistory;
  if (!history || stock.market !== "US" || !portfolioIdentity(stock) || !Number.isSafeInteger(stock.shares) || stock.shares <= 0
    || view.code !== stock.code || history.market !== "US"
    || history.code !== stock.code || history.priceBasis !== "不复权" || history.covered !== true
    || history.adjustmentGap || history.adjustmentUnavailable || history.dataAt !== view.date
    || view.dailyFetch !== "ready" || view.realtimeFetch !== "ready" || view.quoteRefreshFailed
    || view.dailyHistoryRetained || view.retainedClose || view.priceReview?.splitPending
    || view.quoteKind !== "delayed" || !(Date.parse(view.fetchedAt ?? "") <= now.getTime())) return;
  const record = records.find(r => r.code === stock.code && r.date <= view.date && Date.parse(r.observedAt) <= now.getTime());
  if (!record) return;
  const { code, date, open, high, low, close, volume, observedAt, print } = record;
  // A fresh tab did not observe the intraday conflict. The ordinary close is
  // still pending there. Account eligibility is checked separately below.
  if (view.profitPending && !(date === view.date && print && view.profitPending === "收盘报价与日 K 待核验")) return;
  const bar = history.bars.get(date);
  if (!bar || bar.date !== date || bar.rawPriceDigits?.close !== 2 || bar.open !== open
    || bar.high !== high || bar.low !== low || bar.close !== record.reported || bar.volume !== record.reportedVolume
    || !bar.factor || !Number.isFinite(bar.factor) || bar.factor < 0 || history.unverifiedDates?.includes(date)
    || disputedUSClose(history, date)) return;
  const basis = exchangeClock("US", new Date(observedAt));
  if (history.observedAt < basis.date + " " + basis.time || Date.parse(view.fetchedAt!) < Date.parse(observedAt)) return;
  // Do not overrule a newer official or independently observed price.
  if ([...(history.officialCloses ?? []), history.publicClose, ...(history.priorPublicCloses ?? [])]
    .some(item => item?.date === date && (item.code !== code || item.price !== close))) return;
  const bars = new Map(history.bars);
  bars.set(date, { ...bar, close, volume, rawPriceDigits: { ...bar.rawPriceDigits, close: 4 } });
  const dailyHistory = { ...history, bars };
  const proof: RiskProof = { date, price: close, observedAt, kind: "historical-close", source: "Robinhood · Stock Analysis" };
  const prior = previousEquitySessions("US", view.date, 1)[0];
  if (date === view.date) {
    if (!print) return;
    const at = exchangeClock("US", new Date(print.at));
    const reported = history.supplementaryClose;
    if (!reported || typeof reported.fetchedAt !== "string" || !(Date.parse(history.updatedAt) <= now.getTime())) return;
    const clock = exchangeClock("US", now);
    const settlement = supplementaryUSClose(JSON.stringify({
      ...reported, fetchedAt: reported.fetchedAt.replace(/(:\d\d)Z$/, "$1.000Z"),
    }), code, clock.date + " " + clock.time);
    if (!settlement || reported.observedAt !== settlement.observedAt) return;
    const conflict = view.crossCheck?.status === "conflict" ? view.crossCheck : undefined;
    const stamp = Date.parse(print.at);
    // An old intraday disagreement is not a close. Any dissent at or after
    // the bell, or an undated conflict, still blocks this alternative mark.
    if (conflict && (!conflict.detail || view.priceReview?.issue !== conflict.detail
      || ![conflict.primary, conflict.secondary].every(item => item && item.code === code
        && item.date === date && item.time && item.time < at.time
        && wasQuoteObserved({ ...item, source: item.provider }, "US")
        && equitySessionLabel("US", date, item.time) === "常规盘" && Date.parse(item.fetchedAt) < stamp))) return;
    if (at.date !== date || at.time !== equitySessionClose("US", date) || view.previousClose !== print.previousClose
      || equitySessionLabel("US", date, view.time) !== "常规盘"
      || bars.get(prior)?.close !== print.previousClose || (view.price ?? view.priceReview?.price) !== close
      || view.open !== print.open || view.high !== high || view.low !== print.low || view.volume !== bar.volume
      || settlement.date !== date || settlement.volume !== volume
      || settlement.price !== record.reported || settlement.open !== open || settlement.high !== high || settlement.low !== low
      || !(Date.parse(settlement.fetchedAt) <= now.getTime())
      || view.crossCheck?.settlement?.close === "conflict" || view.crossCheck?.settlement?.ohlc === "conflict"
      || view.priceReview?.action || (view.priceReview?.issue && !conflict)) return;
    const independent = { ...view, price: close, open, high, low, volume, time: at.time, fetchedAt: observedAt,
      priceReview: undefined, profitPending: undefined, crossCheck: undefined, dailyHistory, source: proof.source };
    if (reviewPrice(code, "US", independent, dailyHistory, stock)
      || !verifyHoldingDailyClose(dailyHistory, independent, "US", now)) return;
    return { quote: { ...independent, verifiedCloseDate: date },
      proof: { ...proof, kind: "regular-close" as const, marketTime: at.time } };
  }
  if (view.crossCheck?.status === "conflict" || view.priceReview?.valuationBlocked) return;
  if (prior !== date) return { quote: { ...view, dailyHistory }, proof };
  if (view.previousClose !== close || view.priceReview?.action || !view.price
      || view.priceReview?.issue !== "原始前收与报价基准不一致" || bar.factor !== history.bars.get(view.date)?.factor) return;
  const quote = { ...view, dailyHistory, priceReview: undefined };
  if (reviewPrice(code, "US", quote, dailyHistory, stock)) return;
  const verified = verifyHoldingDailyClose(dailyHistory, quote, "US", now);
  return { quote: { ...quote, verifiedCloseDate: verified ? view.date : undefined }, proof };
}

// The provider clock and the conflict remain attached to the original quote.
export function accountRegularClose(stock: StockHolding, view: RiskQuote, now: Date) {
  const prior = records.find(r => r.code === stock.code && r.date === view.date)?.print?.intraday;
  if (!prior || stock.currency !== "USD" || view.source !== "新浪美股常规时段延时报价（美东时间）"
    || view.time !== prior.time) return;
  const conflict = view.crossCheck?.status === "conflict" ? view.crossCheck : undefined;
  if (conflict && (conflict.primary?.provider !== view.source || conflict.secondary?.provider !== "腾讯美股常规报价"
    || conflict.primary.time !== prior.time || conflict.primary.price !== prior.price
    || conflict.secondary.time !== prior.secondaryTime || conflict.secondary.price !== prior.secondaryPrice)) return;
  const evidence = verifiedRiskCloses(stock, view, now);
  if (evidence?.proof.kind === "regular-close" && evidence.proof.date === view.date) return evidence.proof;
}

// Only the adjacent pair is relevant to this session. Historical risk data,
// rounded bars on their own and an unrelated old correction cannot price P&L.
export function independentReturnQuote(
  stock: StockHolding, view: PortfolioQuote, verifiedCurrent: boolean, now: Date,
): PortfolioQuote["returnQuote"] {
  const { date, price, previousClose, dailyHistory: history, fetchedAt, valuationProof } = view;
  if (!valuationProof && (!verifiedCurrent || view.priceReview?.issue !== "原始前收与报价基准不一致")) return;
  if (!history || !fetchedAt || !price || !previousClose || stock.currency !== "USD"
    || view.priceReview?.action || view.priceReview?.valuationBlocked || view.priceReview?.splitPending
    || view.crossCheck?.settlement?.close === "conflict" || view.crossCheck?.settlement?.ohlc === "conflict"
    || positionDayEvidence(stock, date).issue) return;
  const prior = previousEquitySessions("US", date, 1)[0];
  const before = history.bars.get(prior), current = history.bars.get(date);
  if (!before || !current || !before.factor || before.factor !== current.factor
    || !((before.volume ?? 0) > 0 && (current.volume ?? 0) > 0)
    || history.actions?.some(action => action.date === date)
    || history.unverifiedDates?.some(day => day === prior || day === date)
    || disputedUSClose(history, prior) || disputedUSClose(history, date)) return;
  // A same-session account mark has already passed the exact intraday
  // fingerprint, separate regular print and independent daily-bar checks.
  let proof = valuationProof;
  if (proof) {
    if (proof.kind !== "regular-close" || proof.date !== date || proof.price !== price
      || proof.marketTime !== equitySessionClose("US", date) || before.close !== previousClose) return;
  } else {
    const checked = verifiedRiskCloses(stock, view, now);
    if (!checked || checked.proof.kind !== "historical-close" || checked.proof.date !== prior
      || checked.proof.price !== previousClose || checked.quote.verifiedCloseDate !== date) return;
    proof = checked.proof;
  }
  const updated = Date.parse(history.updatedAt);
  if (!(updated >= Date.parse(proof.observedAt) && updated <= now.getTime())) return;
  // Keep both the original evidence time and this round's revalidation time.
  // The calendar compares the latter with earlier corrections for this book.
  return {
    code: stock.code, date, price, previousClose, time: proof.marketTime ?? view.time,
    source: valuationProof ? proof.source + " · 独立收盘" : view.source + " · 独立前收 " + proof.source,
    fetchedAt, verifiedCloseDate: date, quoteKind: view.quoteKind, dailyFetch: view.dailyFetch, proof,
    crossCheck: valuationProof ? undefined : view.crossCheck,
  };
}
