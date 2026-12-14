import { fetchScreenerFeed, normalizeScreenerMarket, screenerRequestTimeoutMs } from "../../lib/screenerData.ts";
import { createRequestDeadline } from "../../lib/requestDeadline.ts";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const market = normalizeScreenerMarket(params.get("market"));
  const force = params.get("refresh") === "1";
  const deadline = createRequestDeadline(request.signal, screenerRequestTimeoutMs);
  try {
    const feed = await deadline.run(() => fetchScreenerFeed(market, deadline.signal, force));
    return Response.json(feed, {
      headers: {
        "Cache-Control": force || feed.diagnostics.incomplete || feed.delivery === "fallback" ? "no-store" : "public, max-age=15, s-maxage=60, stale-while-revalidate=300",
        "X-TrendSight-Source": market === "CN" ? "sina-eastmoney-public-market" : "sina-cboe-public-market",
      },
    });
  } catch (reason) {
    const timedOut = reason instanceof Error && reason.name === "TimeoutError";
    return Response.json(
      { error: timedOut ? "选股数据加载超时，请重试" : reason instanceof Error ? reason.message : "智能选股行情暂不可用", code: timedOut ? "SCREENER_TIMEOUT" : request.signal.aborted ? "REQUEST_ABORTED" : "UPSTREAM_UNAVAILABLE" },
      { status: timedOut ? 504 : request.signal.aborted ? 499 : 502, headers: { "Cache-Control": "no-store" } },
    );
  } finally {
    deadline.dispose();
  }
}
