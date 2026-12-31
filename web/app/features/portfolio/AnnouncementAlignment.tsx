"use client";

import { useEffect, useState } from "react";
import {
  compareAnnouncementToSignal,
  disclosureStageText,
  type HoldingAnnouncement,
  type HoldingAnnouncementFeed,
} from "../../lib/holdingAnnouncements";
import { exchangeClock } from "../../lib/quoteEvidence";
import { createRequestDeadline } from "../../lib/requestDeadline";
import styles from "./AnnouncementAlignment.module.css";

function DisclosureTime({ document, date, time }: {
  document: Pick<HoldingAnnouncement, "id" | "disclosureDate" | "publishedAt" | "title">;
  date: string;
  time?: string;
}) {
  const published = document.publishedAt ? exchangeClock("CN", new Date(document.publishedAt)) : null;
  return <small>
    <span>{disclosureStageText(document.title) || "阶段待核验"}</span>
    <span><time dateTime={document.publishedAt || document.disclosureDate}>
      {published ? `${published.date} ${published.time}` : document.disclosureDate}
    </time>{published && " 北京时间"}</span>
    {time === undefined ? null : <span>{compareAnnouncementToSignal(document, date, time)}</span>}
  </small>;
}

export default function AnnouncementAlignment({ stockKey, date, time }: { stockKey: string; date: string; time?: string }) {
  const key = `${stockKey}:${date}`;
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ key: string; feed: HoldingAnnouncementFeed | null } | null>(null);
  const covered = /^[036]\d{5}$/.test(stockKey);

  useEffect(() => {
    if (!open || !covered) return;
    const request = new AbortController();
    const deadline = createRequestDeadline(request.signal, 20_000);
    const params = new URLSearchParams({ stock: stockKey, date });
    deadline.run(async () => {
      const response = await fetch(`/api/holding-announcements?${params}`, { signal: deadline.signal });
      if (!response.ok) throw new Error("公告源暂不可用");
      const feed = await response.json() as HoldingAnnouncementFeed;
      if (!Array.isArray(feed?.items) || (feed.state !== "ready" && feed.state !== "not-covered")) throw new Error("公告响应无效");
      return feed;
    }).then(feed => { if (!request.signal.aborted) setResult({ key, feed }); })
      .catch(() => { if (!request.signal.aborted) setResult({ key, feed: null }); })
      .finally(deadline.dispose);
    return () => request.abort();
  }, [open, covered, stockKey, date, key, retry]);

  const current = result?.key === key ? result : null;
  const feed = current?.feed;
  return <details className={styles.disclosure} onToggle={(event) => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) setResult(null);
  }}>
    <summary>{time === undefined ? <>核验 <time>{date}</time> <span>前后公告原文与进展</span> <span>· 巨潮资讯网 · 不参与评分</span></> : "公告与信号时间对照"}</summary>
    {time === undefined && <p>行情日前后各一天，最晚到今天。仅查询首批 30 份，新闻报道不能代替原始披露。</p>}
    {!covered || feed?.state === "not-covered" ? <p>该市场或证券暂无可核验的公告源。</p>
      : !current ? <p role="status">正在查询巨潮资讯网公告。</p>
      : !feed ? <p role="status">公告源暂不可用。<button type="button" onClick={() => { setResult(null); setRetry((attempt) => attempt + 1); }}>重试</button></p>
      : <>
        <p>巨潮资讯网披露原文 · <time>{feed.from}</time> 至 <time>{feed.to}</time>。阶段和最早时间以本查询窗口为准。</p>
        {time === undefined && feed.items.length > 0 && <p>{disclosureCoverage(feed)}</p>}
        {feed.truncated && <p className={styles.warning}>部分公告未返回或未通过核验，当前列表可能不完整。</p>}
        {feed.items.length ? <ul>
          {feed.items.map((item) => {
            // A grouped item's top-level clock is the earliest in the window, not the clock of its headline.
            const documents = item.disclosures ?? [item];
            const headline = documents.at(-1)!;
            const first = documents[0];
            const ambiguousOrder = documents.some((doc, index) => index > 0
              && doc.disclosureDate === documents[index - 1].disclosureDate
              && (!doc.publishedAt || !documents[index - 1].publishedAt || doc.publishedAt === documents[index - 1].publishedAt));
            return <li key={item.id}>
              <a href={headline.url} target="_blank" rel="noreferrer">{headline.title}</a>
              <DisclosureTime document={headline} date={date} time={time} />
              {item.eventType === "prior-repurchase-cancellation" ? <small>既有回购股份注销</small> : null}
              {documents.length > 1 ? <details>
                <summary>{documents.length} 份原始披露 · 窗口内最早日期 <time>{first.disclosureDate}</time>{ambiguousOrder ? " · 同日先后待核验" : ""}</summary>
                <ul>{documents.map((document) => <li key={document.id}>
                  <a href={document.url} target="_blank" rel="noreferrer">{document.title}</a>
                  <DisclosureTime document={document} date={date} time={time} />
                </li>)}</ul>
              </details> : null}
            </li>;
          })}
        </ul> : !feed.truncated && <p role="status">巨潮在该日期范围内暂无可展示的原始公告，不能据此确认没有披露。</p>}
      </>}
  </details>;
}

function disclosureCoverage(feed: HoldingAnnouncementFeed) {
  // Group timestamps identify the earliest disclosure. Inspect every document
  // before reporting the latest, preserving day-only precision when needed.
  const documents = feed.items.flatMap(item => item.disclosures ?? [item]);
  const date = documents.reduce((last, doc) => doc.disclosureDate > last ? doc.disclosureDate : last, "");
  const stamps = documents.filter(doc => doc.disclosureDate === date).map(doc => doc.publishedAt ?? "");
  const stamp = stamps.includes("") ? "" : stamps.sort().at(-1);
  const time = stamp ? ` ${exchangeClock("CN", new Date(stamp)).time} 北京时间` : "（时刻不全）";
  return `匹配 ${documents.length} 份原文，归并 ${feed.items.length} 个事件 · 最新披露 ${date}${time}`;
}
