import { readStockRequest } from "../../lib/requestBody.ts";
import { fetchUSNewsCsv, normalizeUSNewsRequest } from "../../lib/usStockNews.ts";

export async function POST(request: Request) {
  let code: string;
  let limit: number;
  try {
    ({ code, limit } = normalizeUSNewsRequest(await readStockRequest(request, "US")));
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "美股新闻请求无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    return new Response(await fetchUSNewsCsv(code, limit, request.signal), { headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "public, max-age=60, s-maxage=60, must-revalidate", "X-TrendSight-Market": "US" } });
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "获取美股新闻失败" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET() { return Response.json({ error: "仅支持 POST 请求" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }); }
