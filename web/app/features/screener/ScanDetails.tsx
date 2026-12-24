import RoundScan from "./RoundScan";
import { useEffect, useRef, useState } from "react";
import { createRequestDeadline } from "../../lib/requestDeadline";
import { readScanStream } from "../../lib/screenerScan";
import type { ScanProgress, ScreenerFeed, ScreenerOpportunity } from "../../lib/screenerTypes";
import styles from "../../screener/screener.module.css";

export default function ScanDetails({ feed, visible }: { feed: ScreenerFeed; visible: ScreenerOpportunity[] }) {
  const [symbol, setSymbol] = useState("");
  const { sampling, universeCount, scannedCount, failedPageCount, requestedPageCount } = feed.diagnostics;
  if (!sampling) return <p>旧快照未记录分组和排除明细，刷新后可查。</p>;
  const query = symbol.trim().toUpperCase();
  const scored = feed.opportunities.find((stock) => stock.symbol === query);
  const excluded = sampling.excluded.find((group) => group.symbols.includes(query));
  const reason = scored ? `已评分 ${scored.score} · ${visible.some(item => item.symbol === scored.symbol) ? "当前列表可见" : "未匹配当前策略或筛选"}`
    : sampling.basisExcluded?.includes(query) ? "价格口径待核验，原始日 K 跨权益事件或异常跳空"
    : excluded ? excluded.label : sampling.shortHistory.includes(query) ? "日 K 不足 20 根"
    : sampling.failedHistory.includes(query) ? "日 K 获取或评分失败" : "本轮未读到此代码的有效报价";
  return <div className={styles.scanDetails}>
    <p>行情源证券总数 {universeCount || "未知"} · 请求 {requestedPageCount} 页，失败 {failedPageCount} 页 · 有效去重报价 {scannedCount} 只。
      {feed.market === "CN" ? "最多读取 60 页，每页 100 只。" : "仅读涨幅榜前 14 页，每页 20 只。"}</p>
    <p>{feed.market === "CN"
      ? "涨停事件池单列。常规池要求股价高于 2 元、成交额至少 5000 万元、涨跌幅高于 −9.5%，排除 ST、退市或新股标识。趋势取上涨股，按涨幅、换手及成交额排序。平台取涨跌幅 −3.5% 至 5%、换手率 0.3% 至 10%，按涨跌幅、换手、流动性和区间位置排序。"
      : "只取上涨证券，排除权证、配股权、单位证券。标准池要求价格至少 5 美元、市值至少 5 亿美元、估算成交额至少 1000 万美元，排除杠杆 ETF。扩展池下限分别为 2 美元、1 亿美元、300 万美元。按涨幅、成交额和市值排序。"}</p>
    <p>依次去重，每批上限 {sampling.cap} 只 · {sampling.groups.map(({ label, count }) => `${label} 入样 ${count}`).join(" · ")}</p>
    <p>未入样按首个原因计数 · {sampling.excluded.map(({ label, count }) => `${label} ${count}`).join(" · ") || "无"}</p>
    {sampling.shortHistory.length ? <p>日 K 不足 20 根 · {sampling.shortHistory.join("、")}</p> : null}
    {sampling.basisExcluded?.length ? <p>价格口径待核验 · {sampling.basisExcluded.join("、")}</p> : null}
    {sampling.failedHistory.length ? <p>日 K 获取或评分失败 · {sampling.failedHistory.join("、")}</p> : null}
    <label>按代码核对 <input type="search" value={symbol} maxLength={15} placeholder={feed.market === "CN" ? "如 600000" : "如 AAPL"}
      onChange={(event) => setSymbol(event.target.value)} /></label>
    <output>{query ? `${query} · ${reason}` : ""}</output>
  </div>;
}

export function SupplementScan({ first, current, page, onResult, mainOnly }: {
  mainOnly?: boolean;
  first: ScreenerFeed; current: ScreenerFeed; page: number; onResult: (feed: ScreenerFeed, page: number) => void;
}) {
  const [loading, setLoading] = useState<number | null>(null);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [failure, setFailure] = useState<{ page: number; message: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const { market } = first;
  const initial = first.diagnostics.sampling;
  const queue = initial?.excluded.find((group) => group.eligible)?.symbols;
  if (market === "CN") return <RoundScan first={first} current={current} mainOnly={!!mainOnly} page={page} onResult={onResult} />;
  if (!initial || !queue?.length) return null;
  const size = initial.cap;
  const pages = Math.ceil(queue.length / size);
  const load = async (target: number) => {
    if (active.current) return;
    setFailure(null);
    if (!target) return onResult(first, 0);
    const symbols = queue.slice((target - 1) * size, target * size).join(",");
    const controller = new AbortController();
    active.current = controller;
    const deadline = createRequestDeadline(controller.signal, 30_000);
    setLoading(target);
    setProgress(null);
    let stage = "连接选股服务";
    try {
      const result = await deadline.run(async () => {
        const response = await fetch(`/api/screener?market=${market}&refresh=1`, {
          headers: { Accept: "application/x-ndjson", "X-TrendSight-Sample": symbols },
          signal: deadline.signal, cache: "no-store",
        });
        if (!response.ok || !response.headers.get("Content-Type")?.includes("application/x-ndjson"))
          throw new Error(response.status === 401 ? "登录已过期" : "补充扫描服务暂不可用");
        return readScanStream(response, deadline.signal, (event) => {
          stage = event.stage;
          setProgress(event);
        });
      });
      if (result.market !== market || result.diagnostics.sampling?.requested?.join(",") !== symbols
        || !Array.isArray(result.opportunities)) throw new Error("返回批次不匹配，请重试");
      if (!controller.signal.aborted) onResult(result, target);
    } catch (error) {
      if (!controller.signal.aborted) setFailure({ page: target, message: `${stage} · ${error instanceof Error ? error.message : "扫描失败"}` });
    } finally {
      active.current = null;
      deadline.dispose();
      if (!controller.signal.aborted) setLoading(null);
    }
  };
  const requested = current.diagnostics.sampling?.requested;
  return <div className={styles.batchScan}>
    <div>
      <strong>{page ? `补充批 ${page} / ${pages}` : `首批 · 另有 ${queue.length} 只待评分`}</strong>
      {page > 0 ? <button type="button" disabled={loading !== null} onClick={() => load(0)}>返回首批</button> : null}
      {page > 1 ? <button type="button" disabled={loading !== null} onClick={() => load(page - 1)}>上一批</button> : null}
      {page < pages ? <button type="button" disabled={loading !== null} onClick={() => load(page + 1)}>评分下一批 {Math.min(size, queue.length - page * size)} 只</button> : null}
      {page > 0 && !failure ? <button type="button" disabled={loading !== null} onClick={() => load(page)}>刷新本批</button> : null}
      {loading !== null ? <span role="status">第 {loading} 补充批 · {progress?.stage ?? "连接中"} {progress?.total ? `${progress.completed}/${progress.total}` : ""}</span> : null}
    </div>
    {failure ? <div role="alert">补充批 {failure.page} 失败 · {failure.message} · 保留当前结果
      <button type="button" onClick={() => load(failure.page)}>重试补充批</button></div> : null}
    {requested ? <span>本批请求 {requested.length} 只 · 重新核验后缺报价或未达门槛 {requested.length - current.diagnostics.prefilterCount} 只
      {current.diagnostics.incomplete ? ` · 数据不完整 · ${current.diagnostics.warnings.join("，")}` : ""}</span> : null}
    <small>首批因限额未评分的代码按当时行情列表顺序分批。每批重取行情、单独排名。刷新全页重新生成首批。</small>
  </div>;
}
