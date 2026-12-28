import { parseSignalObservations, saveSignalObservations, startSignalTimeline } from "./holdingSignalStore.ts";

export async function transportSecret(db: D1Database, user: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const [, result] = await db.batch([
    db.prepare("INSERT OR IGNORE INTO signal_transport_keys(user_key,secret) VALUES (?,?)")
      .bind(user, btoa(String.fromCharCode(...bytes))),
    db.prepare("SELECT secret FROM signal_transport_keys WHERE user_key=?").bind(user),
  ]);
  return (result.results?.[0] as { secret: string }).secret;
}

export async function deliverSignals(db: D1Database, user: string, id: string, input: unknown, now: string, retry = false) {
  if (!/^[a-f0-9-]{36}$/.test(id) || !Array.isArray(input) || !input.length) return null;
  // A transport retry changes only the retry flag and server time. Hash the
  // original body, not a receipt-time-dependent normalization of it.
  const raw = JSON.stringify(input.map(item => ({ ...item, retried: undefined })));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const digest = btoa(String.fromCharCode(...new Uint8Array(hash)));
  async function lookup() {
    const row = await db.prepare("SELECT digest, received_at FROM signal_receipts WHERE user_key=? AND delivery_id=?")
      .bind(user, id).first<{ digest: string; received_at: string }>();
    return !row ? undefined : row.digest !== digest ? null : { ok: true, userId: user, deliveryId: id, receivedAt: row.received_at };
  }
  const prior = await lookup();
  if (prior !== undefined) return prior;
  const observations = parseSignalObservations(input, now);
  if (!observations) return null;
  if (retry) for (const observation of observations) observation.retried = true;
  await startSignalTimeline(db, user, now);
  try {
    await saveSignalObservations(db, user, observations,
      db.prepare("INSERT INTO signal_receipts(user_key,delivery_id,digest,received_at) VALUES (?,?,?,?)")
        .bind(user, id, digest, now));
  } catch (error) {
    const concurrent = await lookup();
    if (concurrent !== undefined) return concurrent;
    throw error;
  }
  return { ok: true, userId: user, deliveryId: id, receivedAt: now };
}
