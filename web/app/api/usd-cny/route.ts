import { loadUsdCny } from "../../lib/usdCnyProviders.ts";
import { usdCnyFreshness, validUsdCny, type UsdCnyQuote } from "../../lib/usdCny.ts";

const headers = { "Cache-Control": "private, no-store" };

// The existing account middleware protects this route. Only share a validated
// market observation across requests, never a request's abort signal or session.
export function createUsdCnyHandler(load: (signal: AbortSignal) => Promise<UsdCnyQuote> = loadUsdCny) {
  let cached: UsdCnyQuote | undefined;
  return async function GET(request: Request) {
    if (request.method !== "GET") return Response.json({ error: "仅支持 GET" }, { headers: { ...headers, Allow: "GET" }, status: 405 });
    if (new URL(request.url).search) return Response.json({ error: "仅提供 USD/CNY" }, { status: 400, headers });
    try {
      request.signal.throwIfAborted();
      const now = Date.now();
      if (!cached || !validUsdCny(cached, now) || now - Date.parse(cached.fetchedAt) >= 15_000) {
        const incoming = await load(request.signal);
        request.signal.throwIfAborted();
        if (!validUsdCny(incoming, Date.now())) throw new Error();
        if (cached && validUsdCny(cached, Date.now()) && incoming.quotedAt < cached.quotedAt) throw new Error();
        cached = incoming;
      }
      return Response.json({ ...cached, freshness: usdCnyFreshness(cached.quotedAt, Date.now()) }, { headers });
    } catch {
      const aborted = request.signal.aborted;
      return Response.json({ error: aborted ? "请求已取消" : "在岸汇率暂不可用，请重试" }, { status: aborted ? 499 : 502, headers });
    }
  };
}
export const GET = createUsdCnyHandler();
