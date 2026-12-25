import {
  accountStorage, flushAccountStorageKey, getAccountStorageStatus, getConfirmedAccountEntry,
  isAccountStorageKeyPending, refreshAccountStorageKey,
} from "./accountStorage.ts";
import { holdingsStorageKey, parseHoldings, readPositionBook, type HoldingImportStock, type HoldingsCsvImport, type StockHoldings } from "./holdings.ts";
import { stockStorageKey } from "./security.ts";
import { buildPortfolioStocks, maxWatchlistSize, parseWatchlist, planHoldingImport, type WatchlistStock } from "./watchlist.ts";

type Selection = { skipped: string[]; closeOnly: string[]; transfers: string[]; alsoWatch: boolean };
export type HoldingChanges = { updates: StockHoldings; closeOnly?: string[]; transfers: string[]; watch: HoldingImportStock[]; rejected: string[] };
export const defaultSelection: Selection = { skipped: [], closeOnly: [], transfers: [], alsoWatch: false };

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
    const same = previous && previous.cost === holding.cost && previous.shares === holding.shares && previous.name === holding.name;
    const action = selection.skipped.includes(key) ? "跳过" : !accepted.has(key) ? "超限"
      : same ? "一致" : previous ? "更新" : "新增";
    if (action === "新增" || action === "更新") {
      updates[key] = previous?.trades && holding.cost === previous.cost && holding.shares === previous.shares
        ? { ...previous, name: holding.name } : holding;
    }
    return { key, stock, holding, previous, action };
  });
  const watch: HoldingImportStock[] = [...reserved];
  if (selection.alsoWatch) watch.push(...plan.watch.map(({ stock }) => stock));
  const changes: HoldingChanges = { updates, transfers, closeOnly, watch, rejected: plan.rejected };
  const before = Object.keys(holdings).length;
  const after = before + plan.additions - closed.length;
  return {
    ...plan, rows, absent, before, after, changes, closed, canTransfer,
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
    if (key === holdingsStorageKey && stored && typeof stored === "object") return Object.values(stored);
  } catch { /* Refuse a malformed server value below. */ }
  throw new Error("服务器记录无法解析，未覆盖现有数据。");
}

/** Preserve the original revision through every await. A successful watch write
 * may survive a later holdings conflict, but a failed watch write cannot close a position. */
export async function submitHoldingChanges(
  changes: HoldingChanges,
  base: { userId?: string; revision: number; watchlist: WatchlistStock[] },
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
  const { active: rows } = readPositionBook(JSON.stringify(confirmedRows(holdingsStorageKey)));
  const saved = parseHoldings(rows);
  if (Object.keys(saved).length !== rows.length || closed.some((key) => !Object.hasOwn(saved, key) || Object.hasOwn(updates, key))) {
    throw new Error("服务器持仓有无效、重复或缺失记录，未覆盖现有数据。");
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
  for (const [key, holding] of Object.entries(updates)) writes[key] = { ...holding, origin: "csv", updatedAt };
  if (Object.keys(writes).length && !commit(writes, rejected).length) throw new Error("持仓未提交，请检查录入明细。");
}
