import { createRequestDeadline } from "./requestDeadline.ts";

// Limit only the wait for headers. The caller still owns the overall deadline,
// body size, symbol checks and parsing. A received response is never retried.
export async function dailyResponse(input: string | URL, init: RequestInit & { signal: AbortSignal },
  mode: "primary" | "supplement" = "primary") {
  const first = createRequestDeadline(init.signal, mode === "primary" ? 6_000 : 1_500);
  try {
    // Disposing the header timer must not detach the body from its owner.
    const signal = AbortSignal.any([init.signal, first.signal]);
    return await first.run(() => fetch(input, { ...init, signal }));
  } catch (error) {
    init.signal.throwIfAborted();
    if (mode !== "primary" || !first.signal.aborted || first.signal.reason?.name !== "TimeoutError") throw error;
  } finally {
    first.dispose();
  }
  // Cancel the stalled connection before starting a single new request.
  return fetch(input, init);
}
