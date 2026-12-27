type CachedText = { text: string; cachedAt: string };
const pendingWrites = new Map<string, Promise<void>>();

export async function readCachedText(namespace: string, payload: unknown, maxAgeMs = 7 * 24 * 60 * 60 * 1000): Promise<CachedText | null> {
  if (typeof window === "undefined" || !("caches" in window)) return null;
  try {
    const cache = await caches.open("ticklens-research-v2");
    const response = await cache.match(cacheRequest(namespace, payload));
    if (!response?.ok) return null;
    const cachedAt = response.headers.get("X-TickLens-Cached-At") ?? "";
    const stamp = Date.parse(cachedAt);
    const age = Date.now() - stamp;
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString() !== cachedAt || age < 0 || age > maxAgeMs) return null;
    return { text: await response.text(), cachedAt };
  } catch { return null; }
}

export async function writeCachedText(namespace: string, payload: unknown, text: string): Promise<void> {
  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const request = cacheRequest(namespace, payload);
    const cachedAt = new Date().toISOString();
    // Preserve arrival order for one key on this page without delaying unrelated securities.
    const prior = pendingWrites.get(request.url) ?? Promise.resolve();
    const write = prior.then(async () => {
      const cache = await caches.open("ticklens-research-v2");
      await cache.put(request, new Response(text, {
        headers: { "Content-Type": "text/plain; charset=utf-8", "X-TickLens-Cached-At": cachedAt },
      }));
    }).catch(() => {});
    pendingWrites.set(request.url, write);
    await write;
    if (pendingWrites.get(request.url) === write) pendingWrites.delete(request.url);
  } catch { /* cache is an optional resilience layer */ }
}

function cacheRequest(namespace: string, payload: unknown): Request {
  const stable = JSON.stringify(payload, Object.keys((payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>).sort());
  let hash = 2166136261;
  for (let index = 0; index < stable.length; index += 1) hash = Math.imul(hash ^ stable.charCodeAt(index), 16777619);
  return new Request(`${location.origin}/__ticklens_cache__/${encodeURIComponent(namespace)}/${(hash >>> 0).toString(36)}`);
}
