"use client";

import { useId, useMemo, useState } from "react";
import { exchangeClock } from "../lib/quoteEvidence";
import { sessionNames, type USSession, type USSessionBar } from "../lib/usSessionTypes";
import USSessionChart from "./USSessionChart";
import USSessionDetail from "./USSessionDetail";
import { useUSSessions } from "./useUSSessions";
import styles from "./USSessionPanel.module.css";

const sessions = Object.keys(sessionNames) as USSession[];
const filters = { all: "全部", ...sessionNames };
type Filter = keyof typeof filters;

export default function USSessionPanel({ code, recovery = false }: { code: string; recovery?: boolean }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [cursor, setCursor] = useState<string>();
  const bodyId = useId();
  const { data, loading, error, retry } = useUSSessions(code, open);
  const snapshot = data?.code === code ? data : null;
  const groups = useMemo(() => {
    const all = snapshot?.bars ?? [];
    const bySession: Record<Filter, USSessionBar[]> = { all, overnight: [], pre: [], regular: [], post: [] };
    for (const bar of all) bySession[bar.session].push(bar);
    return bySession;
  }, [snapshot]);
  const bars = groups[filter];
  const missing = sessions.filter(session => !groups[session].length);
  // Only historical selections are pinned. Returning to the last bar resumes tracking.
  const index = cursor ? bars.findIndex(bar => bar.at === cursor) : -1;
  const first = bars[0], last = bars.at(-1);
  const bar = index < 0 ? last : bars[index];
  const periods = useMemo(() => [...new Set(bars.map(item => item.minutes))].sort((a, b) => a - b), [bars]);
  const clock = snapshot && exchangeClock("US", new Date(snapshot.asOf));
  const waiting = loading && !snapshot;
  return <section className={styles.panel} aria-label={code + " 美股分时段 K 线"}>
    <button type="button" className={styles.toggle} aria-expanded={open}
      aria-controls={open ? bodyId : undefined} onClick={event => {
        setOpen(!open);
        if (recovery && !open) {
          const trigger = event.currentTarget;
          requestAnimationFrame(() => trigger.scrollIntoView({ block: "start" }));
        }
      }}>
      <span className={styles.title}>{recovery && !open ? "打开分时段 · 美股 5 分钟 K 线" : "美股分时段 K 线"}</span>
      <span className={styles.hint}>全部 · 夜盘 · 盘前 · 盘中 · 盘后</span>
      <svg className={styles.chevron} aria-hidden="true" viewBox="0 0 16 16" width="16" height="16"
        fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="m3 6 5 5 5-5" />
      </svg>
    </button>
    {open && <div className={styles.body} id={bodyId}>
      <div className={styles.toolbar}>
        <div className={styles.filters} role="group" aria-label="筛选美股交易时段">
          {(["all", ...sessions] as const).map(key => <button type="button" key={key}
            className={styles.filter} data-session={key} aria-pressed={filter === key}
            aria-label={filters[key] + (snapshot ? "，" + groups[key].length + " 根" : "")}
            onClick={() => { setFilter(key); setCursor(undefined); }}>
            <span>{filters[key]}</span>
            {snapshot && <small>{groups[key].length}</small>}
          </button>)}
        </div>
        <button type="button" className={styles.refresh} aria-label="刷新分时段 K 线" disabled={loading} onClick={retry}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M13 6a5.5 5.5 0 1 0 .2 3.4M13 2.5V6H9.5" />
          </svg>
          <span>{loading ? "刷新中" : "刷新"}</span>
        </button>
      </div>
      {clock && <div className={styles.meta} role="status">
        <span>{code} · {loading ? "正在刷新" : error ? "上次采集" : "采集于"} <time dateTime={snapshot.asOf}>美东 {clock.date} {clock.time}</time></span>
        {first && last && <span>
          <time dateTime={first.at}>美东 {first.date} {first.time}</time>
          {first !== last && <> <time dateTime={last.at}>至 {first.date !== last.date && last.date + " "}{last.time}</time></>}
        </span>}
        <span>{filters[filter]} · {bars.length} 根{periods.length > 0 && " · " + periods.join(" / ") + " 分钟"}</span>
      </div>}
      {error && <p className={styles.warning} role="alert">{error}{snapshot && " 当前显示上次成功获取的记录。"}</p>}
      {bar ? <>
        <USSessionDetail bar={bar} />
        <USSessionChart key={code + filter} bars={bars} selected={index < 0 ? undefined : index}
          onSelect={i => setCursor(i === bars.length - 1 ? undefined : bars[i]?.at)} />
      </> : (!error || snapshot) && <p className={styles.empty} role="status">
        {waiting ? "正在获取各时段 K 线…" : filter === "all" ? "暂无可核验的分时段 K 线。" :
          filters[filter] + "暂无可核验的 K 线。可切换时段或稍后刷新。"}
      </p>}
      {filter === "all" && bar && missing.length > 0 && <p className={styles.warning}>
        {missing.map(session => sessionNames[session]).join("、")}暂无可核验的 K 线。
      </p>}
      {!!snapshot?.issues.length && <details className={styles.issues}>
        <summary>数据来源与缺口 · {snapshot.issues.length} 项</summary>
        <ul>{snapshot.issues.map((issue, i) => <li key={i}>{issue}</li>)}</ul>
      </details>}
      <p className={styles.note}>各时段取最近一场，可能跨日。美东时间标注每根 K 线的起点，只展示已结束且有量的区间，缺口不补价。数据源可能修订历史值。
        5 分钟 K 仅供查看，不参与估值、收益或交易信号。常规盘 1 分钟 K 按结束时间标注，不能用本图补缺或确认收盘。</p>
    </div>}
  </section>;
}
