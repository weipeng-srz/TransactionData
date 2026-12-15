"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import {
  accountStorage, combineAccountJournal, compareAccountStorageKey, getAccountStorageStatus, getConfirmedAccountEntry,
  listAccountStorageKeys, subscribeAccountStorage, type AccountComparison,
} from "../lib/accountStorage";
import { accountCategory, compareAccountData, differingFields } from "../lib/accountComparison";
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
      <div>本机<pre>{display(field.local)}</pre></div>
      <div>服务器<pre>{display(field.server)}</pre></div>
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
    <p>{changes.length} 项差异{overlaps ? `，其中 ${overlaps} 项双方都有修改。请先导出，重新加载后逐项核对。` : "，预览不会写入账户。"}</p>
    {changes.slice(0, limit).map((row, index) => <details key={index}>
      <summary>{row.label}</summary>
      <AccountDifference local={row.local} server={row.server} />
      <button type="button" onClick={() => backup(row.label, JSON.stringify(row, null, 2))}>导出此项对照</button>
    </details>)}
    {limit < changes.length && <button type="button" onClick={() => setLimit(limit + 10)}>查看更多差异</button>}
    {combined && data.server && <button type="button" disabled={busy} onClick={() => void combine()}>合并双方独立修改并保存</button>}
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

export function AccountSyncHistory() {
  const status = useSyncExternalStore(subscribeAccountStorage, getAccountStorageStatus, getAccountStorageStatus);
  const rows = listAccountStorageKeys().sort((a, b) => (b.savedAt ?? "").localeCompare(a.savedAt ?? ""));
  return <section className={styles.accountCard} aria-labelledby="data-heading">
    <div className={styles.cardHeading}>
      <h2 id="data-heading">数据同步与备份</h2>
      <p>按类别查看本窗口最近确认的服务器保存时间（北京时间）。备份含个人数据，请妥善保管。</p>
    </div>
    {!rows.length && <p>当前账号暂无已保存的数据。</p>}
    {rows.map(({ key, savedAt, editedAt, error }) => <div className={styles.syncRow} key={key}>
      <span><strong>{accountCategory(key)}</strong><br />{time(savedAt)}{editedAt && (error ? " · 尚未保存" : " · 保存中")}</span>
      <button type="button" className={styles.secondaryButton} disabled={getConfirmedAccountEntry(key)?.value == null}
        onClick={() => backup(accountCategory(key), getConfirmedAccountEntry(key)?.value ?? "null")}>备份{accountCategory(key)}</button>
    </div>)}
    {rows.length > 0 && <button type="button" className={styles.secondaryButton}
      onClick={() => backup("已确认数据", JSON.stringify({ userId: status.userId, entries: rows.map(({ key }) => getConfirmedAccountEntry(key)).filter(Boolean) }, null, 2))}>备份全部已确认数据</button>}
  </section>;
}
