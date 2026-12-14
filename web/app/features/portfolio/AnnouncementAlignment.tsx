"use client";

import { useEffect, useState } from "react";
import {
  announcementStageLabels,
  compareAnnouncementToSignal,
  type HoldingAnnouncementFeed,
} from "../../lib/holdingAnnouncements";
import { exchangeClock } from "../../lib/quoteEvidence";
import styles from "./AnnouncementAlignment.module.css";

export default function AnnouncementAlignment({ stockKey, date, time }: { stockKey: string; date: string; time: string }) {
  const key = `${stockKey}:${date}`;
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ key: string; feed: HoldingAnnouncementFeed | null } | null>(null);
  const covered = /^[036]\d{5}$/.test(stockKey);

  useEffect(() => {
    if (!open || !covered) return;
    const request = new AbortController();
    const params = new URLSearchParams({ stock: stockKey, date });
    fetch(`/api/holding-announcements?${params}`, { signal: request.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("公告源暂不可用");
        const feed = await response.json() as HoldingAnnouncementFeed;
        if (!request.signal.aborted) setResult({ key, feed });
      })
      .catch(() => { if (!request.signal.aborted) setResult({ key, feed: null }); });
    return () => request.abort();
  }, [open, covered, stockKey, date, key, retry]);

  const current = result?.key === key ? result : null;
  const feed = current?.feed;
  return <details className={styles.disclosure} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>公告与信号时间对照</summary>
    {!covered || feed?.state === "not-covered" ? <p>该市场或证券暂无可核验的公告源。</p>
      : !current ? <p role="status">正在查询巨潮资讯网公告。</p>
      : !feed ? <p role="status">公告源暂不可用。<button type="button" onClick={() => { setResult(null); setRetry((attempt) => attempt + 1); }}>重试</button></p>
      : <>
        <p>巨潮资讯网披露原文 · {feed.from} 至 {feed.to}。阶段和最早时间以本查询窗口为准。</p>
        {feed.truncated && <p>查询范围内的公告超过展示上限。</p>}
        {feed.items.length ? <ul>
          {feed.items.map((item) => {
            const published = item.publishedAt ? exchangeClock("CN", new Date(item.publishedAt)) : null;
            return <li key={item.id}>
              <a href={item.url} target="_blank" rel="noreferrer">{item.title}</a>
              <small>{published ? <>
                {item.disclosures && item.disclosures[0].stage !== "proposal" ? "窗口内最早披露" : "首次披露"} <time dateTime={item.publishedAt!}>{published.date} {published.time} 北京时间</time>
              </> : <>
                公告日期 <time dateTime={item.disclosureDate}>{item.disclosureDate}</time> · 首次披露时刻未提供
              </>}</small>
              <small>{announcementStageLabels[item.stage]}{item.update ? " · 进展或修订披露" : ""} · {compareAnnouncementToSignal(item, date, time)}</small>
              {item.eventType === "prior-repurchase-cancellation" ? <small>既有回购股份注销</small> : null}
              {item.disclosures && item.disclosures.length > 1 ? <details>
                <summary>{item.disclosures.length} 份相关原文</summary>
                <ul>{item.disclosures.map((document) => <li key={document.id}>
                  <a href={document.url} target="_blank" rel="noreferrer">{document.title}</a>
                  <small>{document.disclosureDate} · {announcementStageLabels[document.stage]}</small>
                </li>)}</ul>
              </details> : null}
            </li>;
          })}
        </ul> : <p>巨潮在该日期范围内暂无可展示的原始公告。</p>}
      </>}
  </details>;
}
