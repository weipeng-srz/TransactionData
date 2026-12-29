import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { accountStorage, getAccountStorageKeyError, getAccountStorageStatus, isAccountStorageKeyPending, subscribeAccountStorage } from "../../lib/accountStorage";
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

export default function PriceMonitors({ stocks, holdings, quotes, positions, userId, paused = false }: {
  stocks: WatchlistStock[]; holdings: StockHoldings; quotes: Record<string, PortfolioQuote>; positions: boolean; userId: string; paused?: boolean;
}) {
  const raw = useSyncExternalStore(subscribeAccountStorage, read, () => null);
  const saving = useSyncExternalStore(subscribeAccountStorage, pending, () => false);
  const error = useSyncExternalStore(subscribeAccountStorage, failed, () => null);
  const monitors = useMemo(() => readMonitors(raw), [raw]);
  const [selection, setSelection] = useState("");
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
  const locked = paused || saving || !!error;
  const tracked = eligible.filter(stock => monitors[(positions ? "position:" : "watch:") + stockStorageKey(stock)]);
  function save(next: Monitors) {
    if (locked || isAccountStorageKeyPending(holdingsStorageKey)) return;
    if (getAccountStorageStatus().userId !== userId || read() !== raw) return setMessage("数据已更新，请重新核对");
    try { accountStorage.setItem(monitorKey, JSON.stringify(next)); setMessage(""); }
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
      const data = new FormData(event.currentTarget);
      const above = data.get("above") ? Number(data.get("above")) : undefined;
      const below = data.get("below") ? Number(data.get("below")) : undefined;
      const entry = { role: positions ? "position" as const : "watch" as const, above, below };
      if (!validRule(entry)) return setMessage("请填写有效价格，减仓价应低于加仓价");
      save({ ...monitors, [id]: { ...entry, history: rule?.history ?? [] } });
    }}>
      <label>监控证券<select aria-label="监控证券" value={key} disabled={paused} onChange={event => { setSelection(event.target.value); setMessage(""); }}>
        {eligible.map(item => <option key={stockStorageKey(item)} value={stockStorageKey(item)}>{item.name} {stockStorageKey(item)}</option>)}
      </select></label>
      <label>{positions ? "加仓" : "首次建仓"} ≥（{currency}）<input name="above" type="number" inputMode="decimal" step="any" min="0" placeholder="触发价格" disabled={paused} defaultValue={rule?.above} /></label>
      {positions && <label>减仓 ≤（{currency}）<input name="below" type="number" inputMode="decimal" step="any" min="0" placeholder="触发价格" disabled={paused} defaultValue={rule?.below} /></label>}
      <button type="submit" disabled={locked}>保存条件</button>
      {rule && <button type="button" disabled={locked} onClick={() => {
        if (!window.confirm("移除此监控及其变化记录？")) return;
        const next = { ...monitors }; delete next[id]; save(next);
      }}>移除监控</button>}
    </form>
    <p role="status">{paused ? "待账户持仓核对完成后再判断条件，暂停写入监控记录。" :
      error || message || (saving ? "正在同步" : rule ? "条件已保存" : "尚未设置")}</p>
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
