"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  accountStorage, flushAccountStorageKey, getAccountStorageStatus, getConfirmedAccountEntry,
  isAccountStorageKeyPending, subscribeAccountStorage,
} from "../../lib/accountStorage";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import { fetchCandidateEvidence, verifyCandidateBatch } from "../../lib/candidateEvidence";
import {
  freezeCandidates, outcomeSummary, rankCandidates, readBatches, roundStatus, trackingKey, trackingLimit, trackingRowLimit, type CandidateBatch,
} from "../../lib/candidateValidation";
import { exchangeClock } from "../../lib/quoteEvidence";
import { isBeijingListing } from "../../lib/screenerAssessment";
import type { ScreenerFeed, ScreenerMarket, ScreenerOpportunity } from "../../lib/screenerTypes";
import styles from "./CandidateValidation.module.css";

type Props = {
  feed: ScreenerFeed;
  stocks: ScreenerOpportunity[];
  previous: boolean;
  strategy: string;
  onOpen: (stock: ScreenerOpportunity) => void;
} | { market: ScreenerMarket; feed?: never };

const signed = (value: number, digits = 1) => (value > 0 ? "+" : "") + value.toFixed(digits);
const points = (value: number | null) => value == null ? "—" : signed(value) + " 分";
const emptyStocks: ScreenerOpportunity[] = [];

