"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { FearGaugeCandle } from "../../lib/globalIndexes";
import { createRequestDeadline } from "../../lib/requestDeadline";
import { formatPrice, localCollectionTime, signedPercent, tone } from "./format";
import styles from "./GlobalWorkspace.module.css";

type Snapshot = { id: string; source: string; fetchedAt: string; candles: FearGaugeCandle[] };

function validHistory(value: Snapshot, id: string) {
  return value?.id === id && typeof value.source === "string" && typeof value.fetchedAt === "string"
    && Number.isFinite(Date.parse(value.fetchedAt)) && Array.isArray(value.candles)
    && value.candles.length >= 2 && value.candles.length <= 260
    && value.candles.every((bar, i, all) => bar && /^\d{4}-\d\d-\d\d$/.test(bar.date) && (!i || all[i - 1].date < bar.date)
      && [bar.open, bar.high, bar.low, bar.close].every(n => Number.isFinite(n) && n > 0)
      && bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close));
}

/** Mounted by index key. A quote refresh cannot substitute for or erase a verified history. */
export default function USIndexTrend({ index, active, paused, refresh, children }: {
  index: { id: string; name: string };
  active: boolean;
  paused?: boolean;
  refresh: number;
  children: (candles: FearGaugeCandle[], source: string) => ReactNode;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let running: ReturnType<typeof createRequestDeadline> | undefined;
    const load = async () => {
      if (disposed || running || document.hidden) return;
      const deadline = createRequestDeadline(undefined, 8_000);
      running = deadline;
      setBusy(true);
      try {
        const body = await deadline.run(async () => {
          const response = await fetch("/api/global-indexes?history=" + index.id, { signal: deadline.signal, cache: "no-store" });
          if (!response.ok) throw new Error("日线请求失败");
          return response.json() as Promise<Snapshot>;
        });
        if (!validHistory(body, index.id)) throw new Error("指数日线格式异常");
        if (!disposed) {
          setSnapshot(body);
          setError("");
        }
      } catch {
        if (!disposed) setError("暂时无法核验" + index.name + "日线。");
      } finally {
        deadline.dispose();
        running = undefined;
        if (!disposed) setBusy(false);
      }
    };
    const resume = () => { if (!document.hidden) void load(); };
    const timer = window.setInterval(resume, 300_000);
    document.addEventListener("visibilitychange", resume);
    void load();
    return () => {
      disposed = true;
      running?.cancel();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [index.id, index.name, active, refresh, retry]);

  const last = snapshot?.candles.at(-1);
  const previous = snapshot?.candles.at(-2);
  const delta = last && previous ? (last.close / previous.close - 1) * 100 : undefined;
  return <section className="global-shanghai-panel us-index-trend" aria-label={index.name + "现货走势"}>
    <header className={styles.historyHeader}>
      <div><h2>{index.name}</h2><small>现货指数 · 美东交易日 · 点{snapshot && " · 纽约采集 " + localCollectionTime(snapshot.fetchedAt, "America/New_York")}</small></div>
      {last && <div className="global-shanghai-latest">
        <span>最近收盘 {last.date}</span><strong>{formatPrice(last.close)}</strong>
        {delta !== undefined && <em className={tone(delta)}>{signedPercent(delta)}</em>}
      </div>}
    </header>
    {error && <div className={styles.historyRetry} role="status">
      <span>{error}{snapshot && "已保留上次日线，请核对日期。"}</span>
      <button type="button" disabled={busy || paused} onClick={() => setRetry(value => value + 1)}>{paused ? "已暂停" : busy ? "重试中…" : "重试日线"}</button>
    </div>}
    {snapshot ? children(snapshot.candles, snapshot.source) : !error &&
      <p className={styles.historyLoading} role="status">{paused ? "已暂停，恢复更新后获取" : "正在获取"}{index.name}日线…</p>}
  </section>;
}
