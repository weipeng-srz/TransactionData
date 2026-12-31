import {
  accountStorage, flushAccountStorageKey, getAccountStorageStatus, getConfirmedAccountEntry,
  isAccountStorageKeyPending, refreshAccountStorageKey,
} from "./accountStorage.ts";
import { holdingsStorageKey, parseHoldings, readPositionBook, type HoldingImportStock, type HoldingsCsvImport, type StockHoldings } from "./holdings.ts";
import { balanceUpdate } from "./holdingTrades.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { marketOf, stockStorageKey } from "./security.ts";
import { buildPortfolioStocks, maxWatchlistSize, parseWatchlist, planHoldingImport, type WatchlistStock } from "./watchlist.ts";

type Selection = { skipped: string[]; closeOnly: string[]; transfers: string[]; alsoWatch: boolean };
export type HoldingChanges = { updates: StockHoldings; closeOnly?: string[]; transfers: string[]; watch: HoldingImportStock[]; rejected: string[] };
export const defaultSelection: Selection = { skipped: [], closeOnly: [], transfers: [], alsoWatch: false };

export type HoldingCsvDecision = { line?: number; name?: "correct" | "keep" };
type NameCheck = {
  line?: number; fileName: string; reference?: string | null;
  status: "pending" | "unverified" | "matched" | "conflict" | "duplicate";
  blocked: boolean;
};

// Never mutate the file or the account. A duplicate is inert until its exact
// physical line is chosen. Null denotes a completed lookup without a match.
export function reviewHoldingCsv(source: HoldingsCsvImport, names: Record<string, string | null>,
  decisions: Record<string, HoldingCsvDecision> = {}) {
  const checks: Record<string, NameCheck> = {};
  const blockedKeys: string[] = [];
  const holdings = { ...source.holdings };
  const rejected = [...(source.rejected ?? [])];
  const lines = { ...source.lines };
  const stocks = source.stocks.map(stock => {
    const key = stockStorageKey(stock);
    const decision = decisions[key];
    const duplicate = source.conflicts?.[key];
    const choice = duplicate?.find(option => option.line === decision?.line);
    if (choice && duplicate) {
      // The parser reports later occurrences. After a choice, the receipt
      // must identify the rows actually skipped, even when the last won.
      lines[key] = choice.line;
      const skipped = duplicate.filter(option => option !== choice);
      duplicate.slice(1).forEach(({ rejection }, index) => {
        const row = skipped[index];
        if (rejection != null) rejected[rejection] = `第 ${row.line} 行 ${key} 重复，已选择第 ${choice.line} 行，跳过此行 · 原文 ${row.original}`;
      });
    }
    const fileName = choice?.holding.name ?? stock.name;
    const reference = names[key]?.trim() || (Object.hasOwn(names, key) ? null : undefined);
    const status = duplicate && !choice ? "duplicate" : reference === undefined ? "pending"
      : !reference ? "unverified" : reference.toUpperCase() === fileName.toUpperCase() ? "matched" : "conflict";
    const corrected = status === "conflict" && decision?.name === "correct" && reference && reference.length <= 40;
    const blocked = status === "duplicate" || status === "pending" ||
      (status === "conflict" && !corrected && decision?.name !== "keep");
    if (blocked) blockedKeys.push(key);
    checks[key] = { line: choice?.line ?? source.lines?.[key], fileName, reference, status, blocked };
    const name = corrected ? reference : fileName;
    holdings[key] = { ...(choice?.holding ?? source.holdings[key]), name };
    return { ...stock, name };
  });
  const csv: HoldingsCsvImport = { ...source, stocks, holdings, lines, rejected, conflicts: undefined, blockedKeys };
  return { csv, checks };
}

function matchesCsv(previous: StockHoldings[string] | undefined, holding: StockHoldings[string]) {
  return !!previous && previous.cost === holding.cost && previous.shares === holding.shares && previous.name === holding.name;
}

