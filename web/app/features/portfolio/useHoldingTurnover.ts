"use client";

import { useEffect, useRef, useState } from "react";
import type { HoldingTurnoverReading, HoldingTurnoverReport } from "../../lib/holdingTurnover";
import { createRequestDeadline } from "../../lib/requestDeadline";
import type { StockMarket } from "../../lib/security";

type Result = { key: string; reading?: HoldingTurnoverReading; error: string; pending: boolean };

export function useHoldingTurnover<T extends HTMLElement>(code: string, market: StockMarket, date: string, peers = false) {
  const node = useRef<T | null>(null);
  const request = useRef<(() => void) | null>(null);
  const [result, setResult] = useState<Result>();
  const covered = market === "CN" && /^[036]\d{5}$/.test(code);
  const key = [market, code, date, peers].join(":");

  useEffect(() => {
    const element = node.current;
    if (!covered || !element) return;
    const controller = new AbortController();
    let pending = false;
    let visible = typeof IntersectionObserver === "undefined";
    const refresh = async () => {
      if (pending || document.hidden || controller.signal.aborted) return;
      pending = true;
      setResult((prev) => ({ key, reading: prev?.key === key ? prev.reading : undefined, error: "", pending: true }));
      // The peer report can require two serial directory calls, followed by the index.
      const deadline = createRequestDeadline(controller.signal, peers ? 20_000 : 8_000);
      try {
        const params = new URLSearchParams({ code });
        if (!peers) params.set("scope", "amount");
        const reading = await deadline.run(async () => {
          const response = await fetch(`/api/holding-turnover?${params}`, { cache: "no-store", signal: deadline.signal });
          if (!response.ok) throw new Error();
          return await response.json() as HoldingTurnoverReading;
        });
        if (controller.signal.aborted) return;
        if (!reading.turnover) throw new Error();
        if (date && reading.turnover.date !== date) {
          const error = reading.turnover.date ? `量能交易日 ${reading.turnover.date} 与目标日 ${date} 不一致` : "交易日历不完整";
          setResult({ key, pending: false, error });
        } else if (reading.turnoverFailed) {
          setResult((prev) => ({ key, pending: false, error: reading.turnoverError || "同刻量额拉取失败",
            reading: prev?.key === key && prev.reading?.turnover.time ? prev.reading : reading }));
        } else {
          setResult({ key, pending: false, error: "", reading });
        }
      } catch {
        if (!controller.signal.aborted) {
          const error = deadline.signal.reason?.name === "TimeoutError" ? "同刻行情请求超时" : "同刻行情拉取失败";
          setResult((prev) => ({ key, pending: false, error, reading: prev?.key === key ? prev.reading : undefined }));
        }
      } finally {
        deadline.dispose();
        pending = false;
      }
    };
    request.current = refresh;
    const onVisible = () => { if (visible) void refresh(); };
    const observer = visible ? null : new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      onVisible();
    }, { rootMargin: "150px" });
    observer?.observe(element);
    const frame = window.requestAnimationFrame(onVisible);
    const timer = window.setInterval(onVisible, peers ? 300_000 : 60_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      request.current = null;
      observer?.disconnect();
      window.cancelAnimationFrame(frame);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key, code, covered, date, peers]);

  const current = result?.key === key ? result : null;
  const reading = current?.reading;
  return {
    node, covered, reading, report: peers ? reading as HoldingTurnoverReport | undefined : undefined,
    pending: current?.pending ?? false, error: current?.error,
    retry: () => request.current?.(),
  };
}
