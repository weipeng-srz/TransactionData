"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { equitySessionClose } from "../../lib/equitySessions.ts";
import { exchangeClock, rechecksCnClose, unresolvedQuoteConflict, type QuoteCheckStamp } from "../../lib/quoteEvidence.ts";
import type { QuoteCrossCheck } from "../../lib/quoteCrossCheck.ts";
import { isUSStockSymbol, normalizeUSSymbol } from "../../lib/security.ts";
import { freshObservationClock } from "../../lib/tradingJournal.ts";

export type ReviewQuoteEntry = { market: "CN" | "US"; code: string };
export type ReviewQuote = { price: number; updatedAt: string; asOfDate: string; asOfTime?: string; dailyClose?: true; stale?: true };
type QuoteResponse = { code?: unknown; price?: unknown; date?: unknown; time?: unknown; source?: unknown; quoteKind?: unknown; fetchedAt?: unknown; error?: unknown; crossCheck?: QuoteCrossCheck };

type ReviewConflictStamp = QuoteCheckStamp & { capturedAt?: number };

class ReviewQuoteConflict extends Error {
  stamp: ReviewConflictStamp;
  constructor(stamp: ReviewConflictStamp) {
    super("多源报价冲突");
    this.stamp = stamp;
  }
}

export function uniqueReviewQuoteEntries(entries: ReviewQuoteEntry[]): ReviewQuoteEntry[] {
  const unique = new Map<string, ReviewQuoteEntry>();
  for (const entry of entries) {
    const code = entry.market === "US"
      ? normalizeUSSymbol(entry.code)
      : String(entry.code).trim().replace(/^(?:sh|sz)/i, "").replace(/\.(?:sh|sz)$/i, "");
    if (entry.market === "US" ? !isUSStockSymbol(code) : !/^\d{6}$/.test(code)) continue;
    unique.set(`${entry.market}:${code}`, { market: entry.market, code });
  }
  return [...unique.values()].sort((left, right) => `${left.market}:${left.code}`.localeCompare(`${right.market}:${right.code}`));
}

export function reviewQuoteFromResponse(entry: ReviewQuoteEntry, snapshot: QuoteResponse): ReviewQuote {
  if (snapshot.code !== entry.code) throw new Error("行情股票代码不匹配");
  if (typeof snapshot.price !== "number" || !Number.isFinite(snapshot.price) || snapshot.price <= 0) {
    throw new Error("行情未返回有效价格");
  }
  const date = snapshot.date ?? "";
  const time = snapshot.time ?? "";
  if (typeof date !== "string" || (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date))) {
    throw new Error("行情日期无效");
  }
  if (typeof time !== "string" || (time && !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time))) {
    throw new Error("行情时间无效");
  }
  const fetchedAt = typeof snapshot.fetchedAt === "string" && snapshot.fetchedAt ? new Date(snapshot.fetchedAt) : null;
  if (snapshot.fetchedAt != null && snapshot.fetchedAt !== "" && (!fetchedAt || !Number.isFinite(fetchedAt.valueOf()))) {
    throw new Error("行情采集时间无效");
  }
  const now = new Date();
  const received = exchangeClock(entry.market, fetchedAt && fetchedAt < now ? fetchedAt : now);
  const normalizedTime = time.length === 5 ? time + ":00" : time;
  if (date > received.date || (date === received.date && normalizedTime > received.time)) {
    throw new Error("行情时间晚于采集时点");
  }
  if (snapshot.crossCheck?.status === "conflict") {
    throw new ReviewQuoteConflict({ date, time: normalizedTime, quoteKind: entry.market === "US" ? "delayed" : undefined,
      capturedAt: fetchedAt?.valueOf(), crossCheck: { status: "conflict" } });
  }
  const dailyClose = snapshot.quoteKind === "daily-close" || (snapshot.quoteKind == null && /日\s*K/.test(String(snapshot.source)));
  let updatedAt = "行情时间未提供";
  if (entry.market === "CN" && date) {
    updatedAt = `${date}${time ? ` ${time}` : ""} 北京时间`;
  } else if (entry.market === "US" && dailyClose && date) {
    updatedAt = `${date}${time ? ` ${time}` : ""} 美东收盘`;
  } else if (entry.market === "US" && snapshot.quoteKind === "daily-bar" && date) {
    updatedAt = `${date} 日 K 备用价 · 美东时间`;
  } else if (entry.market === "US" && snapshot.quoteKind === "delayed" && date && time) {
    updatedAt = `${date} ${time} 美东时间 · 延时报价`;
  } else if (entry.market === "US") {
    updatedAt = fetchedAt && fetchedAt <= now
      ? `延时报价 · 获取于 ${fetchedAt.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })} 北京时间`
      : "延时报价 · 行情时间未提供";
  }
  const quote: ReviewQuote = { price: snapshot.price, updatedAt, asOfDate: date };
  if (date && dailyClose) quote.dailyClose = true;
  if (date && time && !dailyClose && snapshot.quoteKind !== "daily-bar" && (entry.market === "CN" || snapshot.quoteKind === "delayed")) {
    quote.asOfTime = normalizedTime;
  }
  return quote;
}

/** Check again at the instant of adoption, even if a refresh has not fired. */
export function currentObservationQuote(quote: ReviewQuote | undefined, market: "CN" | "US", now = new Date(), journalDate?: string) {
  if (!quote?.asOfTime || quote.stale || quote.dailyClose || !(quote.price > 0 && Number.isFinite(quote.price))) return undefined;
  if (journalDate !== undefined && exchangeClock("CN", now).date !== journalDate) return undefined;
  return freshObservationClock(market, quote.asOfDate, quote.asOfTime, now) ? quote : undefined;
}

