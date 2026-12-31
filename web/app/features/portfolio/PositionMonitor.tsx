import { useState } from "react";
import { AppSelect, SelectOption } from "../../components/AppSelect";
import type { HoldingsSync } from "../../hooks/useHoldingsSync";
import { holdingProvenance } from "../../lib/holdings";
import { currencyOf, marketOf, stockStorageKey } from "../../lib/security";
import type { WatchlistStock } from "../../lib/watchlist";
import type { PortfolioQuote } from "./types";
import { matchesHoldingFilter, type HoldingRowEvidence } from "./holdingRowEvidence";
import { formatUnitPrice, signedCurrency } from "./formatting";
import styles from "./PositionMonitor.module.css";

type MonitorProps = {
  sync: HoldingsSync; stocks: WatchlistStock[]; watchlist: WatchlistStock[];
  quotes: Record<string, PortfolioQuote>; evidence: Record<string, HoldingRowEvidence>;
  monitoring: boolean; open: (key: string) => void;
};

export default function PositionMonitor({ sync, stocks, watchlist, quotes, evidence, monitoring, open }: MonitorProps) {
  const [monitorRequested, setMonitorRequested] = useState(false);
  const watched = new Set(watchlist.map(stockStorageKey));
  const missing = stocks.filter(stock => !watched.has(stockStorageKey(stock)));
  const watchOnly = watchlist.filter(stock => !sync.holdings[stockStorageKey(stock)]);
  const cn = stocks.filter(stock => marketOf(stock) === "CN").length;
  const links = (items: WatchlistStock[]) => items.map(stock => {
    const key = stockStorageKey(stock);
    return <button type="button" key={key} onClick={() => open(key)}>{stock.name} · {key}</button>;
  });
  return <section className={styles.audit} aria-label="账户稽核与持仓监控" data-warning={sync.pending || sync.invalidBook}>
    <details className={styles.inventory}>
      <summary>账户核对 <span>{sync.invalidBook && "可读取"}持仓 {stocks.length} · 自选 {watchlist.length}</span></summary>
      <div className={styles.breakdown}>
        <span>A 股持仓 <b>{cn}</b></span>
        <span>美股持仓 <b>{stocks.length - cn}</b></span>
        <span>已清仓 <b>{sync.invalidBook ? "待核对" : sync.closed.length}</b></span>
        <span>服务器 v{sync.revision}</span>
        {!sync.invalidBook && <span>在持仓页导入 CSV 可比对券商余额。</span>}
      </div>
    </details>
    {(sync.invalidBook || sync.pending) && <span role="status">
      {sync.invalidBook ? "记录不完整，已阻止覆盖" : "本地变更待确认"} · 服务器 v{sync.revision}
    </span>}
    {missing.length > 0 && <details>
      <summary>持仓未加自选 {missing.length} 只</summary>
      <div className={styles.securityLinks}>{links(missing)}</div>
    </details>}
    {(watchOnly.length > 0 || sync.invalidBook || sync.closed.length > 0) && <details>
      <summary>{sync.invalidBook ? "未匹配持仓的自选" : "仅自选"} {watchOnly.length} 只 · {sync.invalidBook ? "清仓记录待核对" : `已清仓 ${sync.closed.length} 只`}</summary>
      {watchOnly.length > 0 && <div className={styles.securityLinks}>{links(watchOnly)}</div>}
      <p>清仓记录从启用归档后开始，重新建仓后移出。清仓不代表已录入卖出成交。</p>
      {sync.closed.length > 0 && <div className={styles.closedPositions} role="region" aria-label="已清仓记录" tabIndex={0}>
        {sync.closed.map(({ position, closedAt }) => <div key={stockStorageKey(position)}>
          {stockStorageKey(position)} {position.name} · 清仓前 {position.shares} 股 × {position.cost} {currencyOf(position)}
          {" · "}{new Date(closedAt).toLocaleString("zh-CN")} 清仓 {watched.has(stockStorageKey(position)) && " · 仍在自选"}
        </div>)}
      </div>}
    </details>}
    {monitoring && stocks.length > 0 && <details className={styles.monitor} onToggle={event => {
      // Defer up to 200 rows until first use. Keep filters and scroll position on subsequent toggles.
      if (event.currentTarget.open) setMonitorRequested(true);
    }}>
      <summary>持仓批量监控 · {sync.invalidBook ? "可读取" : "全部"} {stocks.length} 只</summary>
      {monitorRequested && <MonitorTable sync={sync} stocks={stocks} quotes={quotes} evidence={evidence} open={open} />}
    </details>}
  </section>;
}

