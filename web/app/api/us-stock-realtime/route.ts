import { readStockRequest } from "../../lib/requestBody.ts";
import { sharedQuote } from "../../lib/marketSnapshotCache.ts";
import { getD1 } from "../../../db/index.ts";
import { tryArchiveUSMinutes } from "../../lib/usMinuteArchive.ts";
import { fetchUSRealtimeSnapshot, normalizeUSRealtimeRequest } from "../../lib/usStockRealtime.ts";
import { combineUSMinutes, loadUSMinutes } from "../../lib/usMinuteMarket.ts";
import { fetchUSSessionTrade } from "../../lib/usSessionTrade.ts";

export async function POST(request: Request) {
  let code: string;
  try {
    ({ code } = normalizeUSRealtimeRequest(await readStockRequest(request, "US")));
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "美股报价请求无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const snapshot = await sharedQuote("US", code, request, async () => {
      const pendingQuote = fetchUSRealtimeSnapshot(code, request.signal);
      const [quote, minutes, sessionTrade] = await Promise.all([
        pendingQuote, loadUSMinutes(code, request.signal, pendingQuote), fetchUSSessionTrade(code, request.signal),
      ]);
      const archived = await tryArchiveUSMinutes(getD1, quote, minutes, request.signal);
      return combineUSMinutes(sessionTrade ? { ...quote, usExtended: sessionTrade } : quote, archived);
    });
    return Response.json(snapshot, { headers: { "Cache-Control": "no-store", "X-TrendSight-Market": "US" } });
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "获取美股报价失败" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET() { return Response.json({ error: "仅支持 POST 请求" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }); }
