import { pollMarket } from "../../lib/marketCadence";
import { useEffect, useState } from "react";
import { checkCandidate, recordCandidateCheck, type CandidateCheck } from "../../lib/candidateQuote";
import { realtimeFeed } from "../../lib/realtimeFeed";
import { candidateSnapshotIssue, isBeijingListing } from "../../lib/screenerAssessment";
import type { ScreenerFeed, ScreenerOpportunity } from "../../lib/screenerTypes";

export function useCandidateQuotes(feed: ScreenerFeed | undefined, selected: ScreenerOpportunity | null, historical: boolean) {
  const [results, setResults] = useState<{ feed: ScreenerFeed; checks: Record<string, CandidateCheck> }>();
  useEffect(() => {
    if (historical || !feed) return;
    const controller = new AbortController();
    const covered = feed.opportunities.filter(item => item.market === feed.market && !isBeijingListing(item));
    const targets = new Set(covered.slice(0, 3));
    for (const stock of covered.filter(item => item.strategies.includes("建仓观察")).slice(0, 3)) targets.add(stock);
    const opened = selected && selected.market === feed.market && covered.find(item => item.symbol === selected.symbol);
    if (opened) targets.add(opened);
    if (!targets.size) return;
    let busy = false;
    async function verify() {
      if (!feed) return;
      const issue = candidateSnapshotIssue(feed, new Date());
      if (document.hidden || issue) {
        setResults(current => {
          if (current?.feed !== feed) return current;
          const checks = Object.fromEntries(Object.entries(current.checks).map(([symbol, check]) => [
            symbol, { ready: false, reason: issue || "页面恢复后重新核验", firstStop: check.firstStop },
          ]));
          return { feed, checks };
        });
        return;
      }
      if (busy) return;
      busy = true;
      await Promise.all([...targets].map(async stock => {
        let check: CandidateCheck;
        try {
          const snapshot = await realtimeFeed.request({ market: stock.market, code: stock.symbol }, controller.signal);
          check = checkCandidate(stock, snapshot);
        } catch {
          check = { ready: false, reason: "独立行情暂未取得" };
        }
        if (!controller.signal.aborted && !document.hidden && !candidateSnapshotIssue(feed, new Date())) {
          setResults(current => {
            const sameSnapshot = current && current.feed.market === feed.market && current.feed.tradeDate === feed.tradeDate
              && current.feed.fetchedAt === feed.fetchedAt && current.feed.diagnostics.modelVersion === feed.diagnostics.modelVersion
              && current.feed.diagnostics.monitor?.version === feed.diagnostics.monitor?.version;
            const checks = sameSnapshot ? current.checks : {};
            return { feed, checks: { ...checks, [stock.symbol]: recordCandidateCheck(stock, check, checks[stock.symbol]) } };
          });
        }
      }));
      busy = false;
    }
    void verify();
    const stop = pollMarket(window, [feed.market], 15_000, verify);
    document.addEventListener("visibilitychange", verify);
    return () => {
      controller.abort();
      stop();
      document.removeEventListener("visibilitychange", verify);
    };
  }, [feed, selected, historical]);
  return !historical && results?.feed === feed ? results?.checks : undefined;
}
