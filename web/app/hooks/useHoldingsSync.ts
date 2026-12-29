"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  accountStorage, getAccountStorageStatus, getAccountStorageKeyError, getConfirmedAccountEntry, isAccountStorageKeyPending,
  refreshAccountStorageKey, retryAccountStorage, subscribeAccountStorage,
} from "../lib/accountStorage";
import { compareHoldingRemoval, holdingsStorageKey, maxHoldings, normalizeHolding, readPositionBook, parseHoldings, type StockHolding, type StockHoldings } from "../lib/holdings";
import { stockStorageKey } from "../lib/security";

type Edit = { key: string; name: string; action: "新增" | "更新" | "删除"; acknowledged?: boolean; value: StockHolding | null };
type Operation = { edits: Edit[]; rejected: string[] };

function readHoldings(value: string | null): StockHoldings {
  try { return parseHoldings(JSON.parse(value ?? "[]")); } catch { return {}; }
}

function editMatchesServer({ key, value }: Edit, confirmed: StockHoldings) {
  const current = Object.hasOwn(confirmed, key) ? confirmed[key] : undefined;
  return value === null ? current == null
    : current?.updatedAt === value.updatedAt && current.recordRevision === value.recordRevision && current.shares === value.shares
      && current.cost === value.cost && current.name === value.name && JSON.stringify(current.trades) === JSON.stringify(value.trades)
      && JSON.stringify(current.balanceChanges) === JSON.stringify(value.balanceChanges);
}

const serverSnapshot = () => null;
const getStoredValue = () => accountStorage.getItem(holdingsStorageKey);
const getConfirmed = () => getConfirmedAccountEntry(holdingsStorageKey);
const isPending = () => isAccountStorageKeyPending(holdingsStorageKey);
const getError = () => getAccountStorageKeyError(holdingsStorageKey);
const serverPending = () => false;

