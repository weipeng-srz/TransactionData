"use client";

import TradeFields from "./TradeFields";
import { initialTrade, recordTrade } from "../lib/holdingTrades";
import { useMemo, useState } from "react";
import { calculateHoldingMetrics, holdingCostText, parseHoldingInputs, type StockHolding } from "../lib/holdings";
import type { StockCurrency } from "../lib/security";
import { formatUnitPrice, holdingReturnPercent } from "../features/portfolio/formatting";

type HoldingProfitCardProps = {
  code: string;
  name: string;
  currentPrice: number | null;
  quoteStamp?: string;
  holding: StockHolding | null;
  currency?: StockCurrency;
  isDemo: boolean;
  onSave: (shares: number, cost: number, trades?: StockHolding["trades"], balanceChanges?: StockHolding["balanceChanges"]) => void;
  onClear: () => void;
  pending?: boolean;
};

export default function HoldingProfitCard({
  code,
  name,
  currentPrice,
  quoteStamp,
  holding,
  currency = "CNY",
  isDemo,
  onSave,
  onClear,
  pending,
}: HoldingProfitCardProps) {
  const currencyFormatter = useMemo(() => new Intl.NumberFormat("zh-CN", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }), [currency]);
  const [sharesInput, setSharesInput] = useState(() => holding ? String(holding.shares) : "");
  const [costInput, setCostInput] = useState(() => holdingCostText(holding?.cost));
  const [notice, setNotice] = useState("");

  const market = currency === "USD" ? "US" : "CN";
  const [trade, setTrade] = useState(() => initialTrade(market, !!holding));
  const { shares, cost, error, sharesError, costError } = parseHoldingInputs(sharesInput, costInput);
  const preview = useMemo(() => {
    if (error) return null;
    try { return recordTrade(holding, trade, shares, cost, market); }
    catch { return null; }
  }, [holding, trade, market, cost, shares, error]);
  const price = currentPrice != null && Number.isFinite(currentPrice) && currentPrice > 0 ? currentPrice : null;
  const metrics = preview && calculateHoldingMetrics(preview.shares, preview.cost, price);
  const edited = trade.mode !== "balance" || holding?.shares !== shares || holding?.cost !== cost;
  const toneClass = metrics ? metrics.profit > 0 ? "is-up" : metrics.profit < 0 ? "is-down" : "" : "";
  const save = () => {
    if (error) {
      setNotice(error);
      return;
    }
    if (isDemo) {
      setNotice("请先查询真实股票再保存持仓");
      return;
    }
    try {
      const next = recordTrade(holding, trade, shares, cost, market);
      onSave(next.shares, next.cost, next.trades, next.balanceChanges);
      if (trade.mode === "included") {
        setTrade(initialTrade(market, true));
        setSharesInput(String(next.shares));
        setCostInput(holdingCostText(next.cost));
      }
    } catch (error) { setNotice((error as Error).message); return; }
    setNotice("");
  };

  const clear = () => {
    if (!holding || pending || !window.confirm(`清空 ${name} ${code} 的持仓？\n${holding.shares} 股 · 每股成本 ${holding.cost} ${currency}。清仓后归档持仓和关联流水，保留已有自选。`)) return;
    onClear();
    setSharesInput("");
    setCostInput("");
    setNotice("");
  };

  return (
    <section className="rail-card holding-card" aria-labelledby="holding-profit-title">
      <div className="rail-heading">
        <div>
          <h3 id="holding-profit-title">持仓收益</h3>
        </div>
        <span className="holding-sync is-local">{preview && edited ? "未保存试算" : holding ? "账户记录" : "未记录"}</span>
      </div>

      <div className="holding-symbol">
        <span>{name || "当前股票"}</span>
        <b>{code}</b>
        <small>估值报价 {price == null ? "未取得" : formatUnitPrice(price, currency)}{quoteStamp ? ` · ${quoteStamp}` : ""}</small>
      </div>

      <TradeFields value={trade} holding={holding} onChange={next => {
        if (trade.mode !== next.mode) {
          const fill = next.mode === "buy" || next.mode === "sell" || next.mode === "included";
          setSharesInput(fill ? "" : String(holding?.shares ?? ""));
          setCostInput(fill ? "" : holdingCostText(holding?.cost));
        }
        setTrade(next); setNotice("");
      }} />
      <div className="holding-input-grid" role="group" aria-label={trade.mode === "balance" ? "持仓余额" : "本次成交"}>
        <label>
          <span>{trade.mode === "balance" ? "持有股数" : "成交股数"}</span>
          <div><input aria-label={trade.mode === "balance" ? "持有股数" : "成交股数"} min="1" step="1" inputMode="numeric" type="number" value={sharesInput} aria-invalid={Boolean(sharesInput && sharesError)} onChange={(event) => { setSharesInput(event.target.value); setNotice(""); }} placeholder="例如 1000" /><i>股</i></div>
        </label>
        <label>
          <span>{trade.mode === "balance" ? "平均成本" : "成交单价"}</span>
          <div><input aria-label={trade.mode === "balance" ? "平均成本" : "成交单价"} min="0" step="any" inputMode="decimal" type="number" value={costInput} aria-invalid={Boolean(costInput && costError)} onChange={(event) => { setCostInput(event.target.value); setNotice(""); }} placeholder="例如 12.500" /><i>{currency === "USD" ? "美元" : "元"}</i></div>
        </label>
      </div>

      <div className="holding-results" aria-live="polite">
        <div className="holding-profit">
          <span>累计浮动盈亏</span>
          <strong className={toneClass}>{metrics ? formatSignedCurrency(metrics.profit, currencyFormatter) : "—"}</strong>
          <b className={toneClass} title={metrics ? holdingReturnPercent(metrics.profitPct, true) : undefined}>{metrics ? holdingReturnPercent(metrics.profitPct) : "—"}</b>
        </div>
        <div className="holding-values">
          <span>持仓市值 <b>{metrics ? currencyFormatter.format(metrics.marketValue) : "—"}</b></span>
          <span>投入成本 <b>{preview ? currencyFormatter.format(preview.shares * preview.cost) : "—"}</b></span>
        </div>
      </div>

      <div className="holding-actions">
        <button type="button" onClick={save} disabled={pending || !edited}>保存持仓</button>
        {holding ? <button className="secondary" type="button" onClick={clear} disabled={pending}>清除</button> : null}
        <span role="status">{notice || (sharesInput && sharesError) || (costInput && costError) || (holding ? "查看下方服务器回执" : isDemo ? "演示行情不可保存" : "按股票代码保存到个人账户")}</span>
      </div>
    </section>
  );
}

function formatSignedCurrency(value: number, currencyFormatter: Intl.NumberFormat): string {
  if (value === 0) return currencyFormatter.format(0);
  return `${value > 0 ? "+" : "-"}${currencyFormatter.format(Math.abs(value))}`;
}
