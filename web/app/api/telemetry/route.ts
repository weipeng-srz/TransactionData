import { readRequestBody } from "../../lib/requestBody.ts";
import { sql } from "drizzle-orm";
import { getDb } from "../../../db/index.ts";
import { telemetryDaily } from "../../../db/schema.ts";

const allowedEvents = new Set(["app_loaded", "market_success", "market_error", "news_success", "news_error", "financial_success", "financial_error", "workspace_saved", "report_exported"]);

export async function POST(request: Request) {
  try {
    const body = await readRequestBody(request, 2048);
    if (!body) return new Response(null, { status: 204 });
    const input = JSON.parse(body.raw) as { event?: unknown; durationMs?: unknown };
    const event = input?.event;
    const duration = input?.durationMs ?? 0;
    if (typeof event !== "string" || !allowedEvents.has(event) || typeof duration !== "number" || !Number.isFinite(duration)) {
      return new Response(null, { status: 204 });
    }
    const durationMs = Math.max(0, Math.min(120_000, Math.round(duration)));
    const date = new Date().toISOString().slice(0, 10);
    const key = `${date}:${event}`;
    const db = await getDb();
    await db.insert(telemetryDaily).values({ key, date, event, count: 1, totalMs: durationMs }).onConflictDoUpdate({ target: telemetryDaily.key, set: { count: sql`${telemetryDaily.count} + 1`, totalMs: sql`${telemetryDaily.totalMs} + ${durationMs}` } });
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 204 });
  }
}
