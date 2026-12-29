import { fetchGlobalIndexFeed } from "../../lib/globalIndexes.ts";
import { usIndexHistoryResponse } from "../../lib/usIndexHistory.ts";

export async function GET(request?: Request) {
  const history = request?.url ? new URL(request.url).searchParams.getAll("history") : [];
  if (history.length) return usIndexHistoryResponse(history, request?.signal);
  try {
    const includeHistory = request?.headers.get("X-TrendSight-Snapshot") !== "quotes";
    const feed = await fetchGlobalIndexFeed(new Date(), request?.signal, { includeHistory });
    return Response.json(feed, { headers: { "Cache-Control": "no-store", "X-TickLens-Source": "sina-global-indexes-https" } });
  } catch (reason) {
    return Response.json(
      { error: reason instanceof Error ? reason.message : "获取全球指数失败" },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }
}
