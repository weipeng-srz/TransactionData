import { parseCsvRecords } from "./csv.ts";
import { parseCnStockCode } from "./cnMarketValidation.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { stockStorageKey } from "./security.ts";
import { balanceUpdate, recordTrade, unverifiedOpening } from "./holdingTrades.ts";
import { checkHoldingCsvQuotes, maxHoldings, normalizeHolding, portfolioIdentity,
  type ClosedPosition, type StockHolding, type StockHoldings } from "./holdings.ts";

export const executionHeader = "成交日期,市场,证券代码,成交编号,方向,成交股数,成交价,成交后股数,成交后成本";
type Entry = { key: string; prior?: StockHolding; next: StockHolding; details: string[]; caution: boolean };

function amount(raw: string, integer = false) {
  if (!(integer ? /^\d+$/ : /^\d+(?:\.\d+)?$/).test(raw) || !(Number(raw) > 0)
    || Number(raw) > (integer ? 1e12 : 1e9)) throw new Error("股数须为正整数，价格和每股成本须为正数，清仓请单独核对");
  return Number(raw);
}

// Accept a delta statement, in execution order. Never infer a price from
// a balance difference, or create a sale for a missing row.
export function previewExecutions(content: string, holdings: StockHoldings, closed: ClosedPosition[], now = new Date()) {
  if (content.length > 512 * 1024) throw new Error("成交文件过大，请分批核对");
  const text = content.replace(/^\uFEFF/, "");
  checkHoldingCsvQuotes(text);
  const rows = parseCsvRecords(text).map(row => row.map(cell => cell.trim())).filter(row => row.some(Boolean));
  if (JSON.stringify(rows.shift()) !== JSON.stringify(executionHeader.split(",")) || !rows.length || rows.length > 1000)
    throw new Error("请保留模板表头，按顺序填写 1 至 1000 笔成交");
  const group = new Map<string, Entry>();
  const archived = new Map(closed.map(row => [stockStorageKey(row.position), row]));
  for (const [i, row] of rows.entries()) {
    try {
      const [date, market, code, executionId, direction, qty, price, ending, basis] = row;
      if (row.length !== 9 || !["买入", "卖出"].includes(direction) || (market !== "CN" && market !== "US")
        || !/^[a-zA-Z0-9._-]{1,80}$/.test(executionId)) throw new Error("请核对市场、买卖方向和成交编号");
      const stock = portfolioIdentity({ code, market });
      if (!stock || (market === "CN" && parseCnStockCode(code) !== code)) throw new Error("证券代码与市场不符");
      const key = stockStorageKey(stock);
      const existing = group.get(key);
      const prior = existing?.next ?? holdings[key];
      const archive = archived.get(key);
      const shares = amount(qty, true), value = amount(price), target = amount(ending, true), cost = amount(basis);
      const side = direction === "买入" ? "buy" : "sell";
      if ((prior ?? archive?.position)?.trades?.some(fill => fill.date === date && (fill.executionId === executionId
        || (!fill.executionId && fill.side === side && fill.shares === shares && fill.price === value))))
        throw new Error(key + " 成交重复或与手工流水重合，请核对");
      if (!prior && archive && date < exchangeClock(market, new Date(archive.closedAt)).date)
        throw new Error(key + " 成交早于最近清仓，不能重开持仓");
      if (!prior && side === "sell") throw new Error(key + " 缺少卖出前持仓");
      const result = recordTrade(prior, { mode: prior ? side : "open", date }, shares, value, market, now);
      if (result.shares !== target)
        throw new Error(`${key} 推算 ${result.shares} 股，券商 ${target} 股，差 ${target - result.shares} 股。请检查遗漏或已计入的成交`);
      // recordTrade creates a new final fill. Earlier records are immutable.
      result.trades!.at(-1)!.executionId = executionId;
      const updated: StockHolding = { ...stock, ...prior, ...result, origin: "trade", updatedAt: now.toISOString() };
      const adjusted = result.cost !== cost;
      const next = normalizeHolding(adjusted ? { ...updated, ...balanceUpdate(updated, target, cost, date) } : updated);
      if (!next) throw new Error("流水无法与余额核对");
      const uncertain = unverifiedOpening(next, date);
      const item = existing ?? { key, prior, next, details: [] as string[], caution: false };
      item.next = next;
      item.caution ||= adjusted || uncertain;
      item.details.push(`${date} · ${executionId} · ${direction} ${shares} 股 × ${value} → ${target} 股`
        + (adjusted ? ` · 推算成本 ${Number(result.cost.toPrecision(10))}，按券商 ${cost} 记成本调整` : ` · 成本 ${cost}`)
        + (uncertain ? " · 期初股数待核，当日收益暂停" : ""));
      group.set(key, item);
    } catch (error) {
      throw new Error(`第 ${i + 1} 笔 · ${error instanceof Error ? error.message : "成交无效"}`);
    }
  }
  if (Object.keys(holdings).length + [...group.values()].filter(item => !item.prior).length > maxHoldings)
    throw new Error("超过持仓数量上限，请分批核对");
  return [...group.values()];
}
