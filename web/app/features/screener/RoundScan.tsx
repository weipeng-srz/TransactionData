import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createRequestDeadline } from "../../lib/requestDeadline";
import { readScanStream } from "../../lib/screenerScan";
import { mainBoard, mergeRound, scoreQueue } from "../../lib/scanRanking";
import type { ScreenerFeed } from "../../lib/screenerTypes";
import { isValidScreenerFeed } from "./scanRecovery";
import styles from "../../screener/screener.module.css";

export default function RoundScan({ first, current, page, mainOnly, closed, onResult }: {
  first: ScreenerFeed; current: ScreenerFeed; page: number; mainOnly: boolean;
  closed: boolean;
  onResult: (feed: ScreenerFeed, page: number) => void;
}) {
  const active = useRef<AbortController | null>(null);
  const autoStart = useRef<number | null>(null);
  const [progress, setProgress] = useState("");
  const [failure, setFailure] = useState("");
  useEffect(() => () => { active.current?.abort(); active.current = null; }, [mainOnly, first]);
  const [rate, setRate] = useState<number>();
  const { round, sampling } = current.diagnostics;
  const startMainBoard = useEffectEvent(() => {
    if (mainOnly && round && sampling && round.completedPages === round.totalPages
      && Date.parse(round.expiresAt) > Date.now() && scoreQueue(current, true).length) void run(true);
  });
  useEffect(() => {
    if (!mainOnly) return;
    autoStart.current = window.setTimeout(startMainBoard, 400);
    return () => {
      if (autoStart.current != null) window.clearTimeout(autoStart.current);
      autoStart.current = null;
    };
  }, [first, mainOnly]);
  if (!round || !sampling) return <p>暂无可用的本轮报价，请重新扫描。</p>;
  const pending = scoreQueue(current, mainOnly);
  const fits = (code: string) => !mainOnly || mainBoard(code);
  const scored = current.opportunities.filter(item => fits(item.symbol)).length;
  const retries = sampling.failedHistory.filter(fits);
  const skipped = [...sampling.basisExcluded, ...sampling.shortHistory].filter(fits).length;
  const us = current.market === "US";
  const total = us ? current.diagnostics.expandedQualityCount : pending.length + scored + skipped + retries.length;
  const clock = (time: string) => new Date(time).toLocaleTimeString("zh-CN", {
    timeZone: us ? "America/New_York" : "Asia/Shanghai", hour12: false,
  });

  async function run(continuous: boolean, retry = false) {
    if (active.current || !round || !sampling || closed) return;
    if (autoStart.current != null) {
      window.clearTimeout(autoStart.current);
      autoStart.current = null;
    }
    if (!Number.isInteger(sampling.cap) || sampling.cap <= 0) return setFailure("批次数量异常，请刷新后再试");
    const controller = new AbortController();
    active.current = controller;
    setFailure("");
    let feed = current;
    let number = page;
    const started = performance.now();
    let processed = 0;
    try {
      const queue = retry ? retries : scoreQueue(current, mainOnly);
      const nextBatch = async () => {
        const slice = queue.splice(0, sampling!.cap);
        if (!slice.length) return;
        const symbols = slice.join(",");
        controller.signal.throwIfAborted();
        if (Date.now() >= Date.parse(round!.expiresAt)) throw new Error("本轮报价已过期，请刷新后重新排名");
        const deadline = createRequestDeadline(controller.signal, 30_000);
        setProgress("正在连接");
        try {
          const result = await deadline.run(async () => {
            const response = await fetch(`/api/screener?market=${current.market}&refresh=1`, {
              headers: { Accept: "application/x-ndjson", "X-TrendSight-Sample": symbols, "X-TrendSight-Round": round!.token },
              signal: deadline.signal, cache: "no-store",
            });
            if (!response.ok) throw new Error(response.status === 401 ? "登录已过期" : "补充扫描服务暂不可用");
            return readScanStream(response, deadline.signal, event => {
              if (!deadline.signal.aborted) setProgress(event.stage + (event.total ? " " + event.completed + "/" + event.total : ""));
            });
          });
          controller.signal.throwIfAborted();
          if (!isValidScreenerFeed(result, current.market)) throw new Error("返回的评分数据不完整或市场不匹配");
          if (result.diagnostics.sampling?.requested?.join(",") !== symbols) throw new Error("返回批次不匹配");
          if (Date.now() >= Date.parse(round!.expiresAt)) throw new Error("本轮报价已过期，未合入迟到结果");
          feed = mergeRound(feed, result);
          processed += slice.length;
          setRate(processed * 1000 / Math.max(1, performance.now() - started));
          onResult(feed, ++number);
          if (!result.opportunities.length && result.diagnostics.sampling.failedHistory.length) {
            throw new Error("本批日 K 请求全部失败，已暂停");
          }
        } finally { deadline.dispose(); }
      };
      // Disjoint requests share only the completed ranking. Cancel the sibling
      // on error or pause and never accept a late response from a previous run.
      const work = async () => {
        do { await nextBatch(); } while (continuous && queue.length && !controller.signal.aborted);
      };
      await Promise.all(continuous ? [work(), work()] : [work()]);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : "补充评分中断");
      controller.abort();
    } finally {
      if (active.current === controller) { active.current = null; setProgress(""); }
    }
  }
  const canScore = !closed && (pending.length > 0 || retries.length > 0);
  const incomplete = pending.length > 0 || retries.length > 0 || skipped > 0 || round.completedPages < round.totalPages;
  const estimate = closed ? "本轮评分已截止" : !pending.length ? "待评队列已清空"
    : rate && progress ? `按本轮速度预计剩余 ${Math.ceil(pending.length / rate)} 秒（不含失败重试，可能超出有效期）` : "剩余时间待测";
  return <div className={styles.batchScan}>
    <div className={styles.roundStatus}>
      <div>
        <strong>{us ? `涨幅榜去重 ${current.diagnostics.scannedCount} · 门槛排除 ${current.diagnostics.scannedCount - total} · 有效证券 ${total} · ` : mainOnly ? "沪深主板去重有效报价 · " : "去重有效报价 · "}已评分 {scored}/{total} · 待评 {pending.length} · 失败 {retries.length} · 样本或口径不足 {skipped}</strong>
        <div className={styles.roundCoverage}>
          <progress max={total || 1} value={scored} aria-label="实际评分覆盖" />
          <span>覆盖 {total ? (scored / total * 100).toFixed(1) + "%" : "待核验"} · {estimate}
            {incomplete && " · 尚未完整覆盖，空结果仅适用于已评分样本"}</span>
        </div>
      </div>
      {(canScore || progress) && <div className={styles.roundControls} role="group" aria-label="本轮补充评分">
        {progress ? <>
          <span role="status">{progress}</span><button type="button" onClick={() => active.current?.abort()}>暂停</button>
        </> : <>
          {pending.length > 0 && <>
            <button type="button" onClick={() => run(false)}>评分下一批</button>
            <button type="button" onClick={() => run(true)}>连续评分</button>
          </>}
          {retries.length > 0 && <button type="button" onClick={() => run(false, true)}>重试失败日 K</button>}
        </>}
      </div>}
    </div>
    {current.diagnostics.incomplete && <span>数据不完整 · {current.diagnostics.warnings.slice(0, 3).join(" · ")}</span>}
    <small>{round.snapshotKind === "post-close" ? "固定盘后快照（不代表个股收盘已定稿）" : round.snapshotKind === "versioned" ? "盘中报价版本" : "报价版本"} · {us ? "美东" : "北京"}时间 {clock(round.startedAt)} · 已取得 {round.completedPages}/{round.totalPages} 页 · 已完成补评 {page} 批。按本轮已评分样本统一排名。
      {us ? "只补评通过扩展门槛的证券。" : "主板模式在报价页齐全后自动连续评分，可暂停。"}
      {!closed && <>请保持页面打开。报价有效至 {clock(round.freshUntil ?? round.expiresAt)}，本轮评分截止 {clock(round.expiresAt)}。</>}
      {round.completedPages < round.totalPages && "补缺页将开启新的排名。"}</small>
    {failure && <span role="alert">{failure} · 已保留完成批次</span>}
  </div>;
}
