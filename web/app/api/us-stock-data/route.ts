import { readStockRequest } from "../../lib/requestBody.ts";
import { sharedDaily } from "../../lib/marketSnapshotCache.ts";
import { fetchUSMarketCsv, normalizeUSMarketRequest } from "../../lib/usStockMarket.ts";

export async function POST(request: Request) {
  let input: ReturnType<typeof normalizeUSMarketRequest>;
  try {
    input = normalizeUSMarketRequest(await readStockRequest(request, "US"));
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "美股行情请求无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const csv = await sharedDaily("US", input, request, () => fetchUSMarketCsv(input, request.signal));
    const source = csv.includes("日线来源=东方财富不复权日K") ? "sina-us-daily+eastmoney-us-daily"
      : csv.includes("日线来源=腾讯不复权日K") ? "sina-us-daily+tencent-us-daily" : "sina-us-daily";
    return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=900", "X-TrendSight-Source": source } });
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "获取美股行情失败" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET() { return Response.json({ error: "仅支持 POST 请求" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }); }
