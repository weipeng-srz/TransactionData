// Apply this grammar only to new text. A stored balance can be a number
// whose shortest JavaScript representation uses an exponent.
export const maxShares = 1_000_000_000_000;
export const maxCost = 1_000_000_000;

const decimal = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;
const priceText = new Intl.NumberFormat("en-US", { useGrouping: false, maximumSignificantDigits: 17 });

export function holdingCostText(value?: number) {
  return value == null ? "" : priceText.format(value);
}

export function parseHoldingInputs(sharesText: string, costText: string) {
  const quantity = sharesText.trim();
  const price = costText.trim();
  // Check the fraction before Number() can round a long decimal to an integer.
  const shares = decimal.test(quantity) && !/\.\d*[1-9]/.test(quantity) ? Number(quantity.replaceAll(",", "")) : NaN;
  const cost = decimal.test(price) ? Number(price.replaceAll(",", "")) : NaN;
  const sharesError = !Number.isInteger(shares) || shares <= 0
    ? `持股数量 ${quantity || "为空"}，持仓仅支持整数股，股数须大于 0`
    : shares > maxShares ? `持股数量 ${quantity} 超过上限 ${maxShares}` : "";
  const costError = !Number.isFinite(cost) || cost <= 0
    ? `单价 ${price || "为空"}，请填写大于 0 的十进制数，例如将 1e2 改为 100`
    : cost > maxCost ? `单价 ${price} 超过上限 ${maxCost}` : "";
  return { shares, cost, sharesError, costError, error: [sharesError, costError].filter(Boolean).join("。") };
}
