import { hasDuplicateParameters } from "../../lib/requestBody.ts";
import { fetchHoldingAnnouncements } from "../../lib/cninfoAnnouncements.ts";
import { exchangeClock } from "../../lib/quoteEvidence.ts";
import { parseStockRoute } from "../../lib/security.ts";

export function createHoldingAnnouncementsHandler(getFeed = fetchHoldingAnnouncements, now = () => new Date()) {
  return async function GET(request: Request) {
    const params = new URL(request.url).searchParams;
    const stockKey = params.get("stock") ?? "";
    const date = params.get("date") ?? "";
    const day = new Date(`${date}T00:00:00.000Z`);
    const current = now();
    const market = parseStockRoute(stockKey)?.market;
    if (hasDuplicateParameters(params) || !market || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(day.getTime())
      || day.toISOString().slice(0, 10) !== date || date > exchangeClock(market, current).date) {
      return Response.json({ error: "证券或交易日无效" }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    try {
      return Response.json(await getFeed(stockKey, date, request.signal, fetch, current), {
        headers: { "Cache-Control": "private, max-age=120", Vary: "Cookie" },
      });
    } catch {
      return Response.json({ error: "公告源暂不可用" }, { status: 502, headers: { "Cache-Control": "no-store" } });
    }
  };
}

export const GET = createHoldingAnnouncementsHandler();
