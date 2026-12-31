import { exchangeClock } from "../../lib/quoteEvidence.ts";
import { disputedUSClose } from "../../lib/usCloseEvidence.ts";
import { axtcArchive } from "./axtcArchive.ts";
import type { RiskQuote } from "./portfolioRisk.ts";
import type { RiskProof } from "./verifiedRiskCloses.ts";

const availableAt = "2026-12-31T06:38:18Z";
const start = axtcArchive[0][0], end = axtcArchive.at(-1)![0];
const observations = new Map(axtcArchive.map(row => [String(row[0]), row]));
const verifiedGaps = new Set(["2026-07-13", "2026-07-30", "2026-07-31"]);

// Compare the original bars, not the prior-close overlay. Keep the known
// 07/30 volume and 10/21 price disagreements visible in the source series.
// The alternate prices are consumed directly by the covariance calculation.
export function independentRiskHistory(view: RiskQuote, dates: string[], now: Date):
  { closes: ReadonlyMap<string, number>; proof: RiskProof } | string | undefined {
  if (view.code !== "AXTC" || !dates.length || dates[0] > end || now.getTime() < Date.parse(availableAt)) return;
  const history = view.dailyHistory;
  const period = dates.filter(date => date >= start && date <= end);
  if (!period.length) return;
  const stamp = exchangeClock("US", new Date(availableAt));
  const unavailable = "独立历史收盘待复核";
  if (!history || history.code !== view.code || history.market !== "US" || history.priceBasis !== "不复权"
    || !history.covered || history.adjustmentGap || history.adjustmentUnavailable
    || view.quoteRefreshFailed || view.retainedClose || view.dailyHistoryRetained
    || view.dailyFetch !== "ready" || view.realtimeFetch !== "ready"
    || history.dataAt < end || history.dataAt > view.date || history.observedAt < stamp.date + " " + stamp.time
    || ![history.updatedAt, view.fetchedAt].every(value => value && Date.parse(value) >= Date.parse(availableAt)
      && Date.parse(value) <= now.getTime())) return unavailable;
  const notices = [...(history.officialCloses ?? []), history.publicClose, ...(history.priorPublicCloses ?? [])];
  // AXTC has a neutral basis throughout the archive. New distributions
  // after its end can rescale all earlier closes together, never individual rows.
  const factor = history.bars.get(end)?.factor;
  if (!factor || !Number.isFinite(factor) || factor < 0 || (history.dataAt === end && factor !== 1)
    || history.actions?.some(a => a.date >= start && a.date <= end && (a.ratio !== 1 || a.cash !== 0))) return unavailable;
  const closes = new Map<string, number>();
  for (const date of period) {
    const row = observations.get(date), bar = history.bars.get(date);
    if (!row || !bar || bar.date !== date) return date + " " + unavailable;
    const [, open, high, low, close, volume, digits, alternate, shares] = row;
    if (bar.open !== open || bar.high !== high || bar.low !== low || bar.close !== close || bar.volume !== volume
      || !(shares > 0) || !(alternate > 0) || bar.factor !== factor
      || !(["open", "high", "low", "close"] as const).every(key => bar.rawPriceDigits?.[key] === digits)
      || (history.unverifiedDates?.includes(date) && !verifiedGaps.has(date))
      || disputedUSClose(history, date)
      || notices.some(item => item?.date === date && (item.code !== view.code || item.price !== alternate))) {
      return date + " " + unavailable;
    }
    closes.set(date, alternate);
  }
  const last = period.at(-1)!;
  return { closes, proof: { kind: "independent-history", date: last, price: closes.get(last)!,
    observedAt: availableAt, source: "Robinhood · Stock Analysis · 腾讯", first: period[0], count: period.length,
    differences: ["2026-07-30", "2026-10-21"].filter(day => closes.has(day)) } };
}
