"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import {
  getAccountStorageKeyError, getAccountStorageStatus, getConfirmedAccountEntry, isAccountStorageKeyPending,
  refreshAccountStorageKey, subscribeAccountStorage,
} from "../../lib/accountStorage";
import { JOURNAL_STORAGE_KEY } from "../../lib/tradingJournal";

const time = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });

export function useJournalCheck(active: boolean, stock?: string) {
  useSyncExternalStore(subscribeAccountStorage, getAccountStorageStatus, getAccountStorageStatus);
  const pending = isAccountStorageKeyPending(JOURNAL_STORAGE_KEY);
  const [checked, setChecked] = useState("");
  const [failure, setFailure] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let running = false;
    async function check() {
      if (running || document.visibilityState === "hidden") return;
      running = true;
      try {
        const confirmed = await refreshAccountStorageKey(JOURNAL_STORAGE_KEY);
        if (disposed) return;
        if (confirmed) setChecked(time(new Date().toISOString()));
        setFailure(confirmed ? "" : "本机更改保留中，尚未核对");
      } catch {
        if (!disposed) setFailure("核对失败，仍显示上次记录");
      } finally { running = false; }
    }
    void check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      disposed = true;
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [active, stock, attempt, pending]);

  const saved = getConfirmedAccountEntry(JOURNAL_STORAGE_KEY)?.updatedAt;
  const saveStatus = pending ? (getAccountStorageKeyError(JOURNAL_STORAGE_KEY) ? "有未保存更改，请对照版本" : "正在保存")
    : saved ? `已保存 ${time(saved)}` : "本机无待保存更改";
  const checkStatus = [checked ? `最后核对 ${checked} 北京时间` : "", failure].filter(Boolean).join(" · ") || "正在核对版本…";
  return { saveStatus, checkStatus, retryCheck: () => setAttempt((n) => n + 1) };
}
