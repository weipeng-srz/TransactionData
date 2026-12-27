"use client";

import { useEffect, useRef, useState } from "react";
import { parseNewsCsv } from "../../lib/news";
import { groupNewsEvents, type NewsEvent } from "../../lib/newsEvents";
import styles from "./AnnouncementAlignment.module.css";

export default function HistoricalNews({ code, cutoff }: { code: string; cutoff: string }) {
  const [through, setThrough] = useState(cutoff);
  const [result, setResult] = useState<NewsEvent[] | "loading" | "error" | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function search() {
    const controller = new AbortController();
    request.current = controller;
    setResult("loading");
    try {
      const response = await fetch("/api/local-stock-news", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, through, limit: 100 }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      });
      if (!response.ok) throw new Error();
      const { items } = parseNewsCsv(await response.text());
      if (!controller.signal.aborted) setResult(groupNewsEvents(items.filter(item => item.code === code)));
    } catch {
      if (!controller.signal.aborted) setResult("error");
    }
  }

  return <details className={styles.disclosure}>
    <summary>单独查询历史新闻</summary>
    <p>按北京时间查询截止日及此前 14 天，最多返回 100 篇。来源覆盖未知，结果不参与评分。</p>
    <label>截止日 <input type="date" required value={through} max={cutoff} disabled={result === "loading"}
      onChange={event => { setThrough(event.target.value); setResult(null); }} /></label>{" "}
    <button type="button" className="retry-button" disabled={!through || through > cutoff || result === "loading"}
      onClick={() => void search()}>{result === "loading" ? "查询中…" : "查询历史窗口"}</button>
    {result === "error" && <p role="alert">历史查询失败，请重试。未使用最新资讯替代。</p>}
    {Array.isArray(result) && <p role="status">{result.length ? result.length + " 个事件" : "未取得窗口内报道，无法判断是否有事件。"}</p>}
    {Array.isArray(result) && <ul>{result.map(event => <li key={event.key}>
      <a href={event.disclosure?.url ?? event.item.url} target="_blank" rel="noreferrer">{event.item.title}</a>
      <small>{event.item.publishedAt} · {event.sources.length} 个来源</small>
    </li>)}</ul>}
  </details>;
}
