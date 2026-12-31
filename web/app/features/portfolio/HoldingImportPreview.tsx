"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { previewSelection, reconcileHoldings, reviewHoldingCsv, type HoldingChanges, type HoldingCsvDecision } from "../../lib/holdingReconciliation";
import { holdingProvenance, type HoldingImportStock, type HoldingsCsvImport, type StockHoldings } from "../../lib/holdings";
import { currencyOf, marketOf, stockStorageKey } from "../../lib/security";
import type { WatchlistStock } from "../../lib/watchlist";
import styles from "./HoldingSignals.module.css";
import preview from "./HoldingImportPreview.module.css";

export default function HoldingImportPreview({ csv, filename, holdings, watchlist, revision, pending, busy, active = true, lookupName, onCancel, onCommit }: {
  csv: HoldingsCsvImport;
  filename: string;
  holdings: StockHoldings;
  watchlist: WatchlistStock[];
  revision: number;
  pending: boolean;
  busy: boolean;
  active?: boolean;
  onCancel: () => void;
  lookupName?: (stock: HoldingImportStock, signal: AbortSignal) => Promise<string | null>;
  onCommit: (changes: HoldingChanges, reviewed: HoldingsCsvImport) => Promise<void>;
}) {
  const [selection, setSelection] = useState(() => previewSelection(csv, holdings));
  const [decisions, setDecisions] = useState<Record<string, HoldingCsvDecision>>({});
  const [names, setNames] = useState<Record<string, string | null>>(() => lookupName ? {}
    : Object.fromEntries(csv.stocks.map(stock => [stockStorageKey(stock), null])));
  useEffect(() => {
    if (!lookupName) return;
    const controller = new AbortController();
    let offset = 0;
    async function run(resolve: NonNullable<typeof lookupName>) {
      while (!controller.signal.aborted && offset < csv.stocks.length) {
        const stock = csv.stocks[offset++];
        const name = await resolve(stock, controller.signal).catch(() => null);
        if (controller.signal.aborted) return;
        setNames(previous => ({ ...previous, [stockStorageKey(stock)]: name }));
      }
    }
    for (let worker = 0; worker < Math.min(4, csv.stocks.length); worker++) void run(lookupName);
    return () => controller.abort();
  }, [csv, lookupName]);
  const { csv: reviewed, checks } = useMemo(() => reviewHoldingCsv(csv, names, decisions), [csv, decisions, names]);
  const [differencesOnly, setDifferencesOnly] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  // Preserve row choices across workspace tabs, never the final consent.
  if (!active && acknowledged) setAcknowledged(false);
  const [error, setError] = useState("");
  const snapshot = useMemo(() => JSON.stringify([revision, holdings, watchlist]), [revision, holdings, watchlist]);
  const [base, setBase] = useState(snapshot);
  const stale = base !== snapshot;
  const plan = useMemo(() => reconcileHoldings(reviewed, holdings, watchlist, selection), [reviewed, holdings, watchlist, selection]);
  const { changes, coverage } = plan;
  const differences = plan.rows.filter(row => row.difference !== "一致" || checks[row.key].blocked || csv.conflicts?.[row.key]);
  const matching = plan.rows.length - differences.length;
  const identity = Object.values(checks);
  const unresolved = plan.rows.filter(({ key, difference }) => checks[key].blocked && checks[key].status !== "duplicate"
    && !selection.skipped.includes(key) && (difference !== "一致" || selection.alsoWatch));
  const corrected = plan.rows.filter(({ key }) => decisions[key]?.name === "correct");
  const visibleRows = differencesOnly && !selection.alsoWatch ? differences : plan.rows;
  const unexplained = Object.keys(changes.updates).filter(key => holdings[key]?.shares !== changes.updates[key].shares);
  const overwrites = plan.rows.filter(row => row.action === "更新").map(row => row.key);
  const conflicts = plan.rows.filter(({ previous, holding }) => previous &&
    (previous.shares !== holding.shares || previous.cost !== holding.cost));
  const audit = conflicts.map(({ key, previous, holding, action }) => ({
    key, currency: currencyOf(holding), source: holdingProvenance(previous!), updatedAt: previous!.updatedAt,
    before: { shares: previous!.shares, cost: previous!.cost },
    proposed: { shares: holding.shares, cost: holding.cost }, line: checks[key].line, action,
  }));
  const unchanged = !plan.changeCount && !changes.watch.length;
  const changeSummary = [
    plan.changeCount && `持仓变更 ${plan.changeCount} 只`,
    changes.watch.length && `自选新增 ${changes.watch.length} 只`,
  ].filter(Boolean).join(" · ");
  const needsReview = !unchanged && (plan.closed.length > 0 || overwrites.length > 0 || !coverage.complete);
  const locked = !active || pending || busy || stale;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView({ block: "start" });
  }, []);

  function toggle(group: "skipped" | "transfers" | "closeOnly", key: string) {
    const keys = selection[group];
    setSelection({ ...selection, [group]: keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key] });
    setAcknowledged(false);
  }

  function decide(key: string, next: HoldingCsvDecision) {
    setDecisions({ ...decisions, [key]: next });
    setSelection({ ...selection, skipped: selection.skipped.filter(item => item !== key) });
    setAcknowledged(false);
  }

  return <section className={styles.panel} aria-label="持仓导入预览" onKeyDown={(event) => {
    if (!busy && event.key === "Escape") onCancel();
  }}>
    <header className={preview.heading}>
      <h3 tabIndex={-1} ref={title}>持仓导入预览</h3>
      <span>{filename} · 有效 {csv.stocks.length} 只 · 账户版本 {revision}</span>
    </header>
    <dl className={preview.differences} aria-label="文件对比">
      <div><dt>新增</dt><dd>{plan.rows.filter(row => row.difference === "新增").length}</dd></div>
      <div><dt>更新</dt><dd>{plan.rows.filter(row => row.difference === "更新").length}</dd></div>
      <div><dt>一致</dt><dd>{matching}</dd></div>
      <div><dt>仅账户持有</dt><dd>{plan.absent.length}</dd></div>
    </dl>
    {!!audit.length && <div className={preview.summary} data-warning="true" role="status">
      <strong>余额冲突 {audit.length} 只 · 待人工核对</strong>
      <span>账户账本 v{revision} 与文件「{filename}」比较。差异默认跳过，核实后逐项勾选并确认。余额调整不会补造买卖。</span>
      {!stale && <a download={`持仓对账-v${revision}.json`} href={"data:application/json;charset=utf-8," + encodeURIComponent(
        JSON.stringify({ schema: "trendsight.reconciliation.v1", status: "preview", revision, filename, audit }, null, 2))}>
        下载差异记录（提交前）</a>}
    </div>}
    <p>逐条勾选要新增或更新的记录。A 股和美股持仓仅支持整数股，复盘可记录小数股。平均成本按原币填写。默认保留文件缺少的持仓和已有成交流水。</p>
    <div className={preview.checks} role="status">
      <strong>代码与名称核对</strong>
      <span>相符 {identity.filter(check => check.status === "matched").length} · 名称冲突 {identity.filter(check => check.status === "conflict").length} · 重复待选 {identity.filter(check => check.status === "duplicate").length} · 未核验 {identity.filter(check => check.status === "unverified").length} · 查询中 {identity.filter(check => check.status === "pending").length}</span>
      <small>下方匹配数仅指账户与导入值一致。参考名称按市场和代码查询，未核验时请自行核实。</small>
    </div>
    <table className={preview.coverage}>
      <caption>按当前选择预估 · 逐只核对证券、名称、股数和成本</caption>
      <thead><tr><th>市场</th><th>账户</th><th>文件有效</th><th>预计持仓</th><th>预计与文件一致</th></tr></thead>
      <tbody>{coverage.markets.map(row => <tr key={row.market}>
        <th scope="row">{row.market === "CN" ? "A 股" : "美股"}</th>
        <td>{row.before}</td><td>{row.file}</td><td>{row.after}</td><td>{row.file ? `${row.matched}/${row.file}` : "—"}</td>
      </tr>)}</tbody>
    </table>
    <div role="status" className={preview.summary} data-warning={stale || !coverage.complete}>
      <strong>{stale ? "预览已过期" : coverage.complete ? corrected.length ? "预计与更正后的记录一致" : "预计与文件记录一致" : "尚未完整覆盖 CSV"}</strong>
      <b>持仓 {plan.before} → {plan.after} 只</b>
      <span>拟新增 {plan.additions} · 更新 {overwrites.length} · 清仓 {plan.closed.length}</span>
      <span>未匹配 {coverage.unmatched.length} · 额外保留 {coverage.retained.length} · 错误 {plan.rejected.length}</span>
    </div>
    {!stale && (coverage.unmatched.length > 0 || coverage.retained.length > 0) && <details className={preview.source}>
      <summary>查看预计导入后仍有差异的证券</summary>
      {!!coverage.unmatched.length && <p>文件中尚未匹配 · {coverage.unmatched.join("、")}</p>}
      {!!coverage.retained.length && <p>账户额外保留 · {coverage.retained.join("、")}</p>}
    </details>}
    {matching > 0 && (differences.length > 0 || plan.absent.length > 0 || plan.rejected.length > 0) && <div className={preview.filter}>
      <label>
        <input type="checkbox" checked={differencesOnly} disabled={locked || selection.alsoWatch}
          onChange={event => setDifferencesOnly(event.target.checked)} />
        隐藏 {matching} 条一致记录
      </label>
      <span role="status">显示文件有效行 {visibleRows.length} / {plan.rows.length}
        {selection.alsoWatch ? " · 同时加入自选时展示全部记录" : " · 不改变勾选结果"}</span>
    </div>}
    <div className={styles.importRows} role="region" aria-label="逐项核对持仓差异" tabIndex={0}>
      {plan.rejected.map((message, index) => <p key={index} className={preview.rejected}>{message}</p>)}
      {visibleRows.map(({ key, stock, previous, holding, action, difference }) => {
        const check = checks[key];
        const duplicate = csv.conflicts?.[key];
        const pendingChoice = check.status === "duplicate";
        return <div key={key} className={preview.row} data-action={difference}>
        {duplicate && <fieldset className={preview.choice} disabled={locked}>
          <legend>{key} 重复记录 · 仅选择一行导入</legend>
          {duplicate.map(option => <label key={option.line}>
            <input type="radio" name={"line-" + key} checked={decisions[key]?.line === option.line}
              onChange={() => decide(key, { line: option.line })} />
            第 {option.line} 行 {option.holding.name} · {option.holding.shares} 股 × {option.holding.cost} {currencyOf(stock)}
          </label>)}
          {pendingChoice && <small>尚未选择，此代码不写入持仓或自选。其他记录可以单独导入。</small>}
        </fieldset>}
        {!pendingChoice && <>
        <label>
          <input type="checkbox" checked={!selection.skipped.includes(key)} disabled={locked} onChange={() => toggle("skipped", key)} />
          <strong>{difference} · {key} {previous?.name && previous.name !== stock.name ? previous.name + " → " : ""}{stock.name}
            {action === "跳过" ? "（跳过）" : action === "超限" ? "（超限）" : ""}</strong>
        </label>
        <span>{marketOf(stock)} / {currencyOf(stock)} · {previous && difference === "更新" ? `账户 ${previous.shares} 股 × ${previous.cost} → ` : ""}
          文件 {holding.shares} 股 × {holding.cost}
          {previous && <small>账户来源 {holdingProvenance(previous)}
            {difference === "更新" && ` · 股数差 ${holding.shares - previous.shares} 股 · 每股成本差 ${Number((holding.cost - previous.cost).toPrecision(10))}`}
            {!!previous.trades?.length && ` · 保留 ${previous.trades.length} 笔成交`}</small>}
          {previous?.shares !== holding.shares && <small>{previous ? "股数差待解释" : "隔夜股数待核对"}，导入当日暂停盈亏归因</small>}</span>
        <div className={preview.identityLine} data-conflict={check.status === "conflict"}>
          {check.line && <>第 {check.line} 行 · </>}
          {check.status === "pending" ? "正在核对名称…" : check.status === "matched" ? "代码与名称相符" :
            check.status === "unverified" ? "名称未核验 · 未取得同市场同代码的参考名称" : <>
              <strong>名称冲突 · 文件为 {check.fileName}，参考名称为 {check.reference}</strong>
              <div>
                {check.reference && check.reference.length <= 40 && <button type="button" disabled={locked}
                  aria-pressed={decisions[key]?.name === "correct"} onClick={() => decide(key, { ...decisions[key], name: "correct" })}>
                  {key} 改用参考名称</button>}
                <button type="button" disabled={locked} aria-pressed={decisions[key]?.name === "keep"}
                  onClick={() => decide(key, { ...decisions[key], name: "keep" })}>{key} 已核实，保留文件名称</button>
              </div>
            </>}
        </div>
        </>}
      </div>;
      })}
      {plan.absent.length ? <>
        <h4>账户中另有 {plan.absent.length} 只，默认保留</h4>
        <p>{plan.canTransfer ? "仅勾选已核实清仓的证券。清仓归档不会录入卖出成交。" : "文件有无效记录，请先修正后再核对清仓项。"}</p>
        {plan.absent.map(({ key, stock, holding, watched }) => <div key={key} className={preview.row}>
          <label><input type="checkbox" disabled={locked || !plan.canTransfer || selection.closeOnly.includes(key)}
            checked={changes.transfers.includes(key)} onChange={() => toggle("transfers", key)} />
            <strong>{watched ? "清仓并保留自选" : "清仓转自选"} · {key} {stock.name}</strong>
          </label>
          {!watched && <label>
            <input type="checkbox" disabled={locked || !plan.canTransfer || changes.transfers.includes(key)}
              checked={selection.closeOnly.includes(key)} onChange={() => toggle("closeOnly", key)} />
            仅清仓，不加入自选 · {key}
          </label>}
          <span>{holding.shares} 股 × {holding.cost} {currencyOf(holding)} · {holdingProvenance(holding)}</span>
        </div>)}
      </> : null}
    </div>
    <label className={`${styles.alsoWatch} ${preview.watch}`}>
      <input type="checkbox" disabled={locked} checked={selection.alsoWatch} onChange={(event) => {
        if (event.target.checked) setDifferencesOnly(false);
        setSelection({ ...selection, alsoWatch: event.target.checked });
        setAcknowledged(false);
      }} />
      将勾选的文件记录同时加入自选 · 清仓转入后剩余 {plan.available} 个名额
    </label>
    {selection.alsoWatch ? <p>按文件顺序加入 {plan.watch.length} 只。原有自选保留。
      {plan.skipped.length ? `仅导入持仓 · ${plan.skipped.map(({ key }) => key).join("、")}` : ""}</p> : null}
    {unresolved.length ? <p role="alert">所选记录仍有 {unresolved.length} 条待核对名称，请等待查询或逐行处理冲突。</p>
      : plan.overCapacity ? <p role="alert">自选名额不足，请减少转入数量或先腾出名额。原持仓保留。</p>
      : needsReview ? <label className={`${styles.alsoWatch} ${preview.confirm}`}>
        <input type="checkbox" disabled={locked} checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
        <span>
          {!coverage.complete && <span>确认仅提交已选项，导入后持仓仍未与 CSV 完整核对。</span>}
          {overwrites.length > 0 && <span>已逐项核对，确认更新 {overwrites.join("、")} 的账户记录。</span>}
          {plan.closed.length > 0 && <span>我已核实清仓 {plan.closed.length} 只，确认归档持仓及其流水（{plan.closed.join("、")}）</span>}
          {unexplained.length > 0 && <span>{unexplained.join("、")} 的余额将更新，保留已确认成交，未解释的股数不计入当日盈亏。</span>}
        </span>
      </label> : null}
    {changes.watch.length ? <p>自选与持仓分别保存。自选新增 {changes.watch.length} 只，服务器确认后才提交持仓。持仓冲突时保留已保存的自选。</p> : null}
    {error && !busy ? <p role="alert">{error}</p> : null}
    {stale && !busy ? <p role="alert">账户持仓或自选已更新。请重新预览，之前的勾选将重置。</p> : null}
    <div className={`${styles.controls} ${preview.actions}`}>
      {stale && !busy ? <button type="button" disabled={pending} onClick={() => {
        setSelection(previewSelection(csv, holdings));
        setDecisions({});
        setDifferencesOnly(false);
        setAcknowledged(false);
        setError("");
        setBase(snapshot);
        title.current?.focus();
      }}>重新预览</button> :
        <button type="button" disabled={unchanged || locked || !!unresolved.length || plan.overCapacity || (needsReview && !acknowledged)}
          onClick={() => { setError(""); void onCommit(changes, reviewed).catch((reason) => setError(reason instanceof Error ? reason.message : "无法提交，请重新核对。")); }}>
          {busy ? "正在核对服务器…" : pending ? "等待持仓同步" : unchanged ? "无待提交变更" :
            `确认导入 · ${changeSummary}`}
        </button>}
      <button type="button" disabled={busy} onClick={onCancel}>取消导入</button>
    </div>
  </section>;
}
