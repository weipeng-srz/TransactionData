import type { SignalObservation } from "./holdingSignalTimeline.ts";
import { validReceipt } from "./signalReceipt.ts";

type StoredBatch = { id: string; account: string; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer; seq: number; attempted?: boolean; rejected?: boolean };
type Post = (payload: object) => Promise<unknown>;

function openQueue() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("trendsight.signal-outbox.v1", 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("pending", { keyPath: "seq", autoIncrement: true });
      store.createIndex("account", "account");
    };
    request.onblocked = request.onerror = () => reject(new Error("信号待投递存储不可用"));
    request.onsuccess = () => resolve(request.result);
  });
}

async function transact<T>(operation: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openQueue();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("pending", "readwrite");
      const request = operation(tx.objectStore("pending"));
      tx.onabort = () => reject(tx.error ?? new Error("信号待投递存储失败"));
      tx.oncomplete = () => resolve(request.result);
    });
  } finally { db.close(); }
}

type Batch = { id: string; observations: SignalObservation[]; rejected?: boolean };
export type SignalDeliveryStatus = {
  pending: number; rejected: number; unconfirmed: number; unreadable: number;
  temporary: boolean; storageUnavailable: boolean; sessionChanged: boolean;
  oldest: string | null; stocks: string[];
};

const series = (entry: SignalObservation) => entry.stockKey + ":" + entry.period;

