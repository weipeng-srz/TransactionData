"use client";

import { useEffect, useRef, useState } from "react";
import { createRequestDeadline } from "../../lib/requestDeadline.ts";
import { createSignalOutbox } from "../../lib/signalOutbox.ts";
import type {
  MinuteReplayPage, SignalObservation, SignalTimelineFilters, SignalTimelineOverview, SignalTimelinePage,
} from "../../lib/holdingSignalTimeline";

type TimelineSync = {
  enqueue: (observations: SignalObservation[]) => void;
  retry: () => Promise<void>;
  mark: (through: number) => Promise<void>;
};

class TimelineChanged extends Error {}

async function signalRequest<T>(userId: string, signal: AbortSignal, query = "", payload?: object): Promise<T> {
  const deadline = createRequestDeadline(signal, 15_000);
  try {
    return await deadline.run(async () => {
      const response = await fetch(`/api/holding-signals?userId=${encodeURIComponent(userId)}${query}`, {
        cache: "no-store",
        signal: deadline.signal,
        ...(payload ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId, ...payload }),
        } : {}),
      });
      deadline.signal.throwIfAborted();
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 409) throw new TimelineChanged();
        throw new Error("持仓信号同步失败");
      }
      return response.json() as Promise<T>;
    });
  } finally {
    deadline.dispose();
  }
}

export function useHoldingSignalTimeline(userId: string | undefined, observations: SignalObservation[]) {
  const [snapshot, setSnapshot] = useState<{ userId: string; data: SignalTimelineOverview } | null>(null);
  const [syncError, setSyncError] = useState(false);
  const [busy, setBusy] = useState(false);
  const syncRef = useRef<TimelineSync | null>(null);

  useEffect(() => {
    if (!userId) return;
    const abort = new AbortController();
    const request = <T,>(query = "", payload?: object) =>
      signalRequest<T>(userId, abort.signal, query, payload);
    const pending: SignalObservation[] = [];
    const outbox = typeof indexedDB !== "undefined" && globalThis.crypto?.subtle
      ? createSignalOutbox(userId, payload => request("", payload), abort.signal) : null;
    let dirty = !!outbox;
    const enqueued = new Map<string, { observedAt: string; signature: string }>();
    let present = new Set<string>();
    const encoder = new TextEncoder();
    let running: Promise<void> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;

    function reportError(failed: boolean) {
      if (!abort.signal.aborted) setSyncError(failed);
    }

    async function refresh() {
      const data = await request<SignalTimelineOverview>("&overview=1");
      if (!abort.signal.aborted) setSnapshot({ userId: userId!, data });
    }

    function flush() {
      if (running) return running;
      running = (async () => {
        try {
          if (outbox) {
            dirty = false;
            try { await outbox.drain(); } catch (error) { dirty = true; throw error; }
          }
          while (pending.length && !abort.signal.aborted) {
            // Keep each series in observation order and bound the request size.
            const keys = new Set<string>();
            const batch: SignalObservation[] = [];
            let bytes = 0;
            for (const entry of pending.slice(0, 12)) {
              const key = `${entry.stockKey}:${entry.period}`;
              const size = encoder.encode(JSON.stringify(entry)).byteLength;
              if (keys.has(key) || (batch.length && bytes + size > 400 * 1024)) break;
              keys.add(key);
              batch.push(entry);
              bytes += size;
            }
            try {
              await request("", { observations: batch });
            } catch (error) {
              // Preserve the original observation and local availability, even after reconnect.
              for (const entry of batch) entry.retried = true;
              throw error;
            }
            pending.splice(0, batch.length);
          }
          await refresh();
          failures = 0;
          reportError(false);
          scheduleFlush();
        } catch {
          reportError(true);
          if (!abort.signal.aborted && (dirty || pending.length) && !timer && failures < 3) {
            timer = setTimeout(() => { timer = undefined; void flush(); }, 1000 * 2 ** failures++);
          }
        } finally {
          running = null;
        }
      })();
      return running;
    }

    function scheduleFlush() {
      if (!abort.signal.aborted && (dirty || pending.length) && !timer) {
        timer = setTimeout(() => { timer = undefined; void flush(); }, 100);
      }
    }

    function refreshOnFocus() {
      if (document.visibilityState === "visible") void flush();
    }

    syncRef.current = {
      enqueue(next) {
        const availableAt = new Date().toISOString();
        const additions: SignalObservation[] = [];
        const priorKeys = present;
        present = new Set(next.map(item => item.stockKey + ":" + item.period));
        for (const entry of next) {
          const key = `${entry.stockKey}:${entry.period}`;
          const previous = enqueued.get(key);
          if (previous && previous.observedAt >= entry.observedAt) continue;
          const signature = JSON.stringify([entry.source, entry.bars, entry.book && Math.floor(entry.book.at / 30_000)]);
          const recovered = !!previous && entry.period === "1m" && !priorKeys.has(key);
          if (!recovered && previous?.signature === signature && Date.parse(entry.observedAt) - Date.parse(previous.observedAt) < 60_000) continue;
          enqueued.set(key, { observedAt: entry.observedAt, signature });
          additions.push({ ...entry, availableAt, ...(recovered ? { recovered } : {}) });
        }
        if (outbox && additions.length) {
          dirty = true;
          void outbox.enqueue(additions).catch(() => reportError(true));
        } else pending.push(...additions);
        scheduleFlush();
      },
      retry: flush,
      async mark(through) {
        try {
          if (running) await running;
          await request("", { readThrough: through });
          await flush();
        } catch { reportError(true); }
      },
    };
    void flush();
    window.addEventListener("focus", refreshOnFocus);
    window.addEventListener("online", refreshOnFocus);
    document.addEventListener("visibilitychange", refreshOnFocus);
    const interval = window.setInterval(refreshOnFocus, 60_000);
    return () => {
      abort.abort();
      clearTimeout(timer);
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnFocus);
      window.removeEventListener("online", refreshOnFocus);
      document.removeEventListener("visibilitychange", refreshOnFocus);
      syncRef.current = null;
    };
  }, [userId]);

  useEffect(() => { syncRef.current?.enqueue(observations); }, [observations, userId]);

  const overview = snapshot?.userId === userId ? snapshot?.data ?? null : null;
  async function act(operation: "retry" | "mark") {
    const sync = syncRef.current;
    if (!sync || busy) return;
    setBusy(true);
    try {
      if (operation === "retry") await sync.retry();
      if (operation === "mark" && overview) await sync.mark(overview.revision);
    } finally {
      setBusy(false);
    }
  }
  return { overview, syncError, busy, act };
}

