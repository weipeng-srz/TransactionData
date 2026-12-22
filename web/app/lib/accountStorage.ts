import { accountDataMaxBytes, isAccountDataKey, type AccountDataEntry, type AccountDataWrite } from "./accountData.ts";

export type AccountStorageStatus = {
  userId: string | null;
  phase: "idle" | "loading" | "ready" | "saving" | "error";
  pending: number;
  error: string | null;
};
type Pending = { value: string | null; mutationId: string; editedAt: string };
type RecomputeObservation = (server: string, local: string) => string;
type QueuedChange = Pending & { recompute?: RecomputeObservation };
export type AccountComparison = {
  userId: string; key: string; local: Pending; base: AccountDataEntry | null; server: AccountDataEntry | null;
};
type ChangeListener = (key: string, reason?: "merged") => void;
type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Explicit in-memory facade. Never reads or writes shared browser storage. */
export function createAccountStorageClient(fetcher: Fetcher = (input, init) => fetch(input, init)) {
  let status: AccountStorageStatus = { userId: null, phase: "idle", pending: 0, error: null };
  let generation = 0;
  let entries = new Map<string, AccountDataEntry>();
  let pending = new Map<string, QueuedChange>();
  let active: Promise<void> | null = null;
  let scheduled = false;
  const unresolved = new Map<string, { change: QueuedChange; input: AccountDataWrite }>();
  const conflicts = new Set<string>();
  const keyErrors = new Map<string, string>();
  const listeners = new Set<() => void>();
  const changeListeners = new Set<ChangeListener>();
  function publish(phase: AccountStorageStatus["phase"], error: string | null = null) {
    status = { ...status, phase, pending: pending.size, error };
    for (const listener of listeners) listener();
  }
  function clear() {
    generation += 1;
    entries = new Map(); pending = new Map(); active = null; scheduled = false;
    unresolved.clear(); keyErrors.clear(); conflicts.clear();
    status = { userId: null, phase: "idle", pending: 0, error: null };
    for (const listener of listeners) listener();
  }
  async function responseBody(response: Response, epoch: number) {
    const body = await response.json() as { userId?: string; entries?: AccountDataEntry[]; entry?: AccountDataEntry; error?: string };
    if (!response.ok) {
      if (epoch === generation && response.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("account-session-expired"));
      throw new Error(body.error || "账户数据保存失败，请重试");
    }
    return body;
  }
  async function hydrate(userId: string) {
    clear();
    const epoch = generation;
    status = { ...status, userId };
    publish("loading");
    try {
      const body = await responseBody(await fetcher(`/api/account-data?userId=${encodeURIComponent(userId)}`, { credentials: "same-origin", cache: "no-store" }), epoch);
      if (epoch !== generation) return;
      if (body.userId !== userId || !Array.isArray(body.entries)) throw new Error("账户数据身份不匹配，请重新登录");
      for (const entry of body.entries) {
        if (!isAccountDataKey(entry.key) || (entry.value !== null && typeof entry.value !== "string") || !Number.isSafeInteger(entry.revision) || entry.revision < 1) throw new Error("账户数据格式异常，请重试");
        entries.set(entry.key, entry);
      }
      publish("ready");
    } catch (reason) {
      if (epoch !== generation) return;
      entries.clear();
      publish("error", reason instanceof Error ? reason.message : "账户数据加载失败，请重试");
      throw reason;
    }
  }
  async function readKey(key: string, userId: string, epoch: number) {
    if (!isAccountDataKey(key)) throw new Error("不支持的账户数据类型");
    const params = new URLSearchParams({ userId, key });
    const body = await responseBody(await fetcher(`/api/account-data?${params}`, {
      credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(10_000),
    }), epoch);
    if (epoch !== generation) return;
    if (body.userId !== userId || !Array.isArray(body.entries) || body.entries.length > 1) throw new Error("无法核验账户数据");
    const entry = body.entries[0];
    if (!entry) return null;
    if (entry.key !== key || (entry.value !== null && typeof entry.value !== "string")
      || !Number.isSafeInteger(entry.revision) || entry.revision < 1) throw new Error("账户数据格式异常，请重试");
    return entry;
  }
  async function compareKey(key: string): Promise<AccountComparison> {
    const { userId } = status;
    const local = pending.get(key);
    if (!userId || !local) throw new Error("此项已无待保存的更改");
    const server = await readKey(key, userId, generation);
    if (server === undefined || pending.get(key) !== local) throw new Error("本机编辑已变化，请重新对照");
    return { userId, key, local, base: entries.get(key) ?? null, server };
  }
  async function refreshKey(key: string) {
    const { userId, phase } = status;
    if (!userId || phase === "loading" || pending.has(key)) return;
    const entry = await readKey(key, userId, generation);
    if (entry === undefined || pending.has(key)) return;
    if (!entry) return true;
    const previous = entries.get(key);
    if (!previous || entry.revision > previous.revision
      || (entry.revision === previous.revision && entry.mutationId === previous.mutationId && !previous.updatedAt && entry.updatedAt)) {
      entries.set(key, entry);
      publish(status.phase, status.error);
      for (const listener of changeListeners) listener(key);
    }
    return true;
  }
  function write(key: string, value: string | null, recompute?: RecomputeObservation) {
    // Guests can query stocks, but never create personal persistent data.
    if (!status.userId) return;
    if (status.phase === "loading") throw new Error("账户数据正在加载");
    if (!isAccountDataKey(key)) throw new Error("不支持的账户数据类型");
    if (recompute && key !== "ticklens.recent-stocks.v1" && key !== "ticklens.portfolio-earnings.v1") {
      throw new Error("手动编辑需要核对版本，不能自动合并");
    }
    if (value !== null && new TextEncoder().encode(value).byteLength > accountDataMaxBytes) throw new Error("账户数据超过保存上限");
    const current = pending.has(key) ? pending.get(key)!.value : entries.get(key)?.value ?? null;
    if (current === value) return;
    pending.set(key, { value, mutationId: crypto.randomUUID(), editedAt: new Date().toISOString(), recompute });
    publish("saving");
    for (const listener of changeListeners) listener(key);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => { scheduled = false; void flush().catch(() => {}); });
    }
  }
  function flush(): Promise<void> {
    if (active) return active;
    if (!status.userId || !pending.size) return Promise.resolve();
    const epoch = generation;
    const userId = status.userId;
    publish("saving");
    const task = (async () => {
      const failed = new Set<string>();
      const rechecks = new Map<string, number>();
      let firstError: Error | null = null;
      while (pending.size && epoch === generation) {
        const key = [...pending.keys()].find((candidate) => !failed.has(candidate));
        if (!key) break;
        // A confirmed conflict cannot be retried blindly. Other keys stay independent.
        if (conflicts.has(key)) {
          failed.add(key);
          firstError ??= new Error(keyErrors.get(key));
          continue;
        }
        let write = unresolved.get(key);
        if (!write) {
          const change = pending.get(key)!;
          write = { change, input: { userId, key, value: change.value, mutationId: change.mutationId, revision: entries.get(key)?.revision ?? 0 } };
          unresolved.set(key, write);
        }
        const { change, input } = write;
        try {
          const response = await fetcher("/api/account-data", { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
          // Only automatic observations opt in. A definitive 409 allows a fresh CAS
          // after reading the winning revision. Transport failures retain the old mutation.
          if (response.status === 409 && epoch === generation && change.recompute) {
            const attempts = rechecks.get(key) ?? 0;
            if (attempts >= 2) throw new Error("自动记录同步繁忙，当前记录已保留，请稍后重试。");
            const server = await readKey(key, userId, epoch);
            if (epoch !== generation) return;
            const current = pending.get(key);
            if (server?.value != null && server.revision > input.revision && current?.recompute && current.value != null) {
              const merged = current.recompute(server.value, current.value);
              if (new TextEncoder().encode(merged).byteLength > accountDataMaxBytes) throw new Error("合并后超过保存上限，请先导出");
              rechecks.set(key, attempts + 1);
              entries.set(key, server);
              unresolved.delete(key);
              keyErrors.delete(key);
              if (merged === server.value) pending.delete(key);
              else pending.set(key, { ...current, value: merged, mutationId: crypto.randomUUID() });
              publish(pending.size ? "saving" : "ready");
              for (const listener of changeListeners) listener(key);
              continue;
            }
          }
          if (response.status === 409 && epoch === generation) conflicts.add(key);
          const body = await responseBody(response, epoch);
          if (epoch !== generation) return;
          if (body.userId !== userId || !body.entry || body.entry.key !== key || body.entry.mutationId !== change.mutationId || body.entry.value !== change.value || !Number.isSafeInteger(body.entry.revision) || body.entry.revision <= input.revision) throw new Error("账户保存结果无效，请重试");
          unresolved.delete(key);
          keyErrors.delete(key);
          entries.set(key, body.entry);
          if (pending.get(key) === change) pending.delete(key);
          publish(pending.size ? "saving" : "ready");
        } catch (reason) {
          if (epoch !== generation) return;
          const failure = reason instanceof Error ? reason : new Error("账户数据保存失败，请重试");
          firstError ??= failure;
          failed.add(key);
          keyErrors.set(key, failure.message);
        }
      }
      if (epoch !== generation) return;
      if (firstError) {
        publish("error", firstError.message);
        throw firstError;
      }
    })();
    active = task;
    const release = () => { if (epoch === generation && active === task) active = null; };
    void task.then(release, release);
    return task;
  }
  async function flushKey(key: string) {
    const epoch = generation;
    try { await flush(); } catch (error) {
      if (pending.has(key)) throw new Error(keyErrors.get(key) ?? (error instanceof Error ? error.message : "保存失败"));
    }
    if (epoch !== generation) throw new Error("登录账户已变化，请重新打开");
    if (pending.has(key)) throw new Error(keyErrors.get(key) ?? "此项仍在等待保存");
  }
  async function combineJournal(comparison: AccountComparison) {
    const { compareJournal } = await import("./accountComparison.ts");
    if (active) await active.catch(() => {});
    const { combined } = compareJournal(comparison);
    const { key, local, server, userId } = comparison;
    if (!combined || !server || userId !== status.userId || pending.get(key) !== local || !conflicts.has(key)) {
      throw new Error("无法安全合并，请重新核对差异");
    }
    if (new TextEncoder().encode(combined).byteLength > accountDataMaxBytes) throw new Error("合并后超过保存上限，请先导出");
    // Use the inspected revision as a CAS precondition. A later edit causes a new 409.
    entries.set(key, server);
    unresolved.delete(key);
    conflicts.delete(key);
    keyErrors.delete(key);
    pending.delete(key);
    write(key, combined);
    if (!pending.has(key)) {
      publish(pending.size ? "saving" : "ready");
      for (const listener of changeListeners) listener(key);
    }
    await flushKey(key);
    for (const listener of changeListeners) listener(key, "merged");
  }
  function listKeys() {
    return [...new Set([...entries.keys(), ...pending.keys()])].map((key) => ({
      key, savedAt: entries.get(key)?.updatedAt, editedAt: pending.get(key)?.editedAt,
      conflict: conflicts.has(key), error: keyErrors.get(key),
    }));
  }
  return {
    storage: {
      getItem(key: string): string | null { return pending.has(key) ? pending.get(key)!.value : entries.get(key)?.value ?? null; },
      setItem(key: string, value: string, recompute?: RecomputeObservation) { write(key, value, recompute); },
      removeItem(key: string) { write(key, null); },
    },
    hydrate, clear, flush, refreshKey, flushKey, compareKey, combineJournal, listKeys,
    getConfirmedEntry: (key: string) => entries.get(key) ?? null,
    isPending: (key: string) => pending.has(key),
    getKeyError: (key: string) => keyErrors.get(key) ?? null,
    getStatus: () => status,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeChanges(listener: ChangeListener) { changeListeners.add(listener); return () => { changeListeners.delete(listener); }; },
    exportPending: () => JSON.stringify({ userId: status.userId, entries: [...pending].map(([key, change]) => ({ key, value: change.value })) }, null, 2),
  };
}

const client = createAccountStorageClient();
export const accountStorage = client.storage;
export const hydrateAccountStorage = client.hydrate;
export const refreshAccountStorageKey = client.refreshKey;
export const getConfirmedAccountEntry = client.getConfirmedEntry;
export const isAccountStorageKeyPending = client.isPending;
export const getAccountStorageKeyError = client.getKeyError;
export const clearAccountStorage = client.clear;
export const flushAccountStorage = client.flush;
export const flushAccountStorageKey = client.flushKey;
export const compareAccountStorageKey = client.compareKey;
export const combineAccountJournal = client.combineJournal;
export const listAccountStorageKeys = client.listKeys;
export const retryAccountStorage = client.flush;
export const subscribeAccountStorage = client.subscribe;
export const subscribeAccountStorageChanges = client.subscribeChanges;
export const getAccountStorageStatus = client.getStatus;
export const exportPendingAccountStorage = client.exportPending;

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    if (!getAccountStorageStatus().pending) return;
    event.preventDefault(); event.returnValue = "";
  });
  window.addEventListener("online", () => { void flushAccountStorage().catch(() => {}); });
}
