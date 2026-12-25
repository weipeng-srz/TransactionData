import type { ScreenerFeed, ScreenerOpportunity } from "./screenerTypes.ts";

export function rankPhaseOpportunities(opportunities: ScreenerOpportunity[]): ScreenerOpportunity[] {
  const ranked = opportunities.map((item) => ({
    ...item,
    strategies: item.strategies.filter((strategy) => strategy !== "主升扫描" && strategy !== "建仓观察"),
    phaseAnalysis: {
      mainUptrend: { ...item.phaseAnalysis.mainUptrend },
      accumulation: { ...item.phaseAnalysis.accumulation },
    },
  }));
  const applyRank = (phase: keyof ScreenerOpportunity["phaseAnalysis"], pool: ScreenerOpportunity[], label: string, strategy?: string, strategyFilter?: (item: ScreenerOpportunity) => boolean, selectionRatio = .2) => {
    const ordered = [...pool].sort((left, right) => right.phaseAnalysis[phase].score - left.phaseAnalysis[phase].score || right.score - left.score);
    if (!ordered.length) return;
    const eligibleCount = Math.max(1, Math.ceil(ordered.length * selectionRatio));
    ordered.forEach((item, index) => {
      const assessment = item.phaseAnalysis[phase];
      assessment.rankPercentile = Math.round((ordered.length - index) / ordered.length * 100);
      assessment.rankLabel = `${label}第 ${index + 1}/${ordered.length}${index < eligibleCount ? ` · 前${Math.round(selectionRatio * 100)}%` : ""}`;
      if (strategy && index < eligibleCount && (!strategyFilter || strategyFilter(item))) item.strategies = [...new Set([...item.strategies, strategy])];
    });
  };
  const mainPool = ranked.filter((item) => item.phaseAnalysis.mainUptrend.actionable && item.risk < 68);
  const accumulationPool = ranked.filter((item) => item.phaseAnalysis.accumulation.actionable);
  ranked.filter((item) => item.phaseAnalysis.mainUptrend.actionable && item.risk >= 68).forEach((item) => {
    item.phaseAnalysis.mainUptrend.rankLabel = "风险≥68，未进入主升横向排名";
  });
  applyRank("mainUptrend", mainPool, "有效主升池", "主升扫描");
  applyRank("accumulation", accumulationPool, "有效建仓池", "建仓观察", (item) => ["早期平台", "平台确认"].includes(item.phaseAnalysis.accumulation.stage), .5);
  return ranked;
}

export function mainBoard(symbol: string) {
  return /^(?:600|601|603|605|000|001|002|003)\d{3}$/.test(symbol);
}

export function closeCandidate(stock: ScreenerOpportunity) {
  const distance = stock.plan.breakoutPrice / stock.price - 1;
  return stock.market === "CN" && mainBoard(stock.symbol) && !/^(?:XD|XR|DR)?S?\*?ST/i.test(stock.name.trim())
    && stock.amountValue > 0 && stock.limitStatus?.state === "not-listed"
    && stock.change >= 1 && stock.change <= 5 && stock.volumeRatio >= 1.2
    && distance >= 0 && distance <= .03000001 && stock.plan.rewardRisk >= 1.5;
}

export function scoreQueue(feed: ScreenerFeed, mainOnly: boolean) {
  const groups = feed.diagnostics.sampling?.excluded ?? [];
  if (feed.market === "US") return groups.filter(group => group.eligible).flatMap(group => group.symbols);
  return [...groups.filter(g => g.eligible), ...groups.filter(g => !g.eligible)]
    .flatMap(group => group.symbols).filter(code => !mainOnly || mainBoard(code));
}

