import { withUSExchange } from "../../lib/usExchangeDirectory.ts";
import { lookupUSStock, lookupUSCandidates, normalizeUSStockLookupRequest } from "../../lib/usStockLookup.ts";
import { isUSStockSymbol, normalizeUSSymbol } from "../../lib/security.ts";

export async function POST(request: Request) {
  let query: string;
  let multiple = false;
  try {
    const input = await safeJson(request);
    ({ query } = normalizeUSStockLookupRequest(input));
    multiple = (input as { multiple?: boolean }).multiple === true;
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "美股检索请求无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    if (multiple) {
      const matches = await lookupUSCandidates(query, request.signal);
      return Response.json(await withUSExchange(matches), { headers: { "Cache-Control": "no-store" } });
    }
    const stock = await lookupUSStock(query);
    const querySymbol = normalizeUSSymbol(query);
    if (isUSStockSymbol(querySymbol) && stock.code === querySymbol && stock.name === stock.code) {
      throw new Error("没有找到匹配的美股代码或名称");
    }
    return Response.json(stock, { headers: { "Cache-Control": "no-store" } });
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : "美股检索服务不可用";
    return Response.json({ error: message }, { status: message.includes("没有找到匹配") ? 404 : 502, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET() { return Response.json({ error: "仅支持 POST 请求" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }); }

async function safeJson(request: Request): Promise<unknown> {
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > 4096) throw new Error("请求内容过大");
  try { return JSON.parse(body); } catch { throw new Error("请求内容不是有效的 JSON"); }
}
