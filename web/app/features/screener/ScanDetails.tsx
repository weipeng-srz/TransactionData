import { useState } from "react";
import type { ScreenerFeed, ScreenerOpportunity } from "../../lib/screenerTypes";
import styles from "../../screener/screener.module.css";

export default function ScanDetails({ feed, visible, pending, queueLabel }: {
  feed: ScreenerFeed; visible: ScreenerOpportunity[]; pending?: string[]; queueLabel: string;
}) {
  const [symbol, setSymbol] = useState("");
  const { sampling, universeCount, scannedCount, failedPageCount, requestedPageCount } = feed.diagnostics;
  if (!sampling) return <p>旧快照未记录分组和排除明细，刷新后可查。</p>;
  const raw = symbol.trim().toUpperCase();
  const query = feed.market === "US" ? raw.replace(/^US:/, "") : raw.replace(/^CN:/, "");
  const scored = feed.opportunities.find((stock) => stock.symbol === query);
  const excluded = sampling.excluded.find((group) => group.symbols.includes(query));
  const reason = scored ? `已评分 ${scored.score} · ${visible.some(item => item.symbol === scored.symbol) ? "当前列表可见" : "未匹配当前策略或筛选"}`
    : sampling.basisExcluded?.includes(query) ? "价格口径待核验，可能存在日 K 与评分日不一致、权益变动或异常跳空"
    : excluded ? (pending?.includes(query) ? queueLabel + " · " : "") + excluded.label : sampling.shortHistory.includes(query) ? "日 K 不足 20 根"
    : sampling.failedHistory.includes(query) ? "日 K 获取或评分失败" : "本轮未读到此代码的有效报价";
  return <div className={styles.scanDetails}>
    <label>按代码核对 <input type="search" value={symbol} maxLength={15} placeholder={feed.market === "CN" ? "如 600000" : "如 AAPL"}
      onChange={(event) => setSymbol(event.target.value)} /></label>
    <output aria-live="polite">{query ? `${query} · ${reason}` : ""}</output>
    <p>行情源证券总数 {universeCount || "未知"} · 请求 {requestedPageCount} 页，失败 {failedPageCount} 页 · 有效去重报价 {scannedCount} 只。
      {feed.market === "CN" ? "最多读取 60 页，每页 100 只。" : "仅读涨幅榜前 14 页，每页 20 只。"}</p>
    <details>
      <summary>{feed.market === "CN" ? "沪深京入样条件" : "美股入样条件"}</summary>
      {feed.market === "CN" ? <ul>
        <li>涨停事件池单列。常规池排除 ST、退市或新股标识，要求股价高于 2 元、成交额至少 5000 万元、涨跌幅高于 −9.5%。</li>
        <li>趋势只取上涨股，按涨幅、换手及成交额排序。</li>
        <li>平台取涨跌幅 −3.5% 至 5%、换手率 0.3% 至 10%，按涨跌幅、换手、流动性和区间位置排序。</li>
      </ul> : <ul>
        <li>只取上涨证券，排除权证、配股权、单位证券。按涨幅、成交额和市值排序。</li>
        <li>标准池排除杠杆 ETF。价格 ≥ 5 美元，市值 ≥ 5 亿美元，估算成交额 ≥ 1000 万美元。</li>
        <li>扩展池要求价格 ≥ 2 美元，市值 ≥ 1 亿美元，估算成交额 ≥ 300 万美元。</li>
      </ul>}
    </details>
    <p>依次去重，每批上限 {sampling.cap} 只 · {sampling.groups.map(({ label, count }) => `${label} 入样 ${count}`).join(" · ")}</p>
    <p>未入样按首个原因计数 · {sampling.excluded.map(({ label, count }) => `${label} ${count}`).join(" · ") || "无"}</p>
    {sampling.shortHistory.length ? <p>日 K 不足 20 根 · {sampling.shortHistory.join("、")}</p> : null}
    {sampling.basisExcluded?.length ? <p>价格口径待核验 · {sampling.basisExcluded.join("、")}</p> : null}
    {sampling.failedHistory.length ? <p>日 K 获取或评分失败 · {sampling.failedHistory.join("、")}</p> : null}
  </div>;
}
