import { hasDuplicateParameters } from "../../lib/requestBody.ts";
import { parseCnStockCode } from "../../lib/cnMarketValidation.ts";
import { exchangeClock } from "../../lib/quoteEvidence.ts";
import { fetchStockDisclosures } from "../../lib/stockDisclosures.ts";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const code = params.get("code") ?? "";
  const date = params.get("date") ?? "";
  const headers = { "Cache-Control": "private, no-store" };
  const day = new Date(date + "T00:00:00Z");
  if (hasDuplicateParameters(params) || !/^[036]\d{5}$/.test(code) || !parseCnStockCode(code) || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || !Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== date
    || date > exchangeClock("CN").date) {
    return Response.json({ error: "请输入有效的沪深 A 股代码和交易日" }, { status: 400, headers });
  }
  try {
    return Response.json(await fetchStockDisclosures(code, date, request.signal), { headers });
  } catch {
    return Response.json({ error: "龙虎榜和沪深股通数据暂不可用" }, { status: 502, headers });
  }
}
