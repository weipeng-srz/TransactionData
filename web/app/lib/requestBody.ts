import { readBoundedText } from "./boundedText.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import type { StockMarket } from "./security.ts";

// workerd can reset a reused HTTP/1.1 socket when a handler replies before
// consuming a rejected request. Only discard small, declared bodies for a
// short grace period. Never buffer, decode or admit the payload.
async function discardRejectedBody(body: ReadableStream<Uint8Array>, declared: number, signal: AbortSignal) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const timer = setTimeout(cancel, 100);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let bytes = 0;
    while (bytes < declared) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
    }
    if (bytes > declared) cancel();
  } catch {
    // A transport failure cannot make a rejected payload valid.
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

// Count wire bytes, including JSON escapes. The account endpoint separately
// budgets the decoded value. A client can omit Content-Length or stall mid-chunk.
export async function readRequestBody(request: Request, limit: number, timeoutMs = 10_000) {
  const deadline = createRequestDeadline(request.signal, timeoutMs);
  try {
    const declared = Number(request.headers.get("Content-Length"));
    const body = request.body;
    if (body && Number.isSafeInteger(declared) && declared > limit && declared <= 1024 * 1024) {
      await deadline.run(() => discardRejectedBody(body, declared, deadline.signal));
      return null;
    }
    return await deadline.run(() => readBoundedText(request, limit, deadline.signal, new TextDecoder("utf-8", { fatal: true })));
  } finally { deadline.dispose(); }
}

export async function readStockRequest(request: Request, market: StockMarket, limit = 4096): Promise<Record<string, unknown>> {
  const body = await readRequestBody(request, limit).catch(() => { throw new Error("请求读取失败，请重试"); });
  if (!body) throw new Error("请求内容过大");
  let parsed: unknown;
  try { parsed = JSON.parse(body.raw); } catch { throw new Error("请求内容不是有效的 JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("请求内容无效");
  const input = parsed as Record<string, unknown>;
  // Provider normalizers accept scalar strings and numbers for compatibility.
  // Reject arrays, booleans and objects before String()/Number() can coerce them.
  for (const field of ["code", "query", "days", "limit", "previousClose", "date", "name", "through"]) {
    const value = input[field];
    if (value != null && typeof value !== "string" && typeof value !== "number") throw new Error("证券请求参数格式无效");
  }
  for (const field of ["multiple", "includeMinuteFallback"]) {
    if (field in input && typeof input[field] !== "boolean") throw new Error("请求选项必须为布尔值");
  }
  if ((input.market !== undefined && input.market !== market)
    || (input.currency !== undefined && input.currency !== (market === "CN" ? "CNY" : "USD"))) {
    throw new Error("请求市场或币种与行情接口不一致");
  }
  return input;
}

export function hasDuplicateParameters(params: URLSearchParams) {
  const names = new Set<string>();
  for (const name of params.keys()) {
    if (names.has(name)) return true;
    names.add(name);
  }
  return false;
}
