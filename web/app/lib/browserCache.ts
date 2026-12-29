type CachedText = { text: string; cachedAt: string };
const pendingWrites = new Map<string, Promise<void>>();

export async function readCachedText(namespace: string, payload: unknown, maxAgeMs = 7 * 24 * 60 * 60 * 1000): Promise<CachedText | null> {
  if (typeof window === "undefined" || !("caches" in window)) return null;
  try {
    const cache = await caches.open("ticklens-research-v2");
    const { request, query } = cacheRequest(namespace, payload);
    const response = await cache.match(request);
    if (!response?.ok) return null;
    // Older v2 entries do not have this header. For new entries the short URL
    // hash is only an index, never sufficient proof of the original query.
    const savedQuery = response.headers.get("X-TickLens-Query");
    if (savedQuery !== null && savedQuery !== query) return null;
    const cachedAt = response.headers.get("X-TickLens-Cached-At") ?? "";
    const stamp = Date.parse(cachedAt);
    const current = () => {
      const age = Date.now() - stamp;
      return age >= 0 && age <= maxAgeMs;
    };
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString() !== cachedAt || !current()) return null;
    const text = await response.text();
    return current() ? { text, cachedAt } : null;
  } catch { return null; }
}

export async function writeCachedText(namespace: string, payload: unknown, text: string): Promise<void> {
  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const { request, query } = cacheRequest(namespace, payload);
    const cachedAt = new Date().toISOString();
    // Preserve arrival order for one key on this page without delaying unrelated securities.
    const prior = pendingWrites.get(request.url) ?? Promise.resolve();
    const write = prior.then(async () => {
      const cache = await caches.open("ticklens-research-v2");
      await cache.put(request, new Response(text, {
        headers: { "Content-Type": "text/plain; charset=utf-8", "X-TickLens-Cached-At": cachedAt, "X-TickLens-Query": query },
      }));
    }).catch(() => {});
    pendingWrites.set(request.url, write);
    await write;
    if (pendingWrites.get(request.url) === write) pendingWrites.delete(request.url);
  } catch { /* cache is an optional resilience layer */ }
}

function cacheRequest(namespace: string, payload: unknown) {
  const stable = JSON.stringify(payload, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  let hash = 2166136261;
  for (let index = 0; index < stable.length; index += 1) hash = Math.imul(hash ^ stable.charCodeAt(index), 16777619);
  const request = new Request(`${location.origin}/__ticklens_cache__/${encodeURIComponent(namespace)}/${(hash >>> 0).toString(36)}`);
  return { request, query: encodeURIComponent(stable) };
}
