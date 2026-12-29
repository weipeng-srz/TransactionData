import { providerOk, readProviderText } from "./boundedText.ts";
import { actionReturn, exchangeCorrections, type CorporateAction } from "./corporateActions.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { previousEquitySessions } from "./equitySessions.ts";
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
    if (older.date >= date || !Number.isFinite(ratio) || !Number.isFinite(payment) || payment < 0) throw new Error("复权事件有冲突");
    if (Math.abs(ratio - 1) < 1e-10 && !payment) return [];
    return [{ date, cash: Number(payment.toFixed(10)), ratio, source: "新浪美股复权" as const }];
  });
}

export async function fetchUSActions(code: string, signal?: AbortSignal) {
  const deadline = createRequestDeadline(signal, 3500);
  try {
    return await deadline.run(async () => {
      const response = await fetch("https://finance.sina.com.cn/us_stock/company/reinstatement/" + encodeURIComponent(code) + "_qfq.js",
        { signal: deadline.signal, headers: { Referer: "https://finance.sina.com.cn/" } });
      if (!providerOk(response)) return null;
      const body = await readProviderText(response, 512 * 1024, deadline.signal);
      return parseUSActions(body, code);
    });
  } catch {
    return null;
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
  const contexts = new Map<string, { factor: number; action?: CorporateAction; uncertain: boolean; gapVerified?: boolean }>();
  let factor = 1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const prior = rows[i - 1];
    const action = byDate.get(row.date);
    // Cash changes the reference by an absolute amount. A close from before
    // the prior session cannot supply its scale. Pure splits use only a ratio.
    const expected = action?.cash && prior ? previousEquitySessions("US", row.date, 1)[0] : undefined;
    const result = action && prior && (!expected || prior.date >= expected)
      && actionReturn(row.close, prior.close, action);
    const missingEventBar = prior && [...byDate.keys()].some(date => date > prior.date && date < row.date);
    const largeGap = prior && !action && largeUSGap(prior, row);
    const confirmed = largeGap && !missingEventBar && actions && evidence && confirmsUSGap(evidence, prior, row, factor);
    const uncertain = Boolean(prior && (missingEventBar || (action ? !result : largeGap && !confirmed)));
    contexts.set(row.date, { factor, action, uncertain, ...(confirmed ? { gapVerified: true } : {}) });
    if (result) factor *= prior.close / result.reference;
  }
  return contexts;
}
