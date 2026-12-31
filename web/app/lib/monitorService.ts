import { releaseInfo, snapshotTTL } from "./monitorContract.ts";
import { candidatePage } from "./monitorScan.ts";
import { finalizeMonitorEarnings } from "./monitorEarnings.ts";
import { signalArchive } from "./signalArchive.ts";
import { monitorBrief, validCursor } from "./monitorBrief.ts";
import { captureCandidates, capturePosition, planMonitor } from "./monitorStore.ts";
import { captureTurnover, validTurnoverCode } from "./monitorTurnover.ts";
import { parseStockRoute, stockStorageKey } from "./security.ts";

type MonitorEnv = {
  DB: D1Database;
  TRENDSIGHT_DEPLOYED_AT?: string;
  MONITOR_ACCOUNT?: string;
  MONITOR_WRITER_SHA256?: string;
  MONITOR_READER_SHA256?: string;
};

const headers = { "Cache-Control": "private, no-store", Vary: "Authorization" };
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers });

async function authorized(request: Request, expected?: string) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token || !expected || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") === expected;
}

export async function monitorService(request: Request, env: MonitorEnv) {
  const url = new URL(request.url);
  const history = url.pathname === "/api/ai/history";
  const candidates = url.pathname === "/api/ai/candidates";
  const research = url.pathname === "/api/ai/research";
  const read = candidates || history || research || url.pathname === "/api/ai/brief";
  const user = env.MONITOR_ACCOUNT;
  if (!user || url.hostname !== "127.0.0.1" || (!read && url.pathname !== "/api/monitor/tick")
    || env.MONITOR_READER_SHA256 === env.MONITOR_WRITER_SHA256) return reply({ error: "未启用" }, 404);
  if (request.method !== (read ? "GET" : "POST")) return reply({ error: "请求方式无效" }, 405);
  if (request.headers.has("Origin") || request.headers.has("Cookie") ||
    !await authorized(request, read ? env.MONITOR_READER_SHA256 : env.MONITOR_WRITER_SHA256)) {
    return reply({ error: "服务凭据无效" }, 401);
  }
  const db = env.DB;
  const now = new Date();
  const params = url.searchParams;
  const bad = () => reply({ error: "请求参数无效" }, 400);
  try {
    if (research) {
      const { readMonitorResearch, researchQuery } = await import("./monitorResearch.ts");
      const query = researchQuery(params);
      if (!query) return bad();
      return reply(await readMonitorResearch(db, user, now, request.signal, query));
    }
    if (candidates) {
      const market = params.get("market"), cursor = params.get("cursor");
      const refresh = params.has("refresh");
      if ((market !== "CN" && market !== "US") || params.size !== 1 + Number(cursor !== null) + Number(refresh)
        || (refresh && (params.get("refresh") !== "1" || market !== "CN" || (cursor !== null && !cursor.endsWith(":0"))))
        || (cursor !== null && !/^[a-f0-9-]{36}:[0-9]{1,6}$/.test(cursor))) return bad();
      const result = await candidatePage(db, user, market, cursor, refresh ? request.signal : undefined);
      return result ? reply(result) : reply({ error: "评分快照已变化或不可用" }, 409);
    }
    if (history) {
      if (params.size === 1 && params.get("download") === "1") return await signalArchive(db, user, null, true);
      if (params.size !== Number(params.has("cursor"))) return bad();
      return await signalArchive(db, user, params.get("cursor"));
    }
    if (read) {
      const release = releaseInfo(env.TRENDSIGHT_DEPLOYED_AT);
      if (params.size === 1 && params.get("version") === "1") {
        const heartbeat = await db.prepare("SELECT captured_at FROM monitor_snapshots WHERE user_key=? AND key='heartbeat'")
          .bind(user).first<{ captured_at: string }>();
        const age = now.valueOf() - Date.parse(heartbeat?.captured_at ?? "");
        return reply({ schema: "trendsight.version.v1", release, asOf: now.toISOString(),
          health: { worker: "ok", database: "ok", heartbeat: heartbeat?.captured_at ?? null,
            running: age >= 0 && age <= 90_000 } });
      }
      if (params.size === 1 && params.get("quality") === "1") {
        const { readMonitorQuality } = await import("./monitorQuality.ts");
        return reply({ ...await readMonitorQuality(db, user, now), release });
      }
      const after = params.get("after");
      const id = params.get("snapshot_id");
      if (params.size !== Number(after !== null) + Number(id !== null) || (after !== null && !validCursor(after))
        || (id !== null && !/^\d{13}\.[0-9a-f]{64}$/.test(id))) return bad();
      const clock = id ? new Date(Number(id.slice(0, 13))) : now;
      const age = now.valueOf() - clock.valueOf();
      const expired = () => reply({ code: "snapshot_expired", error: "简报快照已过期或版本已变，请重新读取" }, 409);
      if (age < 0 || age >= snapshotTTL) return expired();
      const brief = await monitorBrief(db, user, clock, after, env.TRENDSIGHT_DEPLOYED_AT);
      if (id && id !== brief.snapshot_id) return expired();
      return reply({ ...brief, release });
    }
    if (!params.size) return reply(await planMonitor(db, user, now));
    if (params.size !== 1) return bad();
    if (params.get("recover") === "1") return reply(await planMonitor(db, user, now, true));
    const key = params.get("stock");
    const scan = params.get("scan");
    const notice = params.get("notified");
    const turnover = params.get("turnover");
    const close = params.get("close");
    const stock = parseStockRoute(key);
    if (close === "CN" || close === "US") return reply(await finalizeMonitorEarnings(db, user, close, now));
    if (key && stock && stockStorageKey(stock) === key)
      return reply({ ok: true, capture: await capturePosition(db, user, key, request.signal) });
    else if (validTurnoverCode(turnover)) await captureTurnover(db, user, turnover, request.signal);
    else if (scan === "CN" || scan === "US") await captureCandidates(db, user, scan, request.signal);
    else if (notice && notice.length < 100) {
      const delivered = request.headers.get("X-Notice-Time") ?? "";
      if (!Number.isFinite(Date.parse(delivered)) || new Date(delivered).toISOString() !== delivered
        || Date.parse(delivered) > now.getTime()) return bad();
      await db.prepare(`INSERT OR IGNORE INTO signal_notices (user_key,event_id,notified_at)
        SELECT user_key,timeline_key,?1 FROM holding_signal_records r WHERE user_key=?2 AND timeline_key=?3
        AND first_confirmed_at<=?1 AND period='1m'
        AND EXISTS (SELECT 1 FROM json_each(r.changes) c WHERE c.value->>'at'=r.first_confirmed_at
          AND c.value->>'to' GLOB '[BS][0-9]* 已确认'
          AND c.value->>'receivedAt' BETWEEN r.first_confirmed_at AND ?1)`).bind(delivered, user, notice).run();
      if (!await db.prepare("SELECT 1 FROM signal_notices WHERE user_key=? AND event_id=?").bind(user, notice).first()) return bad();
    } else return bad();
    return reply({ ok: true });
  } catch { return reply({ error: "盯盘服务暂不可用" }, 503); }
}
