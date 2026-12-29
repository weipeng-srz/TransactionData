import { useEffect, useState } from "react";
import { refreshFinalists, type Finalist } from "../../lib/candidateRefresh";
import { pollMarket } from "../../lib/marketCadence";
import { realtimeFeed } from "../../lib/realtimeFeed";
import type { ScreenerOpportunity } from "../../lib/screenerTypes";
import styles from "../../screener/screener.module.css";

export default function FinalistQuotes({ stocks, date }: { stocks: ScreenerOpportunity[]; date: string }) {
  const [rows, setRows] = useState<Finalist[]>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    let expiry: number | undefined;
    async function reload() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const result = await refreshFinalists(stocks, date, controller.signal, realtimeFeed.request);
        if (controller.signal.aborted || document.hidden) return;
        window.clearTimeout(expiry);
        const times = result.flatMap(row => row.quote?.validUntil ? [Date.parse(row.quote.validUntil)] : []);
        if (times.length) expiry = window.setTimeout(() => {
          setRows(undefined);
          void reload();
        }, Math.max(0, Math.min(...times) - Date.now()));
        setRows(result);
      } catch {
        if (!controller.signal.aborted) setRows([]);
      } finally { busy = false; }
    }
    function visible() { if (document.hidden) setRows(undefined); else void reload(); }
    void reload();
    const stop = pollMarket(window, ["CN"], 30_000, reload);
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      window.clearTimeout(expiry);
      stop();
      document.removeEventListener("visibilitychange", visible);
    };
  }, [stocks, date, attempt]);
  return <section className={styles.batchScan} aria-label="入围股独立行情">
    <div><strong>筛后前 {stocks.length} 只 · 独立行情</strong>
      <button type="button" onClick={() => setAttempt(n => n + 1)}>只刷新入围股</button>
      <span>北京时间 · 保留原评分和排序，5 分钟核对仅供观察</span>
    </div>
    {!rows ? <div>正在核对量价…</div> : !rows.length ? <div>暂未取得行情，请重试</div> :
      rows.map(({ symbol, name, scorePrice, quote, status, reason }) => <div key={symbol}>
        <strong>{name} {symbol}</strong><span>评分 ¥{scorePrice.toFixed(2)}</span>
        {quote && <>
          <strong title={quote.source}>{status === "close" ? "收盘观察" : "盘中"} {quote.time} ¥{quote.price.toFixed(2)}
            {quote.crossCheck === "matched" ? " · 双源相符" : " · 双源待核"}</strong>
          <span>累计 {quote.volume.toLocaleString("zh-CN")} 股 · {quote.amount == null ? "成交额缺失" : (quote.amount / 10_000).toFixed(2) + " 万元"}</span>
          <span>VWAP {quote.vwap == null ? "待核验" : (quote.estimated ? "约 " : "") + quote.vwap.toFixed(3)}</span>
          {quote.closes && <span>{quote.closes.map(c => c.time + " 收 " + c.price.toFixed(2)).join(" · ")}</span>}
          {quote.confirmed != null && <span>5 分钟{quote.confirmed ? "已" : "未"}确认突破 {quote.breakout.toFixed(3)}</span>}
        </>}
        {reason && <span>{reason}</span>}
      </div>)}
  </section>;
}