export async function loadReviewQuotes(
  entries: ReviewQuoteEntry[],
  { signal, onQuote, onFailure, previous, conflicts, fetchImpl = fetch, timeoutMs = 25_000 }: {
    signal: AbortSignal;
    onQuote: (key: string, quote: ReviewQuote) => void;
    onFailure?: (key: string) => void;
    previous?: Readonly<Record<string, ReviewQuote>>;
    conflicts?: Map<string, ReviewConflictStamp>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<string[]> {
  const queue = uniqueReviewQuoteEntries(entries);
  const failed: string[] = [];
  let cursor = 0;
  async function worker() {
    while (!signal.aborted && cursor < queue.length) {
      const entry = queue[cursor++];
      const key = `${entry.market}:${entry.code}`;
      const controller = new AbortController();
      let cancel: () => void = () => {};
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => {
          controller.abort();
          reject(new DOMException("行情请求已取消或超时", "AbortError"));
        };
      });
      signal.addEventListener("abort", cancel, { once: true });
      const timeout = setTimeout(cancel, timeoutMs);
      try {
        const snapshot = await Promise.race([
          (async () => {
            const response = await fetchImpl(entry.market === "US" ? "/api/us-stock-realtime" : "/api/realtime-market", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ code: entry.code }),
              cache: "no-store",
              signal: controller.signal,
            });
            const body = await response.json() as QuoteResponse;
            if (!response.ok) throw new Error(String(body?.error || "行情获取失败"));
            if (!body || typeof body !== "object") throw new Error("行情响应无效");
            return body;
          })(),
          cancelled,
        ]);
        const quote = reviewQuoteFromResponse(entry, snapshot);
        const pending = conflicts?.get(key);
        const stamp: QuoteCheckStamp = { date: quote.asOfDate, time: quote.asOfTime ?? "",
          quoteKind: entry.market === "US" ? "delayed" : undefined, crossCheck: snapshot.crossCheck };
        if (unresolvedQuoteConflict(pending, stamp) || (pending?.capturedAt && pending.date === stamp.date
          && !(Date.parse(String(snapshot.fetchedAt)) >= pending.capturedAt))) throw new Error("多源报价冲突尚待核验");
        const last = pending ? { asOfDate: pending.date, asOfTime: pending.time, dailyClose: false } : previous?.[key];
        if (last && quote.asOfDate < last.asOfDate) throw new Error("行情日期倒退");
        if (last && quote.asOfDate === last.asOfDate && !quote.dailyClose) {
          // A daily close has no source time. Only a print at the verified
          // session close (including short sessions) can replace it that day.
          if (last.dailyClose && (!quote.asOfTime || quote.asOfTime !== equitySessionClose(entry.market, quote.asOfDate))) {
            throw new Error("收盘价不可被较早的报价覆盖");
          }
          if (last.asOfTime && (!quote.asOfTime || quote.asOfTime < last.asOfTime)
            && !rechecksCnClose(last.asOfTime, stamp)) throw new Error("行情时点倒退");
        }
        if (!signal.aborted && !controller.signal.aborted) {
          conflicts?.delete(key);
          onQuote(key, quote);
        }
      } catch (error) {
        if (!signal.aborted) {
          if (error instanceof ReviewQuoteConflict) conflicts?.set(key, error.stamp);
          failed.push(key);
          onFailure?.(key);
        }
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => worker()));
  return failed;
}

export function useReviewQuotes(entries: ReviewQuoteEntry[]): {
  quotes: Record<string, ReviewQuote>;
  loading: boolean;
  error: string;
  refresh: () => void;
} {
  const [quotes, setQuotes] = useState<Record<string, ReviewQuote>>({});
  const latest = useRef(quotes);
  const conflicts = useRef(new Map<string, ReviewConflictStamp>());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const signature = JSON.stringify(uniqueReviewQuoteEntries(entries));
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    const stocks = JSON.parse(signature) as ReviewQuoteEntry[];
    const controller = new AbortController();
    let active = false;
    function update(key: string, quote: ReviewQuote) {
      latest.current = { ...latest.current, [key]: quote };
      setQuotes(latest.current);
    }
    async function load() {
      if (active || controller.signal.aborted) return;
      active = true;
      setLoading(stocks.length > 0);
      setError("");
      try {
        const failed = await loadReviewQuotes(stocks, {
          signal: controller.signal,
          previous: latest.current,
          conflicts: conflicts.current,
          onQuote: update,
          onFailure: (key) => {
            const last = latest.current[key];
            if (last && conflicts.current.has(key)) {
              // A stale quote is still available for historical comparisons.
              // A disputed price must also be removed from those comparisons.
              latest.current = { ...latest.current };
              delete latest.current[key];
              setQuotes(latest.current);
            } else if (last && !last.stale) update(key, { ...last, stale: true });
          },
        });
        if (!controller.signal.aborted) {
          const names = failed.map(key => conflicts.current.has(key) ? key + " 多源报价冲突" : key);
          setError(failed.length ? `${failed.length} 只股票行情暂未更新（${names.join("、")}）。` : "");
        }
      } finally {
        active = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    function refreshWhenVisible() {
      if (document.visibilityState === "visible") void load();
    }
    void load();
    const timer = setInterval(refreshWhenVisible, 60_000);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [signature, revision]);

  return { quotes, loading, error, refresh };
}
