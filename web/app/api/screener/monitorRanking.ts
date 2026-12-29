import { getD1 } from "../../../db/index.ts";
import { resolveUserKey } from "../../lib/serverIdentity.ts";
import { readMonitorRanking } from "../../lib/monitorScan.ts";
import { createRequestDeadline } from "../../lib/requestDeadline.ts";
import type { ScreenerMarket } from "../../lib/screenerTypes.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie, Accept, X-TrendSight-Prefer" };
type Dependencies = { identifyUser: typeof resolveUserKey; database: typeof getD1 };

export async function monitorRankingResponse(request: Request, market: ScreenerMarket,
  dependencies: Dependencies = { identifyUser: resolveUserKey, database: getD1 }) {
  const url = new URL(request.url);
  const params = url.searchParams;
  const error = (message: string, status: number) => Response.json({ error: message }, { status, headers });
  const preferred = request.headers.get("X-TrendSight-Prefer");
  const auto = preferred === "monitor" && request.headers.get("Accept") === "application/x-ndjson"
    && request.headers.get("X-TrendSight-Round") === "new" && !params.has("source");
  const version = params.get("version");
  const symbol = params.get("symbol");
  const latest = params.get("snapshot") === "latest";
  const detail = version && symbol ? { version, symbol } : undefined;
  if ((!auto && (preferred != null || params.get("source") !== "monitor" || request.headers.has("X-TrendSight-Round")))
    || request.headers.has("X-TrendSight-Sample") || request.headers.has("X-TrendSight-Resume")
    || [...params.keys()].some(key => key !== "market" && (auto || !["source", "snapshot", "version", "symbol"].includes(key)))
    || (params.has("snapshot") && !latest)
    || ((symbol != null || version != null) && (!detail || latest || !/^[0-9a-f-]{36}$/.test(detail.version)
      || !(market === "CN" ? /^\d{6}$/ : /^[A-Z][A-Z0-9.-]{0,14}$/).test(detail.symbol))))
    return error("后台榜单查询条件无效", 400);
  const origin = request.headers.get("Origin");
  if ((origin && origin !== url.origin) || request.headers.get("Sec-Fetch-Site") === "cross-site")
    return error("请从本站读取榜单", 403);
  const deadline = createRequestDeadline(request.signal, 25_000);
  try {
    const user = await dependencies.identifyUser(request);
    if (!user) return error("请先登录", 401);
    const expected = request.headers.get("X-TrendSight-Account");
    if (expected && expected !== user) return error("登录账号已变化，请重新加载", 401);
    const data = await deadline.run(async () => readMonitorRanking(await dependencies.database(), user, market,
      deadline.signal, latest, detail));
    if (!data) return auto ? null : error("暂无可用的同版本后台榜单", 404);
    if ("stock" in data) return Response.json(data, { headers });

    // Stream one JSON document. A full CN table can exceed the scan event
    // size limit and must not require a second full-size string in the Worker.
    const { opportunities, ...summary } = data;
    const encoder = new TextEncoder();
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        request.signal.throwIfAborted();
        if (!offset) controller.enqueue(encoder.encode(JSON.stringify(summary).slice(0, -1) + ',"opportunities":['));
        const rows = opportunities.slice(offset, offset + 64);
        controller.enqueue(encoder.encode((offset ? "," : "") + JSON.stringify(rows).slice(1, -1)));
        offset += rows.length;
        if (offset === opportunities.length) {
          controller.enqueue(encoder.encode("]}"));
          controller.close();
        }
      },
    });
    return new Response(body, { headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
  } catch {
    return error("后台榜单读取失败，请重试或另开扫描", request.signal.aborted ? 499 : 503);
  } finally { deadline.dispose(); }
}
