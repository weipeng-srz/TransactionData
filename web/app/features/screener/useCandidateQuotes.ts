import { pollMarket } from "../../lib/marketCadence";
import { useEffect, useState } from "react";
import { checkCandidate, type CandidateCheck } from "../../lib/candidateQuote";
import { realtimeFeed } from "../../lib/realtimeFeed";
import { isBeijingListing } from "../../lib/screenerAssessment";
import type { ScreenerFeed, ScreenerOpportunity } from "../../lib/screenerTypes";

export function useCandidateQuotes(feed: ScreenerFeed | undefined, selected: ScreenerOpportunity | null, historical: boolean) {
  const [results, setResults] = useState<{ feed: ScreenerFeed; checks: Record<string, CandidateCheck> }>();
  useEffect(() => {
    if (historical || feed?.market !== "CN") return;
    const controller = new AbortController();
    const covered = feed.opportunities.filter(item => !isBeijingListing(item));
    const targets = new Set(covered.slice(0, 3));
    for (const stock of covered.filter(item => item.strategies.includes("建仓观察")).slice(0, 3)) targets.add(stock);
    const opened = selected && covered.find(item => item.plan === selected.plan);
    if (opened) targets.add(opened);
    if (!targets.size) return;
    let busy = false;
    async function verify() {
      if (!feed) return;
      if (document.hidden) { setResults(undefined); return; }
      if (busy) return;
      busy = true;
      const checks: Record<string, CandidateCheck> = {};
      await Promise.all([...targets].map(async stock => {
        try {
          const snapshot = await realtimeFeed.request({ market: "CN", code: stock.symbol }, controller.signal);
          checks[stock.symbol] = checkCandidate(stock, snapshot);
        } catch {
          checks[stock.symbol] = { ready: false, reason: "核验请求失败，将重试" };
        }
        if (!controller.signal.aborted && !document.hidden) setResults({ feed, checks: { ...checks } });
      }));
      busy = false;
    }
    void verify();
    const stop = pollMarket(window, ["CN"], 15_000, verify);
    document.addEventListener("visibilitychange", verify);
    return () => {
      controller.abort();
      stop();
      document.removeEventListener("visibilitychange", verify);
    };
  }, [feed, selected, historical]);
  return !historical && results?.feed === feed ? results?.checks : undefined;
}
