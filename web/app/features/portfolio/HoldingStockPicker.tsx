"use client";

import { useEffect, useRef, useState } from "react";
import { lookupStock } from "../../components/SiteBanner";
import { currencyOf, marketLabel, stockStorageKey } from "../../lib/security";
import type { WatchlistStock } from "../../lib/watchlist";
import styles from "./HoldingStockPicker.module.css";

export default function HoldingStockPicker({ watchlist, onPick, onClose }: {
  watchlist: WatchlistStock[];
  onPick: (stock: WatchlistStock) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ term: string; matches: WatchlistStock[]; message: string }>();
  const term = query.trim();
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    if (!term) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      try {
        const { matches, unavailable } = await lookupStock(term, "all", controller.signal);
        if (!controller.signal.aborted) setResult({ term,
          matches: matches.map(match => ({ ...match, addedAt: new Date().toISOString() })),
          message: unavailable ? marketLabel(unavailable) + "查询暂不可用" : "",
        });
      } catch (reason) {
        if (!controller.signal.aborted) setResult({ term, matches: [], message: reason instanceof Error ? reason.message : "查询失败" });
      }
    }, 280);
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [term]);
  const local = watchlist.filter(stock => !term || [stock.name, stockStorageKey(stock)].some(text =>
    text.toUpperCase().includes(term.toUpperCase())));
  const remote = result?.term === term ? result.matches.filter(item =>
    !local.some(stock => stockStorageKey(stock) === stockStorageKey(item))) : [];
  const list = (stocks: WatchlistStock[], title: string) => stocks.length > 0 && <section>
    <h3>{title}</h3>
    {stocks.map(stock => <button key={stockStorageKey(stock)} type="button" onClick={() => onPick(stock)}>
      <b>{stock.name}</b><span>{stockStorageKey(stock)} · {currencyOf(stock)}</span>
    </button>)}
  </section>;
  return <dialog ref={dialog} className={styles.picker} aria-labelledby="picker-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header><h2 id="picker-title">选择持仓证券</h2><button type="button" onClick={onClose}>取消</button></header>
    <input type="search" aria-label="搜索持仓证券" placeholder="输入股票名称、A 股或美股代码" autoFocus
      value={query} onChange={event => setQuery(event.target.value)} />
    <p role="status">{term && result?.term !== term ? "正在查询…" : term && result?.message || "仅选择证券，不会改动自选。"}</p>
    {list(local, "我的自选")}{list(remote, "搜索结果")}
  </dialog>;
}