export function useHoldingsSync(active: boolean) {
  const stored = useSyncExternalStore(subscribeAccountStorage, getStoredValue, serverSnapshot);
  const entry = useSyncExternalStore(subscribeAccountStorage, getConfirmed, serverSnapshot);
  const error = useSyncExternalStore(subscribeAccountStorage, getError, serverSnapshot);
  const pending = useSyncExternalStore(subscribeAccountStorage, isPending, serverPending);
  const holdings = useMemo(() => readHoldings(stored), [stored]);
  const book = useMemo(() => {
    try { return readPositionBook(stored); } catch { return null; }
  }, [stored]);
  const closedPositions = useMemo(() => [...(book?.closed.values() ?? [])], [book]);
  const confirmed = useMemo(() => readHoldings(entry?.value ?? null), [entry]);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [verifyMessage, setVerifyMessage] = useState("");
  const checking = useRef(false);
  const [removal, setRemoval] = useState<{
    stock: StockHolding; closedAt: string; after: StockHoldings; revision: number; reviewed?: number; userId: string;
  } | null>(null);
  const [undoMessage, setUndoMessage] = useState("");
  const [undoPending, setUndoPending] = useState(false);
  const undoing = useRef(false);

  const verify = useCallback(async (manual = false) => {
    if (checking.current) return;
    checking.current = true;
    try {
      const checked = await refreshAccountStorageKey(holdingsStorageKey);
      if (manual && checked) setVerifyMessage(`已核对服务器 · ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`);
      else if (manual) setVerifyMessage("有待保存编辑，请先完成保存。");
      else if (checked) setVerifyMessage((message) => message.startsWith("已核对服务器") ? message : "");
    } catch (reason) {
      setVerifyMessage(reason instanceof Error ? reason.message : "暂时无法核对服务器");
    } finally {
      checking.current = false;
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    const onVisible = () => { if (!document.hidden) void verify(); };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    const interval = window.setInterval(onVisible, 30_000);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [active, verify]);

  useEffect(() => {
    let lastEntry = getConfirmed();
    return subscribeAccountStorage(() => {
      const nextEntry = getConfirmed();
      if (lastEntry === nextEntry) return;
      lastEntry = nextEntry;
      const confirmedHoldings = readHoldings(nextEntry?.value ?? null);
      setOperation((current) => current && {
        ...current,
        edits: current.edits.map((edit) => edit.acknowledged || !editMatchesServer(edit, confirmedHoldings)
          ? edit : { ...edit, acknowledged: true }),
      });
    });
  }, []);

  const commit = useCallback((updates: Record<string, StockHolding | null>, invalidRows: string[] = [], restoring?: string) => {
    const { userId } = getAccountStorageStatus();
    if (!userId) throw new Error("请先登录账户");
    let removed: StockHolding | null = null;
    let current;
    try { current = readPositionBook(getStoredValue()); }
    catch {
      setOperation({ edits: [], rejected: ["持仓有无效或重复记录，已阻止覆盖。请核对服务器数据。"] });
      return [];
    }
    const { closed } = current;
    const next = parseHoldings(current.active);
    const edits: Edit[] = [];
    const rejected = [...invalidRows];
    let count = Object.keys(next).length;
    // Numeric CN keys enumerate before US keys, regardless of insertion order.
    // Release selected positions before checking capacity for additions.
    const ordered = Object.entries(updates).sort(([, a], [, b]) => Number(a !== null) - Number(b !== null));
    for (const [key, value] of ordered) {
      const existing = Object.hasOwn(next, key) ? next[key] : undefined;
      if (value === null) {
        if (existing) {
          edits.push({ key, name: existing.name || existing.code, action: "删除", value });
          closed.set(key, { position: existing, closedAt: new Date().toISOString() });
          removed = existing;
          delete next[key];
          count--;
        }
        continue;
      }
      const normalized = normalizeHolding(value);
      if (!normalized || stockStorageKey(normalized) !== key) {
        rejected.push(`${key}：股票或股数、成本格式无效`);
        continue;
      }
      if (!existing && count >= maxHoldings) {
        rejected.push(`${key}：已达到 ${maxHoldings} 只持仓上限`);
        continue;
      }
      if (!existing) count++;
      // A name change or a confirmation of the same balance does not establish
      // a new inventory basis after a split or a missing transaction.
      if (existing && normalized.shares === existing.shares && normalized.cost === existing.cost
          && JSON.stringify(normalized.trades) === JSON.stringify(existing.trades)
          && JSON.stringify(normalized.balanceChanges) === JSON.stringify(existing.balanceChanges)) {
        normalized.updatedAt = existing.updatedAt;
        normalized.origin ??= existing.origin;
      }
      const archived = closed.get(key);
      if (archived && restoring !== key) {
        normalized.priorClosedAt = archived.closedAt;
        if (Date.parse(normalized.updatedAt) < Date.parse(archived.closedAt)) normalized.updatedAt = new Date().toISOString();
      } else if (existing?.priorClosedAt) normalized.priorClosedAt = existing.priorClosedAt;
      closed.delete(key);
      normalized.origin ??= normalized.trades?.length ? "trade" : "manual";
      normalized.recordRevision = (getConfirmed()?.revision ?? 0) + 1;
      next[key] = normalized;
      edits.push({ key, name: normalized.name || normalized.code, action: existing ? "更新" : "新增", value: normalized });
    }
    setVerifyMessage("");
    try {
      if (edits.length) {
        const encoded = JSON.stringify([...Object.values(next), ...closed.values()]);
        readPositionBook(encoded);
        accountStorage.setItem(holdingsStorageKey, encoded);
      }
      if (removed) {
        const closedAt = closed.get(stockStorageKey(removed))!.closedAt;
        setRemoval({ stock: removed, closedAt, after: next, revision: (getConfirmed()?.revision ?? 0) + 1, userId });
        setUndoMessage("");
      }
      setOperation({ edits, rejected });
    } catch (reason) {
      setOperation({ edits: [], rejected: [...rejected, ...edits.map(({ name, key }) => `${name} ${key}：${reason instanceof Error ? reason.message : "无法提交"}`)] });
      return [];
    }
    return edits;
  }, []);

  async function undoRemoval() {
    if (!removal || undoing.current || getAccountStorageStatus().userId !== removal.userId) return;
    undoing.current = true;
    setUndoPending(true);
    try {
      const checked = await refreshAccountStorageKey(holdingsStorageKey);
      if (!checked || isPending() || getAccountStorageStatus().userId !== removal.userId) {
        setUndoMessage("请等待持仓同步完成后再撤销。");
        return;
      }
      const latest = getConfirmed();
      const revision = latest?.revision ?? 0;
      const current = readHoldings(latest?.value ?? null);
      const { blocked, message } = compareHoldingRemoval(removal.stock, removal.after, current);
      if (blocked) {
        setUndoMessage(message);
        return;
      }
      const key = stockStorageKey(removal.stock);
      const archived = readPositionBook(latest?.value ?? null).closed.get(key);
      if (archived?.closedAt !== removal.closedAt || JSON.stringify(archived.position) !== JSON.stringify(removal.stock)) {
        setUndoMessage("清仓归档已变化或不存在，未恢复旧持仓。请核对最新记录。");
        return;
      }
      if ((revision !== removal.revision || message) && removal.reviewed !== revision) {
        setRemoval({ ...removal, reviewed: revision });
        setUndoMessage(`服务器版本 ${removal.revision} → ${revision}。已变更记录 · ${message || "当前股数和成本无变化"}。再次撤销只恢复 ${key}。`);
        return;
      }
      if (commit({ [key]: removal.stock }, [], key).length) {
        setRemoval(null);
        setUndoMessage("");
      }
    } catch (reason) {
      setUndoMessage(reason instanceof Error ? reason.message : "无法核对服务器，请稍后重试。");
    } finally {
      undoing.current = false;
      setUndoPending(false);
    }
  }

  const rows = operation?.edits.map((edit) => {
    const saved = edit.acknowledged || editMatchesServer(edit, confirmed);
    return { key: edit.key, name: edit.name, action: edit.action, status: saved ? "confirmed" : pending && !error ? "saving" : "failed" } as const;
  }) ?? [];
  return {
    holdings, commit, verify, verifyMessage, pending, rows,
    closed: closedPositions, invalidBook: !book,
    removed: removal?.stock ?? null, undoRemoval, undoMessage, undoPending,
    rejected: operation?.rejected ?? [],
    confirmedCount: Object.keys(confirmed).length,
    syncedAt: entry?.updatedAt ?? "",
    revision: entry?.revision ?? 0,
    error: pending ? error : null,
    retry: retryAccountStorage,
  };
}

export type HoldingsSync = ReturnType<typeof useHoldingsSync>;
