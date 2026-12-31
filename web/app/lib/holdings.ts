import { cleanProfit, validBalanceLedger, validTrades, type BalanceChange, type HoldingTrade } from "./holdingTrades.ts";
import { holdingCostText, maxCost, maxShares, parseHoldingInputs } from "./holdingInputs.ts";
export { holdingCostText, parseHoldingInputs } from "./holdingInputs.ts";
import { parseCnStockCode, validMarketDay } from "./cnMarketValidation.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { parseCsvRecords } from "./csv.ts";
import {
  currencyOf,
  isUSStockSymbol,
  marketOf,
  normalizeUSSymbol,
  stockStorageKey,
  type StockCurrency,
  type StockMarket,
} from "./security.ts";

export type StockHolding = {
  code: string;
  name?: string;
  market?: StockMarket;
  currency?: StockCurrency;
  shares: number;
  cost: number;
  updatedAt: string;
  priorClosedAt?: string;
  trades?: HoldingTrade[];
  balanceChanges?: BalanceChange[];
  origin?: "csv" | "manual" | "trade";
  recordRevision?: number;
};

export type StockHoldings = Record<string, StockHolding>;

export type HoldingMetrics = {
  costValue: number;
  marketValue: number;
  profit: number;
  profitPct: number;
};

export type HoldingImportStock = {
  code: string;
  name: string;
  market?: StockMarket;
  currency?: StockCurrency;
};

export type HoldingsCsvImport = {
  holdings: StockHoldings;
  stocks: HoldingImportStock[];
  rejected?: string[];
  lines?: Record<string, number>;
  conflicts?: Record<string, { line: number; holding: StockHolding; original: string; rejection?: number }[]>;
  blockedKeys?: string[];
};

export const holdingsStorageKey = "ticklens.holdings.v1";

export const maxHoldings = 200;

export function parseHoldings(value: unknown): StockHoldings {
  const candidates = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? Object.values(value as Record<string, unknown>)
      : [];
  const holdings: StockHoldings = {};

  let active = 0;
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object" && Object.hasOwn(candidate, "closedAt")) continue;
    const holding = normalizeHolding(candidate);
    if (!holding) continue;
    const key = stockStorageKey(holding);
    if (!Object.hasOwn(holdings, key)) active++;
    holdings[key] = holding;
    if (active === maxHoldings) break;
  }
  return holdings;
}

// Legacy records may omit market and currency. Explicit contradictions cannot
// be repaired by changing the unit of the stored balance or watchlist entry.
export function portfolioIdentity(item: Partial<Pick<StockHolding, "code" | "market" | "currency">>) {
  const market = marketOf(item);
  const currency: StockCurrency = market === "US" ? "USD" : "CNY";
  if ((item.market !== undefined && item.market !== market)
    || (item.currency !== undefined && item.currency !== currency)
    || (typeof item.code !== "string" && !Number.isSafeInteger(item.code))) return null;
  const raw = String(item.code).trim();
  if (!(market === "US" ? isUSStockSymbol(raw) : /^\d{6}$/.test(raw))) return null;
  return { market, currency, code: market === "US" ? normalizeUSSymbol(raw) : raw };
}

function balanceNumber(value: unknown) {
  if (typeof value === "number") return value;
  return typeof value === "string" && /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : NaN;
}

export function validPortfolioTime(value: unknown): value is string {
  return typeof value === "string" && validMarketDay(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
}

export function normalizeHolding(value: unknown): StockHolding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<StockHolding>;
  const identity = portfolioIdentity(candidate);
  if (!identity) return null;
  const { code, market, currency } = identity;
  const name = typeof candidate.name === "string" ? candidate.name.trim() : "";
  const shares = balanceNumber(candidate.shares);
  const cost = balanceNumber(candidate.cost);
  const updatedAt = candidate.updatedAt;
  if (
    !Number.isInteger(shares)
    || shares <= 0
    || shares > maxShares
    || !Number.isFinite(cost)
    || cost <= 0
    || cost > maxCost
    || !validPortfolioTime(updatedAt)
    || (candidate.name !== undefined && (typeof candidate.name !== "string" || name.length > 40))
    || (candidate.origin !== undefined && !["csv", "manual", "trade"].includes(candidate.origin))
    || (candidate.recordRevision !== undefined && (!Number.isSafeInteger(candidate.recordRevision) || candidate.recordRevision <= 0))
    || (candidate.priorClosedAt !== undefined && !validPortfolioTime(candidate.priorClosedAt))
    || Object.hasOwn(value, "closedAt") || Object.hasOwn(value, "position")
  ) return null;
  if (candidate.trades !== undefined || candidate.balanceChanges !== undefined) {
    const through = exchangeClock(market, new Date(updatedAt)).date;
    if (candidate.trades !== undefined
      ? !validTrades(candidate.trades, shares, cost, market, through, candidate.balanceChanges)
      : !validBalanceLedger([], candidate.balanceChanges, shares, cost, through)) return null;
  }
  return { code, ...(name ? { name } : {}), ...(market === "US" ? { market, currency } : {}), shares, cost, updatedAt,
    ...(candidate.origin ? { origin: candidate.origin } : {}),
    ...(candidate.recordRevision ? { recordRevision: candidate.recordRevision } : {}),
    ...(candidate.priorClosedAt ? { priorClosedAt: candidate.priorClosedAt } : {}),
    ...(candidate.balanceChanges ? { balanceChanges: candidate.balanceChanges } : {}),
    ...(candidate.trades ? { trades: candidate.trades } : {}) };
}

