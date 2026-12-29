import { AppSelect, SelectOption } from "./AppSelect";
import { holdingProvenance, type StockHolding } from "../lib/holdings";
import { pendingBalanceChange, type TradeDraft } from "../lib/holdingTrades";
import { exchangeClock } from "../lib/quoteEvidence";

export default function TradeFields({ holding, value, onChange }: {
  holding?: StockHolding | null; value: TradeDraft; onChange: (next: TradeDraft) => void;
}) {
  const pending = holding && pendingBalanceChange(holding);
  const includedDate = holding && ((!holding.trades && !holding.balanceChanges) || pending)
    ? pending?.date ?? exchangeClock(holding.market ?? "CN", new Date(holding.updatedAt)).date : null;
  const knownBefore = pending?.before ?? Number(value.openingShares);
  const target = pending?.shares ?? holding?.shares ?? 0;
  return <div className="trade-fields">
    <label>记录类型 <AppSelect aria-label="记录类型" value={value.mode} onChange={event => {
      const mode = event.target.value as TradeDraft["mode"];
      onChange({ ...value, mode, ...(mode === "included" && includedDate ? { date: includedDate } : {}) });
    }}>
      {!holding?.trades && <SelectOption value="open">{holding ? "补录首次买入（整笔）" : "新建仓"}</SelectOption>}
      <SelectOption value="balance">{holding?.trades ? "核对现有持仓" : "原有持仓（无流水）"}</SelectOption>
      {includedDate && <SelectOption value="included">补录余额已含的成交</SelectOption>}
      {holding && <><SelectOption value="buy">加仓</SelectOption><SelectOption value="sell">减仓</SelectOption></>}
    </AppSelect></label>
    {value.mode !== "balance" && <label>成交日期 <input type="date" readOnly={value.mode === "included"} value={value.date} onChange={event => onChange({ ...value, date: event.target.value })} /></label>}
    {value.mode === "included" && holding && <>
      {!holding.trades && <>
        <label>确认隔夜股数<input type="number" min={1} step={1} value={value.openingShares ?? ""}
          onChange={event => onChange({ ...value, openingShares: event.target.value })} /></label>
        <label>隔夜每股成本<input type="number" min={0} step="any" value={value.openingCost ?? ""}
          onChange={event => onChange({ ...value, openingCost: event.target.value })} /></label>
      </>}
      <small>仅用于一笔成交能完整解释差额的情况。{pending && `待核对原余额 ${pending.before} 股 × ${pending.priorCost}。`}
        {knownBefore > 0 && knownBefore !== target &&
        `请核实${target > knownBefore ? "买入" : "卖出"} ${Math.abs(target - knownBefore)} 股。`}
        保存后仍为 {holding.shares} 股，保留导入成本。</small>
    </>}
    {holding && <small>风险与盈亏依据 · {holdingProvenance(holding)}</small>}
    <small>{value.mode === "balance" ? includedDate ? "余额变动日需核对成交。若已含当日买卖，请选择补录，避免重复加减仓。" : "按交易日匹配已记录成交，隔夜部分按原始昨收估算，未扣税费" : "按证券市场当地日期，输入本笔成交股数及单价，未扣税费"}</small>
    {holding?.trades && <details><summary>成交流水 · {holding.trades.length} 笔</summary>
      {holding.trades.map((fill, index) => <div key={index}>{fill.date} {fill.side === "buy" ? "买入" : "卖出"} {fill.shares} 股 × {fill.price}
        {fill.side === "sell" && " · 已实现毛盈亏 " + ((fill.price - fill.priorCost) * fill.shares).toFixed(2)}</div>)}
    </details>}
  </div>;
}