function MonitorTable({ sync, stocks, quotes, evidence, open }: Omit<MonitorProps, "monitoring" | "watchlist">) {
  const [market, setMarket] = useState("");
  const [filter, setFilter] = useState("");
  const rows = stocks.filter(stock => !market || marketOf(stock) === market).map(stock => {
    const key = stockStorageKey(stock);
    const row = evidence[key];
    return { stock, key, row, issue: matchesHoldingFilter(row, "data") };
  });
  const active = rows.filter(item => item.row.latest);
  const issues = rows.filter(item => item.issue);
  const visible = filter === "signal" ? active : filter === "data" ? issues : rows;
  return <>
    <div className={styles.filters} role="group" aria-label="批量监控筛选">
      <label>市场<AppSelect aria-label="监控市场" value={market} onChange={event => setMarket(event.target.value)}>
        <SelectOption value="">全部市场</SelectOption><SelectOption value="CN">A 股</SelectOption><SelectOption value="US">美股</SelectOption>
      </AppSelect></label>
      <label>状态<AppSelect aria-label="监控状态" value={filter} onChange={event => setFilter(event.target.value)}>
        <SelectOption value="">全部状态 · {rows.length}</SelectOption>
        <SelectOption value="signal">有效分钟 B/S · {active.length}</SelectOption>
        <SelectOption value="data">数据异常 · {issues.length}</SelectOption>
      </AppSelect></label>
      <span role="status">显示 {visible.length} / {stocks.length} 只持仓{market && ` · ${market === "US" ? "美股" : "A 股"}共 ${rows.length} 只`}</span>
      {(market || filter) && <button type="button" onClick={() => { setFilter(""); setMarket(""); }}>清除监控筛选</button>}
    </div>
    {visible.length ? <div className={styles.scroll} tabIndex={0} role="region" aria-label="批量监控行情">
      <table>
        <thead><tr>
          <th scope="col">证券</th><th scope="col" className={styles.numeric}>参考价</th>
          <th scope="col">报价时点与状态</th><th scope="col">当前有效分钟 B/S</th>
          <th scope="col" className={styles.numeric}>10 日低 / 20 日高</th><th scope="col" className={styles.numeric}>资金净额估算</th>
          <th scope="col">分钟 · 日 K</th><th scope="col">股数 × 成本 / 来源</th>
        </tr></thead>
        <tbody>{visible.map(({ stock, key, row, issue }) => {
          const { latest, levels, feeds, reason, history } = row;
          const { intent, price, priceReview } = quotes[key] ?? {};
          const position = sync.holdings[key];
          const currency = currencyOf(stock);
          const prefix = currency === "USD" ? "$" : "¥";
          return <tr key={key}>
            <th scope="row"><button type="button" onClick={() => open(key)} title={stock.name}>
              <span>{stock.name}</span><small>{key}{issue && <strong className={styles.issue}> · 异常</strong>}</small>
            </button></th>
            <td className={styles.numeric}>{priceReview?.valuationBlocked ? "待核验" : formatUnitPrice(price, currency)}</td>
            <td>{feeds.quote.dataTime || "待报价"}<small>{feeds.quote.label}</small></td>
            <td>{latest ? <><b>{latest.side}{latest.score}{latest.recoveredAt && " · 恢复"}</b><small>{latest.date} {latest.time}</small></>
              : <>{reason}{history && history.date === feeds.minute.tradeDate && <small>历史记录 {history.time}</small>}</>}</td>
            <td className={styles.numeric}>{formatUnitPrice(levels.low10?.price, currency)} / {formatUnitPrice(levels.high20?.price, currency)}</td>
            <td className={styles.numeric}>{intent && Number.isFinite(intent.activeNetAmount)
              ? <>{signedCurrency(intent.activeNetAmount, currency)}<small>{intent.date} · {intent.basis === "level1" ? "L1" : "量价"}</small></> : "未取得"}</td>
            <td>{feeds.minute.label}<small>{feeds.daily.label}</small></td>
            <td>{position.shares} × {prefix}{position.cost}<small>{holdingProvenance(position)}</small></td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <p>当前条件下没有持仓匹配，可切换市场或清除监控筛选。</p>}
  </>;
}
