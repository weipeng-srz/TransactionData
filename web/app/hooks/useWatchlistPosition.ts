"use client";

import { useMemo, useSyncExternalStore } from "react";
import { accountStorage, subscribeAccountStorage } from "../lib/accountStorage";
import { stockStorageKey, type StockIdentity } from "../lib/security";
import { prepareWatchlistAddition, readWatchlistForEdit, type WatchlistStock } from "../lib/watchlist";

const key = "ticklens.watchlist.v1";
const empty = () => null;
const snapshot = () => accountStorage.getItem(key);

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
