import { formatNumber } from "../../lib/market.ts";
import type { StockCurrency } from "../../lib/security.ts";

// Unit quotes can be finer than cents. Never round a positive sub-cent price to zero.
const priceFormatter = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const lowPriceFormatter = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
export function formatUnitPrice(value: number | null | undefined, currency?: StockCurrency): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  const prefix = currency === "USD" ? "$" : currency === "CNY" ? "¥" : "";
  if (value < 0.000001) return prefix + String(value);
  return prefix + (value < 1 ? lowPriceFormatter : priceFormatter).format(value);
}

// A unit cost may have more digits than the corresponding traded quote.
const costFormatter = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 20 });
export function formatHoldingCost(value: number | null | undefined, currency: StockCurrency): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return "—";
  return (currency === "USD" ? "$" : "¥") + (value < 1e-6 ? String(value) : costFormatter.format(value));
}

export function formatCurrency(value: number, currency: StockCurrency = "CNY"): string {
  if (!Number.isFinite(value)) return "—";
  return `${currency === "USD" ? "$" : "¥"}${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function signedCurrency(value: number, currency: StockCurrency = "CNY"): string {
  if (!Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : "−"}${currency === "USD" ? "$" : "¥"}${Math.abs(value).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function signedPercent(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${formatNumber(value, 2)}%`;
}

/** Return percentages are already scaled by 100. Never round a gain or
 * loss to flat. The precise label is separate from the compact row text. */
export function holdingReturnPercent(value: number, precise = false): string {
  if (!Number.isFinite(value)) return "—";
  if (!value) return "0.00%";
  if (precise) return `${value > 0 ? "+" : ""}${Number(value.toPrecision(9))}%`;
  if (Math.abs(value) < .01) return `${value > 0 ? "涨" : "跌"}幅不足 0.01%`;
  return signedPercent(value);
}

export function probabilityPercent(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return `${formatNumber(value * 100, 0)}%`;
}

export function formatShares(value: number): string {
  if (value >= 100_000_000) return `${formatNumber(value / 100_000_000, 2)} 亿股`;
  if (value >= 10_000) return `${formatNumber(value / 10_000, 2)} 万股`;
  return `${value.toLocaleString("zh-CN")} 股`;
}

export function currencyName(currency: StockCurrency): string {
  return currency === "USD" ? "美元" : "人民币";
}
