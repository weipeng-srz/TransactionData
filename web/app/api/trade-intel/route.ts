import { readBoundedText } from "../../lib/boundedText.ts";
import { createRequestDeadline } from "../../lib/requestDeadline.ts";
import { resolveUserKey } from "../../lib/serverIdentity.ts";
import { tradeIntelFileBytes } from "../../lib/tradeIntel.ts";
import { tradeIntelPageRows } from "../../lib/tradeIntelPage.ts";

type Bindings = { TRADE_INTEL_ACCOUNT?: string; TRADE_INTEL_ORIGIN?: string };
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const reply = (body: unknown, status: number) => Response.json(body, { status, headers });

function journalEndpoint(origin: string | undefined): URL | null {
  // Only a configured, canonical private IPv4 origin. No client-supplied URL, hostname lookup or redirect.
  if (!origin) return null;
  let url: URL;
  try { url = new URL(origin); } catch { return null; }
  if (!["https:", "http:"].includes(url.protocol) || (origin !== url.origin && origin !== url.origin + "/")) return null;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) return null;
  const [a, b] = url.hostname.split(".").map(Number);
  if (!(a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) return null;
  return new URL("/journal", url);
}

export async function readTradeIntel(
  request: Request, bindings: Bindings, identify = resolveUserKey, fetchPage: typeof fetch = fetch,
) {
  if (request.method !== "GET" || new URL(request.url).search) return reply({ error: "仅支持无参数只读查询" }, 400);
  const owner = await identify(request).catch(() => null);
  if (!owner) return reply({ error: "请先登录" }, 401);
  const endpoint = journalEndpoint(bindings.TRADE_INTEL_ORIGIN);
  if (!endpoint || bindings.TRADE_INTEL_ACCOUNT !== owner) return reply({ error: "当前账户未启用在线联查，可选择本机日志文件。" }, 404);

  const deadline = createRequestDeadline(request.signal, 10_000);
  try {
    const page = await deadline.run(() => fetchPage(endpoint, {
      method: "GET", redirect: "manual", credentials: "omit", cache: "no-store", signal: deadline.signal,
      headers: { Accept: "text/html" },
    }));
    if (page.status !== 200 || page.redirected || !/^text\/html(?:;|$)/i.test(page.headers.get("content-type") ?? "")) {
      void page.body?.cancel().catch(() => {});
      throw new Error("Unexpected journal response");
    }
    const body = await deadline.run(() => readBoundedText(page, tradeIntelFileBytes, deadline.signal, new TextDecoder("utf-8", { fatal: true })));
    if (!body?.raw) throw new Error("Missing journal");
    const observations = tradeIntelPageRows(body.raw);
    return reply({ version: 1, userId: owner, fetchedAt: new Date().toISOString(), observations }, 200);
  } catch {
    return reply({ error: "无法读取完整的 Trade Intel 日志，请核对服务连接和页面格式。" }, 502);
  } finally { deadline.dispose(); }
}

export async function GET(request: Request) {
  const { env } = await import("cloudflare:workers");
  return readTradeIntel(request, env as Bindings);
}
