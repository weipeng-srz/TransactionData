import { createRequestDeadline } from "../../lib/requestDeadline.ts";
import { usStockSymbolPattern } from "../../lib/security.ts";
import { loadUSSessions } from "../../lib/usSessionService.ts";

const headers = { "Cache-Control": "no-store", "X-TrendSight-Market": "US" };

export function createUSSessionHandler(load = loadUSSessions, timeoutMs = 12_000) {
  return async function GET(request: Request) {
    if (request.method !== "GET") {
      return Response.json({ error: "仅支持 GET 请求" }, { status: 405, headers: { ...headers, Allow: "GET" } });
    }
    const params = new URL(request.url).searchParams;
    const code = params.get("code") ?? "";
    if (params.size !== 1 || !usStockSymbolPattern.test(code)) {
      return Response.json({ error: "请提供一个有效的大写美股代码" }, { status: 400, headers });
    }

    const deadline = createRequestDeadline(request.signal, timeoutMs);
    try {
      const data = await deadline.run(() => load(code, deadline.signal, new Date()));
      // The service verifies individual candles. An empty series with issues
      // is valid when the providers have no verified trades for this ticker.
      if (data?.code !== code || typeof data.asOf !== "string" || !(Date.parse(data.asOf) <= Date.now())
        || new Date(data.asOf).toISOString() !== data.asOf
        || !Array.isArray(data.bars) || !Array.isArray(data.issues) || data.issues.some(issue => typeof issue !== "string")) {
        return Response.json({ error: "美股分时段行情未通过核验" }, { status: 502, headers });
      }
      return Response.json(data, { headers });
    } catch {
      if (request.signal.aborted) return Response.json({ error: "请求已取消" }, { status: 499, headers });
      if (deadline.signal.aborted) return Response.json({ error: "美股分时段行情请求超时，请重试" }, { status: 504, headers });
      return Response.json({ error: "美股分时段行情暂不可用" }, { status: 502, headers });
    } finally {
      deadline.dispose();
    }
  };
}

export const GET = createUSSessionHandler();
