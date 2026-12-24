import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { accountStorage, getAccountStorageKeyError, getAccountStorageStatus, isAccountStorageKeyPending, subscribeAccountStorage } from "../../lib/accountStorage";
import { marketOf, stockStorageKey } from "../../lib/security";
import type { StockHoldings } from "../../lib/holdings";
import type { WatchlistStock } from "../../lib/watchlist";
import { monitorKey, monitorState, nextMonitor, readMonitors, validRule, type Monitors } from "../../lib/priceMonitor";
import type { PortfolioQuote } from "./types";

const read = () => accountStorage.getItem(monitorKey);
const pending = () => isAccountStorageKeyPending(monitorKey);
const failed = () => getAccountStorageKeyError(monitorKey);

export default function PriceMonitors({ stocks, holdings, quotes, positions, userId }: {
  stocks: WatchlistStock[]; holdings: StockHoldings; quotes: Record<string, PortfolioQuote>; positions: boolean; userId: string;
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
    if (!monitors || error || saving || read() !== raw || getAccountStorageStatus().userId !== userId) return;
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
  }, [stocks, holdings, quotes, monitors, raw, saving, error, userId]);

  if (!selected || !key) return null;
  if (!monitors) return <p role="alert">监控记录解析失败，已停止写入。</p>;
  const tracked = eligible.filter(stock => monitors[(positions ? "position:" : "watch:") + stockStorageKey(stock)]);
  function save(next: Monitors) {
    if (getAccountStorageStatus().userId !== userId || read() !== raw) return setMessage("数据已更新，请重新核对");
    try { accountStorage.setItem(monitorKey, JSON.stringify(next)); setMessage(""); }
    catch { setMessage("监控规则未保存，请核对账户状态"); }
  }
  const states = tracked.map(stock => {
    const key = stockStorageKey(stock);
    return { stock, key, state: monitorState(monitors[(positions ? "position:" : "watch:") + key], owned(key), marketOf(stock), quotes[key]) };
  });
  return <details className="price-monitor">
    <summary>{positions ? "持仓加减仓监控" : "自选首次建仓监控"} · {tracked.length} 条
      <span role="status"> {states.filter(row => row.state.startsWith("达到")).map(row => row.stock.name + " " + row.state).join(" · ")}</span>
    </summary>
    <p>页面运行时按最新盘中原价检查。报价、日 K 或分时未核验时暂停。条件只供观察，不自动交易。</p>
    <form key={id} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const above = data.get("above") ? Number(data.get("above")) : undefined;
      const below = data.get("below") ? Number(data.get("below")) : undefined;
      const entry = { role: positions ? "position" as const : "watch" as const, above, below };
      if (!validRule(entry)) return setMessage("请填写有效价格，减仓价应低于加仓价");
      save({ ...monitors, [id]: { ...entry, history: rule?.history ?? [] } });
    }}>
      <select aria-label="监控证券" value={key} onChange={event => { setSelection(event.target.value); setMessage(""); }}>
        {eligible.map(item => <option key={stockStorageKey(item)} value={stockStorageKey(item)}>{item.name} {stockStorageKey(item)}</option>)}
      </select>
      <label>{positions ? "加仓" : "首次建仓"} ≥ <input name="above" type="number" step="any" min="0" defaultValue={rule?.above} /></label>
      {positions && <label>减仓 ≤ <input name="below" type="number" step="any" min="0" defaultValue={rule?.below} /></label>}
      <button disabled={saving || !!error}>保存条件</button>
      {rule && <button type="button" disabled={saving || !!error} onClick={() => {
        if (!window.confirm("移除此监控及其变化记录？")) return;
        const next = { ...monitors }; delete next[id]; save(next);
      }}>移除监控</button>}
    </form>
    <p role="status">{error || message || (saving ? "正在同步" : rule ? "条件已保存" : "尚未设置")}</p>
    {states.map(row => <div key={row.key}>{row.stock.name} · {row.state}</div>)}
    {rule && <details><summary>{selected.name} · 最近变化（市场当地时间）</summary>
      {rule.history.map(item => <div key={item.stamp}>{item.stamp} · {item.price} · {item.state}</div>)}
    </details>}
  </details>;
}
