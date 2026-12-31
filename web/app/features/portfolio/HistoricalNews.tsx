"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { groupRelatedNews, parseNewsCsv, type NewsItem, type NewsSentiment } from "../../lib/news";
import { groupNewsEvents } from "../../lib/newsEvents";
import { publicationTime } from "../../lib/predictionNews";
import { createRequestDeadline } from "../../lib/requestDeadline";
import { newsAgeDays } from "../../lib/researchWindows";
import styles from "./AnnouncementAlignment.module.css";

const pageSize = 8;

export default function HistoricalNews({ code, cutoff }: { code: string; cutoff: string }) {
  const [through, setThrough] = useState(cutoff);
  const [result, setResult] = useState<{ items: NewsItem[]; skipped: number } | "loading" | "error" | null>(null);
  const [term, setTerm] = useState("");
  const [filter, setFilter] = useState<NewsSentiment | "全部">("全部");
  const [oldestFirst, setOldestFirst] = useState(false);
  const [limit, setLimit] = useState(pageSize);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const ready = result && typeof result === "object" ? result : null;
  const events = useMemo(() => ready ? groupNewsEvents(ready.items, filter) : [], [ready, filter]);
  const keyword = term.trim().toLowerCase();
  const matches = events.filter(({ item, sources }) => !keyword || [item, ...sources].some(article =>
    [article.title, article.media, article.portal].some(value => value.toLowerCase().includes(keyword))));
  if (oldestFirst) matches.reverse();
  const validDate = through >= "2000-01-01" && through <= cutoff && through.length === 10;

  async function search() {
    request.current?.abort();
    const controller = new AbortController();
    const deadline = createRequestDeadline(controller.signal, 20_000);
    request.current = controller;
    setResult("loading");
    setFilter("全部");
    setTerm("");
    setLimit(pageSize);
    try {
      const csv = await deadline.run(async () => {
        const response = await fetch("/api/local-stock-news", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, through, limit: 100 }),
          signal: deadline.signal,
        });
        if (!response.ok) throw new Error();
        return response.text();
      });
      if (controller.signal.aborted) return;
      const { items, skipped } = parseNewsCsv(csv, code);
      // Check each report before regrouping so a later copy cannot leak into this window.
      const reports = items.flatMap(item => item.reports ?? [item]);
      const available = reports.flatMap(item => {
        const publishedAt = publicationTime(item.publishedAt, "CN");
        if (!publishedAt || newsAgeDays(publishedAt, through) === null) return [];
        return [publishedAt === item.publishedAt ? item : { ...item, publishedAt }];
      });
      const unchanged = available.length === reports.length && available.every((item, i) => item === reports[i]);
      setResult({
        items: unchanged ? items : groupRelatedNews(available.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))),
        skipped: skipped + reports.length - available.length,
      });
    } catch {
      if (!controller.signal.aborted) setResult("error");
    } finally {
      deadline.dispose();
      if (request.current === controller) request.current = null;
    }
  }

  return <details className={styles.disclosure}>
    <summary>单独查询历史新闻</summary>
    <p>按北京时间查询截止日及此前 14 天，最多返回 100 篇。来源覆盖未知，结果不参与评分。</p>
    <form className={styles.controls} onSubmit={event => { event.preventDefault(); void search(); }}>
      <label>截止日 <input type="date" required value={through} min="2000-01-01" max={cutoff} disabled={result === "loading"}
        onChange={event => { setThrough(event.target.value); setResult(null); }} /></label>
      <button type="submit" disabled={!validDate || result === "loading"}>{result === "loading" ? "查询中…" : "查询历史窗口"}</button>
    </form>
    {!validDate && <p role="status">请选择 <time>2000-01-01</time> 至 <time>{cutoff}</time> 的日期。</p>}
    {result === "error" && <p role="alert">历史查询失败或数据未通过核验，请重试。未使用最新资讯替代。</p>}
    {ready && <>
      {ready.skipped > 0 && <p className={styles.warning}>已跳过 {ready.skipped} 条异常或窗口外报道，结果可能不完整。</p>}
      {ready.items.length ? <>
        <div className={styles.controls}>
          <input type="search" placeholder="搜索历史标题或来源" aria-label="搜索历史标题或来源" value={term}
            onChange={event => { setTerm(event.target.value); setLimit(pageSize); }} />
          <div role="group" aria-label="按情绪筛选历史新闻">
            {(["全部", "正面", "中性", "负面"] as const).map(value =>
              <button key={value} type="button" aria-pressed={filter === value}
                onClick={() => { setFilter(value); setLimit(pageSize); }}>{value}</button>)}
          </div>
          <button type="button" onClick={() => { setOldestFirst(!oldestFirst); setLimit(pageSize); }}>
            {oldestFirst ? "最早优先 ↑" : "最新优先 ↓"}
          </button>
        </div>
        <p role="status">历史窗口匹配 {matches.length} 个事件 · 按发布时间排序</p>
        {!matches.length ? <button type="button" onClick={() => { setFilter("全部"); setTerm(""); }}>清除历史筛选</button> :
          <ul>{matches.slice(0, limit).map(({ key, item, sources }) => <li key={key}>
            <a href={item.url} target="_blank" rel="noreferrer">{item.title}</a>
            <small>
              <time dateTime={item.publishedAt.replace(" ", "T")}>{item.publishedAt}</time>
              <span data-tone={item.sentiment}>{item.sentiment}</span>
              <span>{item.media || item.portal || "来源未知"}</span>
            </small>
            {sources.length > 1 && <details>
              <summary>查看 {sources.length} 份来源与进展</summary>
              <ul>{sources.map(source => <li key={source.url + source.stage}>
                <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>
                <small><time>{source.publishedAt}</time><span>{source.official ? "原始披露" : source.media || source.portal || "来源未知"}</span></small>
              </li>)}</ul>
            </details>}
          </li>)}</ul>}
        {matches.length > limit && <button type="button" onClick={() => setLimit(limit + pageSize)}>
          继续查看（剩余 {matches.length - limit} 个事件）
        </button>}
      </> : <p role="status">未取得窗口内报道，无法判断是否有事件。</p>}
    </>}
  </details>;
}