type TimelineWindow = { page: SignalTimelinePage; depth: number };

export type ReplayCheckpoint = { userId: string; page: MinuteReplayPage };

// Keep complete, validated pages in the mounted panel only. Ordinary timeline
// reads and CSV exports intentionally follow the latest account version.
export async function readReplayPages(
  userId: string, signal: AbortSignal, checkpoint: { current: ReplayCheckpoint | null },
  progress: (loaded: number, total: number, restarts: number) => void,
) {
  if (checkpoint.current?.userId !== userId) checkpoint.current = null;
  for (let attempt = 0; ; attempt++) {
    let page = checkpoint.current?.page;
    const seen = new Set(page?.records.map(row => row.timelineKey));
    try {
      do {
        const cursor = page?.next ? "&" + new URLSearchParams({ before: page.next, version: page.version }) : "";
        const part = await signalRequest<MinuteReplayPage>(userId, signal, "&scope=all&period=1m&replay=1" + cursor);
        signal.throwIfAborted();
        if (page && (part.version !== page.version || part.total !== page.total)) throw new TimelineChanged();
        if (!part.version || !Number.isSafeInteger(part.total) || part.total < 0 || !Array.isArray(part.records)
          || (part.next !== null && (!part.next || part.next !== part.records.at(-1)?.timelineKey))
          || (!part.records.length && part.total)) throw new Error("回放分页或游标无效，请重试。");
        let prior = page?.next;
        for (const row of part.records) {
          if (!row.timelineKey || row.record?.period !== "1m" || seen.has(row.timelineKey)
            || (prior && row.timelineKey >= prior)) throw new Error("回放记录重复或乱序，请重试。");
          seen.add(row.timelineKey);
          prior = row.timelineKey;
        }
        if (part.next ? seen.size >= part.total : seen.size !== part.total) throw new Error("信号记录未读全，请重试。");
        page = { ...part, books: [...(page?.books ?? []), ...(part.books ?? [])], records: page ? page.records.concat(part.records) : part.records };
        checkpoint.current = page.next ? { userId, page } : null;
        progress(page.records.length, page.total, attempt);
      } while (page.next);
      return page;
    } catch (reason) {
      if (!(reason instanceof TimelineChanged)) throw reason;
      checkpoint.current = null;
      if (attempt >= 2) throw new Error("信号记录多次更新，未取得同一版本的全部记录。请稍后重试。");
    }
  }
}

