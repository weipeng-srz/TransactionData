"use client";

import { useMemo, useSyncExternalStore } from "react";
import { accountStorage, getConfirmedAccountEntry, isAccountStorageKeyPending, subscribeAccountStorage } from "../lib/accountStorage";
import { stockStorageKey, type StockIdentity } from "../lib/security";
import { prepareWatchlistAddition, readWatchlistForEdit, type WatchlistStock } from "../lib/watchlist";

const key = "ticklens.watchlist.v1";
const empty = () => null;
const snapshot = () => accountStorage.getItem(key);

const readReceipt = () => getConfirmedAccountEntry?.(key) ?? null;
const readPending = () => isAccountStorageKeyPending?.(key) ?? false;

// The local list stays byte-for-byte the same on acknowledgement. Subscribe to
// the account receipt separately so any later pending mutation still wins.
export function useWatchlistReceipt() {
  const receipt = useSyncExternalStore(subscribeAccountStorage, readReceipt, empty);
  const pending = useSyncExternalStore(subscribeAccountStorage, readPending, () => false);
  return useMemo(() => {
    let confirmed: WatchlistStock[] = [];
    if (receipt?.value) {
      try { confirmed = readWatchlistForEdit(receipt.value); }
      catch { /* Invalid saved rows cannot prove membership. */ }
    }
    const keys = new Set(confirmed.map(stockStorageKey));
    return (stock: Pick<StockIdentity, "code"> & Partial<Pick<StockIdentity, "market">>) => {
      const saved = keys.has(stockStorageKey(stock));
      if (pending) return saved ? "列表待同步" : "本页加入 · 待同步";
      return saved ? `服务器已确认 · 版本 ${receipt!.revision}` : "";
    };
  }, [receipt, pending]);
}

export function useWatchlistPosition(stock?: StockIdentity) {
  const raw = useSyncExternalStore(subscribeAccountStorage, stock ? snapshot : empty, empty);
  const target = stock && stockStorageKey(stock);
  return useMemo(() => {
    if (!target || !raw) return -1;
    try {
      return readWatchlistForEdit(raw).findIndex(item => stockStorageKey(item) === target);
    } catch {
      // The write path reports invalid records without persisting a partial list.
      return -1;
    }
  }, [target, raw]);
}

export function saveWatchlistStock(stock: WatchlistStock, action: "add" | "pin") {
  const raw = snapshot();
  // Re-read after asynchronous lookups. Adding must never silently reorder an existing entry.
  let result;
  if (action === "pin") {
    const current = readWatchlistForEdit(raw);
    const index = current.findIndex(item => stockStorageKey(item) === stockStorageKey(stock));
    if (index < 0) throw new Error("该证券已移出自选，请核对最新列表。");
    if (index === 0) return "unchanged";
    const [original] = current.splice(index, 1);
    result = [original, ...current];
  } else {
    const { updated, existed } = prepareWatchlistAddition(raw, stock);
    if (existed) return "unchanged";
    result = updated;
  }
  accountStorage.setItem(key, JSON.stringify(result));
  window.dispatchEvent(new CustomEvent("ticklens:watchlist-change", { detail: stock }));
  return action;
}
