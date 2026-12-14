import { fetchHoldingTurnover, fetchHoldingTurnoverReport } from "../../lib/holdingTurnoverSource.ts";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const code = params.get("code") ?? "";
  const headers = { "Cache-Control": "private, no-store" };
  if (!/^[036]\d{5}$/.test(code)) return Response.json({ error: "该标的的五分钟同行对照未覆盖" }, { status: 400, headers });
  try {
    const read = params.get("scope") === "amount" ? fetchHoldingTurnover : fetchHoldingTurnoverReport;
    return Response.json(await read(code), { headers });
  } catch {
    return Response.json({ error: "同刻量能与同行数据拉取失败" }, { status: 502, headers });
  }
}
