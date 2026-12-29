"use client";

import { useEffect, useRef, useState } from "react";
import type { HoldingTurnoverReading, HoldingTurnoverReport, TurnoverFreshness } from "../../lib/holdingTurnover";
import { createRequestDeadline } from "../../lib/requestDeadline";
import type { StockMarket } from "../../lib/security";

type Reading = HoldingTurnoverReading & { freshness?: TurnoverFreshness };
type Result = { key: string; reading?: Reading; error: string; pending: boolean };

function freshnessLabel(freshness?: TurnoverFreshness) {
  if (!freshness?.expectedTime) return "";
  const origin = freshness.origin === "monitor" ? "后台预热" : "行情直取";
  const expiry = freshness.validUntil && new Date(freshness.validUntil).toLocaleTimeString("zh-CN",
    { timeZone: "Asia/Shanghai", hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
  if (expiry) return origin + (expiry === "00:00" ? " · 收盘截点" : ` · ${expiry} 前有效`);
  return origin + (freshness.status === "partial" ? " · 部分指标缺数" : ` · 应到 ${freshness.expectedTime}`);
}

export function useHoldingTurnover<T extends HTMLElement>(code: string, market: StockMarket, date: string, peers = false) {
  const node = useRef<T | null>(null);
  const request = useRef<(() => void) | null>(null);
  const [result, setResult] = useState<Result>();
  const covered = market === "CN" && /^(?!399)[036]\d{5}$/.test(code);
  const key = [market, code, date, peers].join(":");

  useEffect(() => {
    const element = node.current;
    if (!covered || !element) return;
    const controller = new AbortController();
    let pending = false;
    let nextAuto = 0;
    let visible = typeof IntersectionObserver === "undefined";
    const refresh = async (force = false) => {
      const requestedAt = Date.now();
      if (pending || document.hidden || controller.signal.aborted || (!force && requestedAt < nextAuto)) return;
      pending = true;
      nextAuto = requestedAt + 60_000;
      setResult((prev) => ({ key, reading: prev?.key === key ? prev.reading : undefined, error: "", pending: true }));
      // The peer report can require two serial directory calls, followed by the index.
      const deadline = createRequestDeadline(controller.signal, peers ? 20_000 : 8_000);
      try {
        const params = new URLSearchParams({ code });
        if (!peers) params.set("scope", "amount");
        const reading = await deadline.run(async () => {
          const response = await fetch(`/api/holding-turnover?${params}`, { cache: "no-store", signal: deadline.signal });
          if (!response.ok) throw new Error();
          return await response.json() as Reading;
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
          const expiry = Date.parse(reading.freshness?.validUntil ?? "");
          const crossedCutoff = expiry > requestedAt && expiry <= Date.now();
          if (expiry > requestedAt && !("industryFailed" in reading && reading.industryFailed)) nextAuto = expiry;
          setResult((prev) => {
            const prior = prev?.key === key ? prev.reading : undefined;
            if (prior && prior.turnover.date === reading.turnover.date && prior.turnover.time > reading.turnover.time) {
              return { key, pending: false, error: "量能截点倒退，保留上次数据", reading: prior };
            }
            return { key, pending: false, error: crossedCutoff ? "截点已过，等待自动更新" : "", reading };
          });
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
    request.current = () => refresh(true);
    const onVisible = () => { if (visible) void refresh(); };
    const observer = visible ? null : new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      onVisible();
    }, { rootMargin: "150px" });
    observer?.observe(element);
    const frame = window.requestAnimationFrame(onVisible);
    const timer = window.setInterval(onVisible, 15_000);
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
    freshness: freshnessLabel(reading?.freshness),
    pending: current?.pending ?? false, error: current?.error,
    retry: () => request.current?.(),
  };
}
