import { holdingProvenance, type StockHolding } from "../lib/holdings";
import type { TradeDraft } from "../lib/holdingTrades";

export default function TradeFields({ holding, value, onChange }: {
  holding?: StockHolding | null; value: TradeDraft; onChange: (next: TradeDraft) => void;
}) {
  return <div className="trade-fields">
    <label>记录类型 <select value={value.mode} onChange={event => onChange({ ...value, mode: event.target.value as TradeDraft["mode"] })}>
      {!holding?.trades && <option value="open">{holding ? "补录首次买入（整笔）" : "新建仓"}</option>}
      <option value="balance">{holding?.trades ? "核对现有持仓" : "原有持仓（无流水）"}</option>
      {holding && <><option value="buy">加仓</option><option value="sell">减仓</option></>}
    </select></label>
    {value.mode !== "balance" && <label>成交日期 <input type="date" value={value.date} onChange={event => onChange({ ...value, date: event.target.value })} /></label>}
    {holding && <small>风险与盈亏依据 · {holdingProvenance(holding)}</small>}
    <small>{value.mode === "balance" ? holding?.trades?.length ? "按交易日匹配已记录成交，隔夜部分按原始昨收估算，未扣税费" : "无流水按昨收持有估算" : "按证券市场当地日期，输入本笔成交股数及单价，未扣税费"}</small>
    {holding?.trades && <details><summary>成交流水 · {holding.trades.length} 笔</summary>
      {holding.trades.map((fill, index) => <div key={index}>{fill.date} {fill.side === "buy" ? "买入" : "卖出"} {fill.shares} 股 × {fill.price}
        {fill.side === "sell" && " · 已实现毛盈亏 " + ((fill.price - fill.priorCost) * fill.shares).toFixed(2)}</div>)}
    </details>}
  </div>;
}
