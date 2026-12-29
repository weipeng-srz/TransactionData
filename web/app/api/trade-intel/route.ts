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
  const checkOnly = request.method === "HEAD";
  const fail = (status: number, error: string) => checkOnly ? new Response(null, { status, headers }) : reply({ error }, status);
  if ((!checkOnly && request.method !== "GET") || new URL(request.url).search) return fail(400, "仅支持无参数只读查询");
  const owner = await identify(request).catch(() => null);
  if (!owner) return fail(401, "请先登录");
  const endpoint = journalEndpoint(bindings.TRADE_INTEL_ORIGIN);
  if (!endpoint || bindings.TRADE_INTEL_ACCOUNT !== owner) return fail(404, "当前账户未启用在线联查，可选择本机日志文件。");
  // An authorized binding check never reads a journal or exposes the private endpoint.
  if (checkOnly) return new Response(null, { status: 204, headers });

  const deadline = createRequestDeadline(request.signal, 10_000);
  let failure = "Trade Intel 连接失败，请核对本机服务和网络。";
  try {
    const page = await deadline.run(() => fetchPage(endpoint, {
      method: "GET", redirect: "manual", credentials: "omit", cache: "no-store", signal: deadline.signal,
      headers: { Accept: "text/html" },
    }));
    if (page.status !== 200 || page.redirected || !/^text\/html(?:;|$)/i.test(page.headers.get("content-type") ?? "")) {
      void page.body?.cancel().catch(() => {});
      return fail(502, "Trade Intel 未返回可用的日志页面，请核对服务地址与访问权限。");
    }
    failure = "Trade Intel 日志读取失败，请核对 UTF-8 编码和 2 MiB 大小限制。";
    const body = await deadline.run(() => readBoundedText(page, tradeIntelFileBytes, deadline.signal, new TextDecoder("utf-8", { fatal: true })));
    if (!body?.raw) throw new Error("Missing journal");
    failure = "Trade Intel 日志未通过完整性检查，请核对页面格式、证券信息及记录数量。";
    const observations = tradeIntelPageRows(body.raw);
    return reply({ version: 1, userId: owner, fetchedAt: new Date().toISOString(), observations }, 200);
  } catch {
    return fail(502, deadline.signal.aborted ? "Trade Intel 联查超时或已取消。" : failure);
  } finally { deadline.dispose(); }
}

export async function GET(request: Request) {
  const { env } = await import("cloudflare:workers");
  return readTradeIntel(request, env as Bindings);
}

export async function HEAD(request: Request) {
  const { env } = await import("cloudflare:workers");
  return readTradeIntel(request, env as Bindings);
}
