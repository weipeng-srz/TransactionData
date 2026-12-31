import { signalRules } from "./signalEvidence.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { equitySessionClose } from "./equitySessions.ts";
import type { TimelineSignal } from "./holdingSignalTimeline.ts";

// The paged change log is not a latest-state query. Include a subsequent
// watch/withdrawal even if a different bar remains a historical confirmation.
export const latestSignals = `WITH ranked AS (
  SELECT stock_key,period,trade_date,bar_time,payload,changes->'$[#-1]' AS last_change,first_confirmed_at,
    row_number() OVER (PARTITION BY stock_key,period ORDER BY bar_time DESC) AS recent,
    row_number() OVER (PARTITION BY stock_key,period ORDER BY
      (payload->>'state'='confirmed' AND payload->>'side' IN ('B','S') AND payload->>'invalidatedTime' IS NULL
        AND first_confirmed_at IS NOT NULL) DESC,bar_time DESC) AS valid
  FROM holding_signal_records WHERE user_key=? AND trade_date=CASE WHEN stock_key LIKE 'US:%' THEN ? ELSE ? END
) SELECT * FROM ranked WHERE recent=1 OR valid=1 ORDER BY stock_key,period,recent`;

export type StoredSignal = { stock_key: string; period: "1m" | "1d"; trade_date: string; bar_time: string;
  payload: string; last_change: string; first_confirmed_at: string | null; recent: number; valid: number };

export function signalSummary(rows: StoredSignal[], key: string, now: Date, eligible: boolean, daily: boolean) {
  const market = key.startsWith("US:") ? "US" : "CN";
  const clock = exchangeClock(market, now);
  function describe(period: "1m" | "1d") {
    const entries = rows.filter(row => row.stock_key === key && row.period === period).map(row => {
      const item: TimelineSignal & { atClose?: boolean } = JSON.parse(row.payload);
      const last: TimelineSignal["changes"][number] | null = JSON.parse(row.last_change);
      const end = Date.parse(last?.barEndAt ?? "");
      const at = Date.parse(last?.at ?? "");
      const received = Date.parse(last?.receivedAt ?? "");
      const complete = period === "1m" ? end <= at : item.atClose && !!equitySessionClose(market, row.trade_date)
        && Number.isFinite(at) && exchangeClock(market, new Date(at)).time >= equitySessionClose(market, row.trade_date)!;
      const confirmed = !!(item.state === "confirmed" && (item.side === "B" || item.side === "S")
        && !item.invalidatedTime && complete && last?.ruleVersion === signalRules[period]
        && Date.parse(row.first_confirmed_at ?? "") <= at && at <= Date.parse(last.availableAt ?? "")
        && Date.parse(last.availableAt ?? "") <= received && received <= now.valueOf()
        && last.to === item.side + item.score + " 已确认");
      const current = confirmed && row.recent === 1 && row.trade_date === clock.date && !last?.backfill
        && (period === "1m" ? eligible && now.valueOf() - end <= 120_000 : daily);
      return { date: row.trade_date, time: row.bar_time, side: item.side, state: item.state,
        price: item.price ?? null, score: item.score, reasons: item.reasons ?? [], backfill: last?.backfill ?? null,
        ruleVersion: last?.ruleVersion ?? null, confirmed, current, firstConfirmedAt: row.first_confirmed_at,
        withdrawn: item.state === "withdrawn", invalidatedTime: item.invalidatedTime ?? null, observedAt: last?.at ?? null,
        source: last?.source ?? null, barEndAt: last?.barEndAt ?? null, receivedAt: last?.receivedAt ?? null };
    });
    return { ruleVersion: signalRules[period], latest: entries[0] ?? null,
      lastConfirmed: entries.find(e => e.confirmed) ?? null, effective: entries.find(e => e.current) ?? null };
  }
  return { minute: describe("1m"), daily: describe("1d") };
}