export function mergeRound(current: ScreenerFeed, next: ScreenerFeed): ScreenerFeed {
  const a = current.diagnostics;
  const b = next.diagnostics;
  const batch = b.sampling;
  if (current.market !== next.market || !a.round?.token || a.round.token !== b.round?.token
    || a.round.startedAt !== b.round.startedAt || a.round.expiresAt !== b.round.expiresAt
    || a.round.totalPages !== b.round.totalPages || a.round.snapshotKind !== b.round.snapshotKind
    || (current.market === "US" && ((current.tradeDate && current.tradeDate !== next.tradeDate)
      || a.expandedQualityCount !== b.expandedQualityCount))
    || !a.sampling || !batch?.requested || a.modelVersion !== b.modelVersion || current.fetchedAt !== next.fetchedAt
    || a.scannedCount !== b.scannedCount || a.round.completedPages !== b.round.completedPages) throw new Error("本轮报价或模型不一致，请刷新");
  const requested = new Set(batch.requested);
  const byCode = new Map(current.opportunities.map(item => [item.symbol, item]));
  const allowed = new Set([...scoreQueue(current, false), ...a.sampling.failedHistory, ...byCode.keys()]);
  const failed = [...batch.failedHistory, ...batch.shortHistory, ...batch.basisExcluded];
  const settled = [...failed, ...next.opportunities.map(s => s.symbol)];
  if (!requested.size || requested.size !== batch.requested.length || new Set(settled).size !== requested.size
    || settled.length !== requested.size || settled.some(code => !requested.has(code) || !allowed.has(code))
    || failed.some(code => byCode.has(code)) || next.opportunities.some(item => item.market && item.market !== current.market))
    throw new Error("补充评分未能对账，保留原排名");
  for (const item of next.opportunities) if (!byCode.has(item.symbol)) byCode.set(item.symbol, item);
  // Start from a deterministic order even when parallel batches finish in
  // reverse order. Stable phase sorts must break ties the same way each time.
  const opportunities = rankPhaseOpportunities([...byCode.values()]
    .sort((x, y) => y.score - x.score || x.symbol.localeCompare(y.symbol)));
  opportunities.forEach((item, index) => {
    item.strategies = item.strategies.filter(label => label !== "今日精选");
    if (index < 12) item.strategies.unshift("今日精选");
  });
  const excluded = a.sampling.excluded.map(group => {
    const symbols = group.symbols.filter(symbol => !requested.has(symbol));
    return { ...group, symbols, count: symbols.length };
  }).filter(group => group.count);
  const append = (before: string[], after: string[]) => [...before.filter(code => !requested.has(code)), ...after];
  const sampling = {
    ...a.sampling, excluded,
    shortHistory: append(a.sampling.shortHistory, batch.shortHistory),
    basisExcluded: append(a.sampling.basisExcluded, batch.basisExcluded),
    failedHistory: append(a.sampling.failedHistory, batch.failedHistory),
    researchTimedOut: a.sampling.researchTimedOut || batch.researchTimedOut,
  };
  const failedHistoryCount = sampling.shortHistory.length + sampling.failedHistory.length + sampling.basisExcluded.length;
  const prefilterCount = opportunities.length + failedHistoryCount;
  if (prefilterCount + excluded.reduce((total, group) => total + group.count, 0) !== a.scannedCount)
    throw new Error("本轮评分与报价数量不符，保留原排名");
  sampling.groups = [...sampling.groups.filter(g => g.label !== "补充评分"),
    { label: "补充评分", count: prefilterCount - sampling.groups.filter(g => g.label !== "补充评分").reduce((n, g) => n + g.count, 0) }];
  // Page coverage is fixed for this round. Recompute history errors after retries.
  const warnings = [...(a.quoteWarnings ?? a.warnings)];
  const missing = sampling.shortHistory.length + sampling.failedHistory.length;
  if (missing) warnings.push(`${missing} 只候选历史数据不足或获取失败，已排除`);
  if (sampling.basisExcluded.length) warnings.push(`价格口径待核验，未评分 ${sampling.basisExcluded.join("、")}`);
  if (sampling.researchTimedOut) warnings.push("八维研究超时，仅展示已完成的评分");
  const incomplete = warnings.length > 0;
  if (a.resumedFrom) warnings.push("续扫合并了不同采集时点的报价，已重新获取候选日 K 并独立排名");
  return { ...current, tradeDate: current.tradeDate || next.tradeDate, opportunities, diagnostics: {
    ...a, sampling, prefilterCount, failedHistoryCount, analyzedCount: opportunities.length,
    incomplete, warnings,
  } };
}