// Renaming a stock does not establish a new share basis. The balance date is
// also used for corporate actions and detecting undocumented intraday edits.
function csvUpdate(previous: StockHoldings[string] | undefined, holding: StockHoldings[string]) {
  if (!previous) return { ...holding, origin: "csv" as const };
  if (previous.cost === holding.cost && previous.shares === holding.shares) return { ...previous, name: holding.name };
  const date = exchangeClock(marketOf(previous), new Date(holding.updatedAt)).date;
  return { ...previous, name: holding.name, origin: "csv" as const, updatedAt: holding.updatedAt,
    ...balanceUpdate(previous, holding.shares, holding.cost, date) };
}

// The preview is opt-in for every change, including additions. Matching rows
// remain eligible for the separate "also watch" option without rewriting them.
export function previewSelection(csv: HoldingsCsvImport, holdings: StockHoldings): Selection {
  const skipped = Object.keys(csv.holdings).filter(key => !matchesCsv(holdings[key], csv.holdings[key]));
  return { ...defaultSelection, skipped };
}

function compareCoverage(csv: HoldingsCsvImport, holdings: StockHoldings, projected: StockHoldings, rejected: string[]) {
  const unmatched = Object.keys(csv.holdings).filter(key => !matchesCsv(projected[key], csv.holdings[key]));
  const retained = Object.keys(projected).filter(key => !Object.hasOwn(csv.holdings, key));
  const markets = (["CN", "US"] as const).map(market => {
    const count = (positions: StockHoldings) => Object.values(positions).filter(row => marketOf(row) === market).length;
    const file = count(csv.holdings);
    return {
      market, before: count(holdings), file, after: count(projected),
      matched: file - unmatched.filter(key => marketOf(csv.holdings[key]) === market).length,
    };
  });
  const complete = csv.stocks.length > 0 && !rejected.length && !unmatched.length && !retained.length;
  return { markets, unmatched, retained, complete };
}

/** Only the acknowledged book can attest to coverage after an import. */
export async function confirmCsvCoverage(csv: HoldingsCsvImport, userId: string) {
  if (getAccountStorageStatus().userId !== userId) throw new Error("账户已变更，请重新打开。");
  await flushAccountStorageKey(holdingsStorageKey);
  if (getAccountStorageStatus().userId !== userId) throw new Error("账户已变更，请重新打开。");
  const entry = getConfirmedAccountEntry(holdingsStorageKey);
  const saved = parseHoldings(readPositionBook(entry?.value ?? null).active);
  const coverage = compareCoverage(csv, saved, saved, csv.rejected ?? []);
  const matched = csv.stocks.length - coverage.unmatched.length;
  return { userId, revision: entry?.revision ?? 0, matched, total: csv.stocks.length, extra: coverage.retained.length,
    rejected: csv.rejected?.length ?? 0, complete: coverage.complete };
}

