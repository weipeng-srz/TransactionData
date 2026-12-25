import { fetchUSRealtimeSnapshot, normalizeUSRealtimeRequest } from "../../lib/usStockRealtime.ts";
import { combineUSMinutes, loadUSMinutes } from "../../lib/usMinuteMarket.ts";

export async function POST(request: Request) {
  let code: string;
  try {
    ({ code } = normalizeUSRealtimeRequest(await safeJson(request)));
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "美股报价请求无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const pendingQuote = fetchUSRealtimeSnapshot(code, request.signal);
    const [quote, minutes] = await Promise.all([pendingQuote, loadUSMinutes(code, request.signal, pendingQuote)]);
    return Response.json(combineUSMinutes(quote, minutes), { headers: { "Cache-Control": "no-store", "X-TrendSight-Market": "US" } });
  } catch (reason) {
    return Response.json({ error: reason instanceof Error ? reason.message : "获取美股报价失败" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET() { return Response.json({ error: "仅支持 POST 请求" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }); }

async function safeJson(request: Request): Promise<unknown> {
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > 4096) throw new Error("请求内容过大");
  try { return JSON.parse(body); } catch { throw new Error("请求内容不是有效的 JSON"); }
}