export async function readSignalPages(
  userId: string, filters: SignalTimelineFilters, signal: AbortSignal, depth: number, previous?: TimelineWindow,
  onProgress?: (loaded: number, total: number, restarts: number) => void,
): Promise<TimelineWindow> {
  const query = `&${new URLSearchParams(filters)}`;
  // A write can alter a prior row and its neighbour's reversal. Use one version
  // across the window, including export, and rebuild if a concurrent write wins.
  for (let attempt = 0; ; attempt++) {
    try {
      const head = await signalRequest<SignalTimelinePage>(userId, signal, query);
      const retained = previous?.page.version === head.version && previous.page.reviewedAt === head.reviewedAt && previous.depth <= depth
        ? previous : undefined;
      const start = retained?.page ?? head;
      const records = [...start.records];
      let next = start.next;
      let loaded = retained?.depth ?? 1;
      onProgress?.(records.length, head.total, attempt);
      while (next && loaded < depth) {
        const suffix = new URLSearchParams({ version: head.version, before: next });
        const page = await signalRequest<SignalTimelinePage>(userId, signal, `${query}&${suffix}`);
        if (page.version !== head.version) throw new TimelineChanged();
        if (page.next === next || !page.records.length) throw new Error("信号分页未返回更多记录，请重试。");
        records.push(...page.records);
        next = page.next;
        loaded++;
        onProgress?.(records.length, head.total, attempt);
      }
      if (!next && records.length !== head.total) throw new Error("信号记录未读全，请重试。");
      return { page: { ...head, records, next }, depth: loaded };
    } catch (reason) {
      if (!(reason instanceof TimelineChanged)) throw reason;
      if (attempt >= 2) throw new Error("读取时信号记录多次更新，未取得同一版本的全部记录。请稍后重试。");
      previous = undefined;
    }
  }
}

export function useSignalTimelinePages(
  userId: string | undefined, filters: SignalTimelineFilters, open: boolean, overview: SignalTimelineOverview | null,
) {
  const key = JSON.stringify([userId, filters]);
  const [requested, setRequested] = useState({ key, depth: 1 });
  const [result, setResult] = useState<{ key: string; window: TimelineWindow } | null>(null);
  const [failedKey, setFailedKey] = useState("");
  const [retry, setRetry] = useState(0);
  const latest = useRef<typeof result>(null);
  const depth = requested.key === key ? requested.depth : 1;
  useEffect(() => {
    if (!userId || !open) return;
    const controller = new AbortController();
    const previous = latest.current?.key === key ? latest.current.window : undefined;
    void readSignalPages(userId, filters, controller.signal, depth, previous).then((window) => {
      if (controller.signal.aborted) return;
      const entry = { key, window };
      latest.current = entry;
      setResult(entry);
      setFailedKey("");
    }).catch(() => { if (!controller.signal.aborted) setFailedKey(key); });
    return () => controller.abort();
  }, [userId, open, filters, key, depth, retry, overview]);

  const current = result?.key === key ? result.window : null;
  return {
    page: current?.page ?? null,
    loading: failedKey !== key && (!current || (!!current.page.next && current.depth < depth)),
    failed: failedKey === key,
    older: () => setRequested({ key, depth: depth + 1 }),
    retry: () => setRetry((value) => value + 1),
  };
}
