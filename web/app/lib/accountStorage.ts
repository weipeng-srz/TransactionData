import { accountDataMaxBytes, isAccountDataKey, type AccountDataEntry, type AccountDataWrite } from "./accountData.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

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
type AccountResponse = {
  response: Response;
  body: { userId?: string; entries?: AccountDataEntry[]; entry?: AccountDataEntry; error?: string; code?: string } | null;
};

function validAccountEntry(entry: AccountDataEntry | undefined): entry is AccountDataEntry {
  return !!entry && isAccountDataKey(entry.key) && (entry.value === null || typeof entry.value === "string")
    && Number.isSafeInteger(entry.revision) && entry.revision > 0
    && typeof entry.mutationId === "string" && !!entry.mutationId.trim()
    && (entry.updatedAt === undefined || (typeof entry.updatedAt === "string" && Number.isFinite(Date.parse(entry.updatedAt))));
}

/** Explicit in-memory facade. Never reads or writes shared browser storage. */
export function createAccountStorageClient(fetcher: Fetcher = (input, init) => fetch(input, init)) {
  let status: AccountStorageStatus = { userId: null, phase: "idle", pending: 0, error: null };
  let generation = 0;
  let hydrated = false;
  // The SSR Worker imports this singleton before a request context exists.
  let reads: AbortController | undefined;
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
    hydrated = false;
    reads?.abort();
    reads = undefined;
    entries = new Map(); pending = new Map(); active = null; scheduled = false;
    unresolved.clear(); keyErrors.clear(); conflicts.clear();
    status = { userId: null, phase: "idle", pending: 0, error: null };
    for (const listener of listeners) listener();
  }
  // Bound both the transport and body. A late response may not commit a value
  // or expire a session after this request has timed out.
  async function request(path: string, init: RequestInit, timeoutMs = 20_000): Promise<AccountResponse> {
    // Reads from a previous session can stop immediately. A dispatched PUT
    // may already have committed and still follows the receipt protocol.
    const readSignal = init.method === "PUT" ? undefined : (reads ??= new AbortController()).signal;
    const deadline = createRequestDeadline(readSignal, timeoutMs);
    try {
      const transport = fetcher(path, { ...init, credentials: "same-origin", cache: "no-store", signal: deadline.signal });
      return await deadline.run(async () => {
        const response = await transport;
        deadline.signal.throwIfAborted();
        const body = await response.json().catch(() => null);
        return { response, body };
      });
    } finally { deadline.dispose(); }
  }
  function responseBody({ response, body }: AccountResponse, epoch: number) {
    if (!response.ok) {
      if (epoch === generation && response.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("account-session-expired"));
      throw new Error(body?.error || "账户数据请求失败，请重试");
    }
    if (!body || typeof body !== "object") throw new Error("账户数据响应无效，请重试");
    return body;
  }
  async function hydrate(userId: string) {
    clear();
    const epoch = generation;
    status = { ...status, userId };
    publish("loading");
    try {
      const body = responseBody(await request(`/api/account-data?userId=${encodeURIComponent(userId)}`, {}), epoch);
      if (epoch !== generation) return;
      if (body.userId !== userId || !Array.isArray(body.entries)) throw new Error("账户数据身份不匹配，请重新登录");
      for (const entry of body.entries) {
        if (!validAccountEntry(entry) || entries.has(entry.key)) throw new Error("账户数据格式异常，请重试");
        entries.set(entry.key, entry);
      }
      hydrated = true;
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
    const body = responseBody(await request(`/api/account-data?${params}`, {}, 10_000), epoch);
    if (epoch !== generation) return;
    if (body.userId !== userId || !Array.isArray(body.entries) || body.entries.length > 1) throw new Error("无法核验账户数据");
    const entry = body.entries[0];
    const previous = entries.get(key);
    // Deletions are versioned tombstones. An absent or older row cannot verify
    // a previously observed revision, nor can a changed value at the same revision.
    if (previous && (!entry || entry.revision < previous.revision || (entry.revision === previous.revision
      && (entry.value !== previous.value || entry.mutationId !== previous.mutationId)))) {
      throw new Error("无法核验账户数据版本，已保留上次记录，请重试");
    }
    if (!body.entries.length) return null;
    if (!validAccountEntry(entry) || entry.key !== key) throw new Error("账户数据格式异常，请重试");
    return entry;
  }
  async function compareKey(key: string): Promise<AccountComparison> {
    const { userId } = status;
    const local = pending.get(key);
    if (!userId || !local) throw new Error("此项已无待保存的更改");
    const epoch = generation;
    const server = await readKey(key, userId, epoch);
    if (epoch !== generation || server === undefined || pending.get(key) !== local) throw new Error("本机编辑已变化，请重新对照");
    return { userId, key, local, base: entries.get(key) ?? null, server };
  }
  async function refreshKey(key: string) {
    const { userId, phase } = status;
    if (!userId || !hydrated || phase === "loading" || pending.has(key)) return;
    const epoch = generation;
    const entry = await readKey(key, userId, epoch).catch(reason => {
      if (epoch === generation) throw reason;
    });
    // Account changes can run between readKey resolving and this continuation.
    if (epoch !== generation || status.userId !== userId || entry === undefined || pending.has(key)) return;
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
    if (!hydrated) throw new Error("账户数据尚未加载成功，请重试同步");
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
      const failed = new Map<string, { error: Error; rejected?: QueuedChange }>();
      const rechecks = new Map<string, number>();
      while (pending.size && epoch === generation) {
        const key = [...pending.keys()].find((candidate) => {
          const failure = failed.get(candidate);
          return !failure || (failure.rejected && failure.rejected !== pending.get(candidate));
        });
        if (!key) break;
        failed.delete(key);
        // A confirmed conflict cannot be retried blindly. Other keys stay independent.
        if (conflicts.has(key)) {
          failed.set(key, { error: new Error(keyErrors.get(key)) });
          continue;
        }
        let write = unresolved.get(key);
        if (!write) {
          const change = pending.get(key)!;
          write = { change, input: { userId, key, value: change.value, mutationId: change.mutationId, revision: entries.get(key)?.revision ?? 0 } };
          unresolved.set(key, write);
        }
        const { change, input } = write;
        let rejected: QueuedChange | undefined;
        try {
          const result = await request("/api/account-data", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
          if (epoch !== generation) return;
          const { response } = result;
          // The API rejects these payloads before writing. A correction may
          // proceed at the original revision. Ambiguous failures must still
          // retry the exact mutation before any newer edit can be sent.
          if ((response.status === 413 && result.body?.code === "PAYLOAD_TOO_LARGE") ||
            (response.status === 400 && (result.body?.code === "INVALID_ACCOUNT_DATA" || result.body?.code === "INVALID_JOURNAL_DATA"))) {
            unresolved.delete(key);
            rejected = change;
            if (pending.get(key) !== change) continue;
          }
          const conflict = response.status === 409 && (result.body?.code === "ACCOUNT_DATA_CONFLICT" ||
            (result.body?.code == null && typeof result.body?.error === "string" && !!result.body.error.trim()));
          // Two tabs may have chosen the same view. Only an authoritative
          // reread of this exact scalar can satisfy that intent without a PUT.
          if (conflict && result.body?.code === "ACCOUNT_DATA_CONFLICT" && key === "ticklens.view-mode.v1"
            && (change.value === "basic" || change.value === "pro") && pending.get(key) === change) {
            const server = await readKey(key, userId, epoch);
            if (epoch !== generation) return;
            if (pending.get(key) === change && server && server.revision > input.revision && server.value === change.value) {
              entries.set(key, server);
              unresolved.delete(key);
              keyErrors.delete(key);
              pending.delete(key);
              publish(pending.size ? "saving" : "ready");
              for (const listener of changeListeners) listener(key);
              continue;
            }
          }
          // Only automatic observations opt in. A definitive 409 allows a fresh CAS
          // after reading the winning revision. Transport failures retain the old mutation.
          if (conflict && change.recompute) {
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
          if (conflict) conflicts.add(key);
          const body = responseBody(result, epoch);
          if (epoch !== generation) return;
          if (body.userId !== userId || !validAccountEntry(body.entry) || body.entry.key !== key || body.entry.mutationId !== change.mutationId || body.entry.value !== change.value || body.entry.revision !== input.revision + 1) throw new Error("账户保存结果无效，请重试");
          unresolved.delete(key);
          entries.set(key, body.entry);
          const confirmed = pending.get(key) === change;
          if (confirmed) pending.delete(key);
          const recovered = confirmed && keyErrors.delete(key);
          publish(pending.size ? "saving" : "ready");
          // A background retry can finish after the editor has surfaced an
          // error and stopped waiting. Refresh its copy on the final receipt.
          if (recovered && epoch === generation) for (const listener of changeListeners) listener(key);
        } catch (reason) {
          if (epoch !== generation) return;
          const failure = reason instanceof Error ? reason : new Error("账户数据保存失败，请重试");
          failed.set(key, { error: failure, rejected });
          keyErrors.set(key, failure.message);
        }
      }
      if (epoch !== generation) return;
      const firstError = failed.values().next().value?.error;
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
      if (epoch !== generation) throw new Error("登录账户已变化，请重新打开");
      if (pending.has(key)) throw new Error(keyErrors.get(key) ?? (error instanceof Error ? error.message : "保存失败"));
    }
    if (epoch !== generation) throw new Error("登录账户已变化，请重新打开");
    if (pending.has(key)) throw new Error(keyErrors.get(key) ?? "此项仍在等待保存");
  }
  async function combineJournal(comparison: AccountComparison) {
    const epoch = generation;
    const { compareJournal } = await import("./accountComparison.ts");
    if (epoch !== generation) throw new Error("登录账户已变化，请重新打开");
    if (active) await active.catch(() => {});
    const { key, local, server, userId } = comparison;
    if (epoch !== generation || !server || userId !== status.userId || pending.get(key) !== local || !conflicts.has(key)) {
      throw new Error("无法安全合并，请重新核对差异");
    }
    const { combined } = compareJournal(comparison);
    if (!combined) throw new Error("无法安全合并，请重新核对差异");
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
    if (epoch !== generation || status.userId !== userId) throw new Error("登录账户已变化，请重新打开");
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
