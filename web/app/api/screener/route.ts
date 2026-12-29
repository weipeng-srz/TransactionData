import { hasDuplicateParameters } from "../../lib/requestBody.ts";
import { fetchScreenerFeed, normalizeScreenerMarket, screenerRequestTimeoutMs } from "../../lib/screenerData.ts";
import { createRequestDeadline } from "../../lib/requestDeadline.ts";
import type { ScreenerMarket } from "../../lib/screenerTypes.ts";
import { parseScanBatch, type ScanMessage } from "../../lib/screenerScan.ts";
import { ExpiredScan } from "../../lib/screenerCheckpoint.ts";
import { sameScreenerSession, usScoreDate } from "../../lib/screenerSession.ts";
import { monitorRankingResponse } from "./monitorRanking.ts";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  if (hasDuplicateParameters(params) || !/^(CN|US)$/i.test(params.get("market") ?? "CN")
    || !/^[01]$/.test(params.get("refresh") ?? "0")
    || (request.headers.has("X-TrendSight-Sample") && request.headers.get("Accept") !== "application/x-ndjson")) {
    return Response.json({ error: "选股市场、刷新参数或批次格式无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const market = normalizeScreenerMarket(params.get("market"));
  const force = params.get("refresh") === "1";
  const round = request.headers.get("X-TrendSight-Round");
  if (params.has("source") || request.headers.has("X-TrendSight-Prefer")) {
    const result = await monitorRankingResponse(request, market);
    if (result) return result;
  }
  if (round !== null && (request.headers.get("Accept") !== "application/x-ndjson"
    || (round === "new") === request.headers.has("X-TrendSight-Sample"))) {
    return Response.json({ error: "本轮扫描参数无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  if (request.headers.has("X-TrendSight-Sample") && request.headers.has("X-TrendSight-Resume")) {
    return Response.json({ error: "补充批次不能沿用主批断点" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  if (request.headers.get("Accept") === "application/x-ndjson") return streamScan(request, market, force);
  const deadline = createRequestDeadline(request.signal, screenerRequestTimeoutMs);
  try {
    const feed = await deadline.run(() => fetchScreenerFeed(market, deadline.signal, force, undefined, undefined, request));
    // The shared cache can serve this response for 60 s + 300 s. Do not let
    // that window cross a CN session boundary or a US regular close.
    const now = Date.now();
    const dateSensitive = !sameScreenerSession(market, feed.fetchedAt, new Date(now))
      || !sameScreenerSession(market, feed.fetchedAt, new Date(now + 360_000))
      || (market === "US" && feed.tradeDate !== usScoreDate(new Date(now)));
    return Response.json(feed, {
      headers: {
        Vary: "Accept, X-TrendSight-Resume",
        "Cache-Control": force || dateSensitive || feed.diagnostics.incomplete || feed.diagnostics.resumedFrom || feed.delivery === "fallback" ? "no-store" : "public, max-age=15, s-maxage=60, stale-while-revalidate=300",
        "X-TrendSight-Source": market === "CN" ? "sina-eastmoney-public-market" : "sina-cboe-public-market",
      },
    });
  } catch (reason) {
    if (reason instanceof ExpiredScan) return Response.json({ error: reason.message, code: "SCREENER_CHECKPOINT_EXPIRED" },
      { status: 410, headers: { "Cache-Control": "no-store" } });
    const timedOut = reason instanceof Error && reason.name === "TimeoutError";
    return Response.json(
      { error: timedOut ? "选股数据加载超时，请重试" : reason instanceof Error ? reason.message : "智能选股行情暂不可用", code: timedOut ? "SCREENER_TIMEOUT" : request.signal.aborted ? "REQUEST_ABORTED" : "UPSTREAM_UNAVAILABLE" },
      { status: timedOut ? 504 : request.signal.aborted ? 499 : 502, headers: { "Cache-Control": "no-store" } },
    );
  } finally {
    deadline.dispose();
  }
}

// Streaming clients receive an explicit terminal result or error. Plain JSON
// clients keep the original HTTP status and cache semantics.
async function streamScan(request: Request, market: ScreenerMarket, force: boolean) {
  const batch = parseScanBatch(request.headers.get("X-TrendSight-Sample"), market);
  if (batch === null) return Response.json({ error: "补充批次代码或数量无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  // Finish only the submitted frozen batch if the tab disconnects. Foreground
  // scans keep their cancellation contract, including on non-Worker runtimes.
  const keepAlive = batch && request.headers.has("X-TrendSight-Round") && request.headers.get("X-TrendSight-Job") === "background"
    ? (await import("cloudflare:workers").catch(() => null))?.waitUntil : undefined;
  const deadline = createRequestDeadline(keepAlive ? undefined : request.signal, screenerRequestTimeoutMs);
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: ScanMessage) => {
        if (!cancelled) controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };
      const work = deadline.run(() => fetchScreenerFeed(market, deadline.signal, force, (progress) => send({ progress }), batch, request))
        .then((result) => send({ result }))
        .catch((reason) => {
          const timeout = reason instanceof Error && reason.name === "TimeoutError";
          send({
            code: reason instanceof ExpiredScan ? "SCREENER_CHECKPOINT_EXPIRED" : timeout ? "SCREENER_TIMEOUT" : request.signal.aborted ? "REQUEST_ABORTED" : "UPSTREAM_UNAVAILABLE",
            error: timeout ? "选股数据加载超时，请重试" : reason instanceof Error ? reason.message : "行情服务暂不可用",
          });
        })
        .finally(() => {
          deadline.dispose();
          if (!cancelled) controller.close();
        });
      keepAlive?.(work);
    },
    cancel() {
      cancelled = true;
      if (keepAlive) return;
      deadline.cancel();
      deadline.dispose();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Vary: "Accept",
    },
  });
}
