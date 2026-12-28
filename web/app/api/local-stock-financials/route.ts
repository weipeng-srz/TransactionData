import { readStockRequest } from "../../lib/requestBody.ts";
import { fetchFinancials, normalizeFinancialRequest } from "../../lib/financials.ts";

export async function POST(request: Request) {
  let code: string;
  try {
    const input = await readStockRequest(request, "CN");
    ({ code } = normalizeFinancialRequest(input));
  } catch (reason) {
    return Response.json({
      error: reason instanceof Error ? reason.message : "财报请求无效",
    }, {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    return Response.json(await fetchFinancials(code, request.signal, request.headers.get("X-TrendSight-Snapshot") === "shared"), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (reason) {
    return Response.json({
      error: reason instanceof Error ? reason.message : "获取财报数据失败",
    }, {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export function GET() {
  return Response.json({ error: "仅支持 POST 请求" }, {
    status: 405,
    headers: { Allow: "POST", "Cache-Control": "no-store" },
  });
}
