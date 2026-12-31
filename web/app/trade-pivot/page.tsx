"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import SiteBanner from "../components/SiteBanner";
import { AppSelect, SelectOption } from "../components/AppSelect";
import { useAppearance } from "../components/AppearanceProvider";
import MinuteReplay from "../features/portfolio/MinuteReplay";
import PerspectiveGrid from "../features/trade-pivot/PerspectiveGrid";
import { pivotSample } from "../features/trade-pivot/pivotSample";
import { parseCnStockCode } from "../lib/cnMarketValidation";
import { realtimeFeed } from "../lib/realtimeFeed";
import { loadLevelOneFile } from "../lib/levelOneFlow";
import { receiveTradePivot } from "../lib/tradePivotTransfer";
import {
  parsePivotFile, pivotFileError, pivotMaxBytes, pivotMaxFiles, mergePivotFiles, markPivotStale, pivotSelection, pivotBands,
  pivotBandCents, pivotColumns, pivotDimensions, type PivotFile, type PivotRow,
} from "../lib/tradePivot";
import styles from "./page.module.css";

const emptyFilters = { id: "", band: "", session: "", demoBand: false, demoSession: false };
type Removal = { files: PivotFile[]; filters: typeof emptyFilters; compareFrom: string; label: string };
const presets = [
  { label: "时段分布", rows: ["交易时段", "方向"], columns: [] },
  { label: "金额分档", rows: ["金额区间", "方向"], columns: ["证券"] },
  { label: "分时对比", rows: ["交易日", "15 分钟段末"], columns: ["方向"] },
  { label: "多股对照", rows: ["证券", "交易日"], columns: ["方向"] },
];
const money = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat("zh-CN");

function format(amount: number, yuan: boolean, single: boolean) {
  const cents = Math.round(Math.abs(amount) * 100);
  // One hundred yuan is 0.01 万. Don't round a positive amount to zero or
  // make one slice appear to fall on the opposite side of a band boundary.
  const rounded = Math.round(cents / 10_000) * 10_000;
  const exact = yuan || (cents > 0 && !rounded) || (single && pivotBandCents.some(limit => rounded === limit));
  return {
    value: money.format(exact ? amount : Math.sign(amount) * rounded / 1_000_000),
    unit: exact ? "元" : "万元",
    displayedCents: exact ? cents : rounded,
  };
}

function coverageLabel({ coverage, unknown }: ReturnType<typeof pivotSelection>["totals"]) {
  if (coverage == null) return "—";
  const percent = (coverage * 100).toFixed(1);
  if (unknown > 0 && percent === "100.0") return "大于 99.9%";
  if (coverage > 0 && percent === "0.0") return "小于 0.1%";
  return percent + "%";
}

