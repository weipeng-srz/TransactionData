import { readStockRequest } from "../../lib/requestBody.ts";
import { lookupStock, lookupStockCandidates, normalizeStockLookupRequest } from "../../lib/stockLookup.ts";

export async function POST(request: Request) {
  let query: string;
  let multiple = false;
  try {
    const input = await readStockRequest(request, "CN");
    ({ query } = normalizeStockLookupRequest(input));
    multiple = input.multiple === true;
  } catch (reason) {
    return Response.json({
      error: reason instanceof Error ? reason.message : "股票检索请求无效",
    }, {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    return Response.json(multiple ? await lookupStockCandidates(query, request.signal) : await lookupStock(query, request.signal), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : "股票检索服务不可用";
    return Response.json({
      error: message,
    }, {
      status: message.includes("没有找到") ? 404 : 502,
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
