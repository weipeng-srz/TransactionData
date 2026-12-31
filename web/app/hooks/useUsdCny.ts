"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { readProviderText, providerOk } from "../lib/boundedText.ts";
import { createRequestDeadline } from "../lib/requestDeadline.ts";
import { usdCnyFreshness, validUsdCny, type UsdCnyQuote } from "../lib/usdCny.ts";

type Snapshot = { quote: UsdCnyQuote | null; loading: boolean; error: string };
const initial: Snapshot = { quote: null, loading: false, error: "" };

export async function requestUsdCny(signal: AbortSignal): Promise<UsdCnyQuote> {
  const response = await fetch("/api/usd-cny", { cache: "no-store", redirect: "error", signal });
  if (!providerOk(response)) throw new Error("汇率请求失败");
  const data: unknown = JSON.parse(await readProviderText(response, 2048, signal));
  if (!validUsdCny(data, Date.now())) throw new Error("汇率校验失败");
  return data;
}

// No polling while looking at another tab, another stock or manual conversion.
// Keep the last local read through a failure, without advancing either timestamp.
export function watchUsdCny(publish: (state: Snapshot) => void, load = requestUsdCny) {
  let quote: UsdCnyQuote | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: ReturnType<typeof createRequestDeadline> | undefined;
  let stopped = false;
  function update(loading: boolean, error = "") {
    if (quote) quote = { ...quote, freshness: usdCnyFreshness(quote.quotedAt, Date.now()) };
    publish({ quote, loading, error });
  }
  function pause() {
    clearTimeout(timer);
    current?.cancel();
    current = undefined;
  }
  async function refresh() {
    if (stopped || current || document.hidden) return;
    clearTimeout(timer);
    const request = current = createRequestDeadline(undefined, 6500);
    update(true);
    try {
      const next = await request.run(() => load(request.signal));
      if (current !== request) return;
      if (quote && next.quotedAt < quote.quotedAt) throw new Error("报价时间倒退");
      quote = next;
      update(false);
    } catch {
      if (current === request) update(false, quote ? "更新失败，保留上次报价" : "汇率暂不可用");
    } finally {
      request.dispose();
      if (current === request) {
        current = undefined;
        timer = setTimeout(refresh, 60_000);
      }
    }
  }
  function visibility() {
    if (document.hidden) pause();
    else void refresh();
  }
  document.addEventListener("visibilitychange", visibility);
  void refresh();
  return { refresh, stop() {
    stopped = true;
    document.removeEventListener("visibilitychange", visibility);
    pause();
  } };
}

export function useUsdCny(enabled: boolean) {
  const [state, setState] = useState<Snapshot>(initial);
  if (!enabled && state !== initial) setState(initial);
  const watch = useRef<ReturnType<typeof watchUsdCny> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    watch.current = watchUsdCny(setState);
    return () => {
      watch.current?.stop();
      watch.current = null;
    };
  }, [enabled]);
  const refresh = useCallback(() => { void watch.current?.refresh(); }, []);
  const result = enabled ? state : initial;
  return { ...result, stale: result.quote?.freshness === "stale", refresh };
}
