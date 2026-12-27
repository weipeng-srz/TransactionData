import { getD1 } from "../../db/index.ts";

// Compress large quote universes before binding a single D1 row. Never store raw cookies.
export async function writeScan(key: string, value: unknown, expires: number, signal: AbortSignal, db?: D1Database) {
  if (signal.aborted || Date.now() >= expires) return false;
  try {
    const store = db ?? await getD1();
    const stream = new Response(JSON.stringify(value)).body!.pipeThrough(new CompressionStream("gzip"));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (bytes.length > 1_400_000) return false;
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    if (signal.aborted || Date.now() >= expires) return false;
    await store.batch([
      store.prepare("DELETE FROM scan_snapshots WHERE key IN (SELECT key FROM scan_snapshots WHERE expires <= ? LIMIT 32)").bind(Date.now()),
      store.prepare("INSERT OR REPLACE INTO scan_snapshots(key,expires,payload) VALUES (?,?,?)").bind(key, expires, btoa(binary)),
    ]);
    return true;
  } catch { return false; }
}

export async function readScan<T>(key: string, db?: D1Database): Promise<T | undefined> {
  try {
    const store = db ?? await getD1();
    const row = await store.prepare("SELECT payload FROM scan_snapshots WHERE key = ? AND expires > ?")
      .bind(key, Date.now()).first<{ payload: string }>();
    if (!row) return;
    const bytes = Uint8Array.from(atob(row.payload), c => c.charCodeAt(0));
    const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).json() as T;
  } catch { return; }
}
