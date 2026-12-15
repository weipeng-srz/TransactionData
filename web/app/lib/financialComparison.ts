import type { FinancialAnalysisPeriod, FinancialViewMode } from "./financialAnalysis.ts";

export function alignedPeriods(a: FinancialAnalysisPeriod[], b: FinancialAnalysisPeriod[], common: boolean) {
  const peerDates = new Map(b.map((period) => [period.reportDate, period]));
  const left = common ? a.find((period) => peerDates.has(period.reportDate)) : a[0];
  const right = common ? left && peerDates.get(left.reportDate) : b[0];
  const gap = left && right ? Math.abs(Date.parse(left.reportDate) - Date.parse(right.reportDate)) / 86400000 : null;
  return { left, right, gap };
}

export function numericFinancialRows(
  periods: FinancialAnalysisPeriod[], mode: FinancialViewMode, currency: string,
  rows: { label: string; key: string; format: string; source: string }[],
) {
  const units: Record<string, string> = { amount: currency, percent: "%", ratio: "倍", days: "天" };
  return [
    ["指标", "数值", "币种", "单位", "报告期末日", "披露日", "财政年度", "财季", "口径", "字段"],
    ...periods.flatMap((period) => rows.map((row) => {
      const balance = row.source === "balance";
      const metrics: Record<string, number | null> = balance ? period.balance : period[mode];
      const value = metrics[row.key];
      return [row.label, value != null && Number.isFinite(value) ? String(value) : "", currency,
        units[row.format], period.reportDate, period.noticeDate || "", String(period.fiscalYear),
        String(period.quarter), balance ? "期末" : mode, row.key];
    })),
  ];
}
