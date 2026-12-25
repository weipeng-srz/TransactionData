import type { HoldingsSync } from "../../hooks/useHoldingsSync";
import { holdingProvenance } from "../../lib/holdings";
import { currencyOf, marketOf, stockStorageKey } from "../../lib/security";
import type { WatchlistStock } from "../../lib/watchlist";
import type { PortfolioQuote } from "./types";
import type { HoldingRowEvidence } from "./holdingRowEvidence";
import styles from "./PositionMonitor.module.css";

export default function PositionMonitor({ sync, stocks, watchlist, quotes, evidence, monitoring, open }: {
  sync: HoldingsSync; stocks: WatchlistStock[]; watchlist: WatchlistStock[];
  quotes: Record<string, PortfolioQuote>; evidence: Record<string, HoldingRowEvidence>;
  monitoring: boolean; open: (key: string) => void;
}) {
  const watched = new Set(watchlist.map(stockStorageKey));
  const missing = stocks.filter(stock => !watched.has(stockStorageKey(stock)));
  const cn = stocks.filter(stock => marketOf(stock) === "CN").length;
  const links = (items: WatchlistStock[]) => items.map(stock => {
    const key = stockStorageKey(stock);
    return <button type="button" key={key} onClick={() => open(key)}>{stock.name} · {key}</button>;
  });
  return <section className={styles.audit} aria-label="账户稽核与持仓监控">
    <strong>账户稽核 · 持仓 {stocks.length}（A 股 {cn} / 美股 {stocks.length - cn}） · 自选 {watchlist.length} · 已清仓 {sync.closed.length}</strong>
    <span>服务器 v{sync.revision} {sync.pending ? " · 本地变更待确认" : ""} · 券商余额请用「导入持仓」比对</span>
    {sync.invalidBook && <p role="alert">存在无法解析的持仓或清仓记录，数量可能不完整。已阻止覆盖。</p>}
    {missing.length > 0 && <div>持仓未加自选 {missing.length} 只 {links(missing)}</div>}
    <details>
      <summary>仅自选 {watchlist.length - stocks.length + missing.length} 只 · 查看清仓记录</summary>
      <div>{links(watchlist.filter(stock => !sync.holdings[stockStorageKey(stock)]))}</div>
      <p>清仓记录从启用归档后开始，重新建仓后移出。清仓不代表已录入卖出成交。</p>
      {sync.closed.map(({ position, closedAt }) => <div key={stockStorageKey(position)}>
        {stockStorageKey(position)} {position.name} · 清仓前 {position.shares} 股 × {position.cost} {currencyOf(position)}
        {" · "}{new Date(closedAt).toLocaleString("zh-CN")} 清仓 {watched.has(stockStorageKey(position)) && " · 仍在自选"}
      </div>)}
    </details>
    {monitoring && stocks.length > 0 && <details>
      <summary>持仓批量监控 · 全部 {stocks.length} 只</summary>
      <div className={styles.scroll} tabIndex={0} role="region" aria-label="全部持仓行情">
        <table><thead><tr><th>证券</th><th>当前有效 B/S</th><th>报价时点</th><th>支撑 / 压力</th><th>资金净额估算</th><th>报价 · 分钟 · 日 K</th><th>股数 × 成本 / 来源</th></tr></thead>
          <tbody>{stocks.map(stock => {
            const key = stockStorageKey(stock);
            const { latest, levels, feeds, reason, history } = evidence[key];
            const { intent } = quotes[key] ?? {};
            const position = sync.holdings[key];
            return <tr key={key}>
              <th><button type="button" onClick={() => open(key)}>{stock.name} · {key}</button></th>
              <td>{latest ? <b>{latest.side}{latest.score} · {latest.time}{latest.recoveredAt && " · 恢复"}</b> : <span>{history && history.date === feeds.minute.tradeDate ? history.time + " · " : ""}{reason}</span>}</td>
              <td>{feeds.quote.dataTime || "待报价"}</td>
              <td>{levels.low10?.price.toFixed(3) ?? "—"} / {levels.high20?.price.toFixed(3) ?? "—"}</td>
              <td>{intent ? `${intent.date.slice(5)} ${intent.basis === "level1" ? "L1" : "量价"} ${(intent.activeNetAmount / 10000).toFixed(1)} 万 ${currencyOf(stock)}` : "未取得"}</td>
              <td>{feeds.quote.label} · {feeds.minute.label} · {feeds.daily.label}</td>
              <td>{position.shares} × {position.cost} · {holdingProvenance(position)}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </details>}
  </section>;
}
