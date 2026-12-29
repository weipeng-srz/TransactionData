import { confirmationDelivery } from "./holdingSignalLatency.ts";
import { nextUSClose } from "./usMinuteSession.ts";
import type { StockMarket } from "./security.ts";
import { signalRules, type SignalPeriod, type SignalRecord, type SignalSeries, type SignalState } from "./signalEvidence.ts";

type SignalDelivery = {
  /** Assigned by the store to newly captured minute changes only. */
  captureVersion?: "forward-v1";
  evaluatedAt?: string | null;
  ruleVersion?: string;
  recovered?: boolean;
  barEndAt?: string;
  invalidatedTime?: string;
  /** The first local enqueue of this evaluation, preserved across failed uploads. */
  availableAt?: string | null;
  /** Assigned by the receiving API, never copied from the request. */
  receivedAt?: string | null;
  retried?: boolean;
};

export type TimelineSignal = Omit<SignalRecord, "price" | "changes"> & {
  price: number | null;
  confirmedAt: string | null;
  changes: Array<SignalRecord["changes"][number] & SignalDelivery & { revision?: number; backfill?: "initial" | "gap" | null }>;
};

// Replay consumes the change log, never the mutable current payload or unread state.
export type MinuteReplayRecord = {
  stockKey: string;
  timelineKey: string;
  /** Independent D1 result, omitted if the latest state is newer than the requested snapshot. */
  stored?: Pick<TimelineSignal, "state" | "side" | "score" | "price" | "observedAt"> & {
    revision: number; invalidatedTime?: string | null;
  };
  record: Pick<TimelineSignal, "period" | "date" | "time" | "changes" | "state" | "firstConfirmedAt" | "confirmedAt" | "confirmationSource">;
};
export type MinuteReplayPage = { books?: import("./minuteReplay.ts").ObservedBook[]; version: string; total: number; next: string | null; records: MinuteReplayRecord[] };

export type SignalObservation = SignalDelivery & {
  book?: import("./minuteReplay.ts").ObservedBook;
  stockKey: string;
  period: SignalPeriod;
  observedAt: string;
  source: string;
  audit?: true;
  bars: Array<{
    date: string;
    time: string;
    provisional: boolean;
    signal: Pick<TimelineSignal, "side" | "score" | "state" | "price" | "reasons"> & { atClose: boolean; invalidatedTime?: string } | null;
  }>;
};

export type TimelineRecord = {
  notifiedAt?: string | null;
  stockKey: string;
  timelineKey: string;
  revision: number;
  record: TimelineSignal;
  source: string;
  atClose: boolean;
  reversal: "B→S" | "S→B" | "";
  sameDirection: boolean;
  previousKey: string | null;
};

export type SignalTimelineFilters = {
  scope: "today" | "all";
  market: StockMarket | "";
  stockKey: string;
  period: SignalPeriod | "";
  side: TimelineSignal["side"] | "";
  state: SignalState | "";
  view: "all" | "unread" | "important";
};

export type SignalTradeDates = Record<StockMarket, string>;

export type SignalCoverageSpan = {
  from: string;
  through: string;
  state: "evaluated" | "no-signal" | "missing" | "unknown";
};

export type SignalCoverage = {
  stockKey: string;
  period: SignalPeriod;
  date: string;
  updatedAt: string;
  from: string;
  through: string;
  spans: SignalCoverageSpan[];
};

export type SignalTimelineStatus = {
  startedAt: string;
  readThrough: number;
  revision: number;
  version: string;
  reviewedAt?: string | null;
  accountTotal: number;
  todayTotal: number;
  todayUnread: number;
  unread: number;
  unreadByKind: Record<"fresh" | "recovery" | "history" | "invalid" | "withdrawn" | "other", number>;
  tradeDates: SignalTradeDates;
};

export type SignalTimelinePage = SignalTimelineStatus & {
  next: string | null;
  total: number;
  matchingUnread: number;
  records: TimelineRecord[];
  stockKeys: string[];
  coverage: SignalCoverage[];
};

export type HoldingSignalHighlights = { latest?: TimelineRecord; reversal?: TimelineRecord };
export type SignalTimelineOverview = SignalTimelineStatus & { highlights: Record<string, HoldingSignalHighlights> };

