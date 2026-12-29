"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import SiteBanner from "../components/SiteBanner";
import { useAppearance } from "../components/AppearanceProvider";
import MinuteReplay from "../features/portfolio/MinuteReplay";
import PerspectiveGrid from "../features/trade-pivot/PerspectiveGrid";
import { pivotSample } from "../features/trade-pivot/pivotSample";
import { parseCnStockCode } from "../lib/cnMarketValidation";
import { realtimeFeed } from "../lib/realtimeFeed";
import { loadLevelOneFile } from "../lib/levelOneFlow";
import { receiveTradePivot } from "../lib/tradePivotTransfer";
import {
  parsePivotFile, pivotMaxBytes, pivotMaxFiles, mergePivotFiles, markPivotStale, pivotSelection, pivotBands,
  pivotColumns, pivotDimensions, type PivotFile, type PivotRow,
} from "../lib/tradePivot";
import styles from "./page.module.css";

const emptyFilters = { id: "", band: "", session: "" };
const presets = [
  { label: "时段分布", rows: ["交易时段", "方向"], columns: [] },
  { label: "金额分档", rows: ["金额区间", "方向"], columns: ["证券"] },
  { label: "分时对比", rows: ["交易日", "15 分钟段末"], columns: ["方向"] },
  { label: "多股对照", rows: ["证券", "交易日"], columns: ["方向"] },
];
const money = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat("zh-CN");
const format = (amount: number) => money.format(amount / 10000);

async function fetchPivot(code: string, signal: AbortSignal) {
  const quote = await realtimeFeed.request({ code, market: "CN" }, signal);
  if ("quoteUnavailable" in quote) throw new Error("缺少有效报价，无法确定当前交易日");
  const request = { code, name: quote.name || code, date: quote.date, previousClose: quote.previousClose };
  const { csv } = await loadLevelOneFile("/api/local-stock-trades", request, signal);
  return parsePivotFile(csv, "在线获取", request);
}

