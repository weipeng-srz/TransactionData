// One-shot hand-off of the exact public CSV. No storage, no opener and no file contents in the URL.
export function openTradePivot(code?: string, csv?: string, stale = false) {
  const url = new URL("/trade-pivot", window.location.origin);
  if (code) url.searchParams.set("code", code);
  if (csv && typeof BroadcastChannel !== "undefined") {
    const key = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join("");
    const channel = new BroadcastChannel("l1-" + key);
    const expiry = window.setTimeout(() => channel.close(), 30_000);
    channel.onmessage = ({ data }) => {
      if (data !== "ready") return;
      channel.postMessage({ csv, stale });
      window.clearTimeout(expiry);
      channel.close();
    };
    url.hash = key;
  }
  window.open(url.href, "_blank", "noopener");
}

export function receiveTradePivot(key: string, signal: AbortSignal) {
  return new Promise<{ csv: string; stale: boolean }>((resolve, reject) => {
    if (!/^[a-f0-9]{32}$/.test(key) || typeof BroadcastChannel === "undefined") {
      reject(new Error("此页面无法接收原始切片，请选择获取行情或导入 CSV。"));
      return;
    }
    const channel = new BroadcastChannel("l1-" + key);
    const cleanup = () => {
      window.clearTimeout(expiry);
      signal.removeEventListener("abort", cancel);
      channel.close();
    };
    const cancel = () => { cleanup(); reject(signal.reason); };
    const expiry = window.setTimeout(() => {
      cleanup();
      reject(new Error("原始切片已失效，请重新获取或导入 CSV。"));
    }, 5000);
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    channel.onmessage = ({ data }) => {
      if (typeof data?.csv !== "string" || typeof data.stale !== "boolean") return;
      cleanup();
      resolve(data);
    };
    channel.postMessage("ready");
  });
}