export type ClosedPosition = { closedAt: string; position: StockHolding };

// Active rows stay first and retain the v1 shape. An archive has no top-level
// shares/code and can never be valued by an older holdings reader.
export function readPositionBook(raw: string | null) {
  const closed = new Map<string, ClosedPosition>();
  const active: StockHolding[] = [];
  try {
    const value = JSON.parse(raw ?? "[]");
    if (!value || typeof value !== "object") throw new Error();
    const keys = new Set<string>();
    for (const [storedKey, row] of Object.entries(value as Record<string, Record<string, unknown>>)) {
      const archive = row && Object.hasOwn(row, "closedAt");
      const position = normalizeHolding(archive ? row.position : row);
      if (!position) throw new Error();
      const key = stockStorageKey(position);
      if (!Array.isArray(value) && stockStorageKey({ code: storedKey, market: position.market }) !== key) throw new Error();
      if (keys.has(key)) throw new Error();
      keys.add(key);
      if (!archive) active.push(position);
      else {
        if (!validPortfolioTime(row.closedAt) || Date.parse(row.closedAt) < Date.parse(position.updatedAt)
          || Object.keys(row).some(field => field !== "position" && field !== "closedAt")) throw new Error();
        closed.set(key, { closedAt: row.closedAt, position });
      }
    }
    if (active.length > maxHoldings) throw new Error();
    return { active, closed };
  } catch {
    throw new Error("服务器持仓有无效或重复记录，未覆盖现有数据。");
  }
}

export function holdingProvenance(position: StockHolding) {
  const origin = position.origin === "csv" ? "CSV 对账" : position.origin === "trade" ? "成交录入"
    : position.origin === "manual" ? "手动余额" : "旧记录 · 来源未知";
  const gap = position.balanceChanges?.findLast(row => row.before !== row.shares);
  return origin + (position.recordRevision ? " · v" + position.recordRevision : " · 版本未知")
    + " · " + new Date(position.updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + " 北京时间"
    + (gap ? ` · ${gap.date} 待解释 ${gap.shares > gap.before ? "+" : ""}${gap.shares - gap.before} 股` : "");
}

export function exportHoldingsCsv(
  holdings: StockHoldings,
  stocks: Array<{ code: string; name: string; market?: StockMarket }>,
): string {
  const names = new Map(stocks.map((stock) => [stockStorageKey(stock), stock.name]));
  const includeMarket = !Object.keys(holdings).length || Object.values(holdings).some((holding) => marketOf(holding) === "US");
  const rows = Object.values(holdings)
    .sort((left, right) => stockStorageKey(left).localeCompare(stockStorageKey(right)))
    .map((holding) => [
      holding.code,
      holding.name?.trim() || names.get(stockStorageKey(holding))?.trim() || holding.code,
      String(holding.shares),
      holdingCostText(holding.cost),
      ...(includeMarket ? [marketOf(holding), currencyOf(holding)] : []),
    ]);
  return `\uFEFF${[
    ["股票代码", "股票名称", "持股数量", "平均成本价", ...(includeMarket ? ["市场", "币种"] : [])],
    ...rows,
  ].map((row) => row.map(escapeCsvField).join(",")).join("\r\n")}\r\n`;
}

// An unmatched quote in an optional column can swallow later securities.
// Fail the whole file if row boundaries are ambiguous, even in partial mode.
export function checkHoldingCsvQuotes(content: string) {
  let line = 1;
  let quotedAt = 0;
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (char === "\n") line++;
    if (char !== '"') continue;
    const next = content[index + 1];
    if (quotedAt) {
      if (next === '"') { index++; continue; }
      if (next && next !== "," && next !== "\n" && !(next === "\r" && content[index + 2] === "\n")) {
        throw new Error(`第 ${line} 行 CSV 引号结束后存在多余字符`);
      }
      quotedAt = 0;
    } else {
      if (index && content[index - 1] !== "," && content[index - 1] !== "\n") {
        throw new Error(`第 ${line} 行 CSV 引号必须从字段开头开始`);
      }
      quotedAt = line;
    }
  }
  if (quotedAt) throw new Error(`第 ${quotedAt} 行 CSV 引号未闭合，请核对后重试`);
}

