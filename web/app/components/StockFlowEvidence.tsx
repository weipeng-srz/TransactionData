"use client";

import { useEffect, useState } from "react";
import HoldingTurnoverMetric from "../features/portfolio/HoldingTurnoverMetric";
import { announcementStageLabels, type HoldingAnnouncementFeed } from "../lib/holdingAnnouncements";
import type { LevelOneFlowSummary } from "../lib/levelOneFlow";
import { compactNumber, formatNumber } from "../lib/market";
import { exchangeClock } from "../lib/quoteEvidence";
import { createRequestDeadline } from "../lib/requestDeadline";
import type { RealtimeMinuteCandle } from "../lib/realtimeMarket";
import type { StockDisclosures } from "../lib/stockDisclosures";
import { useAuth } from "./AuthProvider";
import styles from "./StockFlowEvidence.module.css";

function useReport<T>(url: string) {
  const [result, setResult] = useState<T | null>();
  useEffect(() => {
    const controller = new AbortController();
    const deadline = createRequestDeadline(controller.signal, 12_000);
    deadline.run(async () => {
      const response = await fetch(url, { cache: "no-store", signal: deadline.signal });
      if (!response.ok) throw new Error("披露源暂不可用");
      return await response.json() as T;
    }).then((data) => {
      if (!controller.signal.aborted) setResult(data);
    }).catch(() => {
      if (!controller.signal.aborted) setResult(null);
    }).finally(deadline.dispose);
    return () => controller.abort();
  }, [url]);
  return result;
}

function Board({ code, date }: { code: string; date: string }) {
  const data = useReport<StockDisclosures>(`/api/stock-disclosures?${new URLSearchParams({ code, date })}`);
  if (data === undefined) return <p>正在查询龙虎榜与沪深股通…</p>;
  if (!data || data.code !== code || data.date !== date) return <p>龙虎榜与沪深股通数据未核验，请重试。</p>;
  const fetched = exchangeClock("CN", new Date(data.fetchedAt));
  const channel = code.startsWith("6") ? "沪股通" : "深股通";
  const active = data.active?.[0];
  const seats = [
    ...(data.buy ?? []).map((seat) => ({ ...seat, side: "买榜" })),
    ...(data.sell ?? []).map((seat) => ({ ...seat, side: "卖榜" })),
  ];
  return <>
    <p><a href="https://data.eastmoney.com/hsgtV2/hsgtDetail/sdcjg.html" target="_blank" rel="noreferrer">{channel}十大成交股</a>
      {active ? <strong> 第 {active.rank} 名 · 成交额 {compactNumber(active.amount)} 元</strong>
        : data.active ? " · 未查到该股当日记录" : " · 数据源异常"}。成交总额不代表净买入。</p>
    <p><a href={`https://data.eastmoney.com/stock/lhb,${date},${code}.html`} target="_blank" rel="noreferrer">东方财富龙虎榜</a>
      {" · "}买榜 {data.buy ? data.buy.length + " 条" : "数据源异常"} · 卖榜 {data.sell ? data.sell.length + " 条" : "数据源异常"}
      {" · "}采集于 {fetched.date} {fetched.time}，榜单发布时间未提供。</p>
    {seats.length > 0 ? <>
      <div className={styles.scroll}>
        <table aria-label="龙虎榜席位与买卖金额">
          <thead><tr><th>榜别</th><th>披露席位</th><th>买入（元）</th><th>卖出（元）</th><th>净额（元）</th><th>上榜原因与统计周期</th></tr></thead>
          <tbody>{seats.map(({ name, reason, buy, sell, net, side }, index) => (
            <tr key={index}>
              <td>{side}</td>
              <th scope="row">{name.includes(channel) ? <mark>{name}</mark> : name}</th>
              {[buy, sell, net].map((value, column) => <td key={column}>{value == null ? "—" : formatNumber(value)}</td>)}
              <td>{reason}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p>榜单可能跨多个交易日。同一席位可见于两榜或多个原因，不跨行加总。“—”表示金额缺失或无法计算，同一行买卖额齐全才计算净额。</p>
    </> : <p>未取得 {date} 的席位明细。未披露、未上榜或数据尚未更新均不能推断为零成交。</p>}
  </>;
}

function Announcements({ code, date }: { code: string; date: string }) {
  const feed = useReport<HoldingAnnouncementFeed>(`/api/holding-announcements?${new URLSearchParams({ stock: code, date })}`);
  if (feed === undefined) return <p>正在查询巨潮资讯网公告…</p>;
  if (!feed) return <p>公告源暂不可用，请重试。</p>;
  if (feed.state === "not-covered") return <p>巨潮资讯网未覆盖该证券。</p>;
  const documents = feed.items.flatMap((item) => item.disclosures ?? [item]).filter((item) => item.disclosureDate === date);
  return <>
    <p>巨潮资讯网 · {date} 披露原文 {documents.length} 份{feed.truncated && "（来源截断，可能不完整）"}</p>
    {documents.map((doc) => <p key={doc.id}>
      <time dateTime={doc.publishedAt ?? date}>{doc.publishedAt ? exchangeClock("CN", new Date(doc.publishedAt)).time : "时刻未提供"}</time>
      {" · "}{announcementStageLabels[doc.stage]} · <a href={doc.url} target="_blank" rel="noreferrer">{doc.title}</a>
    </p>)}
  </>;
}

export default function StockFlowEvidence({ code, date, candles, flow, stale, staleFlow }: {
  code: string;
  date: string;
  candles: RealtimeMinuteCandle[];
  flow?: LevelOneFlowSummary;
  stale: boolean;
  staleFlow: boolean;
}) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  if (!/^[036]\d{5}$/.test(code) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (!user) return <p className="realtime-export-info">登录后可核对同刻量能、龙虎榜、沪深股通与公告时间。</p>;
  const first = candles[0];
  const last = candles.at(-1);
  return <section className={styles.panel} aria-label="量能和资金行为核对">
    <dl><HoldingTurnoverMetric code={code} market="CN" date={date} /></dl>
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>龙虎榜、沪深股通与当日公告 · {date} 北京时间</summary>
      {open && <>
        <div className={styles.row}>
          <strong>{first && last
            ? `分时 ${first.time} 开 ${formatNumber(first.open)} → ${last.time} 末价 ${formatNumber(last.close)}${stale ? "（旧快照）" : ""}`
            : "分时未覆盖"}</strong>
          {flow ? <>
            <span>L1 截至 {flow.lastTime}{staleFlow && "（旧快照）"}</span>
            {flow.totals.filter((bucket) => bucket.threshold > 0).map(({ threshold, net }) => (
              <span key={threshold}>≥{compactNumber(threshold)} 累计净差 {net == null ? "待核验" : `${compactNumber(net)} 元`}</span>
            ))}
          </> : <span>L1 方向尚未取得</span>}
          <button type="button" onClick={() => setRetry((value) => value + 1)}>刷新榜单与公告</button>
        </div>
        <Board key={`board-${retry}`} code={code} date={date} />
        <Announcements key={`news-${retry}`} code={code} date={date} />
        <p>榜单、公告、分时与 L1 截止时间独立。切片无法对应到席位，不能据此判定机构身份、交易意图或因果关系。</p>
      </>}
    </details>
  </section>;
}
