"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { groupRelatedNews, parseNewsCsv, type NewsItem, type NewsSentiment } from "../../lib/news";
import { displayNewsEvents, groupNewsEvents, historicalNewsLimit, newsCoverage, newsWindowRange, priceReportBasis } from "../../lib/newsEvents";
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
  const [hidePriceNews, setHidePriceNews] = useState(false);
  const [oldestFirst, setOldestFirst] = useState(false);
  const [limit, setLimit] = useState(pageSize);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const ready = result && typeof result === "object" ? result : null;
  const coverage = useMemo(() => ready && newsCoverage(ready.items), [ready]);
  const allEvents = useMemo(() => ready ? groupNewsEvents(ready.items) : [], [ready]);
  const events = useMemo(() => ready && (filter !== "全部" || hidePriceNews)
    ? displayNewsEvents(ready.items, filter, hidePriceNews) : allEvents, [ready, filter, hidePriceNews, allEvents]);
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
    setHidePriceNews(false);
    setTerm("");
    setLimit(pageSize);
    try {
      const csv = await deadline.run(async () => {
        const response = await fetch("/api/local-stock-news", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, through, limit: historicalNewsLimit }),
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
    <summary>单独查询历史新闻 <span>· 新浪搜索 · 15 天 · 不参与评分</span></summary>
    <p>{newsWindowRange(through)}（北京时间）· 最多 {historicalNewsLimit} 篇，来源覆盖可能不完整。</p>
    <form className={styles.controls} onSubmit={event => { event.preventDefault(); void search(); }}>
      <label>截止日 <input type="date" required value={through} min="2000-01-01" max={cutoff} disabled={result === "loading"}
        onChange={event => { setThrough(event.target.value); setResult(null); }} /></label>
      <button type="submit" disabled={!validDate || result === "loading"}>{result === "loading" ? "查询中…" : "查询历史窗口"}</button>
    </form>
    {!validDate && <p role="status">请选择 <time>2000-01-01</time> 至 <time>{cutoff}</time> 的日期。</p>}
    {result === "error" && <p role="alert">历史查询失败或数据未通过核验，请重试。未使用最新资讯替代。</p>}
    {ready && coverage && <>
      <p>窗口内 {coverage.articles} 篇，归并 {allEvents.length} 个事件 · 最新发布 {coverage.last ? `${coverage.last} 北京时间` : "未取得"}</p>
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
          {allEvents.some(({ item }) => priceReportBasis(item)) && <label>
            <input type="checkbox" checked={hidePriceNews} onChange={event => {
              setHidePriceNews(event.target.checked);
              setLimit(pageSize);
            }} />
            隐藏历史行情报道
          </label>}
          <button type="button" onClick={() => { setOldestFirst(!oldestFirst); setLimit(pageSize); }}>
            {oldestFirst ? "最早优先 ↑" : "最新优先 ↓"}
          </button>
        </div>
        <p role="status">历史筛选后 {matches.length} 个事件 · 按发布时间排序</p>
        {!matches.length ? <button type="button" onClick={() => { setFilter("全部"); setHidePriceNews(false); setTerm(""); }}>清除历史筛选</button> :
          <ul>{matches.slice(0, limit).map(({ key, item, sources }) => {
            const priceBasis = priceReportBasis(item);
            return <li key={key}>
              <a href={item.url} target="_blank" rel="noreferrer">{item.title}</a>
              <small>
                <time dateTime={item.publishedAt.replace(" ", "T")}>{item.publishedAt}</time>
                {priceBasis ? <span>行情报道 · 依据 {priceBasis}</span> : <span data-tone={item.sentiment}>{item.sentiment}</span>}
                <span>{item.media || item.portal || "来源未知"}</span>
              </small>
              {sources.length > 1 && <details>
                <summary>查看 {sources.length} 份来源与进展</summary>
                <ul>{sources.map(source => <li key={source.url + source.stage}>
                  <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>
                  <small><time>{source.publishedAt}</time><span>{source.official ? "原始披露" : source.media || source.portal || "来源未知"}</span></small>
                </li>)}</ul>
              </details>}
            </li>;
          })}</ul>}
        {matches.length > limit && <button type="button" onClick={() => setLimit(limit + pageSize)}>
          继续查看（剩余 {matches.length - limit} 个事件）
        </button>}
      </> : <p role="status">未取得窗口内报道，无法判断是否有事件。</p>}
    </>}
  </details>;
}
