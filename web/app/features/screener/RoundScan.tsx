import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createRequestDeadline } from "../../lib/requestDeadline";
import { readScanStream } from "../../lib/screenerScan";
import { mergeRound, scoringCoverage, scoringEstimate } from "../../lib/scanRanking";
import type { ScreenerFeed } from "../../lib/screenerTypes";
import { isValidScreenerFeed } from "./scanRecovery";
import styles from "../../screener/screener.module.css";

export default function RoundScan({ first, current, page, mainOnly, autoMain, closed, onResult }: {
  first: ScreenerFeed; current: ScreenerFeed; page: number; mainOnly: boolean;
  autoMain: boolean;
  closed: boolean;
  onResult: (feed: ScreenerFeed, page: number) => void;
}) {
  const active = useRef<AbortController | null>(null);
  const autoStart = useRef<number | null>(null);
  const [progress, setProgress] = useState("");
  const [failure, setFailure] = useState("");
  useEffect(() => () => { active.current?.abort(); active.current = null; }, [mainOnly, autoMain, first]);
  const [rate, setRate] = useState<number>();
  const { round, sampling } = current.diagnostics;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!round || closed) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [round, closed]);
  const us = current.market === "US";
  const { pending, scored, total, skipped, retries, balanced } = scoringCoverage(current, mainOnly);
  const startMainBoard = useEffectEvent(() => {
    if (((mainOnly && autoMain) || us) && round && sampling && balanced && round.completedPages === round.totalPages
      && Date.parse(round.expiresAt) > Date.now() && pending.length) void run(true);
  });
  useEffect(() => {
    if (!(mainOnly && autoMain) && !us) return;
    autoStart.current = window.setTimeout(startMainBoard, 400);
    return () => {
      if (autoStart.current != null) window.clearTimeout(autoStart.current);
      autoStart.current = null;
    };
  }, [first, mainOnly, autoMain, us]);
  if (!round || !sampling) return <p className={styles.scanUnavailable}>
    {current.diagnostics.analyzedCount ? "已评分结果仍可查看。" : ""}当前快照不支持补评，刷新可重新扫描。
  </p>;

  const clock = (time: string) => new Date(time).toLocaleTimeString("zh-CN", {
    timeZone: us ? "America/New_York" : "Asia/Shanghai", hour12: false,
  });

  async function run(continuous: boolean, retry = false) {
    if (active.current || !round || !sampling || closed || !balanced) return;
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
      const queue = retry ? [...retries] : [...pending];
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
              headers: { Accept: "application/x-ndjson", "X-TrendSight-Job": "background",
                ...(continuous && !retry ? { "X-TrendSight-Recover": "1" } : {}), "X-TrendSight-Sample": symbols, "X-TrendSight-Round": round!.token },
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
  const canScore = balanced && !closed && (pending.length > 0 || retries.length > 0);
  const incomplete = pending.length > 0 || retries.length > 0 || skipped > 0 || round.completedPages < round.totalPages;
  const estimate = closed ? "本轮评分已截止" : !pending.length ? "待评队列已清空"
    : (progress && scoringEstimate(current, pending.length, rate, now)) || "剩余时间待测";
  return <div className={styles.batchScan}>
    {!balanced && <span role="alert">本轮证券数量无法对账，已停止补评，请刷新。</span>}
    <div className={styles.roundStatus}>
      <div>
        <div className={styles.roundCounts}>
          <span>{us ? `涨幅榜去重 ${current.diagnostics.scannedCount} · 门槛排除 ${current.diagnostics.scannedCount - total} · 有效证券 ${total}` : mainOnly ? "沪深主板去重有效报价" : "去重有效报价"}</span>
          <span> · 已评分 <strong>{scored}/{total}</strong></span>
          <span> · {closed ? "截止剩余" : "待评"} <strong>{balanced ? pending.length : "未知"}</strong></span>
          <span> · 失败 <strong data-warning={retries.length > 0}>{retries.length}</strong></span>
          <span> · 样本或口径不足 <strong>{skipped}</strong></span>
        </div>
        <div className={styles.roundCoverage}>
          <span>覆盖 {balanced && total ? (scored / total * 100).toFixed(1) + "%" : "待核验"} · {estimate}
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
    {current !== first && current.diagnostics.incomplete && <span>数据不完整 · {current.diagnostics.warnings.slice(0, 3).join(" · ")}</span>}
    <details className={styles.roundMethod}>
      <summary>
        <span>{round.snapshotKind === "post-close" ? "固定盘后快照 · 个股定稿另核" : round.snapshotKind === "versioned" ? "盘中报价版本" : "报价版本"} · {us ? "美东" : "北京"}时间 {clock(round.startedAt)}</span>
        {!closed && <span>{round.snapshotKind === "post-close" || current.diagnostics.resumedFrom ? "仅供回看" : `报价有效至 ${clock(round.freshUntil ?? round.expiresAt)}`} · 评分截止 {clock(round.expiresAt)}</span>}
        <span>已补评 {page} 批 · 补评说明</span>
      </summary>
      <ul>
        <li>已取得 {round.completedPages}/{round.totalPages} 页，按本轮已评分样本统一排名。{round.completedPages < round.totalPages && "补缺页将开启新的排名。"}</li>
        <li>{us ? "报价页齐全后自动补评扩展门槛内的证券，可暂停。" : "板块仅筛选当前样本。选择“主板＋全部评分”组合预设后，报价页齐全时自动补评，可暂停。"}</li>
        {!closed && <li>{round.volatile ? "断点仅临时缓存，服务切换后可能需要刷新。" : "已提交批次可在服务端继续，后续批次需保持页面打开。"}剩余 {Math.max(0, Math.ceil((Date.parse(round.expiresAt) - now) / 1000))} 秒。</li>}
      </ul>
    </details>
    {failure && <span role="alert">{failure} · 已保留完成批次</span>}
  </div>;
}
