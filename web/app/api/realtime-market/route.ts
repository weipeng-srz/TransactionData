import { readStockRequest } from "../../lib/requestBody.ts";
import { checkCNMinuteEvidence } from "../../lib/cnMinuteEvidence.ts";
import { sharedQuote } from "../../lib/marketSnapshotCache.ts";
import { checkCNQuote, fetchPortfolioMinuteFallback, fetchRealtimeSnapshot, normalizeRealtimeRequest } from "../../lib/realtimeMarket.ts";

export async function POST(request: Request) {
  let code: string;
  let includeMinuteFallback: boolean;
  try {
    const input = await readStockRequest(request, "CN", 2048);
    ({ code } = normalizeRealtimeRequest(input));
    includeMinuteFallback = input.includeMinuteFallback === true;
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "实时行情请求无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const snapshot = await sharedQuote("CN", code, request, async () => {
      const quote = await fetchRealtimeSnapshot(code, request.signal);
      const [minutes, crossCheck] = await Promise.all([
        checkCNMinuteEvidence(quote, request.signal), checkCNQuote(quote, request.signal),
      ]);
      return { ...minutes, crossCheck };
    });
    return Response.json(snapshot, { headers: { "Cache-Control": "no-store", "X-TickLens-Source": "realtime-market-auto-fallback" } });
  } catch (reason) {
    if (includeMinuteFallback && !request.signal.aborted) {
      const minutes = await fetchPortfolioMinuteFallback(code, undefined, request.signal).catch(() => null);
      if (minutes) return Response.json(minutes, { headers: { "Cache-Control": "no-store", "X-TickLens-Source": "realtime-minute-only" } });
    }
    return Response.json({ error: reason instanceof Error ? reason.message : "获取实时行情失败" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET() { return Response.json({ error: "仅支持 POST 请求" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }); }
