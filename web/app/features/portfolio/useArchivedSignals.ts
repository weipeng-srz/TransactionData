import { useEffect, useState } from "react";
import type { SignalRecord } from "../../lib/signalEvidence";
import type { StockMarket } from "../../lib/security";
import { readSignalPages } from "./useHoldingSignalTimeline";

export function useArchivedSignals(userId: string | undefined, market: StockMarket, code: string | undefined,
  date: string | undefined, enabled: boolean) {
  const key = JSON.stringify([userId, market, code, date]);
  const [saved, setSaved] = useState<{ key: string; records: Map<string, SignalRecord> }>();
  useEffect(() => {
    if (!enabled || !userId || !code || !date) return;
    const controller = new AbortController();
    const stockKey = market === "US" ? "US:" + code : code;
    let pending = false;
    const read = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const { page } = await readSignalPages(userId, {
          market, stockKey, scope: "today", period: "1m", side: "", state: "", view: "all",
        }, controller.signal, 5);
        if (!controller.signal.aborted) setSaved({ key, records: new Map(page.records.map(item => [item.record.key, item.record])) });
      } catch { /* Preserve confirmed account evidence. Never derive a delivery time from an error. */ }
      finally { pending = false; }
    };
    void read();
    const timer = window.setInterval(read, 15000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [key, market, code, date, enabled, userId]);
  return (live: SignalRecord): SignalRecord => {
    const row = saved?.key === key ? saved.records.get(live.key) : undefined;
    if (!row || row.side !== live.side || row.state !== live.state || row.score !== live.score) return live;
    return { ...live, changes: row.changes, eventId: row.eventId, ruleVersion: row.ruleVersion,
      confirmationSource: row.confirmationSource, quality: row.quality ?? live.quality,
      recoveredAt: row.recoveredAt ?? live.recoveredAt, invalidatedTime: row.invalidatedTime, firstSeenAt: row.firstSeenAt, firstConfirmedAt: row.firstConfirmedAt,
      firstAvailableAt: row.firstAvailableAt, firstReceivedAt: row.firstReceivedAt,
      withdrawnAt: row.withdrawnAt, evidenceScope: "account" };
  };
}
