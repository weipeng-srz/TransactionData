import { hasDuplicateParameters, readRequestBody } from "../../lib/requestBody.ts";
import { signalArchive } from "../../lib/signalArchive.ts";
import { getD1 } from "../../../db/index.ts";
import { isSameOriginRequest } from "../../lib/authServer.ts";
import {
  markSignalTimelineRead,
  parseSignalObservations,
  readMinuteReplayPage,
  readSignalHighlights,
  readSignalTimeline,
  saveSignalObservations,
  startSignalTimeline,
} from "../../lib/holdingSignalStore.ts";
import type { SignalTimelineFilters } from "../../lib/holdingSignalTimeline.ts";
import { resolveUserKey } from "../../lib/serverIdentity.ts";
import { deliverSignals, transportSecret } from "../../lib/signalDelivery.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const error = (message: string, status: number) => Response.json({ error: message }, { status, headers });
const unavailable = () => error("持仓信号暂时无法同步，请重试", 503);
const maxBytes = 512 * 1024;

type Dependencies = { getDatabase: typeof getD1; identifyUser: typeof resolveUserKey; now: () => string };

function readFilters(params: URLSearchParams): SignalTimelineFilters | null {
  const scope = params.get("scope") ?? "all";
  const market = params.get("market") ?? "";
  const stockKey = params.get("stockKey") ?? "";
  const period = params.get("period") ?? "";
  const side = params.get("side") ?? "";
  const state = params.get("state") ?? "";
  const view = params.get("view") ?? "all";
  if ((scope !== "all" && scope !== "today") || (market !== "" && market !== "CN" && market !== "US")
    || (stockKey !== "" && !/^(?:\d{6}|US:[A-Z][A-Z0-9.-]{0,9})$/.test(stockKey))
    || (stockKey && market && stockKey.startsWith("US:") !== (market === "US"))
    || (period !== "" && period !== "1m" && period !== "1d") || (side !== "" && side !== "B" && side !== "S" && side !== "b")
    || (state !== "" && state !== "confirmed" && state !== "forming" && state !== "watch" && state !== "withdrawn")
    || (view !== "all" && view !== "unread" && view !== "important")) return null;
  return { scope, market, stockKey, period, side, state, view };
}

export function createHoldingSignalHandlers({
  getDatabase = getD1,
  identifyUser = resolveUserKey,
  now = () => new Date().toISOString(),
}: Partial<Dependencies> = {}) {
  async function GET(request: Request) {
    try {
      const user = await identifyUser(request);
      const params = new URL(request.url).searchParams;
      if (!user || params.get("userId") !== user) return error("登录账号已变化，请重新加载", 401);
      const before = params.get("before") ?? "";
      const version = params.get("version") ?? "";
      const filters = readFilters(params);
      if (!filters || hasDuplicateParameters(params) || before.length > 100 || version.length > 80
        || params.has("before") !== params.has("version") || (params.has("before") && (!before || !version))
        || (params.has("replay") && params.get("replay") !== "1")
        || (params.has("overview") && (params.get("overview") !== "1" || params.size !== 2))) {
        return error("时间线筛选或游标无效", 400);
      }
      if (params.has("archive")) {
        if (params.size !== 2 || params.get("archive") !== "1") return error("全量快照不接受筛选条件", 400);
        return await signalArchive(await getDatabase(), user, null, true);
      }
      if (params.get("replay") === "1") {
        if (filters.period !== "1m" || filters.scope !== "all" || filters.view !== "all" || filters.market
          || filters.side || filters.stockKey || filters.state) {
          return error("回放范围或快照游标无效", 400);
        }
        const page = await readMinuteReplayPage(await getDatabase(), user, before, version);
        return page ? Response.json(page, { headers }) : error("回放快照已失效", 409);
      }
      const clock = new Date(now());
      const db = await getDatabase();
      if (params.get("overview") === "1") return Response.json(await readSignalHighlights(db, user, clock), { headers });
      const page = await readSignalTimeline(db, user, filters, before, clock);
      if (version && version !== page.version) return error("时间线有新的记录，请重新加载", 409);
      return Response.json(page, { headers });
    } catch {
      return unavailable();
    }
  }

  async function POST(request: Request) {
    if (!isSameOriginRequest(request)) return error("不允许跨站更新持仓信号", 403);
    try {
      const user = await identifyUser(request);
      if (!user) return error("请先登录", 401);
      const body = await readRequestBody(request, maxBytes);
      if (!body) return error("信号观察批次过大", 413);
      let input: { userId?: string; observations?: unknown; readThrough?: number; transportKey?: boolean; deliveryId?: string };
      try { input = JSON.parse(body.raw); } catch { return error("请求格式无效", 400); }
      if (input?.userId !== user) return error("登录账号已变化，请重新加载", 401);
      const time = now();
      const marking = input.readThrough !== undefined;
      if (marking && input.observations !== undefined) return error("标记已读时不能同时写入信号", 400);
      if (input.transportKey !== undefined) {
        if (input.transportKey !== true || marking || input.observations !== undefined || input.deliveryId !== undefined)
          return error("投递密钥请求无效", 400);
        return Response.json({ userId: user, secret: await transportSecret(await getDatabase(), user) }, { headers });
      }
      if (input.deliveryId !== undefined) {
        if (marking || typeof input.deliveryId !== "string") return error("投递批次无效", 400);
        const receipt = await deliverSignals(await getDatabase(), user, input.deliveryId, input.observations, time);
        return receipt ? Response.json(receipt, { headers }) : error("批次内容无效或与原始投递不符", 400);
      }
      const observations = marking ? [] : parseSignalObservations(input.observations, time);
      if (!observations || (marking && (!Number.isSafeInteger(input.readThrough) || input.readThrough! < 0))) {
        return error("时间线输入无效", 400);
      }

      const db = await getDatabase();
      await startSignalTimeline(db, user, time);
      if (observations.length) await saveSignalObservations(db, user, observations);
      if (marking) await markSignalTimelineRead(db, user, input.readThrough!);
      return Response.json({ ok: true }, { headers });
    } catch {
      return unavailable();
    }
  }
  return { GET, POST };
}

export const { GET, POST } = createHoldingSignalHandlers();
