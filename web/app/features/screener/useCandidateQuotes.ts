import { useEffect, useState } from "react";
import { checkCandidate, type CandidateCheck } from "../../lib/candidateQuote";
import { realtimeFeed } from "../../lib/realtimeFeed";
import type { ScreenerFeed, ScreenerOpportunity } from "../../lib/screenerTypes";

export function useCandidateQuotes(feed: ScreenerFeed | undefined, selected: ScreenerOpportunity | null, historical: boolean) {
  const [results, setResults] = useState<{ feed: ScreenerFeed; checks: Record<string, CandidateCheck> }>();
  useEffect(() => {
    if (historical || feed?.market !== "CN") return;
    const controller = new AbortController();
    const targets = new Set(feed.opportunities.slice(0, 3));
    for (const stock of feed.opportunities.filter(item => item.strategies.includes("建仓观察")).slice(0, 3)) targets.add(stock);
    const opened = selected && feed.opportunities.find(item => item.plan === selected.plan);
    if (opened) targets.add(opened);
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
    const timer = window.setInterval(verify, 15000);
    document.addEventListener("visibilitychange", verify);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", verify);
    };
  }, [feed, selected, historical]);
  return !historical && results?.feed === feed ? results?.checks : undefined;
}
