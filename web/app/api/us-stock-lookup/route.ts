import { readStockRequest } from "../../lib/requestBody.ts";
import { withUSExchange } from "../../lib/usExchangeDirectory.ts";
import { lookupUSStock, lookupUSCandidates, normalizeUSStockLookupRequest } from "../../lib/usStockLookup.ts";

export async function POST(request: Request) {
  let query: string;
  let multiple = false;
  try {
    const input = await readStockRequest(request, "US");
    ({ query } = normalizeUSStockLookupRequest(input));
    multiple = input.multiple === true;
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "美股检索请求无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    if (multiple) {
      const matches = await lookupUSCandidates(query, request.signal);
      return Response.json(await withUSExchange(matches, request.signal), { headers: { "Cache-Control": "no-store" } });
    }
    const stock = await lookupUSStock(query, request.signal, true);
    return Response.json(stock, { headers: { "Cache-Control": "no-store" } });
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : "美股检索服务不可用";
    return Response.json({ error: message }, { status: message.includes("没有找到匹配") ? 404 : 502, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET() { return Response.json({ error: "仅支持 POST 请求" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }); }
