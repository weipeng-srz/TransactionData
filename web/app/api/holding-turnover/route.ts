import { hasDuplicateParameters } from "../../lib/requestBody.ts";
import { fetchHoldingTurnover, fetchHoldingTurnoverReport } from "../../lib/holdingTurnoverSource.ts";
import { turnoverClock, type TurnoverFreshness } from "../../lib/holdingTurnover.ts";
import { readMonitorTurnovers, turnoverStatus, validTurnoverCode } from "../../lib/monitorTurnover.ts";
import { resolveUserKey } from "../../lib/serverIdentity.ts";
import { getD1 } from "../../../db/index.ts";

export async function GET(request: Request) {
  return readHoldingTurnover(request);
}

export async function readHoldingTurnover(request: Request, identify = resolveUserKey, database = getD1, now = new Date()) {
  const params = new URL(request.url).searchParams;
  const code = params.get("code") ?? "";
  const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
  if (hasDuplicateParameters(params) || !validTurnoverCode(code)
    || params.size !== 1 + Number(params.has("scope"))
    || (params.has("scope") && params.get("scope") !== "amount")) {
    return Response.json({ error: "请核对沪深股票代码与五分钟对照范围" }, { status: 400, headers });
  }
  try {
    const clock = turnoverClock(now);
    const amountOnly = params.get("scope") === "amount";
    const user = clock.expectedTime ? await identify(request) : null;
    // Monitor storage is optional. A missing table or unmonitored account
    // must still be able to query public market data.
    const saved = user ? await database().then(db => readMonitorTurnovers(db, user, now, code))
      .then(result => result.holdings[0]).catch(() => undefined) : undefined;
    request.signal.throwIfAborted();
    const prepared = saved?.status === "ready" ? saved.reading : undefined;
    let reading = amountOnly ? prepared ?? await fetchHoldingTurnover(code, now, request.signal)
      : await fetchHoldingTurnoverReport(code, now, request.signal, prepared);
    let monitor = !!prepared;
    // Never splice peer returns from one cutoff onto another.
    if (amountOnly && saved?.reading && saved.reading.turnover.time > reading.turnover.time) {
      reading = saved.reading;
      monitor = true;
    }
    const status = turnoverStatus(reading, clock);
    const freshness: TurnoverFreshness = { origin: monitor ? "monitor" : "provider",
      expectedTime: clock.expectedTime, status, validUntil: status === "ready" ? clock.validUntil : null };
    return Response.json({ ...reading, freshness }, { headers });
  } catch {
    return Response.json({ error: "同刻量能与同行数据拉取失败" }, { status: 502, headers });
  }
}
