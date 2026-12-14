"use client";

import { useEffect, useRef, useState } from "react";
import type { HoldingTurnoverReport } from "../../lib/holdingTurnover";
import { createRequestDeadline } from "../../lib/requestDeadline";
import { formatNumber } from "../../lib/market";
import type { StockMarket } from "../../lib/security";
import { signedPercent } from "./formatting";
import styles from "./HoldingTurnoverComparison.module.css";

const refreshInterval = 5 * 60_000;

export default function HoldingTurnoverComparison({ code, market, quoteDate }: {
  code: string;
  market: StockMarket;
  quoteDate: string;
}) {
  const panel = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [report, setReport] = useState<HoldingTurnoverReport | null>(null);
  const [failed, setFailed] = useState(false);
  const covered = market === "CN" && /^[036]\d{5}$/.test(code);

  useEffect(() => {
    if (!covered || !panel.current) return;
    if (typeof window.IntersectionObserver !== "function") {
      const frame = window.requestAnimationFrame(() => setVisible(true));
      return () => window.cancelAnimationFrame(frame);
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: "100px" });
    observer.observe(panel.current);
    return () => observer.disconnect();
  }, [covered]);

  useEffect(() => {
    if (!visible || !covered) return;
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden) return;
      pending = true;
      const deadline = createRequestDeadline(controller.signal, 14_000);
      try {
        const data = await deadline.run(async () => {
          const response = await fetch(`/api/holding-turnover?code=${encodeURIComponent(code)}`, { signal: deadline.signal });
          if (!response.ok) throw new Error("同刻行情拉取失败");
          return await response.json() as HoldingTurnoverReport;
        });
        if (!controller.signal.aborted) {
          setReport(data);
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        deadline.dispose();
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, refreshInterval);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [code, covered, quoteDate, visible]);

  const turnover = report?.turnover;
  // A retained prior-session result should not accompany a new quote.
  const current = turnover && (!quoteDate || turnover.date >= quoteDate) ? turnover : null;
  const unavailable = report?.turnoverFailed ? "成交额拉取失败" : current?.reason || "等待首个完整截点";
  return <section className={styles.panel} ref={panel} aria-label="同刻量能与同行">
    <h4>同刻量能与同行</h4>
    {!covered ? <p>该市场的同刻量能与同行数据未覆盖</p>
      : failed ? <p>同刻行情拉取失败</p>
        : !current ? <p>等待同刻行情</p>
          : <>
            <p>{current.time
              ? `${current.date} ${current.time} 北京时间 · 最新完整 5 分钟 K 截点${current.delayed ? " · 行情延迟" : ""}`
              : "当前交易日尚无可核验的完整 5 分钟 K"}</p>
            <div className={styles.comparisons}>
              <div>
                <strong>盘中累计成交额 ÷ 前 20 个有效交易日同刻累计额中位数</strong>
                <p>{current.ratio == null ? `${unavailable} · 样本 ${current.sampleCount}/20` : `${formatNumber(current.ratio, 2)} 倍（${current.sampleCount}/20）`}</p>
                {current.amount != null && <p>当日累计 {formatNumber(current.amount / 100_000_000, 2)} 亿元
                  {current.median != null ? ` · 历史中位数 ${formatNumber(current.median / 100_000_000, 2)} 亿元` : ""}</p>}
              </div>
              <div>
                <strong>行业指数与同行 · 较上一交易日收盘</strong>
                {report?.peerBasis ? <p>同行分类 {report.peerBasis} · 比较时点 {current.date} {current.time || "待核验"} 北京时间</p> : null}
                <ul>
                  <li>{report?.industry
                    ? `${report.industry.name}指数（${report.industry.code}） ${signedPercent(report.industry.changePct)}`
                    : `${report?.industryName || "行业"}指数 · ${report?.industryFailed ? "拉取失败" : "同刻数据不足"}`}</li>
                  {report?.peers.map((peer) => <li key={peer.code}>{peer.name}（{peer.code}） {signedPercent(peer.changePct)}</li>)}
                  {(report?.peers.length ?? 0) < 2 && <li>同刻同行样本不足</li>}
                </ul>
              </div>
            </div>
            <p className={styles.source}>东方财富行业分类与指数分时 · 新浪个股五分钟成交额和不复权价格</p>
          </>}
  </section>;
}
