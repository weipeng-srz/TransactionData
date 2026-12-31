"use client";

import {
  accountStorage, flushAccountStorageKey, getAccountStorageStatus, getConfirmedAccountEntry,
  isAccountStorageKeyPending, refreshAccountStorageKey,
} from "../lib/accountStorage";

import { useEffect, useMemo, useRef, useState } from "react";
import { earningsCapacityWarning, earningsStorageWarning, readEarningsHistory, serializeEarningsHistory } from "../lib/earningsStorage";
import { holdingsStorageKey, type ClosedPosition, type StockHoldings } from "../lib/holdings";
import {
  earningsStorageKey, observePortfolioEarnings, recordPortfolioEarnings,
  type EarningsHistory, type EarningsQuote,
} from "../lib/portfolioEarnings";

export type EarningsRecorderState = {
  history: EarningsHistory;
  current: ReturnType<typeof observePortfolioEarnings>["current"];
  holdingsRevision?: number;
  now: Date | null;
  storageError: boolean;
  storageWarning?: string;
  capacityWarning?: string;
};

// The workspace owns recording so opening or closing the calendar never changes
// which observations are persisted.
export function usePortfolioEarningsRecorder(
  holdings: StockHoldings,
  quotes: Record<string, EarningsQuote>,
  hydrated: boolean,
  closed?: readonly ClosedPosition[],
): EarningsRecorderState {
  const [history, setHistory] = useState<EarningsHistory>({ version: 1, days: [] });
  const loadedRaw = useRef<string | null>(null);
  const [ready, setReady] = useState(false);
  const [storageWarning, setStorageWarning] = useState<string>();
  const [refreshWarning, setRefreshWarning] = useState<string>();
  const [capacityWarning, setCapacityWarning] = useState<string>();
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    let stored: EarningsHistory = { version: 1, days: [] };
    let warning: string | undefined;
    let raw: string | null = null;
    try {
      raw = accountStorage.getItem(earningsStorageKey);
      stored = readEarningsHistory(raw);
    }
    catch (error) { warning = earningsStorageWarning(error); }
    const frame = requestAnimationFrame(() => {
      if (!warning) loadedRaw.current = raw;
      setCapacityWarning(earningsCapacityWarning(raw));
      setHistory(stored); setNow(new Date()); setRefreshWarning(warning); setReady(true);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  // A monitor or another tab can finalize or revoke a close while our quotes
  // are unchanged. These reads never flush edits or bypass the save checks.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    let reading = false;
    const refresh = async () => {
      const { userId } = getAccountStorageStatus();
      const pending = () => isAccountStorageKeyPending(holdingsStorageKey) || isAccountStorageKeyPending(earningsStorageKey);
      if (!hydrated || !userId || reading || pending() || (typeof document !== "undefined" && document.hidden)) return;
      const obsolete = () => cancelled || getAccountStorageStatus().userId !== userId || pending();
      reading = true;
      let received = false;
      try {
        if (!await refreshAccountStorageKey(earningsStorageKey) || obsolete()) return;
        const raw = accountStorage.getItem(earningsStorageKey);
        received = true;
        if (raw !== loadedRaw.current) {
          const latest = readEarningsHistory(raw);
          loadedRaw.current = raw;
          setHistory(latest);
          setCapacityWarning(earningsCapacityWarning(raw));
        }
        setRefreshWarning(undefined);
      } catch (error) {
        if (!obsolete()) setRefreshWarning(received ? earningsStorageWarning(error) : "暂时无法核对账户收益，继续显示上次读取的记录。");
      } finally { reading = false; }
    };
    const timer = window.setInterval(() => { setNow(new Date()); void refresh(); }, 60_000);
    window.addEventListener?.("focus", refresh);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener?.("focus", refresh);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", refresh);
    };
  }, [ready, hydrated]);

  // Never label an optimistic local edit with the previous server revision.
  const holdingsRevision = ready && hydrated && !isAccountStorageKeyPending(holdingsStorageKey)
    ? getConfirmedAccountEntry(holdingsStorageKey)?.revision : undefined;
  // A new receipt can arrive between minute ticks. Use the actual observation
  // time for both the preview and its evidence checks.
  const { history: observed, current, asOf } = useMemo(() => {
    if (!ready || !hydrated || !now) return { history, current: {}, asOf: now };
    const asOf = new Date();
    return { ...observePortfolioEarnings(history, holdings, quotes, asOf, holdingsRevision, closed), asOf };
  }, [closed, history, holdings, holdingsRevision, hydrated, now, quotes, ready]);

  useEffect(() => {
    if (!ready || !hydrated || !now || (observed === history && !isAccountStorageKeyPending(earningsStorageKey))) return;
    const { userId } = getAccountStorageStatus();
    if (!userId) return;
    let cancelled = false;
    const obsolete = () => cancelled || getAccountStorageStatus().userId !== userId;
    const save = async () => {
      if (obsolete()) return;
      const initialHoldings = accountStorage.getItem(holdingsStorageKey);
      // Never replace a pending edit, including an unresolved server conflict.
      if (isAccountStorageKeyPending(holdingsStorageKey)) await flushAccountStorageKey(holdingsStorageKey);
      // Resolve a lost response with its original mutationId before refreshing.
      if (!obsolete() && isAccountStorageKeyPending(earningsStorageKey)) await flushAccountStorageKey(earningsStorageKey);
      // Bound races with another device to two fresh reads/recomputations.
      // Never retry a stale encoded snapshot against a newer revision.
      for (let attempt = 0; attempt <= 2 && !obsolete(); attempt++) {
        const [positionsReady, historyReady] = await Promise.all([
          refreshAccountStorageKey(holdingsStorageKey), refreshAccountStorageKey(earningsStorageKey),
        ]);
        if (obsolete()) return;
        if (!positionsReady || !historyReady || isAccountStorageKeyPending(holdingsStorageKey)
          || isAccountStorageKeyPending(earningsStorageKey)) {
          setStorageWarning("持仓或收益版本尚未确认，本轮暂未保存。请查看账户同步状态。");
          return;
        }
        // useHoldingsSync will provide the newer positions on the next render.
        if (accountStorage.getItem(holdingsStorageKey) !== initialHoldings) return;
        let value = accountStorage.getItem(earningsStorageKey);
        const latest = readEarningsHistory(value);
        const observedAt = new Date();
        const updated = recordPortfolioEarnings(latest, holdings, quotes, observedAt, getConfirmedAccountEntry(holdingsStorageKey)?.revision, closed);
        if (updated !== latest) {
          value = serializeEarningsHistory(updated);
          accountStorage.setItem(earningsStorageKey, value, (server) => {
            readEarningsHistory(server);
            return server;
          });
          await flushAccountStorageKey(earningsStorageKey);
          if (obsolete()) return;
          if (accountStorage.getItem(earningsStorageKey) !== value) continue;
        }
        loadedRaw.current = value;
        setHistory(updated);
        setNow(observedAt);
        setCapacityWarning(earningsCapacityWarning(value));
        setStorageWarning(undefined);
        setRefreshWarning(undefined);
        return;
      }
      if (!obsolete()) setStorageWarning("其他窗口持续更新收益，已保留服务器记录，本轮暂未保存。稍后自动重试。");
    };
    // Serialize the complete read/recompute/write sequence. Without Web Locks
    // the server revision check still protects simultaneous or cross-device writes.
    const operation = navigator.locks ? navigator.locks.request(`${earningsStorageKey}:${userId}`, save) : save();
    void operation.catch((error) => { if (!obsolete()) setStorageWarning(earningsStorageWarning(error)); });
    return () => { cancelled = true; };
  }, [closed, history, holdings, hydrated, now, observed, quotes, ready]);

  const warning = storageWarning ?? refreshWarning;
  return { history: observed, current, holdingsRevision, now: asOf, storageError: !!warning, storageWarning: warning, capacityWarning };
}
