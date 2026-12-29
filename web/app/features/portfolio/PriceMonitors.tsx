import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import { accountStorage, getAccountStorageKeyError, getAccountStorageStatus, getConfirmedAccountEntry, isAccountStorageKeyPending, subscribeAccountStorage } from "../../lib/accountStorage";
import { currencyOf, marketOf, stockStorageKey } from "../../lib/security";
import { holdingsStorageKey, type StockHoldings } from "../../lib/holdings";
import type { WatchlistStock } from "../../lib/watchlist";
import { monitorKey, monitorState, nextMonitor, readMonitors, validRule, type Monitors } from "../../lib/priceMonitor";
import type { PortfolioQuote } from "./types";
import { formatUnitPrice } from "./formatting";
import styles from "./PositionMonitor.module.css";

const read = () => accountStorage.getItem(monitorKey);
const pending = () => isAccountStorageKeyPending(monitorKey);
const failed = () => getAccountStorageKeyError(monitorKey);
// getItem includes optimistic edits. A pending or failed change must not
// replace the last acknowledged thresholds shown as active.
const confirmed = () => pending() || failed() ? getConfirmedAccountEntry(monitorKey)?.value ?? null : read();

export default function PriceMonitors({ stocks, holdings, quotes, positions, userId, paused = false }: {
  stocks: WatchlistStock[]; holdings: StockHoldings; quotes: Record<string, PortfolioQuote>; positions: boolean; userId: string; paused?: boolean;
}) {
  const raw = useSyncExternalStore(subscribeAccountStorage, read, () => null);
  const saving = useSyncExternalStore(subscribeAccountStorage, pending, () => false);
  const error = useSyncExternalStore(subscribeAccountStorage, failed, () => null);
  const effective = useSyncExternalStore(subscribeAccountStorage, confirmed, () => null);
  const monitors = useMemo(() => readMonitors(effective), [effective]);
  const [selection, setSelection] = useState("");
  const [draft, setDraft] = useState<{ id: string; above: string; below: string } | null>(null);
  const [message, setMessage] = useState("");
  const eligible = stocks.filter(stock => Boolean(holdings[stockStorageKey(stock)]) === positions);
  const selected = eligible.find(item => stockStorageKey(item) === selection) ?? eligible[0];
  const key = selected && stockStorageKey(selected);
  const id = (positions ? "position:" : "watch:") + key;
  const rule = monitors?.[id];
  const owned = (key: string) => !!holdings[key];

  useEffect(() => {
    if (paused || isAccountStorageKeyPending(holdingsStorageKey) || !monitors || error || saving
      || read() !== raw || getAccountStorageStatus().userId !== userId) return;
    const next: Monitors = { ...monitors };
    let changed = false;
    for (const stock of stocks) {
      const key = stockStorageKey(stock);
      const held = !!holdings[key];
      const id = (held ? "position:" : "watch:") + key;
      const rule = monitors[id];
      if (!rule) continue;
      next[id] = nextMonitor(rule, held, marketOf(stock), quotes[key]);
      if (next[id] !== rule) changed = true;
    }
    if (changed && read() === raw) {
      try { accountStorage.setItem(monitorKey, JSON.stringify(next)); }
      catch (reason) {
        const frame = requestAnimationFrame(() => setMessage(reason instanceof Error ? reason.message : "监控变化未保存"));
        return () => cancelAnimationFrame(frame);
      }
    }
  }, [stocks, holdings, quotes, monitors, raw, saving, error, userId, paused]);

  if (!selected || !key) return null;
  if (!monitors) return <p role="alert">监控记录解析失败，已停止写入。</p>;
  const currency = currencyOf(selected);
  const submitted = raw === effective ? rule : readMonitors(raw)?.[id];
  const values = draft?.id === id ? draft : { id, above: String(submitted?.above ?? ""), below: String(submitted?.below ?? "") };
  const entry = {
    role: positions ? "position" as const : "watch" as const,
    above: values.above ? Number(values.above) : undefined,
    below: positions && values.below ? Number(values.below) : undefined,
  };
  const changed = entry.above !== rule?.above || entry.below !== rule?.below;
  const validation = validRule(entry) ? "" : positions && entry.above && entry.below && entry.below >= entry.above
    ? "减仓价应低于加仓价" : "请填写大于 0 的有效价格";
  const edit = (field: "above" | "below", value: string) => {
    setDraft({ ...values, [field]: value });
    setMessage("");
  };
  const locked = paused || saving || !!error;
  const tracked = eligible.filter(stock => monitors[(positions ? "position:" : "watch:") + stockStorageKey(stock)]);
  function save(next: Monitors) {
    if (locked || isAccountStorageKeyPending(holdingsStorageKey)) return;
    if (getAccountStorageStatus().userId !== userId || read() !== raw) return setMessage("数据已更新，请重新核对");
    try { accountStorage.setItem(monitorKey, JSON.stringify(next)); setDraft(null); setMessage(""); }
    catch { setMessage("监控规则未保存，请核对账户状态"); }
  }
  const states = paused ? [] : tracked.map(stock => {
    const key = stockStorageKey(stock);
    const saved = monitors[(positions ? "position:" : "watch:") + key];
    return { stock, key, saved, state: monitorState(saved, owned(key), marketOf(stock), quotes[key]) };
  });
  return <details className={`price-monitor ${styles.conditions}`}>
    <summary>{positions ? "持仓加减仓监控" : "自选首次建仓监控"} · {paused ? "暂停 · 持仓待核对" : `${tracked.length} 条`}
      <span role="status"> {states.filter(row => row.state.startsWith("达到")).map(row => row.stock.name + " " + row.state).join(" · ")}</span>
    </summary>
    <p>仅在本页运行时核对盘中原价。报价、日 K 或分时未核验时暂停，不自动交易。</p>
    <form key={id} onSubmit={event => {
      event.preventDefault();
      if (locked) return;
      if (validation) return setMessage(validation);
      save({ ...monitors, [id]: { ...entry, history: rule?.history ?? [] } });
    }}>
      <label>监控证券<AppSelect aria-label="监控证券" value={key} disabled={paused} onChange={event => { setSelection(event.target.value); setDraft(null); setMessage(""); }}>
        {eligible.map(item => <SelectOption key={stockStorageKey(item)} value={stockStorageKey(item)}>{item.name} {stockStorageKey(item)}</SelectOption>)}
      </AppSelect></label>
      <label>{positions ? "加仓" : "首次建仓"} ≥（{currency}）<input name="above" type="number" inputMode="decimal" step="any" min="0" placeholder="触发价格" disabled={paused}
        value={values.above} onChange={event => edit("above", event.target.value)} aria-invalid={changed && !!validation} aria-describedby="monitor-save-status" /></label>
      {positions && <label>减仓 ≤（{currency}）<input name="below" type="number" inputMode="decimal" step="any" min="0" placeholder="触发价格" disabled={paused}
        value={values.below} onChange={event => edit("below", event.target.value)} aria-invalid={changed && !!validation} aria-describedby="monitor-save-status" /></label>}
      <button type="submit" disabled={locked}>保存条件</button>
      {rule && <button type="button" disabled={locked} onClick={() => {
        if (!window.confirm("移除此监控及其变化记录？")) return;
        const next = { ...monitors }; delete next[id]; save(next);
      }}>移除监控</button>}
    </form>
    <p id="monitor-save-status" role="status" data-warning={!!error || !!message || changed}>
      {paused ? "待账户持仓核对完成后再判断条件，暂停写入监控记录。" :
        error ? `未保存 · ${error}` : message ? `未保存 · ${message}` :
        draft?.id === id && changed ? validation ? `未保存 · ${validation}` : "未保存 · 请保存条件后生效" :
        saving ? "正在同步，等待服务器确认" : rule ? "条件已保存" : "尚未设置"}
    </p>
    {!paused && <p className={styles.effective}>当前生效条件 · {tracked.length} 条</p>}
    {states.map(({ stock, key, saved, state }) => <div className={styles.rule} key={key} data-reached={state.startsWith("达到")}>
      <b>{stock.name} · {key}</b>
      <span>{[
        saved.above != null && `${positions ? "加仓" : "建仓"} ≥ ${saved.above}`,
        saved.below != null && `减仓 ≤ ${saved.below}`,
      ].filter(Boolean).join(" · ")} {currencyOf(stock)}</span>
      <strong>{state}</strong>
    </div>)}
    {!paused && rule && <details><summary>{selected.name} · 最近变化（市场当地时间）</summary>
      {rule.history.map(item => <div key={item.stamp}>{item.stamp} · {formatUnitPrice(item.price, currency)} · {item.state}</div>)}
    </details>}
  </details>;
}