// Only ciphertext survives the page. Decryption requires a fresh session for
// this account. The account database remains the sole readable record.
export function createSignalOutbox(account: string, post: Post, signal: AbortSignal) {
  const encoder = new TextEncoder();
  let secret: Promise<CryptoKey> | undefined;
  function key() {
    return secret ??= post({ transportKey: true }).then(value => {
      const row = value as { userId: string; secret: string };
      if (row?.userId !== account) throw Object.assign(new Error("账户已变化"), { status: 401 });
      return crypto.subtle.importKey("raw", Uint8Array.from(atob(row.secret), c => c.charCodeAt(0)),
        "AES-GCM", false, ["encrypt", "decrypt"]);
    }).catch(error => { secret = undefined; throw error; });
  }
  const params = (id: string, iv: Uint8Array<ArrayBuffer>) =>
    ({ name: "AES-GCM", iv, additionalData: encoder.encode(JSON.stringify([account, id])) });
  const waiting: Batch[] = [];
  let writes: Promise<void> = Promise.resolve();
  let durable = typeof indexedDB !== "undefined" && !!globalThis.crypto?.subtle;
  let stored = false;
  const queued = new Set<string>();
  let blocked = new Set<string>();
  function persist() {
    writes = writes.catch(() => {}).then(async () => {
      while (durable && waiting.length) {
        const { id, observations } = waiting[0];
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = await crypto.subtle.encrypt(params(id, iv), await key(), encoder.encode(JSON.stringify(observations)));
        try {
          await transact(store => store.add({ account, id, iv, data }));
          stored = true;
        } catch {
          // Keep this and subsequent packets together in memory, behind any
          // previously stored packets. The same drain verifies both paths.
          durable = false;
          break;
        }
        waiting.shift();
      }
    });
    return writes;
  }

  async function drain(retryRejected = false) {
    const memory = durable ? undefined : [...waiting];
    const status: SignalDeliveryStatus = { pending: 0, rejected: 0, unconfirmed: 0, unreadable: 0,
      temporary: false, sessionChanged: false, storageUnavailable: !durable, oldest: null, stocks: [] };
    const stocks = new Set<string>();
    const held = new Set<string>();
    let paused = false;
    function retain(batch: Batch) {
      status.pending++;
      if (batch.rejected) status.rejected++;
      for (const entry of batch.observations) {
        held.add(series(entry));
        stocks.add(entry.stockKey);
        const at = entry.availableAt;
        if (at && Number.isFinite(Date.parse(at)) && (!status.oldest || at < status.oldest)) status.oldest = at;
      }
    }

    async function send(batch: Batch, row?: StoredBatch) {
      signal.throwIfAborted();
      const { observations, id } = batch;
      if (paused || (batch.rejected && !retryRejected) || observations.some(entry => held.has(series(entry)))) {
        retain(batch);
        return;
      }
      if (row?.attempted) for (const entry of observations) entry.retried = true;
      if (row && !row.attempted) await transact(store => store.put({ ...row, attempted: true }));
      signal.throwIfAborted();
      try {
        const receipt = await post({ observations, ...(id && { deliveryId: id }) });
        signal.throwIfAborted();
        // The legacy no-Web-Crypto path has no delivery ID and expects { ok: true }.
        if (id ? !validReceipt(receipt, account, id) : (receipt as { ok?: boolean })?.ok !== true) {
          status.unconfirmed++;
          const receivedUser = (receipt as { userId?: string })?.userId;
          throw Object.assign(new Error("持仓信号回执不匹配"), { status: receivedUser && receivedUser !== account ? 401 : 0 });
        }
      } catch (error) {
        signal.throwIfAborted();
        const code = (error as { status?: number })?.status;
        for (const entry of observations) entry.retried = true;
        if (code === 400 || code === 413) {
          batch.rejected = true;
          if (row && !row.rejected) await transact(store => store.put({ ...row, attempted: true, rejected: true }));
        } else {
          status.sessionChanged = code === 401 || code === 403;
          status.temporary = !status.sessionChanged;
          // Account-wide and offline failures should not fan out into one
          // timeout per stored packet. A bad receipt affects its own series.
          paused = status.sessionChanged || code === 429
            || error instanceof TypeError || (error as Error)?.name === "TimeoutError";
        }
        retain(batch);
        return;
      }
      if (row) await transact(store => store.delete(row.seq));
      else waiting.splice(waiting.indexOf(batch), 1);
      for (const entry of observations) queued.delete(series(entry));
    }

    try {
      if (durable) await key();
      await persist();
      status.storageUnavailable = !durable;
      if (typeof indexedDB !== "undefined" && globalThis.crypto?.subtle) {
        // Snapshot keys, not potentially hundreds of large encrypted bodies.
        // Equal account keys are returned in auto-increment sequence order.
        let keys: IDBValidKey[] = [];
        try {
          keys = await transact(store => store.index("account").getAllKeys(account));
          stored = keys.length > 0;
        } catch {
          status.storageUnavailable = true;
          if (stored) {
            paused = true;
            status.temporary = true;
          }
        }
        for (const seq of keys) {
          signal.throwIfAborted();
          const row: StoredBatch | undefined = await transact(store => store.get(seq));
          if (!row || row.account !== account) continue;
          const accountKey = await key();
          let observations: SignalObservation[];
          try {
            const plain = await crypto.subtle.decrypt(params(row.id, row.iv), accountKey, row.data);
            observations = JSON.parse(new TextDecoder().decode(plain));
          } catch {
            status.unreadable++;
            continue;
          }
          await send({ id: row.id, observations, rejected: row.rejected }, row);
        }
        if (!status.storageUnavailable || keys.length) stored = status.pending + status.unreadable > 0;
      }
      if (!durable) for (const batch of memory ?? [...waiting]) await send(batch);
    } catch (error) {
      signal.throwIfAborted();
      const code = (error as { status?: number })?.status;
      status.sessionChanged = code === 401 || code === 403;
      status.temporary = !status.sessionChanged;
      if (waiting.length) status.storageUnavailable = true;
      for (const batch of waiting) retain(batch);
    }
    blocked = held;
    status.stocks = [...stocks];
    return status;
  }

  return {
    enqueue(entries: SignalObservation[]) {
      for (let offset = 0; offset < entries.length;) {
        const observations: SignalObservation[] = [];
        let size = 0;
        while (offset < entries.length && observations.length < 12) {
          const name = series(entries[offset]);
          // Do not tie a new symbol to an older, still unresolved series.
          const isolate = queued.has(name) || blocked.has(name);
          size += encoder.encode(JSON.stringify(entries[offset])).byteLength;
          if (observations.length && (size > 400 * 1024 || isolate)) break;
          queued.add(name);
          observations.push(entries[offset++]);
          if (isolate) break;
        }
        waiting.push({ id: globalThis.crypto?.randomUUID?.() ?? "", observations });
      }
      return persist();
    },
    drain,
  };
}
