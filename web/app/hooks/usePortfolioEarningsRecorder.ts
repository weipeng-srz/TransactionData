"use client";

import {
  accountStorage, flushAccountStorageKey, getAccountStorageStatus, isAccountStorageKeyPending, refreshAccountStorageKey,
} from "../lib/accountStorage";

import { useEffect, useMemo, useState } from "react";
import { holdingsStorageKey, type StockHoldings } from "../lib/holdings";
import {
  earningsStorageKey, parseEarningsHistory, recordPortfolioEarnings,
  type EarningsHistory, type EarningsQuote,
} from "../lib/portfolioEarnings";

export type EarningsRecorderState = {
  history: EarningsHistory;
  now: Date | null;
  storageError: boolean;
};

// The workspace owns recording so opening or closing the calendar never changes
// which observations are persisted. Storage format and observation rules stay in
// portfolioEarnings, shared with the existing calculation tests.
export function usePortfolioEarningsRecorder(
  holdings: StockHoldings,
  quotes: Record<string, EarningsQuote>,
  hydrated: boolean,
): EarningsRecorderState {
  const [history, setHistory] = useState<EarningsHistory>({ version: 1, days: [] });
  const [ready, setReady] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [now, setNow] = useState<Date | null>(null);

  // parseEarningsHistory deliberately tolerates malformed rows for display.
  // An automatic writer may never persist a partial parse over the original.
  function readHistory(raw: string | null) {
    if (raw === null) return parseEarningsHistory(null);
    const value = JSON.parse(raw);
    const history = parseEarningsHistory(value);
    if (value?.version !== 1 || !Array.isArray(value.days) || history.days.length !== value.days.length) {
      throw new Error("收益记录格式异常，请先核对账户");
    }
    return history;
  }

  useEffect(() => {
    let stored: EarningsHistory = { version: 1, days: [] };
    let failed = false;
    try { stored = readHistory(accountStorage.getItem(earningsStorageKey)); }
    catch { failed = true; }
    const frame = requestAnimationFrame(() => {
      setHistory(stored); setNow(new Date()); setStorageError(failed); setReady(true);
    });
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => { cancelAnimationFrame(frame); window.clearInterval(timer); };
  }, []);

  const observed = useMemo(() => ready && hydrated && now
    ? recordPortfolioEarnings(history, holdings, quotes, now) : history,
  [history, holdings, hydrated, now, quotes, ready]);

  useEffect(() => {
    if (!ready || !hydrated || !now || observed === history) return;
    const { userId } = getAccountStorageStatus();
    if (!userId) return;
    let cancelled = false;
    const obsolete = () => cancelled || getAccountStorageStatus().userId !== userId;
    const save = async () => {
      if (obsolete()) return;
      const initialHoldings = accountStorage.getItem(holdingsStorageKey);
      // Never replace a pending edit, including an unresolved server conflict.
      if (isAccountStorageKeyPending(holdingsStorageKey)) await flushAccountStorageKey(holdingsStorageKey);
      if (obsolete()) return;
      const [positionsReady, historyReady] = await Promise.all([
        refreshAccountStorageKey(holdingsStorageKey), refreshAccountStorageKey(earningsStorageKey),
      ]);
      if (obsolete() || !positionsReady || !historyReady || isAccountStorageKeyPending(holdingsStorageKey)
        || isAccountStorageKeyPending(earningsStorageKey)) return;
      // useHoldingsSync will provide the newer positions on the next render.
      if (accountStorage.getItem(holdingsStorageKey) !== initialHoldings) return;
      const latest = readHistory(accountStorage.getItem(earningsStorageKey));
      const updated = recordPortfolioEarnings(latest, holdings, quotes, now);
      if (updated !== latest) {
        // Another window may win between the GET and PUT without Web Locks.
        // Reuse its history and recompute on the next render with refreshed holdings.
        const value = JSON.stringify(updated);
        accountStorage.setItem(earningsStorageKey, value, (server) => {
          readHistory(server);
          return server;
        });
        await flushAccountStorageKey(earningsStorageKey);
        if (obsolete()) return;
        const confirmed = accountStorage.getItem(earningsStorageKey);
        if (confirmed !== value) {
          setHistory(readHistory(confirmed));
          setStorageError(false);
          return;
        }
      }
      if (!obsolete()) {
        setHistory(updated);
        setStorageError(false);
      }
    };
    // Serialize the complete read/recompute/write sequence. Without Web Locks
    // the server revision check still protects simultaneous or cross-device writes.
    const operation = navigator.locks ? navigator.locks.request(`${earningsStorageKey}:${userId}`, save) : save();
    void operation.catch(() => { if (!obsolete()) setStorageError(true); });
    return () => { cancelled = true; };
  }, [history, holdings, hydrated, now, observed, quotes, ready]);

  return { history: observed, now, storageError };
}
