"use client";

import { useEffect, useRef, useState } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import { exchangeClock } from "../../lib/quoteEvidence";
import { maxReviewCitations, reviewCitationId, type ReviewCitation } from "../../lib/reviewCitation";
import { loadReviewTimeline, reviewIndustrySubject, type ReviewTimeline } from "../../lib/reviewEvents";
import type { StockMarket } from "../../lib/security";
import styles from "./ReviewEvents.module.css";

export function CitationLink({ item }: { item: ReviewCitation }) {
  const market = item.stock.startsWith("US:") ? "US" : "CN";
  const receipt = exchangeClock(market, new Date(item.receivedAt));
  return <div className={styles.citation}>
    <a href={item.url} target="_blank" rel="noreferrer">{item.title} ↗</a>
    <small>{item.source} · {item.publishedAt}{item.publishedAt.length === 10 ? "（仅日期）" : ""}
      {" · "}{market === "US" ? "美东" : "北京"}时间 · 本面板首读 {receipt.date} {receipt.time}</small>
  </div>;
}

type Props = {
  code: string;
  market: StockMarket;
  sector?: string;
  selected?: ReviewCitation[];
  onSelect?: (items: ReviewCitation[]) => void;
  disabled?: boolean;
};

export default function ReviewEvents({ code, market, sector, selected = [], onSelect, disabled }: Props) {
  const [date, setDate] = useState("");
  const [keyword, setKeyword] = useState("");
  const [scope, setScope] = useState("all");
  const [count, setCount] = useState(6);
  const [timeline, setTimeline] = useState<ReviewTimeline | "loading" | "failed" | null>(null);
  const request = useRef<AbortController | null>(null);
  const receipts = useRef(new Map<string, string>());
  useEffect(() => () => request.current?.abort(), []);
  const day = exchangeClock(market).date;

  async function load() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setTimeline("loading");
    setCount(6);
    try {
      const data = await loadReviewTimeline({ market, code }, controller.signal, date);
      if (controller.signal.aborted) return;
      for (const { citation } of data.events) {
        const key = reviewCitationId(citation);
        const first = receipts.current.get(key);
        if (first) citation.receivedAt = first;
        else receipts.current.set(key, citation.receivedAt);
      }
      setTimeline(data);
    } catch {
      if (!controller.signal.aborted) setTimeline("failed");
    }
  }

  const data = timeline && typeof timeline === "object" ? timeline : null;
  const events = data?.events.map(item => ({ ...item, subject: item.subject || reviewIndustrySubject(item.citation.title, sector) })) ?? [];
  const matching = events.filter(({ citation, subject }) =>
    (scope === "all" || (scope === "industry" ? subject : citation.kind === "filing"))
      && citation.title.toLowerCase().includes(keyword.trim().toLowerCase()));
  return <details className={styles.events} onToggle={event => {
    if (!event.currentTarget.open) {
      request.current?.abort();
      if (timeline === "loading") setTimeline(null);
    } else if (!timeline) void load();
  }}>
    <summary>产业线索与公司事件{selected.length ? ` · 已选 ${selected.length} 条` : ""}</summary>
    <p>按{market === "US" ? "美东" : "北京"}日期查看。产业线索来自个股相关标题，仅作核对，可能漏报。{onSelect ? "可勾选原文随复核保存。" : ""}</p>
    <div className={styles.controls}>
      {market === "CN" && <label>截止日（留空看最新）<input type="date" value={date} max={day} onChange={e => {
        request.current?.abort(); setDate(e.target.value); setTimeline(null);
      }} /></label>}
      <button type="button" disabled={timeline === "loading" || date > day} onClick={() => void load()}>
        {timeline === "loading" ? "查询中…" : date ? "查询窗口" : "刷新事件"}
      </button>
    </div>
    {date > day && <p role="alert">请选择不晚于今天的日期。</p>}
    {timeline === "failed" && <p role="alert">未取得事件，请检查证券和日期后重试。</p>}
    {data && <>
      <p role="status">{data.coverage.join(" · ")}{!events.length && " 未取得可展示的事件，无法确认期间没有事件。"}</p>
      {data.gaps.length > 0 && <p className={styles.gaps}>{data.gaps.join(" ")}</p>}
      {events.length > 0 && <>
        <div className={styles.controls}>
          <label>范围<AppSelect value={scope} onChange={e => { setScope(e.target.value); setCount(6); }}>
            <SelectOption value="all">全部事件</SelectOption>
            <SelectOption value="industry">产业线索 · {events.filter(item => item.subject).length}</SelectOption>
            {market === "CN" && <SelectOption value="filing">巨潮原文</SelectOption>}
          </AppSelect></label>
          <label>标题筛选<input type="search" maxLength={64} placeholder="如订单、产能、关税" value={keyword}
            onChange={e => { setKeyword(e.target.value); setCount(6); }} /></label>
        </div>
        <p>匹配 {matching.length} / {events.length} 条 · 报道已归并</p>
        <ol className={styles.list}>{matching.slice(0, count).map(({ citation, subject, stage }) => {
          const id = reviewCitationId(citation);
          const checked = selected.some(item => reviewCitationId(item) === id);
          return <li key={id}>
            <div className={styles.meta}>
              <strong>{subject || (citation.kind === "filing" ? "公司公告" : "公司报道")}{stage && ` · ${stage}`}</strong>
              {onSelect && <label><input type="checkbox" checked={checked} aria-label={`引用${citation.title}`}
                disabled={disabled || (!checked && selected.length >= maxReviewCitations)}
                onChange={() => onSelect(checked ? selected.filter(item => reviewCitationId(item) !== id) : [...selected, citation])} /> 引用</label>}
            </div>
            <CitationLink item={citation} />
          </li>;
        })}</ol>
        {matching.length > count && <button type="button" onClick={() => setCount(n => n + 12)}>再看 {Math.min(matching.length - count, 12)} 条</button>}
      </>}
    </>}
  </details>;
}
