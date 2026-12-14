import type { StockMarket } from "./security.ts";
import type { SignalPeriod, SignalRecord, SignalSeries, SignalState } from "./signalEvidence.ts";

export type TimelineSignal = Omit<SignalRecord, "price" | "changes"> & {
  price: number | null;
  confirmedAt: string | null;
  changes: Array<Omit<SignalRecord["changes"][number], "price"> & { price?: number | null }>;
};

export type SignalObservation = {
  stockKey: string;
  period: SignalPeriod;
  observedAt: string;
  source: string;
  audit?: true;
  bars: Array<{
    date: string;
    time: string;
    provisional: boolean;
    signal: Pick<TimelineSignal, "side" | "score" | "state" | "price" | "reasons"> & { atClose: boolean } | null;
  }>;
};

export type TimelineRecord = {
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
  unread: number;
  tradeDates: SignalTradeDates;
};

export type SignalTimelinePage = SignalTimelineStatus & {
  next: string | null;
  total: number;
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
          && (period === "1d" || bar.time === "15:00"),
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
