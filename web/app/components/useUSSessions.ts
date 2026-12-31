"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { providerOk, readBoundedText } from "../lib/boundedText.ts";
import { createRequestDeadline } from "../lib/requestDeadline.ts";
import { usStockSymbolPattern } from "../lib/security.ts";
import { civilMinute, latestPeriods, validSessionBar } from "../lib/usSessionClock.ts";
import { sessionNames, type USSession, type USSessionData } from "../lib/usSessionTypes.ts";

type SessionView = USSessionData & { retained?: Partial<Record<USSession, string>> };
type SessionState = { code: string; data: SessionView | null; loading: boolean; error: string };
const invalid = "时段行情未通过核验，请刷新重试。";
const timeout = "时段行情请求超时，请稍后重试。";

// The panel is a separate reader. Never feed display bars into the regular
// minute cache, which has a different clock and signal eligibility rules.
async function readUSSessionData(code: string, signal: AbortSignal): Promise<USSessionData> {
  const response = await fetch("/api/us-sessions?code=" + encodeURIComponent(code), {
    cache: "no-store", signal, redirect: "error", headers: { Accept: "application/json" },
  });
  if (!providerOk(response)) throw new Error(response.status === 504 ? timeout : "时段行情暂不可用，请稍后重试。");
  const body = await readBoundedText(response, 1024 * 1024, signal, new TextDecoder("utf-8", { fatal: true }));
  if (!body?.raw) throw new Error(invalid);
  const data: USSessionData = JSON.parse(body.raw);
  if (data?.code !== code || typeof data.asOf !== "string" || !Array.isArray(data.bars) || data.bars.length > 1500
    || !Array.isArray(data.issues) || data.issues.length > 32
    || data.issues.some(item => typeof item !== "string" || item.length > 512)) throw new Error(invalid);
  const asOf = new Date(data.asOf);
  if (!(asOf.valueOf() <= Date.now()) || asOf.toISOString() !== data.asOf.replace(/(:\d\d)Z$/, "$1.000Z")) throw new Error(invalid);
  const periods = latestPeriods(asOf);
  const sources = new Map<string, string>();
  let end = 0;
  for (const bar of data.bars) {
    if (!validSessionBar(bar, asOf, code) || Date.parse(bar.at) < end || bar.minutes !== 5) throw new Error(invalid);
    const start = civilMinute(bar.date, bar.time), period = periods.get(bar.session);
    if (!period || start % 5 || start < period.start || start + 5 > period.end
      || (sources.has(bar.session) && sources.get(bar.session) !== bar.source)) throw new Error(invalid);
    sources.set(bar.session, bar.source);
    end = Date.parse(bar.at) + bar.minutes * 60_000;
  }
  if ("retained" in data || (data.unavailable !== undefined && (!Array.isArray(data.unavailable)
    || data.unavailable.length > 4 || data.unavailable.some(key => typeof key !== "string"
      || !Object.hasOwn(sessionNames, key) || sources.has(key))))) throw new Error(invalid);
  return data;
}

// A partial outage may hide an entire venue while other feeds keep working.
// Never roll the age forward, carry a prior trading session or overwrite an
// authoritative empty response. This view lives only in the expanded panel.
function retainUnavailable(next: USSessionData, prior: SessionView | null): SessionView {
  if (!next.unavailable?.length || prior?.code !== next.code) return next;
  const periods = latestPeriods(new Date(next.asOf));
  const retained: Partial<Record<USSession, string>> = {};
  const bars = [...next.bars];
  for (const key of new Set(next.unavailable)) {
    const stamp = prior.retained?.[key] ?? prior.asOf;
    const period = periods.get(key);
    if (!period || Date.parse(next.asOf) - Date.parse(stamp) > 180_000) continue;
    const old = prior.bars.filter(bar => bar.session === key && civilMinute(bar.date, bar.time) >= period.start);
    if (old.length) {
      retained[key] = stamp;
      bars.push(...old);
    }
  }
  if (bars.length === next.bars.length) return next;
  bars.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { ...next, bars, retained };
}

/** One outstanding fetch and one retry timer per expanded panel. */
export function watchUSSessions(code: string, publish: (state: SessionState) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: ReturnType<typeof createRequestDeadline> | undefined;
  let disposed = false;
  let data: SessionView | null = null;

  function pause() {
    clearTimeout(timer);
    active?.cancel();
    active = undefined;
  }

  async function refresh() {
    if (disposed || document.hidden || active) return;
    clearTimeout(timer);
    const request = active = createRequestDeadline(undefined, 15_000);
    publish({ code, data, loading: true, error: "" });
    try {
      const next = await request.run(() => readUSSessionData(code, request.signal));
      if (request !== active) return;
      if (data && Date.parse(next.asOf) < Date.parse(data.asOf)) throw new Error(invalid);
      data = retainUnavailable(next, data);
      publish({ code, data, loading: false, error: "" });
    } catch (error) {
      if (request !== active) return;
      const message = error instanceof Error ? error.message : "";
      const text = request.signal.aborted || message === timeout ? timeout
        : message === invalid || error instanceof SyntaxError ? invalid : "时段行情暂不可用，请稍后重试。";
      publish({ code, data, loading: false, error: text });
    } finally {
      request.dispose();
      if (request === active) {
        active = undefined;
        if (!document.hidden) timer = setTimeout(refresh, 60_000);
      }
    }
  }

  const visibility = () => { if (document.hidden) pause(); else void refresh(); };
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("online", refresh);
  void refresh();
  return {
    retry: refresh,
    dispose() {
      disposed = true;
      pause();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", refresh);
    },
  };
}

export function useUSSessions(code: string, enabled: boolean) {
  const [state, setState] = useState<SessionState>();
  const current = useRef<ReturnType<typeof watchUSSessions> | null>(null);
  const valid = usStockSymbolPattern.test(code);
  useEffect(() => {
    if (!enabled || !valid) return;
    const watcher = watchUSSessions(code, setState);
    current.current = watcher;
    return () => {
      current.current = null;
      watcher.dispose();
    };
  }, [enabled, code, valid]);
  const retry = useCallback(() => { void current.current?.retry(); }, []);
  // A new symbol renders before effect cleanup. Never expose its predecessor.
  const visible = enabled && valid && state?.code === code ? state : null;
  return { data: visible?.data ?? null, loading: visible?.loading ?? (enabled && valid),
    error: enabled && !valid ? "美股代码无效。" : visible?.error ?? "", retry };
}
