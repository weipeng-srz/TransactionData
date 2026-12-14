/** A request-scoped deadline that also settles work whose provider ignores abort. */
export function createRequestDeadline(parentSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) forwardAbort();
  else parentSignal?.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("请求超时，请重试", "TimeoutError")), timeoutMs);

  return {
    signal: controller.signal,
    cancel() { controller.abort(new DOMException("请求已结束", "AbortError")); },
    run<T>(work: () => Promise<T>): Promise<T> {
      const signal = controller.signal;
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => { cleanup(); reject(signal.reason); };
        const cleanup = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return work();
        }).then((value) => {
          cleanup();
          if (signal.aborted) reject(signal.reason);
          else resolve(value);
        }, (reason) => { cleanup(); reject(reason); });
      });
    },
    dispose() {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", forwardAbort);
    },
  };
}
