import { useMemo, useState, useSyncExternalStore } from "react";
import { accountStorage, subscribeAccountStorage } from "../../lib/accountStorage";
import { holdingsStorageKey, parseHoldings } from "../../lib/holdings";
import { stockStorageKey } from "../../lib/security";
import { riskScenario } from "../../lib/screenerAssessment";
import type { ScreenerOpportunity } from "../../lib/screenerTypes";
import styles from "../../screener/screener.module.css";

const readHoldings = () => accountStorage.getItem(holdingsStorageKey);

export default function RiskScenario({ stock, candidates }: { stock: ScreenerOpportunity; candidates: ScreenerOpportunity[] }) {
  const [budget, setBudget] = useState(String(stock.plan.riskPerTradePercent));
  const [assets, setAssets] = useState("");
  const [cash, setCash] = useState("");
  const raw = useSyncExternalStore(subscribeAccountStorage, readHoldings, () => null);
  const holdings = useMemo(() => {
    try { return parseHoldings(JSON.parse(raw ?? "[]")); } catch { return null; }
  }, [raw]);
  const sharesFor = (item: ScreenerOpportunity) => holdings?.[stockStorageKey({ code: item.symbol, market: item.market })]?.shares ?? 0;
  const shares = holdings ? sharesFor(stock) : null;
  const peers = candidates.filter((item) => item.market === stock.market && item.sector === stock.sector && item.symbol !== stock.symbol && sharesFor(item) > 0);
  const result = riskScenario(stock, Number(budget), assets ? Number(assets) : null, cash ? Number(cash) : null, shares);
  return <section className={styles.riskScenario} aria-label="个人情景试算">
    <h3>个人情景试算 · 可选</h3>
    <p>已有持仓 {shares == null ? "未知" : `${shares} 股`} · 本批同板块「{stock.sector}」持仓 {peers.map((item) => item.symbol).join("、") || "—"}</p>
    <div>
      <label>单笔风险 %<input type="number" inputMode="decimal" min="0.01" max="100" step="any" value={budget} onChange={(event) => setBudget(event.target.value)} /></label>
      <label>总资产 {stock.currency}<input type="number" inputMode="decimal" min="0" step="any" value={assets} onChange={(event) => setAssets(event.target.value)} placeholder="选填" /></label>
      <label>可用现金 {stock.currency}<input type="number" inputMode="decimal" min="0" step="any" value={cash} onChange={(event) => setCash(event.target.value)} placeholder="选填" /></label>
    </div>
    {result ? <>
      <output>
        <span>假设总占比 <strong>{result.positionPct.toFixed(2)}%</strong></span>
        <span>风险档上限 <strong>{result.cap}%</strong></span>
        <span>可用额度 <strong>{result.available == null ? "—" : `${result.available.toFixed(2)} ${stock.currency}`}</strong></span>
      </output>
      {result.available == null ? <p>核实持仓并填写同币种资产与现金后，可试算额度。总资产须为正，现金限 0 至总资产。</p> :
        <p>已有 {result.overlap?.toFixed(2)} {stock.currency}。可用额度已扣持仓，并受现金限制。未计费用、滑点或交易单位。</p>}
      <details>
        <summary>试算方法与样本范围</summary>
        <p>起点取观察区间中点 {result.entry.toFixed(2)}，初始风险位 {stock.plan.stopPrice.toFixed(2)}。单位风险取两者差额与参考价 1% 中较大值，即 {result.distance.toFixed(2)} {stock.currency}。</p>
        <p>假设总占比取风险比例 × 起点 ÷ 单位风险，并受风险档上限约束。仅核对本次评分样本，未覆盖全部行业敞口与资产。</p>
      </details>
    </> : <p>请输入大于 0 且不超过 100 的比例，并检查起点及风险位。</p>}
    <small>试算不保存。固定示例有 1% 下限，试算仅以预算和上限约束。</small>
  </section>;
}
