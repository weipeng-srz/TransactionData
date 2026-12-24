import { useEffect, useRef, useState } from "react";
import { createRequestDeadline } from "../../lib/requestDeadline";
import { readScanStream } from "../../lib/screenerScan";
import { mainBoard, mergeRound, scoreQueue } from "../../lib/scanRanking";
import type { ScreenerFeed } from "../../lib/screenerTypes";
import styles from "../../screener/screener.module.css";

export default function RoundScan({ first, current, page, mainOnly, onResult }: {
  first: ScreenerFeed; current: ScreenerFeed; page: number; mainOnly: boolean;
  onResult: (feed: ScreenerFeed, page: number) => void;
}) {
  const active = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState("");
  const [failure, setFailure] = useState("");
  useEffect(() => () => { active.current?.abort(); active.current = null; }, [mainOnly, first]);
  const { round, sampling } = current.diagnostics;
  if (!round || !sampling) return <p>暂无可用的本轮报价，请重新扫描。</p>;
  const pending = scoreQueue(current, mainOnly);
  const fits = (code: string) => !mainOnly || mainBoard(code);
  const scored = current.opportunities.filter(item => fits(item.symbol)).length;
  const retries = sampling.failedHistory.filter(fits);
  const skipped = [...sampling.basisExcluded, ...sampling.shortHistory].filter(fits).length;
  const total = pending.length + scored + skipped + retries.length;

  async function run(continuous: boolean, retry = false) {
    if (active.current || !round || !sampling) return;
    const controller = new AbortController();
    active.current = controller;
    setFailure("");
    let feed = current;
    let number = page;
    try {
      do {
        controller.signal.throwIfAborted();
        if (Date.now() >= Date.parse(round.expiresAt)) throw new Error("本轮报价已过期，请刷新后重新排名");
        const symbols = (retry ? retries : scoreQueue(feed, mainOnly)).slice(0, sampling.cap).join(",");
        if (!symbols) break;
        const deadline = createRequestDeadline(controller.signal, 30_000);
        setProgress("正在连接");
        try {
          const result = await deadline.run(async () => {
            const response = await fetch("/api/screener?market=CN&refresh=1", {
              headers: { Accept: "application/x-ndjson", "X-TrendSight-Sample": symbols, "X-TrendSight-Round": round.token },
              signal: deadline.signal, cache: "no-store",
            });
            if (!response.ok) throw new Error(response.status === 401 ? "登录已过期" : "补充扫描服务暂不可用");
            return readScanStream(response, deadline.signal, event => {
              if (!deadline.signal.aborted) setProgress(event.stage + (event.total ? " " + event.completed + "/" + event.total : ""));
            });
          });
          controller.signal.throwIfAborted();
          if (result.diagnostics.sampling?.requested?.join(",") !== symbols) throw new Error("返回批次不匹配");
          feed = mergeRound(feed, result);
          onResult(feed, ++number);
          if (!result.opportunities.length && result.diagnostics.sampling.failedHistory.length) {
            throw new Error("本批日 K 请求全部失败，已暂停");
          }
        } finally { deadline.dispose(); }
      } while (continuous);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : "补充评分中断");
    } finally {
      if (active.current === controller) { active.current = null; setProgress(""); }
    }
  }
  return <div className={styles.batchScan}>
    <div><strong>{mainOnly ? "沪深主板" : "有效报价"}已评分 {scored}/{total} · 待评 {pending.length} · 失败 {retries.length} · 样本或口径不足 {skipped}</strong>
      <progress max={total || 1} value={scored} aria-label="实际评分覆盖" />
      {progress ? <><span role="status">{progress}</span><button type="button" onClick={() => active.current?.abort()}>暂停</button></> :
        <>{pending.length > 0 && <><button type="button" onClick={() => run(false)}>评分下一批</button>
          <button type="button" onClick={() => run(true)}>连续评分</button></>}
          {retries.length > 0 && <button type="button" onClick={() => run(false, true)}>重试失败日 K</button>}</>}
    </div>
    {current.diagnostics.incomplete && <span>数据不完整 · {current.diagnostics.warnings.slice(0, 3).join(" · ")}</span>}
    <small>已取得 {round.completedPages}/{round.totalPages} 页。按本轮已评分样本统一排名，先评预筛池，再扩展至其余有效报价。
      连续评分需保持页面打开，报价有效至 {new Date(round.expiresAt).toLocaleTimeString("zh-CN", { hour12: false })}。补缺页请用「继续扫描」，重新计算排名。</small>
    {failure && <span role="alert">{failure} · 已保留完成批次</span>}
  </div>;
}
