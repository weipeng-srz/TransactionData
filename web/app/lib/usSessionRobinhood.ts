import { providerOk, readProviderText } from "./boundedText.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { usStockSymbolPattern } from "./security.ts";
import { classifySession, validSessionBar } from "./usSessionClock.ts";
import type { USSessionBar } from "./usSessionTypes.ts";

const minutes = 5;
const labels = { pre: "pre", regular: "reg", post: "post", overnight: "overnight" };
let retryAt = 0;
class Unavailable extends Error {}

function price(value: unknown) {
  return typeof value === "string" && /^\d{1,10}(?:\.\d{1,8})?$/.test(value) ? Number(value) : NaN;
}

// The 24_5 equity feed reports interval *starts*. Its 24_7 counterpart
// uses placeholder prices during equity overnight hours, even for active names.
export function parseRobinhoodSessions(payload: unknown, code: string, now: Date, span: "day" | "week" = "day"): USSessionBar[] {
  const data = payload as Record<string, unknown> | null;
  if (typeof code !== "string" || !usStockSymbolPattern.test(code) || data?.symbol !== code
    || (data.currency !== undefined && data.currency !== "USD")
    || data.interval !== "5minute" || data.span !== span || data.bounds !== "24_5"
    || !Array.isArray(data.historicals) || data.historicals.length > (span === "week" ? 2100 : 300)) {
    throw new Error("Robinhood 证券或时段口径不符");
  }
  const id = data.InstrumentID;
  if (id !== undefined && (typeof id !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)
    || data.instrument !== "https://api.robinhood.com/instruments/" + id + "/"
    || data.quote !== "https://api.robinhood.com/quotes/" + id + "/")) {
    throw new Error("Robinhood 证券标识不符");
  }
  const bars = new Map<string, USSessionBar>();
  for (const row of data.historicals) {
    if (row?.interpolated !== false || !Number.isSafeInteger(row.volume) || row.volume <= 0
      || (row.symbol !== undefined && row.symbol !== code) || (row.currency !== undefined && row.currency !== "USD")
      || typeof row.begins_at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d[05]:00Z$/.test(row.begins_at)) continue;
    const start = new Date(row.begins_at);
    const local = classifySession(start, minutes, now);
    if (!local || start.toISOString().slice(0, 19) !== row.begins_at.slice(0, 19)
      || row.session !== labels[local.session]) continue;
    const bar: USSessionBar = {
      ...local, minutes, source: span === "week" ? "Robinhood（周窗口）" : "Robinhood", at: start.toISOString(), volume: row.volume,
      open: price(row.open_price), high: price(row.high_price), low: price(row.low_price), close: price(row.close_price),
    };
    if (!validSessionBar(bar, now, code)) continue;
    const prior = bars.get(bar.at);
    if (prior && (prior.open !== bar.open || prior.high !== bar.high || prior.low !== bar.low
      || prior.close !== bar.close || prior.volume !== bar.volume)) {
      throw new Error("Robinhood 同刻量价冲突");
    }
    bars.set(bar.at, bar);
  }
  return Array.from(bars.values()).sort((a, b) => a.at.localeCompare(b.at));
}

export async function fetchRobinhoodSessions(code: string, signal: AbortSignal, now: Date, span: "day" | "week" = "day"): Promise<USSessionBar[]> {
  signal.throwIfAborted();
  if (typeof code !== "string" || !usStockSymbolPattern.test(code)) throw new Error("美股代码无效");
  if (Date.now() < retryAt) throw new Error("Robinhood 暂时限流");
  const url = "https://api.robinhood.com/marketdata/historicals/" + encodeURIComponent(code)
    + "/?interval=5minute&span=" + span + "&bounds=24_5";
  // Leave room for both recovery and the independent 1.9s Yahoo deadline.
  const deadline = createRequestDeadline(signal, span === "week" ? 2200 : 3500);
  try {
    return await deadline.run(async () => {
      const response = await fetch(url, {
        cache: "no-store", signal: deadline.signal, redirect: "manual", headers: { Accept: "application/json" },
      });
      if (!providerOk(response)) {
        if (response.status >= 500) throw new Unavailable("Robinhood 暂无可用行情");
        if (response.status === 429) {
          const delay = response.headers.get("Retry-After");
          const seconds = delay && /^\d+$/.test(delay) ? Math.max(1, Math.min(60, Number(delay))) : 15;
          retryAt = Math.max(retryAt, Date.now() + seconds * 1000);
        }
        throw new Error("Robinhood 暂无可用行情");
      }
      const body = await readProviderText(response, (span === "week" ? 640 : 128) * 1024, deadline.signal);
      return parseRobinhoodSessions(JSON.parse(body), code, now, span);
    });
  } finally { deadline.dispose(); }
}

// A different historical window can survive a transient failure of the day
// endpoint. A denial, rate limit or bad identity must never trigger a retry.
export async function fetchRobinhoodWithRecovery(code: string, signal: AbortSignal, now: Date) {
  try {
    return await fetchRobinhoodSessions(code, signal, now);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Unavailable || error instanceof TypeError
      || (error instanceof Error && error.name === "TimeoutError"))) throw error;
    return fetchRobinhoodSessions(code, signal, now, "week");
  }
}
