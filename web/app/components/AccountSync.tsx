"use client";

import { useId, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import {
  accountStorage, combineAccountJournal, compareAccountStorageKey, getAccountStorageStatus, getConfirmedAccountEntry,
  listAccountStorageKeys, subscribeAccountStorage, type AccountComparison,
} from "../lib/accountStorage";
import { accountCategory, compareAccountData, differingFields } from "../lib/accountComparison";
import PositionRecovery from "./PositionRecovery";
import styles from "./Auth.module.css";

function time(value?: string) {
  return value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" }) : "暂无记录";
}

function backup(name: string, contents: string) {
  try { JSON.parse(contents); } catch { contents = JSON.stringify(contents); }
  const url = URL.createObjectURL(new Blob([contents], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a");
  link.download = `TrendSight-${name}-${new Date().toISOString().slice(0, 10)}.json`;
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function display(value: unknown) {
  if (value === undefined) return "此项不存在";
  if (value === null || value === "") return "未填写";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function AccountDifference({ local, server }: { local: unknown; server: unknown }) {
  return differingFields(local, server).map((field) => <section key={field.name}>
    <strong>{field.name}</strong>
    <div className={styles.diffColumns}>
      <div>本机<pre tabIndex={0} role="group" aria-label={`本机 · ${field.name}`}>{display(field.local)}</pre></div>
      <div>服务器<pre tabIndex={0} role="group" aria-label={`服务器 · ${field.name}`}>{display(field.server)}</pre></div>
    </div>
  </section>);
}

function Comparison({ data, onError }: { data: AccountComparison; onError: (message: string) => void }) {
  const { changes, combined, overlaps } = useMemo(() => compareAccountData(data), [data]);
  const [limit, setLimit] = useState(10);
  const [busy, setBusy] = useState(false);
  async function combine() {
    setBusy(true);
    try { await combineAccountJournal(data); }
    catch (error) { onError(error instanceof Error ? error.message : "合并未成功，请再次对照"); }
    finally { setBusy(false); }
  }
  return <div className={styles.comparison}>
    <p>本机编辑 {time(data.local.editedAt)} · 服务器保存 {time(data.server?.updatedAt)}（北京时间）</p>
    {!changes.length
      ? <p role="status">{data.server && data.server.revision > (data.base?.revision ?? 0) ? "服务器版本已更新，" : ""}内容相同（0 项差异）。请核对其他未保存的更改后再重新加载。</p>
      : <p>{changes.length} 项差异{overlaps ? `，其中 ${overlaps} 项双方都有修改。请先导出，重新加载后逐项核对。` : "，预览不会写入账户。"}</p>}
    {changes.slice(0, limit).map((row, index) => <details key={index}>
      <summary>{row.label}</summary>
      <AccountDifference local={row.local} server={row.server} />
      <button type="button" onClick={() => backup(row.label, JSON.stringify(row, null, 2))}>导出此项对照</button>
    </details>)}
    {limit < changes.length && <button type="button" onClick={() => setLimit(limit + 10)}>查看更多差异</button>}
    {changes.length > 0 && combined && data.server && <button type="button" disabled={busy} onClick={() => void combine()}>合并双方独立修改并保存</button>}
  </div>;
}

function KeyConflict({ name, editedAt }: { name: string; editedAt?: string }) {
  const [data, setData] = useState<AccountComparison | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function preview() {
    setBusy(true); setError(""); setData(null);
    try { setData(await compareAccountStorageKey(name)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "暂时无法核对"); }
    finally { setBusy(false); }
  }
  const label = accountCategory(name);
  return <div className={styles.conflict}>
    <strong>{label} · 本机编辑 {time(editedAt)}</strong>
    <button type="button" disabled={busy} onClick={() => void preview()}>{busy ? "正在读取…" : data ? "重新核对" : "对照服务器差异"}</button>
    <button type="button" onClick={() => backup(label, accountStorage.getItem(name) ?? "null")}>导出本机版本</button>
    {error && <p role="alert">{error}</p>}
    {data && <Comparison data={data} onError={setError} />}
  </div>;
}

export function AccountConflicts() {
  const status = useSyncExternalStore(subscribeAccountStorage, getAccountStorageStatus, getAccountStorageStatus);
  if (!status.pending) return null;
  return listAccountStorageKeys().filter((row) => row.conflict).map(({ key, editedAt }) =>
    <KeyConflict key={`${status.userId}/${key}/${editedAt}`} name={key} editedAt={editedAt} />);
}

export function AccountSyncNotice({ children }: { children: ReactNode }) {
  const [expanded, setExpanded] = useState(true);
  const detailsId = useId();
  const status = useSyncExternalStore(subscribeAccountStorage, getAccountStorageStatus, getAccountStorageStatus);
  const conflicts = status.pending && listAccountStorageKeys().filter((row) => row.conflict).length;
  return <div className={`${styles.syncNotice} ${styles.syncPanel}`} role="alert">
    <div className={styles.syncHeading}>
      <strong>{conflicts ? `${conflicts} 类数据有版本冲突` : "账户数据未同步"}</strong>
      <button type="button" aria-controls={detailsId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "收起详情" : "展开详情"}
      </button>
    </div>
    <div id={detailsId} hidden={!expanded} className={styles.syncBody}>
      <AccountConflicts />
      {children}
    </div>
  </div>;
}

export function AccountSyncHistory() {
  const status = useSyncExternalStore(subscribeAccountStorage, getAccountStorageStatus, getAccountStorageStatus);
  const rows = listAccountStorageKeys().map((row) => ({
    ...row,
    entry: getConfirmedAccountEntry(row.key),
    priority: row.conflict ? 0 : row.error ? 1 : row.editedAt ? 2 : 3,
  })).sort((a, b) => a.priority - b.priority || (b.savedAt ?? "").localeCompare(a.savedAt ?? ""));
  // Keep the displayed and exported versions identical, including confirmed deletions.
  const entries = rows.map(({ entry }) => entry).filter((entry) => entry !== null);
  // Never collapse a conflict, failed save or pending edit, even during a retry.
  const visibleCount = Math.max(2, rows.filter(row => row.priority < 3).length);
  const items = rows.map(({ key, savedAt, editedAt, error, conflict, entry }) => {
    const label = accountCategory(key);
    const state = conflict ? "版本冲突" : error ? "保存未确认" : editedAt ? "保存中" : entry?.value === null ? "已删除" : "已确认";
    return <li className={styles.syncRow} key={key}>
      <div>
        <div className={styles.syncTitle}>
          <strong>{label}</strong>
          <span className={error || conflict ? styles.errorText : undefined} data-state={state}>{state}</span>
        </div>
        <div>{entry ? `${editedAt && entry.value === null ? "已删除 · " : ""}服务器版本 ${entry.revision} · ${time(savedAt)}` : "暂无已确认版本"}</div>
        {editedAt && <div>本机编辑 · {time(editedAt)}</div>}
      </div>
      <button type="button" className={styles.secondaryButton} disabled={entry?.value == null}
        aria-label={`备份${label}的已确认版本`}
        onClick={() => { if (entry?.value != null) backup(label, entry.value); }}>{editedAt ? "备份已确认版" : "备份"}</button>
    </li>;
  });
  return <section className={styles.accountCard} aria-labelledby="data-heading">
    <div className={styles.cardHeading}>
      <h2 id="data-heading">数据同步与备份</h2>
      {!!rows.length && <>
        <p>整包仅含本窗口已确认的服务器版本，保留删除标记，不含完整信号库。文件含个人数据，请妥善保管。</p>
        <p>在<Link href="/review">复盘中心</Link>选择「导入备份」，可从同账户整包中提取复盘、规则与策略，其他类别不会导入。整包超过 8 MiB 时请单独备份该项（v1，不含账户标识）。</p>
      </>}
    </div>
    {status.userId && <PositionRecovery key={status.userId} userId={status.userId} entries={entries} pending={status.pending > 0} />}
    {!rows.length ? <p className={styles.emptyHistory}>暂无同步记录。保存自选、持仓或复盘后，可在这里查看版本和下载备份。</p> : <>
      <div className={styles.syncTools}>
        <div role="status">
          <strong>共 {rows.length} 类</strong> · 北京时间
          {status.pending > 0 && <span className={styles.errorText}> · {status.pending} 类有未同步更改</span>}
        </div>
        <button type="button" className={styles.secondaryButton} disabled={!entries.length}
          onClick={() => backup("已确认数据", JSON.stringify({ userId: status.userId, entries }, null, 2))}>备份全部已确认数据</button>
      </div>
      <ul className={styles.syncList}>{items.slice(0, visibleCount)}</ul>
      {items.length > visibleCount && <details className={styles.syncMore}>
        <summary>其余 {items.length - visibleCount} 类同步记录</summary>
        <ul className={styles.syncList}>{items.slice(visibleCount)}</ul>
      </details>}
    </>}
  </section>;
}
