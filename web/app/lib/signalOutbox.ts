import type { SignalObservation } from "./holdingSignalTimeline.ts";
import { validReceipt } from "./signalReceipt.ts";

type StoredBatch = { id: string; account: string; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer; seq: number; attempted?: boolean };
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

// Only ciphertext survives the page. Decryption requires a fresh session for
// this account. The account database remains the sole readable record.
export function createSignalOutbox(account: string, post: Post, signal: AbortSignal) {
  const encoder = new TextEncoder();
  let secret: Promise<CryptoKey> | undefined;
  function key() {
    return secret ??= post({ transportKey: true }).then(value => {
      const row = value as { userId: string; secret: string };
      if (row?.userId !== account) throw new Error("账户已变化");
      return crypto.subtle.importKey("raw", Uint8Array.from(atob(row.secret), c => c.charCodeAt(0)),
        "AES-GCM", false, ["encrypt", "decrypt"]);
    }).catch(error => { secret = undefined; throw error; });
  }
  const params = (id: string, iv: Uint8Array<ArrayBuffer>) =>
    ({ name: "AES-GCM", iv, additionalData: encoder.encode(JSON.stringify([account, id])) });
  const waiting: { id: string; observations: SignalObservation[] }[] = [];
  let writes: Promise<void> = Promise.resolve();
  function persist() {
    writes = writes.catch(() => {}).then(async () => {
      while (waiting.length) {
        const { id, observations } = waiting[0];
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = await crypto.subtle.encrypt(params(id, iv), await key(), encoder.encode(JSON.stringify(observations)));
        try {
          await transact(store => store.add({ account, id, iv, data }));
        } catch {
          // A full or disabled IndexedDB should not stop an online account
          // write. Keep the same id in memory until a matching receipt exists.
          signal.throwIfAborted();
          try {
            const receipt = await post({ observations, deliveryId: id });
            if (!validReceipt(receipt, account, id)) throw new Error("持仓信号回执不匹配");
          } catch (error) {
            for (const entry of observations) entry.retried = true;
            throw error;
          }
        }
        waiting.shift();
      }
    });
    return writes;
  }
  return {
    enqueue(entries: SignalObservation[]) {
      for (let offset = 0; offset < entries.length;) {
        const observations: SignalObservation[] = [];
        let size = 0;
        while (offset < entries.length && observations.length < 12) {
          size += encoder.encode(JSON.stringify(entries[offset])).byteLength;
          if (observations.length && size > 400 * 1024) break;
          observations.push(entries[offset++]);
        }
        waiting.push({ id: crypto.randomUUID(), observations });
      }
      return persist();
    },
    async drain() {
      // Prime the key before the first market update, including on a clean boot.
      await key();
      await persist();
      while (!signal.aborted) {
        const row: StoredBatch | undefined = await transact(store => store.index("account").get(account));
        if (!row) break;
        const plain = await crypto.subtle.decrypt(params(row.id, row.iv), await key(), row.data);
        const observations: SignalObservation[] = JSON.parse(new TextDecoder().decode(plain));
        if (row.attempted) for (const entry of observations) entry.retried = true;
        else await transact(store => store.put({ ...row, attempted: true }));
        signal.throwIfAborted();
        const receipt = await post({ observations, deliveryId: row.id });
        if (!validReceipt(receipt, account, row.id)) throw new Error("持仓信号回执不匹配");
        await transact(store => store.delete(row.seq));
      }
    },
  };
}