export default function CandidateValidation(props: Props) {
  const { feed } = props;
  const market = feed ? feed.market : props.market;
  const tradeDate = feed?.tradeDate ?? "";
  const stocks = feed ? props.stocks : emptyStocks;
  const previous = !feed || props.previous || roundStatus(feed.diagnostics.round).stale;
  const key = trackingKey(market);
  const stored = useSyncExternalStore(subscribeAccountStorage, () => accountStorage.getItem(key), () => null);
  const pending = useSyncExternalStore(subscribeAccountStorage, () => isAccountStorageKeyPending(key), () => false);
  const batches = readBatches(stored, market);
  const [selected, setSelected] = useState("");
  const [reports, setReports] = useState<Awaited<ReturnType<typeof fetchCandidateEvidence>>>(new Map());
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState("");
  const [visibleCount, setVisibleCount] = useState(100);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const ranked = useMemo(() => feed ? rankCandidates(feed, stocks, reports) : [], [feed, stocks, reports]);
  const batch = batches?.find((item) => item.date === selected) ?? batches?.[0];
  const recorded = batches?.some((item) => item.date === tradeDate);
  const overLimit = stocks.length > trackingRowLimit;
  const scored = ranked.filter(row => Number.isFinite(row.score)).length;
  const canTrack = ranked.some(row => Number.isFinite(row.score) && !isBeijingListing(row.stock));
  const sameDay = tradeDate === exchangeClock(market).date;
  const ready = !previous && canTrack && !overLimit && sameDay;
  const eligible = stocks.map((stock) => stock.symbol).filter((symbol) => /^[036]\d{5}$/.test(symbol));

  const run = async (action: "validate" | "freeze" | "verify") => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const user = getAccountStorageStatus().userId;
    const job = {
      signal: controller.signal,
      progress: (done: number, total: number) => setProgress("核验中 " + done + " / " + total),
    };
    setProgress(action === "freeze" ? "正在保存" : "正在核验");
    setMessage("");
    try {
      if (action === "validate") {
        if (!feed || previous || roundStatus(feed.diagnostics.round).stale) throw new Error("历史报价不可交叉验证，请刷新");
        const next = await fetchCandidateEvidence(eligible, tradeDate, job);
        job.signal.throwIfAborted();
        if (roundStatus(feed.diagnostics.round).stale) throw new Error("报价已过期，未采用迟到的核验结果");
        setReports((current) => new Map([...current, ...next]));
        const covered = [...next.values()];
        setMessage("完成 " + next.size + " 只查询，取得量能报告 " + covered.filter((v) => v.turnover && !v.turnover.turnoverFailed).length
          + " 份、公告响应 " + covered.filter((v) => v.announcements?.state === "ready").length + " 份。时间和样本满足条件才计分。");
        return;
      }
      if (!batches || !user) throw new Error("请检查账户与候选记录");
      let next: CandidateBatch[];
      if (action === "freeze") {
        if (!feed) return;
        next = freezeCandidates(feed, previous, props.strategy, ranked, batches, new Date());
      } else {
        if (!batch) return;
        const updated = await verifyCandidateBatch(batch, job);
        if (outcomeSummary(updated).count === outcomeSummary(batch).count) {
          throw new Error("没有新增可核验结果。请检查日 K 是否已定稿、标的是否停牌或数据源是否覆盖。");
        }
        next = batches.map((item) => item === batch ? updated : item);
      }
      job.signal.throwIfAborted();
      if (user !== getAccountStorageStatus().userId || accountStorage.getItem(key) !== stored || isAccountStorageKeyPending(key)) {
        throw new Error("账户或候选记录已更改，请重新核对");
      }
      const serialized = JSON.stringify(next);
      setProgress("正在保存");
      accountStorage.setItem(key, serialized);
      await flushAccountStorageKey(key);
      if (getConfirmedAccountEntry(key)?.value !== serialized) throw new Error("未收到匹配的数据库回执");
      if (action === "freeze") setSelected(tradeDate);
      setMessage(action === "freeze" ? "已保存本次排名，可在下个交易日收盘后核验。" : "已保存核验结果。缺失项保留原位，可再次补查。");
    } catch (error) {
      setMessage(job.signal.aborted ? "已取消核验" : error instanceof Error ? error.message : "核验失败，请重试");
    } finally {
      active.current = null;
      setProgress("");
    }
  };

  return <details className={styles.panel}>
    <summary>{feed ? "板块与公告交叉验证 · 当前候选 " + stocks.length + " 只" : "已留存候选"} · 次日跟踪 {batches?.length ?? "—"} 期</summary>
    <div className={styles.actions}>
      {feed && market === "CN" ? <button type="button" disabled={!!progress || previous || !eligible.length}
        onClick={() => void run("validate")}>核验同行、同刻成交额和公告（{eligible.length}）</button> : null}
      {feed ? <button type="button" disabled={!ready || !batches || pending || recorded || !!progress}
        onClick={() => void run("freeze")}>{pending ? "等待同步确认" : recorded ? "已留存当日首份排名" : feed.diagnostics.incomplete ? "留存部分扫描排名（今日仅一次）" : "留存本次排名"}</button> : null}
      {feed && !recorded && stocks.length > 0 && <span>
        {!scored ? "暂无有效交叉验证分，不能留存。请核对交易日期和基础项。" :
          !canTrack ? "仅北交所有效评分，次日核验未覆盖，不能留存。可加入研究观察池。" :
          previous || !sameDay ? "仅可留存本市场当日有效报价的排名。" :
          scored < stocks.length ? `交叉验证已评分 ${scored} 只，${stocks.length - scored} 只待核验。留存将保留全部名单，每日仅一次。` :
          "按交叉验证分留存，每日仅一次。"}
      </span>}
      {canTrack && stocks.some(isBeijingListing) && <span>北交所保留在名单内，暂不支持次日核验。</span>}
      {overLimit && !recorded && <span>完整排名共 {stocks.length} 只。留存前请筛至 {trackingRowLimit} 只以内。</span>}
      {progress && progress !== "正在保存" ? <button type="button" onClick={() => active.current?.abort()}>停止核验</button> : null}
      <span role="status">{progress || message}</span>
    </div>
    {!batches ? <p role="alert">历史记录格式异常，已保护原数据。</p> : null}
    {pending ? <p role="alert">候选记录尚未同步，请查看账户同步状态。</p> : null}
    {feed ? <>
    <p>{tradeDate || "日期待核验"} 扫描批次含未定稿日 K。只作候选排序，仍需核对报价与可交易性。
      {market === "US" ? "美股涨幅榜仅比较已评分样本，暂缺同刻量能和公告。" : "沪深标的可补查最近完整 5 分钟截点。同行仅为样本，公告与价格同时变化不能证明因果。"}</p>
    {ranked.length ? <div className={styles.scroll} role="region" aria-label="候选交叉验证明细" tabIndex={0}>
      <table>
        <thead><tr><th>候选 / 得分</th><th>行业或题材</th><th>同行涨 / 平 / 跌</th>
          <th>20 日相对{market === "CN" ? "沪深 300" : "SPY"}</th><th>同刻额比</th><th>公告线索</th><th>基础 / 风险</th></tr></thead>
        <tbody>{(feed.diagnostics.monitor ? ranked.slice(0, visibleCount) : ranked).map((row) => {
          const document = row.catalyst.item;
          return <tr key={row.stock.symbol}>
            <th scope="row"><button type="button" onClick={() => props.onOpen(row.stock)}>{row.stock.name} · {row.score?.toFixed(1) ?? "待核验"}</button>
              <small>{row.stock.symbol} · 附加项 {row.coverage}/5</small></th>
            <td>{row.sector ?? "待分类"}<small>{row.change == null ? "缺样本" : (row.index ? "指数 " : "同行均值 ") + signed(row.change, 2) + "% · " + points(row.factors.sector)}</small></td>
            <td>{row.count ? [row.up, row.count - row.up - row.down, row.down].join(" / ") : "缺样本"}
              <small>{row.peerBasis} · {points(row.factors.breadth)}</small></td>
            <td>{row.relative == null ? "窗口待核验" : signed(row.relative, 2) + " 个百分点"}<small>{points(row.factors.relative)}</small></td>
            <td>{row.ratio == null ? market === "US" || !/^[036]/.test(row.stock.symbol) ? "未覆盖" : row.checked ? "截点或样本不全" : "尚未核验" : row.time + " · " + row.ratio.toFixed(2) + " 倍"}
              <small>{points(row.factors.amount)}</small></td>
            <td>{isBeijingListing(row.stock) ? "未覆盖" : row.catalyst.note} · {points(row.factors.catalyst)}
              {document ? <small><a href={document.url} target="_blank" rel="noreferrer">{document.disclosureDate} {document.publishedAt ? exchangeClock("CN", new Date(document.publishedAt)).time : "仅日期"} · {document.title}</a></small> : null}</td>
            <td>{row.raw ?? "—"} / {row.risk == null ? "—" : points(-row.risk)}<small>{row.raw == null ? "日 K 日期或基础项缺失" : "已剔除原量价项"}</small></td>
          </tr>;
        })}</tbody>
      </table>
      {feed.diagnostics.monitor && ranked.length > visibleCount &&
        <button type="button" onClick={() => setVisibleCount(n => n + 100)}>显示更多同行明细（已显示 {visibleCount}/{ranked.length}）</button>}
    </div> : null}
    <details className={styles.method}><summary>排序口径与数据边界</summary>
      <p>取原评分的强度、趋势、动量和事件背景贡献，减一次原风险扣分。附加项为同期日 K 涨跌幅相对基准的百分点数 ÷ 2（±6 分）、行业指数或同行均涨跌幅百分点（±3 分）、3 ×（上涨数 − 下跌数）÷ 同行数（至少两只）、3 ×（同刻累计额 ÷ 前 20 日同刻中位数 − 1）（±3 分），以及公告线索。缺项不加减、不重分权重，合计限 0 至 100 分。沿用本批日 K 口径，结果不含现金分配。</p>
      <p>行业指数和同行优先取同刻对照，缺失时按原评分池同业两日 K 比较，均排除自身。巨潮公告限扫描日和前一自然日，扫描日仅采信时间明确且未晚于扫描的原文。风险关键词扣 3 分且优先，合同、订单、批复等通过或实施线索加 3 分。关键词仅供查证，请核对原文。</p>
    </details>
    </> : null}
    <section className={styles.history} aria-label="候选次日表现">
      <div className={styles.actions}>
        <strong>次日表现</strong>
        {batch ? <><AppSelect aria-label="留存日期" value={batch.date} disabled={!!progress} onChange={(event) => setSelected(event.target.value)}>
          {batches?.map((item) => <SelectOption key={item.date} value={item.date}>{item.date} · {item.strategy}</SelectOption>)}
        </AppSelect>
          <button type="button" disabled={!!progress || pending || batch.rows.every(row => !!row.result || isBeijingListing({ market, symbol: row.symbol }))}
            onClick={() => void run("verify")}>核验 {batch.target} 未完成项</button></> : null}
      </div>
      <p>每个市场每天可手动留存一份当日扫描的筛后排名，保留最近 {trackingLimit} 期。按下一交易日常规盘开盘至收盘计算标的涨跌，不代表成交或账户收益。缺日 K、停牌或收盘待核验均保留在名单内。</p>
      {batch ? <Outcome batch={batch} /> : null}
    </section>
  </details>;
}

function Outcome({ batch }: { batch: CandidateBatch }) {
  const { count, total, up, mean } = outcomeSummary(batch);
  return <>
    <p>{batch.incomplete ? "部分扫描 · " : ""}扫描于当地 {exchangeClock(batch.market, new Date(batch.snapshotAt)).time} · 留存 {exchangeClock(batch.market, new Date(batch.frozenAt)).time} · 核验 {count}/{total} 只 · 上涨 {count ? (100 * up / count).toFixed(1) + "%（" + up + "/" + count + "）" : "—"} · 等权平均 {mean == null ? "—" : signed(mean, 2) + "%"}</p>
    <ol className={styles.results}>{batch.rows.map(({ name, symbol, result, score, coverage }) => <li key={symbol}>
      {name} {symbol} · {score ?? "—"} 分 · 附加项 {coverage}/5
      <small>{result ? (batch.market === "CN" ? "CNY " : "USD ") + result.open + " → " + result.close + " · " + signed((result.close / result.open - 1) * 100, 2) + "%" : isBeijingListing({ market: batch.market, symbol }) ? "北交所未覆盖" : "待核验"}</small>
    </li>)}</ol>
  </>;
}
