import { actionReturn, type CorporateAction } from "./corporateActions.ts";
import { previousEquitySessions } from "./equitySessions.ts";
import type { DailyContext, TickRow } from "./market.ts";

// Non-cash securities cannot be encoded as a parent split or dividend.
// https://investor.honeywell.com/news-releases/news-release-details/honeywell-technologies-launches-independent-pure-play-automation
const distributions = [
  { code: "HON", date: "2026-06-29", detail: "每 2 股旧 HON 获 1 股 HONA，分拆权益未计价" },
];

export function unpricedUSDistribution(code: string, prior: string, current: string) {
  return distributions.find(event => event.code === code && prior < event.date && event.date <= current)?.detail;
}

// A cash payment needs the previous session close. A pure split still has
// a usable share ratio across a missing session, but no overnight gap test.
export function reviewUSActionOpen(
  prior: { date: string; close: number }, row: { date: string; open: number; close?: number }, action: CorporateAction,
) {
  const expected = previousEquitySessions("US", row.date, 1)[0];
  const missingClose = expected && prior.date < expected;
  const result = missingClose && action.cash ? null : actionReturn(row.close ?? row.open, prior.close, action);
  if (!result) return { issue: missingClose ? "权益事件缺前一交易日收盘" : "权益事件与前收冲突" };
  const residual = row.open / result.reference - 1;
  // Check for unpriced entitlements (e.g. a spin-off concurrent with a
  // reverse split). A no-action gap witness cannot price those entitlements.
  const issue = !missingClose && Math.abs(residual) >= 0.3 - 8 * Number.EPSILON
    ? `权益调整后开盘跳空 ${(residual * 100).toFixed(2)}%，其他权益待核验` : undefined;
  return { reference: result.reference, issue };
}

// Older daily CSVs contain the event but no residual-gap flag. Recheck the
// first raw trade against the prior raw close before allowing model use.
export function reviewUSActionGaps(rows: TickRow[], contexts: Map<string, DailyContext>) {
  for (let index = 1; index < rows.length; index++) {
    const prior = rows[index - 1], row = rows[index];
    if (prior.date === row.date || prior.code !== row.code) continue;
    const day = contexts.get(row.date) ?? { date: row.date };
    if (day.actionUnverified) continue;
    if (unpricedUSDistribution(row.code, prior.date, row.date)) {
      contexts.set(row.date, { ...day, actionUnverified: true });
      continue;
    }
    if (!day.action) continue;
    const { issue } = reviewUSActionOpen({ date: prior.date, close: prior.rawPrice },
      { date: row.date, open: row.rawPrice }, day.action);
    if (issue) day.actionUnverified = true;
  }
}