export function parseHoldingsCsv(content: string, updatedAt = new Date().toISOString(), allowPartial = false): HoldingsCsvImport {
  content = content.replace(/^\uFEFF/, "");
  checkHoldingCsvQuotes(content);
  // Quoted names can contain newlines. Track physical lines so an error points to the original CSV.
  const lines = content.split(/\r?\n/);
  let offset = 0;
  const records = parseCsvRecords(content).map((record) => {
    const start = offset;
    offset += 1 + record.reduce((count, field) => count + field.split("\n").length - 1, 0);
    return { record, line: start + 1, original: lines.slice(start, offset).join("\n") };
  }).filter(({ record }) => record.some((field) => field.trim()));
  if (!records.length) throw new Error("CSV 文件为空");
  if (records.length - 1 > maxHoldings) throw new Error(`CSV 最多支持 ${maxHoldings} 条持仓记录`);
  const headers = records[0].record.map((field) => field.replace(/^\uFEFF/, "").trim());
  const indexes = {
    code: findHeader(headers, ["股票代码", "代码", "code"]),
    name: findHeader(headers, ["股票名称", "名称", "name"]),
    shares: findHeader(headers, ["持股数量", "持有股数", "股数", "shares"]),
    cost: findHeader(headers, ["平均成本价", "平均成本", "成本价", "成本", "cost"]),
    market: findHeader(headers, ["市场", "market"]),
    currency: findHeader(headers, ["币种", "货币", "currency"]),
  };
  if ([indexes.code, indexes.name, indexes.shares, indexes.cost].some((index) => index < 0)) {
    throw new Error("CSV 表头需包含：股票代码、股票名称、持股数量、平均成本价");
  }
  const holdings: StockHoldings = {};
  const stocks: HoldingImportStock[] = [];
  const sourceLines: Record<string, number> = {};
  const conflicts: NonNullable<HoldingsCsvImport["conflicts"]> = {};
  const rejected: string[] = [];
  records.slice(1).forEach(({ record, line, original }) => {
    const fail = (message: string) => {
      const details = `${message} · 原文 ${original}`;
      if (!allowPartial) throw new Error(details);
      rejected.push(details);
    };
    const rawCode = String(record[indexes.code] ?? "").trim();
    const marketValue = record[indexes.market]?.trim().toUpperCase() ?? "";
    const currencyValue = record[indexes.currency]?.trim().toUpperCase() ?? "";
    const costValue = record[indexes.cost]?.trim() ?? "";
    const mainland = /^(?:sh|sz|bj)\d{6}$|^\d{6}\.(?:sh|sz|bj)$/i.test(rawCode);
    const market: StockMarket = !mainland && isUSStockSymbol(rawCode) ? "US" : "CN";
    const currency: StockCurrency = market === "US" ? "USD" : "CNY";
    // A bare legacy six-digit balance remains exportable and importable even
    // when the live feed does not cover its venue. Check explicit venues.
    const code = market === "US" ? normalizeUSSymbol(rawCode)
      : /^\d{1,6}$/.test(rawCode) ? rawCode.padStart(6, "0") : mainland ? parseCnStockCode(rawCode) : "";
    const marketAliases = market === "US" ? ["US", "美股"] : ["CN", "A股", "A 股", "沪深A股"];
    const currencyAliases = market === "US" ? ["USD", "美元", "$"] : ["CNY", "RMB", "人民币", "¥", "￥"];
    if (record.length > headers.length) return fail(`第 ${line} 行 ${code}：多余列，含逗号的值需用双引号括起`);
    if (marketValue && !marketAliases.includes(marketValue)) return fail(`第 ${line} 行 ${code}：市场 ${marketValue} 与股票代码不匹配`);
    if (currencyValue && !currencyAliases.includes(currencyValue)) return fail(`第 ${line} 行 ${code}：币种 ${currencyValue} 与 ${currency} 不匹配`);
    if (/^[¥￥$]/.test(costValue) && !currencyAliases.includes(costValue[0])) {
      return fail(`第 ${line} 行 ${code}：成本符号与 ${currency} 不匹配`);
    }
    const name = String(record[indexes.name] ?? "").trim();
    const { shares, cost, error } = parseHoldingInputs(record[indexes.shares] ?? "", costValue.replace(/^[¥￥$]\s*/, ""));
    if (!(market === "US" ? isUSStockSymbol(code) : /^\d{6}$/.test(code))) return fail(`第 ${line} 行 ${rawCode || "空代码"}：股票代码与市场不匹配`);
    if (!name || name.length > 40) return fail(`第 ${line} 行 ${code}：股票名称不能为空且不能超过 40 个字符`);
    const key = stockStorageKey({ code, market });
    if (error) return fail(`第 ${line} 行 ${code}，${error.replace("单价", "平均成本价")}`);
    const holding = normalizeHolding({ code, name, market, currency, shares, cost, updatedAt });
    if (!holding) return fail(`第 ${line} 行 ${code}：持仓记录或更新时间无效`);
    if (sourceLines[key]) {
      const options = conflicts[key] ??= [{ line: sourceLines[key], holding: holdings[key],
        original: records.find(entry => entry.line === sourceLines[key])!.original }];
      options.push({ line, holding, original, rejection: rejected.length });
      return fail(`第 ${line} 行股票代码 ${code} 重复（与第 ${sourceLines[key]} 行）`);
    }
    sourceLines[key] = line;
    holdings[key] = holding;
    stocks.push(market === "US" ? { code, name, market, currency } : { code, name });
  });
  if (!stocks.length && !rejected.length) throw new Error("CSV 中没有可导入的持仓记录");
  return { holdings, stocks, ...(rejected.length ? { rejected } : {}),
    ...(allowPartial ? { lines: sourceLines } : {}), ...(Object.keys(conflicts).length ? { conflicts } : {}) };
}

