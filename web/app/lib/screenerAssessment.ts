import { equitySessionLabel } from "./equitySessions.ts";
import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { ScreenerFeed, ScreenerOpportunity } from "./screenerTypes.ts";

export type CandidateStage = "待分时核验" | "关注" | "等待回踩" | "待突破确认" | "突破触发" | "计划失效" | "涨停不可追" | "停牌或无成交";

export function isStarBoard(stock: ScreenerOpportunity) {
  return stock.market === "CN" && /^(?:688|689)\d{3}$/.test(stock.symbol);
}

export function isBeijingListing(stock: Pick<ScreenerOpportunity, "market" | "symbol">) {
  return stock.market === "CN" && /^(?:920\d{3}|[48]\d{5})$/.test(stock.symbol);
}

// The screener includes Beijing listings, but excludes index and B-share codes.
export function cnListVenue(code: string) {
  if (!/^\d{6}$/.test(code)) return;
  if (/^(?:60|688|689)/.test(code)) return "sh";
  if (/^(?:00|30)/.test(code)) return "sz";
  if (isBeijingListing({ market: "CN", symbol: code })) return "bj";
}

export function isSpecialTreatment(stock: ScreenerOpportunity) {
  return stock.market === "CN" && /^(?:XD|XR|DR)?S?\*?ST/i.test(stock.name.trim());
}

export function hasTradingBarrier(stock: ScreenerOpportunity) {
  return stock.limitStatus?.state === "sealed" || /停牌|暂停交易|halted/i.test(stock.quoteEvidence?.session ?? "")
    || !Number.isFinite(stock.amountValue) || stock.amountValue <= 0 || !Number.isFinite(stock.price) || stock.price <= 0;
}

// A frozen round can still be scored after its quotes stop being live evidence.
export function freshCandidateCapture(stamp: string | undefined, now: Date) {
  const age = now.getTime() - Date.parse(stamp ?? "");
  return age >= 0 && age < 5 * 60_000;
}

export function candidateSnapshotIssue(feed: ScreenerFeed, now: Date) {
  if (feed.delivery === "fallback" || feed.diagnostics.resumedFrom) return "回退或跨时点快照";
  if (!freshCandidateCapture(feed.fetchedAt, now)) return "快照已过期，请刷新";
  return candidateSessionIssue(feed.market, feed.tradeDate, now);
}

function candidateSessionIssue(market: ScreenerFeed["market"], date: string | undefined, now: Date) {
  const clock = exchangeClock(market, now);
  if (date !== clock.date) return "非当前交易日";
  const session = equitySessionLabel(market, clock.date, clock.time);
  if (session !== (market === "CN" ? "连续竞价" : "常规盘")) return `${session}，暂停当前候选`;
  return "";
}

export function candidateQuoteIssue(stock: ScreenerOpportunity, now = new Date()) {
  if (isBeijingListing(stock)) return "北交所暂不支持独立行情核验";
  const quote = stock.quoteEvidence;
  if (stock.market === "CN") {
    if (!stock.check?.ready) return stock.check?.reason || "展开详情核验报价和分钟 K";
    if (stock.limitStatus?.state !== "not-listed" || stock.limitStatus.date !== stock.check.date) return "涨停状态未排除";
    if (quote?.tradeDate && quote.tradeDate !== stock.check.date) return "报价与核验日不同";
    if (!stock.check.validUntil || stock.check.validUntil <= now.getTime()) return "分时核验已过期";
  } else {
    if (!quote?.tradeDate) return stock.limitStatus?.date ? "事件日已知，价格日期待核实" : "报价日期未知";
    if (quote.tradeDate !== stock.audit.lastBarDate) return "报价与评分日不同";
    if (/日 K/.test(quote.session)) return "仅有日 K 参考价";
    if (!quote.time || !quote.finality || /待核验/.test(quote.finality)) return "报价待核验";
    const minute = clockMinuteOfDay(quote.time);
    const current = clockMinuteOfDay(exchangeClock("US", now).time);
    if (minute == null || current == null || current < minute || current - minute > 2) return "报价时点未知或已延迟";
  }
  if (!freshCandidateCapture(quote?.capturedAt, now)) return "评分报价采集时点未知或已过期";
  return candidateSessionIssue(stock.market, stock.market === "CN" ? stock.check?.date : quote?.tradeDate, now);
}

/** The daily phase by itself is not an executable signal. */
function breakoutMet(stock: ScreenerOpportunity, price: number) {
  return stock.confidence >= 68 && stock.risk < 70 && stock.plan.rewardRisk >= 1.5
    && price >= stock.plan.breakoutPrice && stock.volumeRatio >= 1.2;
}

export function candidateStage(stock: ScreenerOpportunity, now = new Date()): CandidateStage {
  if (stock.limitStatus?.state === "sealed") return "涨停不可追";
  if (hasTradingBarrier(stock)) return "停牌或无成交";
  if (candidateQuoteIssue(stock, now)) return "待分时核验";
  const price = stock.check?.ready ? stock.check.price ?? stock.price : stock.price;
  if (price <= stock.plan.stopPrice) return "计划失效";
  if (stock.phaseAnalysis.mainUptrend.overheat) return "等待回踩";
  if (breakoutMet(stock, price)) return "突破触发";
  if (price > stock.plan.watchHigh) return "等待回踩";
  if (stock.strategies.some((value) => value === "趋势突破" || value === "突破新高")
    || stock.phaseAnalysis.accumulation.stage === "突破准备") return "待突破确认";
  return "关注";
}

export function candidateDecision(stock: ScreenerOpportunity, previous = false, now = new Date()) {
  const { plan, phaseAnalysis } = stock;
  const price = stock.check?.ready ? stock.check.price ?? stock.price : stock.price;
  if (price > 0 && price <= plan.stopPrice) return "失效 · 已触及计划风险位";
  if (phaseAnalysis.mainUptrend.overheat) return "等待 · 阶段过热，不宜追涨";
  if (hasTradingBarrier(stock)) return "等待 · " + candidateStage(stock, now);
  if (previous) return "观察 · 历史快照，仅供复盘";
  if (stock.risk >= 70 || plan.rewardRisk < 1.5) return "等待 · 风险偏高或计划盈亏比不足";
  const issue = candidateQuoteIssue(stock, now);
  if (issue) return "观察 · " + issue;
  if (stock.confidence < 68) return "观察 · 因子一致性不足";
  if (breakoutMet(stock, price)) return "触发 · 价格越过突破位且量比达到 1.2，仍需核对成交条件";
  if (price > plan.watchHigh) return "等待 · 高于观察区间，等待回踩";
  return "观察 · 尚未同时满足突破与放量条件";
}

/** A signal or a daily close cannot prove an executable quote. */
export function candidateCondition(stock: ScreenerOpportunity, previous = false) {
  const reasons: string[] = [];
  if (previous) reasons.push("历史快照");
  if (stock.limitStatus?.state === "sealed") reasons.push("已封涨停");
  if (stock.limitStatus?.state === "below-limit") reasons.push("涨停事件与报价不一致");
  if (/停牌|暂停交易|halted/i.test(stock.quoteEvidence?.session ?? "")) reasons.push("停牌");
  const quoteIssue = candidateQuoteIssue(stock);
  if (quoteIssue) reasons.push(quoteIssue);
  if (stock.phaseAnalysis.mainUptrend.overheat) reasons.push("阶段过热");
  return `${previous ? "历史观察" : candidateStage(stock)} · ${reasons.length ? `待条件满足 · ${reasons.join(" · ")}` : "成交条件需另行核实"}`;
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
