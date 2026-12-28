import { hasDuplicateParameters } from "../../lib/requestBody.ts";
import { parseCnStockCode } from "../../lib/cnMarketValidation.ts";
import { fetchHoldingTurnover, fetchHoldingTurnoverReport } from "../../lib/holdingTurnoverSource.ts";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const code = params.get("code") ?? "";
  const headers = { "Cache-Control": "private, no-store" };
  if (hasDuplicateParameters(params) || !/^[036]\d{5}$/.test(code) || !parseCnStockCode(code)
    || (params.has("scope") && params.get("scope") !== "amount")) {
    return Response.json({ error: "请核对沪深股票代码与五分钟对照范围" }, { status: 400, headers });
  }
  try {
    const read = params.get("scope") === "amount" ? fetchHoldingTurnover : fetchHoldingTurnoverReport;
    return Response.json(await read(code, undefined, request.signal), { headers });
  } catch {
    return Response.json({ error: "同刻量能与同行数据拉取失败" }, { status: 502, headers });
  }
}