export function calculateHoldingMetrics(
  shares: number,
  cost: number,
  currentPrice: number | null | undefined,
): HoldingMetrics | null {
  if (
    !Number.isInteger(shares)
    || shares <= 0
    || !Number.isFinite(cost)
    || cost <= 0
    || currentPrice == null
    || !Number.isFinite(currentPrice)
    || currentPrice <= 0
  ) return null;
  const costValue = shares * cost;
  const marketValue = shares * currentPrice;
  const profit = cleanProfit(marketValue - costValue, costValue);
  const profitPct = (profit / costValue) * 100;
  if (!Number.isFinite(profitPct)) return null;
  return { costValue, marketValue, profit, profitPct };
}

function findHeader(headers: string[], candidates: string[]): number {
  const normalizedCandidates = candidates.map((value) => value.toLowerCase());
  const matches = headers.flatMap((header, index) => normalizedCandidates.includes(header.toLowerCase()) ? [index] : []);
  if (matches.length > 1) throw new Error(`CSV 表头「${candidates[0]}」重复，请只保留一列`);
  return matches[0] ?? -1;
}

function escapeCsvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

// Restoring a cleared position must never replace a more recent edit of that security.
export function compareHoldingRemoval(removed: StockHolding, afterRemoval: StockHoldings, current: StockHoldings) {
  const key = stockStorageKey(removed);
  const latest = current[key];
  if (latest) return {
    blocked: true,
    message: `${key} 已重新录入 ${latest.shares} 股，均价 ${latest.cost} ${currencyOf(latest)}。原记录为 ${removed.shares} 股，均价 ${removed.cost} ${currencyOf(removed)}。请在编辑持仓中核对，未覆盖。`,
  };
  if (Object.keys(current).length >= maxHoldings) return { blocked: true, message: "持仓名额已满，无法恢复。" };
  const changes: string[] = [];
  const describe = (item?: StockHolding) => item ? `${item.shares} 股 × ${item.cost} ${currencyOf(item)}` : "无持仓";
  for (const code of new Set([...Object.keys(afterRemoval), ...Object.keys(current)])) {
    const before = afterRemoval[code];
    const after = current[code];
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push(`${code} ${describe(before)} → ${describe(after)}`);
  }
  return { blocked: false, message: changes.join("，") };
}