/** Only a separately selected, genuinely absent position may be closed. */
export function reconcileHoldings(csv: HoldingsCsvImport, holdings: StockHoldings, watchlist: WatchlistStock[], selection = defaultSelection) {
  const watched = new Set(watchlist.map(stockStorageKey));
  const absent = buildPortfolioStocks([], holdings).flatMap((stock) => {
    const key = stockStorageKey(stock);
    return Object.hasOwn(csv.holdings, key) ? [] : [{ key, stock, holding: holdings[key], watched: watched.has(key) }];
  });
  const canTransfer = !csv.rejected?.length && csv.stocks.length > 0;
  const closing = absent.filter(({ key }) => canTransfer && selection.transfers.includes(key));
  const transfers = closing.map(({ key }) => key);
  const closeOnly = absent.filter(({ key }) => canTransfer && !transfers.includes(key) && selection.closeOnly?.includes(key)).map(({ key }) => key);
  const closed = [...transfers, ...closeOnly];
  const reserved = closing.filter(({ watched }) => !watched).map(({ stock }) => stock);
  const remaining = { ...holdings };
  for (const key of closed) delete remaining[key];
  const candidates = csv.stocks.filter((stock) => !selection.skipped.includes(stockStorageKey(stock)));
  const plan = planHoldingImport({ ...csv, stocks: candidates }, remaining, [...watchlist, ...reserved]);
  const accepted = new Set(plan.rows.map(({ key }) => key));
  const updates: StockHoldings = {};
  const rows = csv.stocks.map((stock) => {
    const key = stockStorageKey(stock);
    const previous = holdings[key];
    const holding = csv.holdings[key];
    const difference = matchesCsv(previous, holding) ? "一致" : previous ? "更新" : "新增";
    const action = csv.conflicts?.[key] || csv.blockedKeys?.includes(key) ? "待核对"
      : selection.skipped.includes(key) ? "跳过" : !accepted.has(key) ? "超限"
      : difference;
    if (action === "新增" || action === "更新") {
      updates[key] = csvUpdate(previous, holding);
    }
    return { key, stock, holding, previous, action, difference };
  });
  const watch: HoldingImportStock[] = [...reserved];
  if (selection.alsoWatch) watch.push(...plan.watch.map(({ stock }) => stock));
  const changes: HoldingChanges = { updates, transfers, closeOnly, watch, rejected: plan.rejected };
  const before = Object.keys(holdings).length;
  const after = before + plan.additions - closed.length;
  const coverage = compareCoverage(csv, holdings, { ...remaining, ...updates }, plan.rejected);
  return {
    ...plan, rows, absent, before, after, changes, closed, canTransfer, coverage,
    overCapacity: watchlist.length + watch.length > maxWatchlistSize,
    changeCount: Object.keys(updates).length + closed.length,
  };
}

const watchlistKey = "ticklens.watchlist.v1";

function confirmedRows(key: string) {
  // The normal rendering parsers tolerate malformed rows. Never let their
  // partial result become a replacement snapshot during an import.
  try {
    const stored: unknown = JSON.parse(getConfirmedAccountEntry(key)?.value ?? "[]");
    if (Array.isArray(stored)) return stored;
  } catch { /* Refuse a malformed server value below. */ }
  throw new Error("服务器记录无法解析，未覆盖现有数据。");
}

/** Preserve the original revision through every await. A successful watch write
 * may survive a later holdings conflict, but a failed watch write cannot close a position. */
