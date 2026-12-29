import { readMinuteReplayPage } from "./holdingSignalStore.ts";
import type { MinuteReplayPage } from "./holdingSignalTimeline.ts";
import { runVerifiedReplay } from "./minuteConsistency.ts";
import { replayDefaults } from "./minuteReplay.ts";

// A reader request shares its D1 and memory budget with the other research
// sections. Read whole pages from one immutable revision, newest bars first.
const maxPages = 5;
const ratio = (count: number, total: number) => total ? count / total : null;

function evidenceCoverage(group: ReturnType<typeof runVerifiedReplay>["forward"]["current"]) {
  return {
    matchedOfTotal: ratio(group.matched, group.total),
    unknownOfTotal: ratio(group.unknown, group.total),
    recordedOfConfirmed: ratio(group.recorded, group.confirmed),
    deliveredOfConfirmed: ratio(group.delivered, group.confirmed),
    versionedOfConfirmed: ratio(group.versioned, group.confirmed),
    eligibleOfConfirmed: ratio(group.eligible, group.confirmed),
    bookOfEligible: ratio(group.book, group.eligible),
    limitsOfCnEligible: ratio(group.limits, group.cnEligible),
    actionsOfEligible: ratio(group.actions, group.eligible),
    completeOfEligible: ratio(group.complete, group.eligible),
    completeOfConfirmed: ratio(group.complete, group.confirmed),
  };
}

export async function readMonitorReplay(db: D1Database, user: string, now: Date) {
  const selection: MinuteReplayPage = { version: "", total: 0, records: [], books: [], next: null };
  let pages = 0;
  let changes = 0;
  let stopReason: "pages" | "books" | "changes" | null = null;
  do {
    const page = await readMinuteReplayPage(db, user, selection.next ?? "", selection.version);
    if (!page?.version || (pages && (page.version !== selection.version || page.total !== selection.total))) {
      throw new Error("分钟回放快照已变化");
    }
    if (!Number.isSafeInteger(page.total) || page.total < 0 || (!page.records.length && page.total > 0)) {
      throw new Error("分钟回放记录计数无效");
    }
    let prior = selection.next;
    for (const row of page.records) {
      if (!row.timelineKey || (prior && row.timelineKey >= prior)) throw new Error("分钟回放重复或乱序");
      prior = row.timelineKey;
      changes += row.record.changes.length;
    }
    selection.version = page.version;
    selection.total = page.total;
    selection.records.push(...page.records);
    selection.books!.push(...page.books ?? []);
    selection.next = page.next;
    pages++;
    if (page.next === null) {
      if (selection.records.length !== page.total) throw new Error("分钟回放记录不全");
      break;
    }
    if (!page.next || page.next !== prior || selection.records.length >= page.total) {
      throw new Error("分钟回放游标无效");
    }
    // A busy account can have many quotes or revisions for a single bar.
    if (selection.books!.length >= 4_000) stopReason = "books";
    else if (changes >= 4_000) stopReason = "changes";
    else if (pages >= maxPages) stopReason = "pages";
  } while (!stopReason);

  const replay = runVerifiedReplay(selection, [], replayDefaults);
  const { audit, forward, quoteSource, recordCount } = replay;
  const truncated = stopReason !== null;
  return {
    queriedAt: now.toISOString(), asOf: forward.asOf, version: selection.version,
    window: {
      pages, truncated, stopReason, total: selection.total, loaded: recordCount,
      coverage: ratio(recordCount, selection.total),
      fromDate: selection.records.at(-1)?.record.date ?? null, toDate: selection.records[0]?.record.date ?? null,
    },
    audit: { ...audit.counts, duplicates: audit.duplicates, blockedSecurities: audit.blocked.size },
    forward, coverage: {
      current: evidenceCoverage(forward.current), legacy: evidenceCoverage(forward.legacy),
    },
    quoteSource,
    // With a missing prefix the starting position and prior conflicts are
    // unknown. Never report simulated fills based on an assumed empty book.
    simulation: truncated || quoteSource !== "account" ? null : {
      config: { ...replayDefaults }, quotes: replay.quotes.length,
      buys: replay.rows.filter(row => row.fill && row.event.side === "B").length,
      sells: replay.rows.filter(row => row.fill && row.event.side === "S").length,
      openPositions: replay.positions.size,
    },
  };
}
