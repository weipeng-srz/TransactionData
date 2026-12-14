"use client";

import { useEffect, useRef, useState } from "react";
import type { HoldingTurnoverReading } from "../../lib/holdingTurnover";
import { formatNumber } from "../../lib/market";
import { createRequestDeadline } from "../../lib/requestDeadline";
import type { StockMarket } from "../../lib/security";

export default function HoldingTurnoverMetric({ code, market, date }: { code: string; market: StockMarket; date: string }) {
  const node = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<{ reading?: HoldingTurnoverReading; failed: boolean }>();
  const covered = market === "CN" && /^[036]\d{5}$/.test(code);

  useEffect(() => {
    const element = node.current;
    if (!covered || !element) return;
    if (typeof IntersectionObserver === "undefined") {
      const frame = window.requestAnimationFrame(() => setVisible(true));
      return () => window.cancelAnimationFrame(frame);
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: "150px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [covered]);

  useEffect(() => {
    if (!visible || !covered) return;
    const controller = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      const deadline = createRequestDeadline(controller.signal, 8_000);
      try {
        const params = new URLSearchParams({ code, scope: "amount" });
        const reading = await deadline.run(async () => {
          const response = await fetch(`/api/holding-turnover?${params}`, { cache: "no-store", signal: deadline.signal });
          if (!response.ok) throw new Error("同刻成交额拉取失败");
          return await response.json() as HoldingTurnoverReading;
        });
        if (!controller.signal.aborted) {
          setResult((previous) => reading.turnoverFailed
            ? { reading: previous?.reading ?? reading, failed: true }
            : { reading, failed: false });
        }
      } catch {
        if (!controller.signal.aborted) setResult((previous) => ({ reading: previous?.reading, failed: true }));
      } finally {
        deadline.dispose();
        pending = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [code, covered, date, visible]);

  const reading = result?.reading;
  const amount = reading?.turnover;
  const stale = !!(amount?.date && date && amount.date !== date) || !!amount?.delayed || !!result?.failed;
  return <div ref={node}>
    <dt>累计成交额 ÷ 前 20 个交易日同刻累计额中位数</dt>
    <dd>
      {!covered ? <span>同刻成交额未覆盖</span> : <>
        {amount?.ratio != null && <strong>{formatNumber(amount.ratio, 2)} 倍{stale ? "（旧值）" : ""}</strong>}
        {!result ? <span>同刻成交额加载中</span> : null}
        {result?.failed ? <span>同刻成交额拉取失败</span> : null}
        {amount && !result?.failed && amount.ratio == null ? <span>{amount.reason}</span> : null}
        {amount && (!result?.failed || amount.time) ? <span>样本 {amount.sampleCount}/20</span> : null}
        {amount?.time ? <small>{amount.date} {amount.time} 北京时间 · {reading?.source}{amount.delayed ? " · 延迟" : ""}</small> : null}
      </>}
    </dd>
  </div>;
}
