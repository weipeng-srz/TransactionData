import { pollMarket } from "../../lib/marketCadence";
import { useEffect, useState } from "react";
import type { SignalRecord } from "../../lib/signalEvidence";
import { withMinuteArchive } from "../../lib/minuteSignalContext";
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
    const stop = pollMarket(window, [market], 15_000, read);
    return () => { controller.abort(); stop(); };
  }, [key, market, code, date, enabled, userId]);
  const records = saved?.key === key ? saved.records : undefined;
  return {
    latest: records && Array.from(records.values()).find(row => row.date === date
      && (row.state === "confirmed" || row.state === "withdrawn") && row.side !== "b"),
    resolve: (live: SignalRecord) => withMinuteArchive(live, records?.get(live.key)),
  };
}
