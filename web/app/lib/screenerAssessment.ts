import type { ScreenerOpportunity } from "./screenerTypes.ts";

export type CandidateStage = "待分时核验" | "关注" | "等待回踩" | "待突破确认" | "涨停不可追" | "停牌或无成交";

export function isStarBoard(stock: ScreenerOpportunity) {
  return stock.market === "CN" && /^(?:688|689)\d{3}$/.test(stock.symbol);
}

export function isSpecialTreatment(stock: ScreenerOpportunity) {
  return stock.market === "CN" && /^(?:XD|XR|DR)?S?\*?ST/i.test(stock.name.trim());
}

export function hasTradingBarrier(stock: ScreenerOpportunity) {
  return stock.limitStatus?.state === "sealed" || /停牌|暂停交易|halted/i.test(stock.quoteEvidence?.session ?? "")
    || stock.amountValue <= 0 || stock.price <= 0;
}

/** The daily phase by itself is not an executable signal. */
export function candidateStage(stock: ScreenerOpportunity): CandidateStage {
  if (stock.limitStatus?.state === "sealed") return "涨停不可追";
  if (hasTradingBarrier(stock)) return "停牌或无成交";
  if (stock.market === "CN" && !stock.check?.ready) return "待分时核验";
  if (stock.phaseAnalysis.mainUptrend.overheat || (stock.check?.price ?? stock.price) > stock.plan.watchHigh) return "等待回踩";
  if (stock.strategies.some((value) => value === "趋势突破" || value === "突破新高")
    || stock.phaseAnalysis.accumulation.stage === "突破准备") return "待突破确认";
  return "关注";
}

/** No order book is available. A signal or a daily close cannot prove an executable quote. */
export function candidateCondition(stock: ScreenerOpportunity, previous = false) {
  const quote = stock.quoteEvidence;
  const reasons: string[] = [];
  if (previous) reasons.push("历史快照");
  if (stock.limitStatus?.state === "sealed") reasons.push("已封涨停");
  if (stock.limitStatus?.state === "below-limit") reasons.push("涨停事件与报价不一致");
  if (/停牌/.test(quote?.session ?? "")) reasons.push("停牌");
  if (stock.market === "CN") {
    if (!stock.check?.ready) reasons.push(stock.check?.reason || "展开详情核验报价和分钟 K");
  } else if (!quote?.tradeDate) reasons.push(stock.limitStatus?.date ? "事件日已知，价格日期待核实" : "报价日期未知");
  else if (quote.tradeDate !== stock.audit.lastBarDate) reasons.push("报价与评分日不同");
  else if (/日 K/.test(quote.session)) reasons.push("仅有日 K 参考价");
  else if (/待核验/.test(quote.finality)) reasons.push("报价待核验");
  if (stock.phaseAnalysis.mainUptrend.overheat) reasons.push("阶段过热");
  return `${candidateStage(previous ? { ...stock, check: undefined } : stock)} · ${reasons.length ? `待条件满足 · ${reasons.join(" · ")}` : "成交条件需另行核实"}`;
}

export function riskScenario(stock: ScreenerOpportunity, riskPct: number, assets: number | null, cash: number | null, shares: number | null) {
  const { watchLow, watchHigh, stopPrice } = stock.plan;
  const entry = (watchLow + watchHigh) / 2;
  const distance = Math.max(entry - stopPrice, stock.price * .01);
  if (![entry, distance, riskPct, stopPrice].every(Number.isFinite) || entry <= stopPrice || stopPrice <= 0 || distance <= 0 || riskPct <= 0 || riskPct > 100) return null;
  const cap = stock.risk >= 68 ? 8 : stock.risk >= 50 ? 12 : 20;
  const positionPct = Math.min(cap, riskPct * entry / distance);
  const complete = assets != null && Number.isFinite(assets) && assets > 0 &&
    cash != null && Number.isFinite(cash) && cash >= 0 && cash <= assets &&
    shares != null && Number.isFinite(shares) && shares >= 0;
  const overlap = complete ? shares * entry : null;
  const available = complete && overlap != null ? Math.max(0, Math.min(cash, assets * positionPct / 100 - overlap)) : null;
  return { entry, distance, cap, positionPct, available, overlap };
}

export type CandidateRule = { label: string; accepts: (stock: ScreenerOpportunity) => boolean };

export function filterImpact(stocks: ScreenerOpportunity[], rules: CandidateRule[]) {
  const totals = rules.map(({ label }) => ({ label, eliminated: 0, restored: 0 }));
  for (const stock of stocks) {
    const failed = rules.findIndex((rule) => !rule.accepts(stock));
    if (failed < 0) continue;
    totals[failed].eliminated += 1;
    // One deletion only helps if this is the sole failing condition.
    if (rules.every((rule, index) => index <= failed || rule.accepts(stock))) totals[failed].restored += 1;
  }
  return totals.filter((row) => row.eliminated);
}