export default function TradePivotPage() {
  const { appearance, toggleAppearance } = useAppearance();
  const [code, setCode] = useState("");
  const [files, setFiles] = useState<PivotFile[]>([]);
  const [filters, setFilters] = useState(emptyFilters);
  const [layout, setLayout] = useState(presets[0]);
  const [loading, setLoading] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<AbortController | null>(null);
  const latest = useRef<PivotFile[]>([]);
  const example = files[0]?.origin === "模拟样本";

  const apply = useCallback((list: PivotFile[]) => {
    const sameSelection = list.length === latest.current.length && list.every((file, index) =>
      file.id === latest.current[index].id && (file.origin === "模拟样本") === (latest.current[index].origin === "模拟样本"));
    latest.current = list;
    setFiles(list);
    setFilters(previous => {
      if (!sameSelection) return emptyFilters;
      if (previous.session && !list.some(f => f.rows.some(row => row.交易时段 === previous.session))) return { ...previous, session: "" };
      return previous;
    });
    setError("");
  }, []);

  const read = useCallback(async (label: string, task: (signal: AbortSignal) => Promise<PivotFile[]>, refreshCode?: string) => {
    current.current?.abort();
    const active = new AbortController();
    current.current = active;
    setLoading(label);
    setError("");
    try {
      const batch = await task(active.signal);
      if (!active.signal.aborted) apply(mergePivotFiles(latest.current, batch));
    } catch (e) {
      if (!active.signal.aborted) {
        if (refreshCode) apply(markPivotStale(latest.current, refreshCode));
        setError(e instanceof Error ? e.message : "成交明细读取失败");
      }
    } finally {
      if (current.current === active) {
        current.current = null;
        setLoading("");
      }
    }
  }, [apply]);

  const online = useCallback((raw: string) => {
    const symbol = parseCnStockCode(raw);
    if (!symbol) return setError("请输入 6 位沪深股票代码");
    setCode(symbol);
    void read("正在获取 " + symbol + " 的报价与 L1 明细…", async signal => [await fetchPivot(symbol, signal)], symbol);
  }, [read]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const url = new URL(window.location.href);
      const symbol = parseCnStockCode(url.searchParams.get("code"));
      if (url.hash && symbol) {
        const key = url.hash.slice(1);
        window.history.replaceState(window.history.state, "", url.pathname + url.search);
        setCode(symbol);
        void read("正在接收个股快照…", async signal => {
          const { csv, stale } = await receiveTradePivot(key, signal);
          return [parsePivotFile(csv, "个股快照", { code: symbol }, stale)];
        });
      } else if (symbol) online(symbol);
      else if (url.searchParams.get("demo") === "1") apply(pivotSample());
    }, 0);
    return () => { window.clearTimeout(timer); current.current?.abort(); };
  }, [online, apply, read]);

  function importFiles(list: File[]) {
    if (!list.length) return;
    void read("正在核验本地切片…", async signal => {
      if (list.length > pivotMaxFiles || list.reduce((n, file) => n + file.size, 0) > pivotMaxBytes) {
        throw new Error("一次最多导入 12 份 CSV，总计不超过 12 MiB");
      }
      const batch = [];
      for (const file of list) {
        signal.throwIfAborted();
        batch.push(parsePivotFile(await file.text(), "本地文件"));
      }
      return batch;
    });
  }

  const { rows, totals, net, paused } = useMemo(() => pivotSelection(files, filters), [files, filters]);
  const sessions = useMemo(() => Array.from(new Set(files.flatMap(f => f.rows.map(row => row.交易时段)))), [files]);
  const hasFiles = files.length > 0;
  const active = files.find(f => f.id === filters.id) ?? (files.length === 1 ? files[0] : null);
  const observing = files.some(f => (!active || active === f) && f.status === "仅观察");

  return <>
    <SiteBanner activePage="stock" currentStockCode={example ? undefined : active?.code} appearance={appearance}
      onToggleAppearance={toggleAppearance} statusText="沪深 L1 · 成交透视" />
    <main className={styles.page}>
      <header className={styles.head}>
        <div>
          <h1>成交透视</h1>
          <p>按证券、时段、方向和金额拆解沪深 L1 成交明细</p>
        </div>
        <form className={styles.actions} onSubmit={e => { e.preventDefault(); online(code); }}>
          <input value={code} onChange={e => setCode(e.target.value)} placeholder="6 位沪深代码" aria-label="沪深股票代码" maxLength={10} />
          <button type="submit" className={styles.primary} disabled={!!loading}>获取最新明细</button>
          <input ref={input} hidden type="file" accept=".csv" multiple aria-label="选择 L1 文件" onChange={e => {
            const list = Array.from(e.target.files ?? []);
            e.target.value = "";
            importFiles(list);
          }} />
          <button type="button" disabled={!!loading} onClick={() => input.current?.click()}>导入 CSV</button>
          {loading && <button type="button" onClick={() => { current.current?.abort(); current.current = null; setLoading(""); }}>取消</button>}
        </form>
      </header>
      {(loading || error) && <p className={styles.notice} role={error ? "alert" : "status"}>
        {loading || error}{hasFiles && " · 下方仍为上次载入的数据"}
      </p>}
      {!hasFiles && !loading && <section className={styles.empty}>
        <strong>选择一只股票，或导入个股页下载的 L1 文件</strong>
        <p>支持多股、多日对照。文件在本页处理，关闭后清除。</p>
        <button className={styles.primary} type="button" onClick={() => apply(pivotSample())}>查看双股模拟样本</button>
      </section>}

      {hasFiles && <>
        <section className={styles.sources} aria-label="已载入明细">
          <div className={styles.tags}>
            {example && <strong className={styles.mock}>模拟样本 · 非实际行情</strong>}
            {files.map(file => <span key={file.id}>
              <button type="button" title="单独查看或取消选择" aria-pressed={filters.id === file.id} onClick={() =>
                setFilters({ ...emptyFilters, id: filters.id === file.id ? "" : file.id })}>
                {file.name} {file.code} · {file.date} {file.last}
                <b data-warning={!file.allowNet}>{file.status}</b>
              </button>
              <button type="button" disabled={!!loading} aria-label={"移除 " + file.id} onClick={() => apply(files.filter(f => f !== file))}>×</button>
            </span>)}
            <button type="button" disabled={!!loading} onClick={() => apply([])}>清空</button>
          </div>
          <details>
            <summary>数据来源与金额核验 · {files.length} 份</summary>
            {files.map(f => <div key={f.id}>
              <strong>{f.name} {f.id} · {f.origin} · {f.source} · {f.granularity}</strong>
              <p>{f.totals.count} 条 · {f.basis} · 合计 {money.format(f.totals.amount)} 元
                {!example && " · 采集 " + (f.captured || "未知")}</p>
              {f.audit && <><p>{f.audit.before} 至 {f.audit.end} · {f.audit.reason}</p>
                {f.audit.parts.map(part => <p key={part.name}>{part.name} {part.status} · {part.count} 条 · 合计 {part.sum} 元
                  {part.target && " · 快照 " + part.target + " 元 · 差额 " + part.diff + " 元 · 容差 " + (part.tolerance || "未知")}</p>)}</>}
            </div>)}
            <p>同股同日重新载入会替换整份明细。文件仅核验内部一致性，不能证明来源真实。模拟样本和实际数据分开查看。</p>
          </details>
        </section>

        <section className={styles.panel} aria-label="成交概览">
          <div className={styles.filters}>
            <strong>{active ? active.name : "全部明细"}</strong>
            <label>时段<select value={filters.session} onChange={e => setFilters({ ...filters, session: e.target.value })}>
              <option value="">全部时段</option>{sessions.map(v => <option key={v}>{v}</option>)}
            </select></label>
            <label>金额<select value={filters.band} onChange={e => setFilters({ ...filters, band: e.target.value })}>
              <option value="">全部金额</option>{pivotBands.map(v => <option key={v}>{v}</option>)}
            </select></label>
            <button type="button" onClick={() => setFilters(emptyFilters)}>重置筛选</button>
            {active && !example && <a href={"/?stock=" + active.code}>返回个股 ↗</a>}
          </div>
          <div className={styles.stats}>
            <div><span>成交额（万元）</span><strong title={money.format(totals.amount) + " 元"}>{rows.length ? format(totals.amount) : "—"}</strong></div>
            <div><span>{observing ? "已取净差" : "主动净差"}（万元）</span><strong className={net ? net > 0 ? "is-up" : "is-down" : ""}>
              {paused ? "暂停" : net == null ? "—" : (net > 0 ? "+" : "") + format(net)}</strong></div>
            <div><span>方向可识别金额占比</span><strong>{totals.coverage == null ? "—" : (totals.coverage * 100).toFixed(1) + "%"}</strong></div>
            <div><span>切片数</span><strong>{count.format(totals.count)}</strong></div>
          </div>
          <div className={styles.bar} aria-hidden="true">{[totals.buy, totals.sell, totals.unknown].map((n, i) =>
            <i key={i} style={{ width: (totals.amount ? n / totals.amount * 100 : 0) + "%" }} />)}</div>
          <div className={styles.legend}>
            {["主动买入", "主动卖出", "方向未知"].map((label, i) => <span key={label}>{label} {format([totals.buy, totals.sell, totals.unknown][i])} 万</span>)}
          </div>
          <p className={styles.caption}>金额核验 · {active?.status ?? Array.from(new Set(files.map(f => f.status))).join(" / ")}</p>
          {paused && <div role="status" className={styles.warning}>
            净差暂停，原始金额仅供核对。方向可识别金额占比不代表核验通过。
            {files.filter(f => !f.allowNet && (!active || active === f)).map(f => {
              const issue = f.audit?.issue;
              const row = issue?.row ? f.rows[issue.row - 1] : null;
              return <div key={f.id}>
                {f.id} · {issue?.message || (f.status === "过期快照" ? "快照过期，请获取最新明细" : f.audit?.reason || f.status)}
                {row && <details className={styles.notes}>
                  <summary>定位原行 · 文件序号 {row.文件序号}</summary>
                  <SliceTable rows={[row]} />
                </details>}
              </div>;
            })}
          </div>}
        </section>

        <section className={styles.panel} aria-label="Perspective 交互透视表">
          <div className={styles.presets}>
            <h2>交叉分析</h2>
            {presets.map(p => <button key={p.label} type="button" aria-pressed={p === layout} onClick={() => setLayout(p)}>{p.label}</button>)}
          </div>
          <p className={styles.caption}>上方概览跟随证券、时段和金额筛选。表内可单独调整分组、列和过滤条件，金额单位为元。</p>
          <PerspectiveGrid rows={rows} groupBy={layout.rows} splitBy={layout.columns}
            columns={layout.columns.length ? ["成交额(元)", "切片数"] : pivotColumns} />
          <details className={styles.notes}>
            <summary>核对原始切片 · {count.format(rows.length)} 条</summary>
            <p>仅连续竞价的已知方向参与净差。覆盖按金额计算。切片数不代表成交笔数，分档互斥，金额按单条判断。</p>
            <SliceTable key={JSON.stringify(filters) + rows.length} rows={rows} />
          </details>
        </section>
      </>}
      <section className={styles.panel} aria-label="回放演练">
        <MinuteReplay sampleOnly />
      </section>
    </main>
  </>;
}

function SliceTable({ rows }: { rows: PivotRow[] }) {
  const [page, setPage] = useState(0);
  const size = 50;
  const columns = pivotDimensions;
  return <>
    <div className={styles.scroll}><table><thead><tr>{columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
      <tbody>{rows.slice(page * size, (page + 1) * size).map(r =>
        <tr key={r.证券 + r.交易日 + r.文件序号}>{columns.map(c => <td key={c}>{c === "成交额(元)" ? money.format(r[c]) : r[c]}</td>)}</tr>)}</tbody>
    </table></div>
    {rows.length > size && <div className={styles.actions}>
      <button disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
      {page + 1} / {Math.ceil(rows.length / size)}
      <button disabled={(page + 1) * size >= rows.length} onClick={() => setPage(page + 1)}>下一页</button>
    </div>}
  </>;
}
