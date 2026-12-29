import { readMinuteReplayPage, type MinuteReplayFilters } from "./holdingSignalStore.ts";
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

export const replayCursor = /^m1\.\d{1,15}\.\d{1,15}:[1-9]\d{0,14}:[1-9]\d{0,14}:[a-f0-9]{64}$/;

// The digest binds progress to this reader's account, snapshot and filters.
// It is a consistency check, never a replacement for reader authentication.
async function nextCursor(user: string, filters: MinuteReplayFilters, version: string, read: number, total: number) {
  const key = JSON.stringify(["replay-v1", user, filters.date, filters.stock, filters.ruleVersion, version, read, total]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const tag = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return [version, read, total, tag].join(":");
}

export async function readMonitorReplay(db: D1Database, user: string, now: Date,
  filters: MinuteReplayFilters & { cursor?: string | null } = {}) {
  const { cursor } = filters;
  const [version, offsetText, totalText] = cursor?.split(":") ?? [""];
  const offset = Number(offsetText ?? 0), expected = Number(totalText ?? 0);
  if (cursor && (!replayCursor.test(cursor) || offset >= expected
    || cursor !== await nextCursor(user, filters, version, offset, expected))) throw new Error("分钟回放游标与查询不符");
  const selection: MinuteReplayPage = { version, total: expected, records: [], books: [], next: null };
  let pages = 0;
  let changes = 0;
  let stopReason: "pages" | "books" | "changes" | null = null;
  do {
    const page = await readMinuteReplayPage(db, user, selection.next ?? "", selection.version, filters, pages ? 0 : offset);
    if (!page?.version || (selection.version && (page.version !== selection.version || page.total !== selection.total))) {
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
      if (offset + selection.records.length !== page.total) throw new Error("分钟回放记录不全");
      break;
    }
    if (!page.next || page.next !== prior || offset + selection.records.length >= page.total) {
      throw new Error("分钟回放游标无效");
    }
    // A busy account can have many quotes or revisions for a single bar.
    if (selection.books!.length >= 4_000) stopReason = "books";
    else if (changes >= 4_000) stopReason = "changes";
    else if (pages >= maxPages) stopReason = "pages";
  } while (!stopReason);

  const replay = runVerifiedReplay(selection, [], replayDefaults);
  const { audit, forward, quoteSource, recordCount } = replay;
  const truncated = offset > 0 || stopReason !== null;
  const filtered = !!(filters.stock || filters.date || filters.ruleVersion);
  const through = offset + recordCount;
  return {
    queriedAt: now.toISOString(), asOf: forward.asOf, version: selection.version,
    window: {
      pages, truncated, stopReason, total: selection.total, loaded: recordCount,
      coverage: ratio(recordCount, selection.total), filtered, offset, through,
      next: stopReason ? await nextCursor(user, filters, selection.version, through, selection.total) : null,
      fromDate: selection.records.at(-1)?.record.date ?? null, toDate: selection.records[0]?.record.date ?? null,
    },
    audit: { ...audit.counts, duplicates: audit.duplicates, blockedSecurities: audit.blocked.size },
    forward, coverage: {
      current: evidenceCoverage(forward.current), legacy: evidenceCoverage(forward.legacy),
    },
    quoteSource,
    // With a missing prefix the starting position and prior conflicts are
    // unknown. Never report simulated fills based on an assumed empty book.
    simulation: filtered || truncated || quoteSource !== "account" ? null : {
      config: { ...replayDefaults }, quotes: replay.quotes.length,
      buys: replay.rows.filter(row => row.fill && row.event.side === "B").length,
      sells: replay.rows.filter(row => row.fill && row.event.side === "S").length,
      openPositions: replay.positions.size,
    },
  };
}
