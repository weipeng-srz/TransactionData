// The caller owns one deadline covering both the fetch and the entire body.
// Count the incoming bytes before decoding, even when Content-Length is absent.
export async function readBoundedText(message: Request | Response, limit: number, signal: AbortSignal, decoder: TextDecoder) {
  if (Number(message.headers.get("Content-Length")) > limit || signal.aborted) {
    void message.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    return null;
  }
  const reader = message.body?.getReader();
  if (!reader) return { raw: "", bytes: 0 };
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let bytes = 0;
    let raw = "";
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      bytes += value?.byteLength ?? 0;
      if (bytes > limit) {
        cancel();
        return null;
      }
      try {
        raw += decoder.decode(value, { stream: !done });
      } catch {
        // Invalid UTF-8 is malformed JSON. Never silently insert replacement
        // characters into an account draft. Transport errors still reject.
        cancel();
        return { raw: "", bytes };
      }
      if (done) return { raw, bytes };
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export async function readProviderText(response: Response, limit: number, signal: AbortSignal, encoding = "utf-8") {
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(encoding); }
  catch { decoder = new TextDecoder(); }
  const result = await readBoundedText(response, limit, signal, decoder);
  if (!result) throw new Error("行情源响应过大，超过安全上限");
  return result.raw;
}

// Release failed HTTP responses before starting a fallback or retry.
export function providerOk(response: Response) {
  if (!response.ok) void response.body?.cancel().catch(() => {});
  return response.ok;
}