function netHint({ totals, net, paused }: ReturnType<typeof pivotSelection>) {
  if (!totals.count) return "当前筛选没有匹配的切片";
  if (paused) return "请查看下方金额核验说明";
  if (net == null) return "仅连续竞价的已知方向计入净差";
  if (net === 0) return "主动买入与主动卖出金额相等";
  return "";
}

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
  const [removals, setRemovals] = useState<Removal[]>([]);
  const [compareFrom, setCompareFrom] = useState("");
  const [yuan, setYuan] = useState(false);
  const [detail, setDetail] = useState("");
  const [layout, setLayout] = useState(presets[0]);
  const [loading, setLoading] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<AbortController | null>(null);
  const latest = useRef<PivotFile[]>([]);
  const example = files[0]?.origin === "模拟样本";

  const apply = useCallback((list: PivotFile[]) => {
    const leavingDemo = latest.current[0]?.origin === "模拟样本" && list[0]?.origin !== "模拟样本";
    const sameSelection = list.length === latest.current.length && list.every((file, index) =>
      file.id === latest.current[index].id && (file.origin === "模拟样本") === (latest.current[index].origin === "模拟样本"));
    latest.current = list;
    setFiles(list);
    // A new batch or failed online refresh supersedes the old audit status.
    setRemovals([]);
    setCompareFrom("");
    setFilters(previous => {
      if (!list.length) return emptyFilters;
      if (sameSelection) return previous;
      return { ...previous, id: "",
        demoSession: leavingDemo ? Boolean(previous.session) : previous.demoSession,
        demoBand: leavingDemo ? Boolean(previous.band) : previous.demoBand };
    });
    setError("");
  }, []);

  const read = useCallback(async (
    label: string, task: (signal: AbortSignal) => Promise<PivotFile[]>,
    { refreshCode, importNames }: { refreshCode?: string; importNames?: string[] } = {},
  ) => {
    current.current?.abort();
    const active = new AbortController();
    current.current = active;
    setLoading(label);
    setError("");
    try {
      const batch = await task(active.signal);
      if (!active.signal.aborted) apply(mergePivotFiles(latest.current, batch, importNames));
    } catch (e) {
      if (!active.signal.aborted) {
        if (refreshCode) apply(markPivotStale(latest.current, refreshCode));
        const reason = e instanceof Error ? e.message : "成交明细读取失败";
        setError(importNames ? "本批未导入。" + reason : reason);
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
    void read("正在获取 " + symbol + " 的报价与 L1 明细…", async signal => [await fetchPivot(symbol, signal)], { refreshCode: symbol });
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
      for (const [index, file] of list.entries()) {
        signal.throwIfAborted();
        try {
          batch.push(parsePivotFile(await file.text(), "本地文件"));
        } catch (error) {
          throw pivotFileError(error instanceof Error ? error.message : "文件读取失败", index, file.name);
        }
      }
      return batch;
    }, { importNames: list.map(file => file.name) });
  }

  function remove(file?: PivotFile) {
    const next = file ? files.filter(f => f !== file) : [];
    // Only references to the current batch, at most one entry per loaded file.
    setRemovals([...removals, { files, filters, compareFrom, label: file ? "移除 " + file.id : "清空" }]);
    latest.current = next;
    setFiles(next);
    if (!next.length) setFilters(emptyFilters);
    else if (filters.id === file?.id) setFilters({ ...filters, id: "" });
    if (!next.length || compareFrom === file?.id) setCompareFrom("");
    setError("");
  }

  const previous = removals.at(-1);
  function undoRemoval() {
    if (loading || !previous) return;
    setRemovals(removals.slice(0, -1));
    latest.current = previous.files;
    setFiles(previous.files);
    setFilters(previous.filters);
    setCompareFrom(previous.compareFrom);
    setError("");
  }

  function selectSource(id: string, from = "") {
    setCompareFrom(from);
    setFilters({ ...filters, id });
  }

  const selection = useMemo(() => pivotSelection(files, filters), [files, filters]);
  const { rows, totals, net, paused } = selection;
  const hint = netHint(selection);
  const sessions = useMemo(() => Array.from(new Set(files.flatMap(f => f.rows.map(row => row.交易时段)))), [files]);
  const hasFiles = files.length > 0;
  const active = files.find(f => f.id === filters.id) ?? (files.length === 1 ? files[0] : null);
  const sourceCount = active?.totals.count ?? files.reduce((total, file) => total + file.totals.count, 0);
  const inherited = [filters.demoSession && "时段", filters.demoBand && "金额"].filter(Boolean).join("、");
  const observing = files.some(f => (!active || active === f) && f.status === "仅观察");
  const comparison = layout.label === "多股对照";
  const selectedSymbols = useMemo(() => new Set(rows.map(row => row.证券)), [rows]);
  const another = files.find(file => active ? file.code !== active.code : !selectedSymbols.has(file.code));
  const returnFile = files.find(file => file.id === compareFrom);
  const byDirection = useMemo(() => {
    const groups = new Map<string, PivotRow[]>();
    for (const row of rows) {
      const group = groups.get(row.方向);
      if (group) group.push(row);
      else groups.set(row.方向, [row]);
    }
    return groups;
  }, [rows]);
  const parts = (["主动买入", "主动卖出", "方向未知"] as const).map((label, index) => {
    const size = byDirection.get(label)?.length ?? 0;
    return { label, size, ...format([totals.buy, totals.sell, totals.unknown][index], yuan, size === 1) };
  });
  const amount = format(totals.amount, yuan, rows.length === 1);
  const difference = amount.displayedCents - parts.reduce((sum, part) => sum + part.displayedCents, 0);
  const balance = format(net ?? 0, yuan, rows.length === 1 && net != null && net % 100 !== 0);
  const detailRows = byDirection.get(detail);

  return <>
    <SiteBanner activePage="stock" currentStockCode={example ? undefined : active?.code} appearance={appearance}
      onToggleAppearance={toggleAppearance} statusText="沪深 L1 · 成交透视" />
    <main className={styles.page}>
      <header className={styles.head}>
        <div>
          <h1>成交透视</h1>
          <p>沪深 L1 明细 · 按证券、时段、方向和金额分析</p>
        </div>
        <form className={styles.actions} onSubmit={e => { e.preventDefault(); online(code); }}>
          <input value={code} onChange={e => setCode(e.target.value)} placeholder="6 位沪深代码" aria-label="沪深股票代码"
            inputMode="numeric" enterKeyHint="search" maxLength={10} />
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
      {previous && <div className={styles.actions}>
        <button type="button" disabled={!!loading} onClick={undoRemoval}>撤销{previous.label}</button>
        <span role="status" className={styles.caption}>本页可撤销 {removals.length} 次，重新载入明细或关闭页面后清除。</span>
      </div>}
      {!hasFiles && !loading && <section className={styles.empty}>
        <svg aria-hidden="true" viewBox="0 0 80 60" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="8" y="5" width="58" height="45" rx="6" fill="var(--accent-soft)" />
          <path d="M8 18h58M22 5v45" />
          <path d="M32 28h24M32 38h13" stroke="var(--teal)" strokeLinecap="round" strokeWidth="4" />
          <circle cx="60" cy="42" r="10" fill="var(--apple-surface)" /><path d="m68 50 7 7" strokeLinecap="round" />
        </svg>
        <strong>选择一只股票，或导入个股页下载的 L1 文件</strong>
        <p>支持多股、多日对照。文件在本页处理，关闭后清除。</p>
        <button className={styles.primary} type="button" onClick={() => apply(pivotSample())}>查看双股模拟样本</button>
      </section>}

      {hasFiles && <>
        <section className={styles.sources} aria-label="已载入明细">
          <div className={styles.tags} role="group" aria-label="切换单份明细，再次选择可取消">
            {example && <strong className={styles.mock}>模拟样本 · 非实际行情</strong>}
            {files.length > 1 && <button type="button" aria-pressed={!filters.id}
              onClick={() => selectSource("")}>全部明细{filters.id && " · 查看全部证券"}</button>}
            {files.map(file => <span key={file.id}>
              <button type="button" title="单独查看或取消选择" aria-pressed={filters.id === file.id} onClick={() =>
                selectSource(filters.id === file.id ? "" : file.id)}>
                {file.name} {file.code} <time dateTime={file.date + "T" + file.last + "+08:00"}>{file.date} {file.last}</time>
                <b data-warning={!file.allowNet}>{file.status}</b>
              </button>
              <button type="button" disabled={!!loading} aria-label={"移除 " + file.id} onClick={() => remove(file)}>×</button>
            </span>)}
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
          <button type="button" className={styles.clear} disabled={!!loading} onClick={() => remove()}>清空</button>
        </section>

        <section className={styles.panel} aria-label="成交概览">
          <div className={styles.filters}>
            <h2>{active ? active.name : "全部明细"}</h2>
            <div className={styles.units} role="group" aria-label="切换成交概览金额单位">
              <button type="button" aria-pressed={!yuan} onClick={() => setYuan(false)}>万元</button>
              <button type="button" aria-pressed={yuan} onClick={() => setYuan(true)}>元</button>
            </div>
            <label>时段<AppSelect value={filters.session} onChange={e => setFilters({ ...filters, session: e.target.value, demoSession: false })}>
              <SelectOption value="">全部时段</SelectOption>{sessions.map(v => <SelectOption key={v} value={v}>{v}</SelectOption>)}
              {filters.session && !sessions.includes(filters.session) && <SelectOption value={filters.session}>{filters.session}</SelectOption>}
            </AppSelect></label>
            <label>金额<AppSelect value={filters.band} onChange={e => setFilters({ ...filters, band: e.target.value, demoBand: false })}>
              <SelectOption value="">全部金额</SelectOption>{pivotBands.map(v => <SelectOption key={v} value={v}>{v}</SelectOption>)}
            </AppSelect></label>
            {inherited && <span className={styles.mock} role="status">沿用演示筛选 · {inherited}</span>}
            {filters.id && <button type="button" onClick={() => setFilters({ ...emptyFilters, id: filters.id })}>
              清除时段与金额
            </button>}
            <button type="button" className={inherited ? styles.primary : undefined} onClick={() => {
              setFilters(emptyFilters);
              setCompareFrom("");
            }}>重置筛选{filters.id && "并查看全部证券"}</button>
            {active && !example && <a href={"/?stock=" + active.code}>返回个股 ↗</a>}
          </div>
          <p className={styles.scope} aria-live="polite" aria-atomic="true">
            <span>{filters.session || "全部时段"} · {filters.band || "全部金额"}</span>
            <span>所选明细 {count.format(totals.count)} / {count.format(sourceCount)} 条</span>
          </p>
          <div className={styles.stats} data-long={amount.unit === "元" || balance.unit === "元"}>
            <div><span>成交额（{amount.unit}）</span>
              <strong title={rows.length ? money.format(totals.amount) + " 元" : undefined}>{rows.length ? amount.value : "—"}</strong></div>
            <div><span>{observing ? "已取净差" : "主动净差"}（{balance.unit}）</span><strong className={net ? net > 0 ? "is-up" : "is-down" : ""}>
              {!rows.length ? "—" : paused ? "暂停" : net == null ? "—" : (net > 0 ? "+" : "") + balance.value}</strong>
              {hint && <small>{hint}</small>}</div>
            <div><span>方向可识别金额占比</span><strong>{coverageLabel(totals)}</strong></div>
            <div><span>切片数</span><strong>{count.format(totals.count)}</strong></div>
          </div>
          <div className={styles.bar} aria-hidden="true">{[totals.buy, totals.sell, totals.unknown].map((n, i) =>
            <i key={i} style={{ width: (totals.amount ? n / totals.amount * 100 : 0) + "%" }} />)}</div>
          <div className={styles.legend}>
            {parts.map(({ label, value, unit, size }) => <button key={label} type="button" disabled={!size}
              aria-expanded={Boolean(size && detail === label)} onClick={() => setDetail(detail === label ? "" : label)}>
              {label} {rows.length ? value + (unit === "元" ? " 元" : " 万") : "—"}
              {size > 0 && <span>{detail === label ? "收起" : "查看"} {count.format(size)} 条</span>}
            </button>)}
          </div>
          {difference !== 0 && <p role="status" className={styles.caption}>
            分项与合计分别四舍五入，显示尾差 {money.format(Math.abs(difference) / 100)} 元。切换到元可核对原值。
          </p>}
          {detailRows && <section className={styles.notes} aria-label={detail + "切片"}>
            <p>{detail} · {count.format(detailRows.length)} 条 · 按文件序号核对原始切片</p>
            <SliceTable key={JSON.stringify(filters) + detail + detailRows.length} rows={detailRows} />
          </section>}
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
            <h2>交叉分析<small>金额单位 · 元</small></h2>
            {presets.map(p => <button key={p.label} type="button" aria-pressed={p === layout} onClick={() => setLayout(p)}>{p.label}</button>)}
          </div>
          {comparison && <div className={styles.compare}>
            <span role="status">{selectedSymbols.size === 1 ? "当前仅 1 只" : "当前 " + selectedSymbols.size + " 只"}
              {selectedSymbols.size > 0 && " · " + Array.from(selectedSymbols).join("、")}
              {!filters.id && another && " · 部分证券未命中当前筛选"}
            </span>
            {filters.id && another && files.length > 1 &&
              <button type="button" onClick={() => selectSource("", filters.id)}>
                保留时段和金额，比较全部证券{files.length === 2 && " · 加入" + another.name + " " + another.code}
              </button>}
            {selectedSymbols.size === 1 && !another &&
              <button type="button" disabled={!!loading} onClick={() => input.current?.click()}>导入第二只证券</button>}
            {returnFile && <button type="button" onClick={() => selectSource(returnFile.id)}>
              返回单股 · {returnFile.name} {returnFile.code}
            </button>}
          </div>}
          <p className={styles.caption}>透视表使用上方筛选后的切片。表内分组、列和筛选只影响此表。</p>
          <PerspectiveGrid rows={rows} groupBy={layout.rows} splitBy={layout.columns}
            sample={example} comparison={comparison}
            columns={layout.columns.length ? ["成交额(元)", "切片数"] : pivotColumns} />
          {!!rows.length && <details className={styles.notes}>
            <summary>核对原始切片 · {count.format(rows.length)} 条</summary>
            <p>仅连续竞价的已知方向参与净差。覆盖按金额计算。切片数不代表成交笔数，分档互斥，金额按单条判断。</p>
            <SliceTable key={JSON.stringify(filters) + rows.length} rows={rows} />
          </details>}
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
  const scroll = useRef<HTMLDivElement>(null);
  const size = 50;
  const columns = pivotDimensions;
  function changePage(next: number) {
    if (scroll.current) scroll.current.scrollTop = 0;
    setPage(next);
  }
  return <>
    <div className={styles.scroll} ref={scroll} role="region" tabIndex={0} aria-label="原始成交切片，可横向滚动">
      <table>
        <thead><tr>{columns.map(c => <th key={c} scope="col">{c}</th>)}</tr></thead>
        <tbody>{rows.slice(page * size, (page + 1) * size).map(r =>
          <tr key={r.证券 + r.交易日 + r.文件序号}>{columns.map(c => <td key={c}>{c === "成交额(元)" ? money.format(r[c]) : r[c]}</td>)}</tr>)}</tbody>
      </table>
    </div>
    {rows.length > size && <div className={styles.actions}>
      <button disabled={!page} onClick={() => changePage(page - 1)}>上一页</button>
      <span aria-live="polite" aria-atomic="true">第 {page + 1} / {Math.ceil(rows.length / size)} 页</span>
      <button disabled={(page + 1) * size >= rows.length} onClick={() => changePage(page + 1)}>下一页</button>
    </div>}
  </>;
}
