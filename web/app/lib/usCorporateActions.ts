import { providerOk, readProviderText } from "./boundedText.ts";
import { exchangeCorrections, type CorporateAction } from "./corporateActions.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { reviewUSActionOpen, unpricedUSDistribution } from "./usActionReview.ts";
import type { USDailyRow } from "./usStockMarket.ts";
import { confirmsUSGap, largeUSGap, type USAdjustmentEvidence } from "./usDailySupplement.ts";

function actionValue(value: unknown) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return Number(value);
  return NaN;
}

// Sina publishes piecewise transformations raw * f + c, newest first.
// At each boundary express both slopes and cash offsets in that day's units.
export function parseUSActions(body: string, code: string): CorporateAction[] {
  const prefix = body.slice(0, body.indexOf("{")).trim();
  if (prefix !== "var " + code + "_qfq=") throw new Error("复权文件证券不符");
  const value = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1));
  if (!Array.isArray(value.data) || value.data.length !== value.total || !value.total) throw new Error("复权信息不全");
  const series = value.data.map((item: Record<string, unknown>) => {
    const date = typeof item?.d === "string" ? item.d : "";
    const slope = actionValue(item?.f);
    const cash = actionValue(item?.c);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))
      || new Date(date).toISOString().slice(0, 10) !== date || !Number.isFinite(slope) || slope <= 0
      || !Number.isFinite(cash)) throw new Error("复权记录无效");
    return { date, slope, cash };
  }) as { date: string; slope: number; cash: number }[];
  // Sina also returns a single neutral 1900 anchor for a no-event file.
  // It is never a valid substitute for a missing leg of an action series.
  if (series.length === 1 && series[0].date === "1900-01-01" && series[0].slope === 1 && series[0].cash === 0) return [];
  if (series.at(-1)?.date !== "1970-01-01" || series[0].slope !== 1 || series[0].cash !== 0) throw new Error("复权基准缺失");
  return series.slice(0, -1).flatMap(({ date, slope, cash }, index) => {
    const older = series[index + 1];
    const ratio = slope / older.slope;
    const payment = (cash - older.cash) / older.slope;
    if (older.date >= date || !Number.isFinite(ratio) || ratio <= 0 || !Number.isFinite(payment) || payment < 0) throw new Error("复权事件有冲突");
    if (Math.abs(ratio - 1) < 1e-10 && !payment) return [];
    return [{ date, cash: Number(payment.toFixed(10)), ratio, source: "新浪美股复权" as const }];
  });
}

export async function fetchUSActions(code: string, signal?: AbortSignal) {
  return (await fetchUSActionFile(code, signal)).actions;
}

export async function fetchUSActionFile(code: string, signal?: AbortSignal) {
  const deadline = createRequestDeadline(signal, 3500);
  const unavailable = { actions: null, status: "文件未取得" } as const;
  try {
    return await deadline.run(async () => {
      const response = await fetch("https://finance.sina.com.cn/us_stock/company/reinstatement/" + encodeURIComponent(code) + "_qfq.js",
        { signal: deadline.signal, headers: { Referer: "https://finance.sina.com.cn/" } });
      if (!providerOk(response)) return unavailable;
      const body = await readProviderText(response, 512 * 1024, deadline.signal);
      try {
        const actions = parseUSActions(body, code);
        return { actions, status: actions.length ? "文件有事件" : "文件无事件" } as const;
      } catch {
        return { actions: null, status: "文件异常或冲突" } as const;
      }
    });
  } catch {
    return unavailable;
  } finally {
    deadline.dispose();
  }
}

// Preserve raw OHLC. Rebase earlier bars proportionally so raw / factor is in
// current units, including after reverse splits. Never apply a future event.
export function adjustUSDailyRows(
  rows: USDailyRow[], code: string, actions: CorporateAction[] | null, evidence?: USAdjustmentEvidence,
) {
  const byDate = new Map([...(actions ?? []), ...exchangeCorrections(code)].map(item => [item.date, item]));
  const eventDates = [...byDate.keys()];
  const contexts = new Map<string, {
    factor: number; action?: CorporateAction; uncertain: boolean; reason?: string; gapVerified?: boolean;
  }>();
  // An archived pair is quoted in the units of its last session. Later
  // distributions rebase the chart, but not the independent historical file.
  const through = evidence?.archivedAt && evidence.basisThrough;
  let factor = 1, evidenceFactor = 1;
  let comparable = true;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const prior = rows[i - 1];
    const action = byDate.get(row.date);
    const review = action && prior ? reviewUSActionOpen(prior, row, action) : undefined;
    const missingEventBar = prior && eventDates.some(date => date > prior.date && date < row.date);
    const distribution = prior && unpricedUSDistribution(code, prior.date, row.date);
    const largeGap = prior && !action && largeUSGap(prior, row);
    if (through && (missingEventBar || (action && !review?.reference))) comparable = false;
    const confirmed = largeGap && !missingEventBar && !distribution && actions && evidence && comparable
      && (!through || row.date <= through) && confirmsUSGap(evidence, prior, row, evidenceFactor);
    const reason = [missingEventBar && "区间内权益事件缺日线", review?.issue, distribution,
      largeGap && !confirmed && "异常跳空缺少原始与复权日线核对"].filter(Boolean).join("，");
    contexts.set(row.date, { factor, action, uncertain: !!reason, ...(reason ? { reason } : {}),
      ...(confirmed ? { gapVerified: true } : {}) });
    if (review?.reference) {
      const scale = prior.close / review.reference;
      factor *= scale;
      if (!through || row.date <= through) evidenceFactor *= scale;
    }
  }
  return contexts;
}

// Buy one share at the first raw open, after that day's entitlement cutoff.
// Hold all later gross cash separately, including on combined cash/split days.
export function usCashHoldingReturn(
  rows: USDailyRow[], code: string, actions: CorporateAction[] | null, evidence?: USAdjustmentEvidence,
) {
  if (!actions || !rows.length || !(rows[0].volume > 0) || !(rows.at(-1)!.volume > 0)) return null;
  if (rows.some((row, index) => (index > 0 && row.date <= rows[index - 1].date)
    || ![row.open, row.close].every(price => Number.isFinite(price) && price > 0))) return null;
  const heldActions = actions.filter(action => action.date > rows[0].date && action.date <= rows.at(-1)!.date);
  if (new Set(heldActions.map(action => action.date)).size !== heldActions.length) return null;
  const adjustments = adjustUSDailyRows(rows, code, heldActions, evidence);
  let shares = 1, cash = 0;
  for (let index = 1; index < rows.length; index++) {
    const { uncertain, action } = adjustments.get(rows[index].date)!;
    if (uncertain) return null;
    if (!action) continue;
    cash += shares * action.cash;
    shares *= action.ratio;
  }
  const value = shares * rows.at(-1)!.close + cash;
  const totalPct = (value / rows[0].open - 1) * 100;
  return shares > 0 && Number.isFinite(totalPct) ? { shares, cash, value, totalPct } : null;
}