export function buildSignalObservation(stockKey: string, period: SignalPeriod, series?: SignalSeries): SignalObservation | undefined {
  if (!series?.observedAt || !series.evaluatedBars?.length || !series.source) return undefined;
  const records = new Map(series.records.map((record) => [record.key, record]));
  return {
    stockKey,
    period,
    observedAt: series.observedAt,
    ...(series.evaluatedAt ? { evaluatedAt: series.evaluatedAt } : {}),
    ruleVersion: signalRules[period],
    source: series.source,
    audit: true,
    bars: series.evaluatedBars.map((bar) => {
      const row = records.get(`${period}:${bar.date}:${bar.time}`);
      const signal = row && row.state !== "withdrawn" ? {
        side: row.side,
        score: row.score,
        state: row.state,
        price: row.price,
        reasons: row.reasons,
        atClose: row.state === "confirmed" && series.closed && row.date === series.date
          && (period === "1d" || bar.time === (stockKey.startsWith("US:") ? nextUSClose(bar.date) : "15:00")),
      } : null;
      return { ...bar, signal };
    }),
  };
}

type TimelineGroup = { first: TimelineRecord; repeats: TimelineRecord[] };

export function groupRepeatedSignals(records: readonly TimelineRecord[]): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  const runs = new Map<string, { group: TimelineGroup; previousKey: string | null }>();
  for (const entry of records) {
    const { record } = entry;
    const seriesKey = `${entry.stockKey}:${record.period}:${record.date}`;
    const collapsible = record.state === "confirmed" && record.side !== "b" && !entry.atClose;
    const run = runs.get(seriesKey);
    if (collapsible && run?.previousKey === entry.timelineKey && run.group.first.record.side === record.side) {
      if (entry.reversal) {
        run.group.repeats.unshift(run.group.first);
        run.group.first = entry;
      } else {
        run.group.repeats.push(entry);
      }
      run.previousKey = entry.previousKey;
    } else {
      const group = { first: entry, repeats: [] };
      groups.push(group);
      if (collapsible) runs.set(seriesKey, { group, previousKey: entry.previousKey });
      else if (entry.atClose) runs.delete(seriesKey);
    }
  }
  return groups.sort((a, b) => b.first.timelineKey.localeCompare(a.first.timelineKey));
}


export const timelineCategories = { new: "新增", recovery: "恢复", invalid: "失效", reversal: "反转", close: "收盘确认", withdrawn: "已撤销" } as const;
export type TimelineCategory = keyof typeof timelineCategories | "";

export function signalArrival(entry: TimelineRecord) {
  // Only the initial transition from an empty state proves the first observation.
  const initial = entry.record.changes[0];
  if (initial?.from !== "" || !Number.isFinite(Date.parse(initial.at))) return { firstSeen: "", historical: null };
  if (initial.backfill) return { firstSeen: initial.at, historical: true };
  const { firstReceiptMs, arrivalMs, snapshotMs } = confirmationDelivery(entry);
  // A forming bar might have been seen promptly while confirmation only arrived after reconnect.
  const delay = arrivalMs ?? snapshotMs ?? firstReceiptMs;
  return { firstSeen: initial.at, historical: delay == null ? null : delay > 120_000 };
}

export function selectTimelineCategory(records: TimelineRecord[], category: TimelineCategory) {
  const counts = { new: 0, recovery: 0, invalid: 0, reversal: 0, close: 0, withdrawn: 0 };
  const recent: TimelineRecord[] = [];
  const historical: TimelineRecord[] = [];
  const selected: TimelineRecord[] = [];
  for (const entry of records) {
    const arrival = signalArrival(entry);
    const withdrawn = entry.record.state === "withdrawn";
    const matches = {
      // "新增" classifies arrival only. Executability requires separate delivery and version checks.
      new: arrival.historical === false && !withdrawn && !entry.record.invalidatedTime
        && !entry.record.recoveredAt && !entry.record.withdrawnAt && entry.record.state === "confirmed",
      recovery: !withdrawn && Boolean(entry.record.recoveredAt || entry.record.withdrawnAt),
      invalid: Boolean(entry.record.invalidatedTime),
      reversal: Boolean(entry.reversal),
      close: entry.atClose,
      withdrawn,
    };
    for (const key of Object.keys(matches) as (keyof typeof counts)[]) if (matches[key]) counts[key]++;
    if (category && !matches[category]) continue;
    selected.push(entry);
    if (arrival.historical) historical.push(entry);
    else recent.push(entry);
  }
  return { counts, recent, historical, selected };
}
