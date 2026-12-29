"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { parseTradeIntel, previewTradeIntel, tradeIntelFileBytes, type TradeIntelPreview } from "../../lib/tradeIntel";
import type { JournalState, ReviewEntry } from "../../lib/tradingJournal";
import styles from "./TradeIntelObservations.module.css";

const labels = { new: "可新增", duplicate: "内容重复", conflict: "同 ID 冲突", readOnly: "仅联查" };
const pageSize = 20;

export default function TradeIntelObservations({ journal, userId, saving, onImport, onRelated }: {
  journal: JournalState;
  userId: string;
  saving: boolean;
  onImport: (preview: TradeIntelPreview, selected: ReadonlySet<number>) => Promise<boolean>;
  onRelated: (entry: ReviewEntry) => void;
}) {
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const [source, setSource] = useState<{ name: string; preview: TradeIntelPreview } | null>(null);
  const [selected, setSelected] = useState(new Set<number>());
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [binding, setBinding] = useState("");

  useEffect(() => () => { request.current++; controller.current?.abort(); }, []);

  function clear() {
    request.current++;
    controller.current?.abort();
    setBinding("");
    setSource(null); setSelected(new Set()); setError(""); setQuery(""); setLimit(pageSize); setLoading(false);
  }

  async function readOnline(checkOnly = false) {
    clear();
    const token = request.current;
    const abort = new AbortController();
    controller.current = abort;
    const timeout = setTimeout(() => abort.abort(), 15_000);
    setLoading(true);
    try {
      const response = await fetch("/api/trade-intel", { method: checkOnly ? "HEAD" : "GET", cache: "no-store", redirect: "error", signal: abort.signal });
      if (token !== request.current) return;
      if (checkOnly) {
        if (response.status === 401) throw new Error("请先登录。");
        if (response.status === 404) throw new Error("当前账户未启用在线联查。请核对 Worker 的 TRADE_INTEL_ACCOUNT 与 TRADE_INTEL_ORIGIN，或选择本机日志。");
        if (response.status !== 204) throw new Error("无法确认绑定，请核对服务版本或稍后重试。");
        setBinding("当前账户已绑定。尚未读取日志，点击「在线只读联查」可验证服务连接。");
        return;
      }
      const data = await response.json();
      if (token !== request.current) return;
      if (!response.ok) throw new Error(data.error || "在线联查失败");
      if (data.userId !== userId) throw new Error("登录账户已变化，请重新打开复盘。");
      if (data.observations?.length === 0) throw new Error("Trade Intel 暂无日志。");
      const items = parseTradeIntel(JSON.stringify(data));
      const at = new Date(data.fetchedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
      setSource({ name: `在线日志 · 读取于 ${at} 北京时间`, preview: previewTradeIntel(items, journal, userId) });
    } catch (reason) {
      if (token === request.current) setError(abort.signal.aborted ? "联查超时，请重试。" :
        reason instanceof Error ? reason.message : "无法联查，请核对服务连接。");
    } finally {
      clearTimeout(timeout);
      if (token === request.current) setLoading(false);
    }
  }

  async function readFile(file: File) {
    clear();
    const token = request.current;
    setLoading(true);
    try {
      if (file.size > tradeIntelFileBytes) throw new Error("文件不能超过 2 MiB");
      const buffer = await file.arrayBuffer();
      if (token !== request.current) return;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      setSource({ name: file.name, preview: previewTradeIntel(parseTradeIntel(text), journal, userId) });
    } catch (reason) {
      if (token === request.current) setError(reason instanceof TypeError ? "请使用 UTF-8 编码的日志文件"
        : reason instanceof Error ? reason.message : "未能读取观察日志");
    } finally {
      if (token === request.current) setLoading(false);
    }
  }

  const rows = source?.preview.rows ?? [];
  const search = query.trim().toLowerCase();
  const matches = rows.filter(({ entry }) => !search || [entry.market, entry.code, entry.name, entry.date,
    entry.title, entry.setup, entry.thesis, entry.nextAction].some(value => value.toLowerCase().includes(search)));
  const visible = matches.slice(0, limit);
  const stale = source && source.preview.base !== journal;
  const related = useMemo(() => {
    const groups = new Map<string, ReviewEntry[]>();
    if (source) for (const item of [...journal.entries].sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt))) {
      const key = item.market + ":" + item.code;
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
    }
    return groups;
  }, [source, journal]);

  return <details className={styles.panel}>
    <summary>Trade Intel 观察日志 · 只读联查与导入</summary>
    <p>只读查询服务端配置的日志，或选择本机保存的日志页面、JSON 或 JSONL。文件最多 2 MiB、2,000 条。已确认成交仅供联查。勾选并确认后只新增观察草稿，不改持仓或交易流水。</p>
    <details className={styles.format}>
      <summary>查看文件格式</summary>
      <p>可保存完整的 Trade Intel /journal 页面为 HTML。JSON 支持单条、数组、每行一条或含 observations 数组的对象。日期按北京时间填写。建议保留稳定的 id，复核日期可选。</p>
      <code>{'{"id":"example-01","market":"US","code":"XYZ","date":"2026-10-20","action":"暂不买入","reason":"等待财报核实","nextAction":"复查收入增速","reviewDate":"2026-10-30"}'}</code>
    </details>
    <div className={styles.actions}>
      <button type="button" onClick={() => readOnline(true)} disabled={saving || loading || !!source}>检查联查绑定</button>
      <button type="button" onClick={() => readOnline()} disabled={saving || loading}>在线只读联查</button>
      <label>选择观察日志<input type="file" accept=".html,.htm,.json,.jsonl,.ndjson,application/json,text/html" disabled={saving}
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) return readFile(file);
        }} /></label>
      {loading && <span role="status">正在读取…</span>}
      {(loading || source || error) && <button type="button" disabled={saving} onClick={clear}>清除预览</button>}
    </div>
    {binding && !source && !error && <p role="status">{binding}</p>}
    {error && <p role="alert">{error}</p>}
    {source && <>
      <p role="status">{source.name} · 共 {rows.length} 条
        {Object.entries(labels).map(([status, label]) => <span key={status}> · {label} {rows.filter(row => row.status === status).length}</span>)}
        {rows.some(row => row.entry.journal) && <span> · 来源复盘 {rows.reduce((sum, row) => sum + (row.entry.journal?.reviews.length ?? 0), 0)} 次</span>}
      </p>
      {stale ? <div className={styles.actions}>
        <span role="alert">账户复盘已变化，请重新核对后勾选。</span>
        <button type="button" disabled={saving} onClick={() => {
          setSource({ ...source, preview: previewTradeIntel(rows.map(row => row.entry), journal, userId) });
          setSelected(new Set()); setError("");
        }}>重新核对</button>
      </div> : <>
        <div className={styles.actions}>
          <label>查找日志<input type="search" placeholder="证券、日期、理由或决策" value={query}
            onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} /></label>
          <span>显示 {visible.length} / {matches.length}</span>
          <button type="button" disabled={saving || !visible.some(row => row.status === "new")}
            onClick={() => setSelected(new Set([...selected, ...visible.filter(row => row.status === "new").map(row => row.index)]))}>勾选当前显示的新增项</button>
          <button type="button" disabled={saving || !selected.size} onClick={() => setSelected(new Set())}>清空勾选</button>
        </div>
        <div className={styles.rows}>
          {visible.map(({ entry, status, index }) => {
            const history = related.get(entry.market + ":" + entry.code) ?? [];
            const latest = history.find(item => item.id === entry.id) ?? history[0];
            const result = latest?.followUps?.at(-1);
            return <article key={index}>
              <label className={styles.choice}>
                <input type="checkbox" checked={selected.has(index)} disabled={saving || status !== "new"}
                  onChange={event => {
                    const next = new Set(selected);
                    if (event.target.checked) next.add(index); else next.delete(index);
                    setSelected(next);
                  }} />
                <strong>第 {index + 1} 条 · {labels[status]} · {entry.date} · {entry.market} {entry.code} · {entry.title}</strong>
              </label>
              <div>
                <p>{entry.setup}</p>
                <p>理由 · {entry.thesis}</p>
                {entry.nextAction && <p>{!entry.journal && "下一步 · "}{entry.nextAction}</p>}
                {entry.journal && <details>
                  <summary>{entry.journal.status} · 来源时点与证据 · 追加复盘 {entry.journal.reviews.length} 次</summary>
                  <p>{entry.journal.clocks}</p>
                  <p>当时证据 · {entry.journal.evidence}</p>
                  {entry.journal.reviews.map((result, i) => <p key={i}>{result}</p>)}
                  <p>来源复盘仅供比对，不写入本地复核结果。</p>
                </details>}
                {status === "new" && <p>{entry.reviewDate ? `计划复核 · ${entry.reviewDate}` : "未设复核日，可在导入后安排"}</p>}
              </div>
              <div>
                {latest ? <>
                  <button type="button" onClick={() => onRelated(entry)}>查看同股复盘 {history.length} 篇</button>
                  <p>{entry.id === latest.id ? "对应记录" : "最近记录"} · {latest.date} · {latest.title || "未命名复盘"}</p>
                  {latest.thesis && <p>原依据 · {latest.thesis}</p>}
                  {result ? <p>复核 · {result.reviewedDate} · {result.result}</p> : latest.lesson && <p>结论 · {latest.lesson}</p>}
                </> : <p>暂无同股复盘</p>}
              </div>
            </article>;
          })}
          {matches.length > limit && <button type="button" onClick={() => setLimit(limit + pageSize)}>继续显示日志</button>}
        </div>
        <div className={styles.actions}>
          <span>已勾选 {selected.size} 条{selected.size > visible.filter(row => selected.has(row.index)).length && "，含当前未显示的记录"}</span>
          <button type="button" className={styles.confirm} disabled={saving || !selected.size} onClick={async () => {
            setError("");
            if (await onImport(source.preview, selected)) clear();
            else setError("尚未确认保存，请核对页面顶部的账户提示。清除预览不会撤回已提交的更改。");
          }}>确认新增观察草稿</button>
        </div>
      </>}
    </>}
  </details>;
}