export async function submitHoldingChanges(
  changes: HoldingChanges,
  base: { userId?: string; revision: number; watchlist: WatchlistStock[]; holdings?: StockHoldings },
  showWatchlist: (value: WatchlistStock[]) => void,
  commit: (updates: Record<string, StockHoldings[string] | null>, rejected: string[]) => unknown[],
) {
  const { updates, transfers, watch, rejected } = changes;
  const closed = [...transfers, ...(changes.closeOnly ?? [])];
  const needsWatchlist = transfers.length > 0 || watch.length > 0;
  const checkBase = () => {
    if (!base.userId || base.userId !== getAccountStorageStatus().userId) throw new Error("账户已变更，请重新打开。");
    if (isAccountStorageKeyPending(holdingsStorageKey) || (needsWatchlist && isAccountStorageKeyPending(watchlistKey))) {
      throw new Error("请先完成待保存的更改，再核对差异。");
    }
    if ((getConfirmedAccountEntry(holdingsStorageKey)?.revision ?? 0) !== base.revision) {
      throw new Error("持仓版本已变化，本次未提交持仓。请重新核对差异。");
    }
  };
  checkBase();
  const verified = await Promise.all([refreshAccountStorageKey(holdingsStorageKey),
    needsWatchlist ? refreshAccountStorageKey(watchlistKey) : true]);
  checkBase();
  if (!verified.every(Boolean)) throw new Error("无法确认最新账户版本，请重新核对。");
  const { active: rows } = readPositionBook(getConfirmedAccountEntry(holdingsStorageKey)?.value ?? null);
  const saved = parseHoldings(rows);
  if (Object.keys(saved).length !== rows.length || closed.some((key) => !Object.hasOwn(saved, key) || Object.hasOwn(updates, key))) {
    throw new Error("服务器持仓有无效、重复或缺失记录，未覆盖现有数据。");
  }
  const preview = base.holdings;
  if (preview && (Object.keys(preview).length !== rows.length
    || rows.some(row => JSON.stringify(row) !== JSON.stringify(preview[stockStorageKey(row)])))) {
    throw new Error("预览余额与服务器持仓不一致，请重新预览。");
  }
  const updatedAt = new Date().toISOString();
  if (needsWatchlist) {
    const stored = confirmedRows(watchlistKey);
    const current = parseWatchlist(stored);
    if (current.length !== stored.length) throw new Error("服务器自选有无效或重复记录，未覆盖现有数据。");
    if (JSON.stringify(current) !== JSON.stringify(base.watchlist)) {
      showWatchlist(current);
      throw new Error("自选已变化，本次未提交。请重新核对自选和持仓。");
    }
    const next = parseWatchlist([...current, ...watch.map((stock) => ({ ...stock, addedAt: updatedAt }))]);
    const keys = new Set(next.map(stockStorageKey));
    if (next.length !== current.length + watch.length || !transfers.every((key) => keys.has(key))) {
      throw new Error("自选名额不足或证券无效，持仓已保留。");
    }
    if (watch.length) {
      accountStorage.setItem(watchlistKey, JSON.stringify(next));
      await flushAccountStorageKey(watchlistKey);
      if (getConfirmedAccountEntry(watchlistKey)?.value !== JSON.stringify(next)) throw new Error("未确认预期自选，请重新核对。");
      showWatchlist(next);
      checkBase();
    }
  }
  const writes: Record<string, StockHoldings[string] | null> = {};
  for (const key of closed) writes[key] = null;
  for (const [key, holding] of Object.entries(updates)) {
    writes[key] = { ...csvUpdate(saved[key], { ...holding, updatedAt }), origin: "csv" };
  }
  if (Object.keys(writes).length && !commit(writes, rejected).length) throw new Error("持仓未提交，请检查录入明细。");
}

// An execution preview already contains the replayed trade chain. Passing it
// through csvUpdate would turn its share delta back into an unexplained balance.
export async function submitExecutions(updates: StockHoldings, userId: string, revision: number, base: string,
  commit: (updates: StockHoldings) => unknown[]) {
  function verify() {
    if (!userId || getAccountStorageStatus().userId !== userId || isAccountStorageKeyPending(holdingsStorageKey)
      || (getConfirmedAccountEntry(holdingsStorageKey)?.revision ?? 0) !== revision)
      throw new Error("账户或持仓版本已变化，请重新预览成交。");
  }
  verify();
  if (!await refreshAccountStorageKey(holdingsStorageKey)) throw new Error("无法核对服务器持仓，未提交。");
  verify();
  const book = readPositionBook(getConfirmedAccountEntry(holdingsStorageKey)?.value ?? null);
  if (JSON.stringify([parseHoldings(book.active), [...book.closed.values()]]) !== base)
    throw new Error("预览与服务器持仓不一致，请重新预览。");
  const keys = Object.keys(updates);
  if (!keys.length || commit(updates).length !== keys.length) throw new Error("成交未全部提交，请检查持仓回执。");
  await flushAccountStorageKey(holdingsStorageKey);
  const receipt = getConfirmedAccountEntry(holdingsStorageKey);
  if (getAccountStorageStatus().userId !== userId || receipt?.revision !== revision + 1)
    throw new Error("未确认预期版本，请核对服务器持仓。");
  const saved = parseHoldings(readPositionBook(receipt.value).active);
  if (keys.some(key => saved[key]?.shares !== updates[key].shares || saved[key]?.cost !== updates[key].cost
    || JSON.stringify(saved[key]?.trades) !== JSON.stringify(updates[key].trades)
    || JSON.stringify(saved[key]?.balanceChanges) !== JSON.stringify(updates[key].balanceChanges)))
    throw new Error("回执与预览不符，请核对服务器持仓。");
  return receipt.revision;
}
