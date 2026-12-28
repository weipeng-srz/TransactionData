import { readStockRequest } from "../../lib/requestBody.ts";
import { sharedDaily } from "../../lib/marketSnapshotCache.ts";
import { fetchRemoteMarketCsv, normalizeRemoteMarketRequest } from "../../lib/remoteMarket.ts";

export async function POST(request: Request) {
  let payload: ReturnType<typeof normalizeRemoteMarketRequest>;
  try {
    const input = await readStockRequest(request, "CN");
    payload = normalizeRemoteMarketRequest(input);
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "行情请求无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const csv = await sharedDaily("CN", payload, request, () => fetchRemoteMarketCsv(payload, request.signal));
    return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=900", "X-TickLens-Source": "sina-https-kline" } });
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "获取行情数据失败" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET() { return Response.json({ error: "仅支持 POST 请求" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }); }
