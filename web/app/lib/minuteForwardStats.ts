import { minuteChangeClock, minuteEpoch, minuteTiming, summarizeConfirmationTimings } from "./holdingSignalLatency.ts";
import type { MinuteReplayPage } from "./holdingSignalTimeline.ts";
import type { compareMinuteEvents } from "./minuteConsistency.ts";
import { isReplaySession, type ObservedBook, type ReplayEvent, type ReplayQuote } from "./minuteReplay.ts";

const captureVersion = "forward-v1";
const confirmed = /^[BS]\d+ 已确认$/;
const windowMs = 120_000;
const group = () => ({
  total: 0, matched: 0, unknown: 0, different: 0, skipped: 0,
  confirmed: 0, recorded: 0, evaluated: 0, versioned: 0, delivered: 0, late: 0, eligible: 0, cnEligible: 0,
  book: 0, limits: 0, actions: 0, complete: 0,
});
const bookKey = (book: ObservedBook | ReplayQuote, receipt = book.receivedAt) => [book.stockKey, book.at, receipt].join("|");

// A page may include the same book in several overlapping signal windows.
// Count each bar once and never use an uploaded CSV to improve capture coverage.
export function minuteForwardStats(selection: MinuteReplayPage, events: readonly ReplayEvent[],
  audit: ReturnType<typeof compareMinuteEvents>, verifiedBooks: readonly ReplayQuote[]) {
  const current = group();
  const legacy = group();
  const timings: Record<"current" | "legacy", ReturnType<typeof minuteTiming>[]> = { current: [], legacy: [] };
  let backfilled = 0;
  let latest = -Infinity;
  const statuses = new Map(audit.rows.map(row => [row.timelineKey, row.status]));
  const firstEvents = new Map<string, ReplayEvent>();
  for (const event of events) {
    if (event.kind === "confirm" && !firstEvents.has(event.timelineKey)) firstEvents.set(event.timelineKey, event);
  }
  const verified = new Set(verifiedBooks.map(book => bookKey(book)));
  const seen = new Set<string>();
  const books = new Map<string, ObservedBook[]>();
  for (const book of selection.books ?? []) {
    const id = bookKey(book);
    if (seen.has(id) || book.status !== "trading" || !book.bid || !book.ask || book.bid >= book.ask
      || !(book.bidSize > 0 && book.askSize > 0) || !isReplaySession(book)) continue;
    seen.add(id);
    for (const time of [book.receivedAt, book.limitAt, book.actionAt, book.knownAt]) {
      if (time != null && Number.isFinite(time)) latest = Math.max(latest, time);
    }
    const key = book.stockKey + "|" + book.date;
    const rows = books.get(key) ?? [];
    rows.push(book);
    books.set(key, rows);
  }

  for (const entry of selection.records) {
    const { stockKey, timelineKey, record } = entry;
    if (record.period !== "1m") continue;
    const initial = record.changes[0];
    if (initial?.backfill) { backfilled++; continue; }
    const stats = initial?.from === "" && initial.captureVersion === captureVersion ? current : legacy;
    const status = statuses.get(timelineKey) ?? "unknown";
    stats.total++;
    stats[status]++;
    for (const change of record.changes) {
      const receipt = Date.parse(change.receivedAt ?? "");
      if (Number.isFinite(receipt)) latest = Math.max(latest, receipt);
    }
    const first = record.changes.find(change => confirmed.test(change.to));
    if (!first && !confirmed.test(initial?.from) && record.state !== "confirmed"
      && !record.firstConfirmedAt && !record.confirmedAt) continue;
    stats.confirmed++;
    const rule = initial?.ruleVersion?.trim();
    const versioned = rule && !/^(未知|unknown)$/i.test(rule) && first?.ruleVersion === rule;
    if (versioned) stats.versioned++;
    const recorded = initial?.from === "" && first && record.confirmationSource === "recorded"
      && record.firstConfirmedAt === first.at && Number.isFinite(Date.parse(first.at));
    const trigger = minuteEpoch(entry);
    timings[stats === current ? "current" : "legacy"].push(minuteTiming(trigger, initial, recorded ? first : undefined));
    if (!recorded || !first) continue;
    stats.recorded++;
    const clock = minuteChangeClock(first);
    const evaluation = Date.parse(first.evaluatedAt ?? "");
    if (clock.observed <= evaluation && evaluation <= clock.available) stats.evaluated++;
    if (clock.estimated) continue;
    stats.delivered++;
    if (!Number.isFinite(trigger) || clock.observed < trigger) continue;
    if (clock.at - trigger > windowMs) { stats.late++; continue; }
    const event = firstEvents.get(timelineKey);
    if (!versioned || status !== "matched" || audit.blocked.has(stockKey) || !event
      || event.exclusion || event.estimated || event.at !== clock.at) continue;
    stats.eligible++;
    const cn = !stockKey.startsWith("US:");
    if (cn) stats.cnEligible++;
    // A fixed two-minute observation horizon for both sides measures capture,
    // independently of position, depth, T+1, cancellation and actual fills.
    const rows = books.get(stockKey + "|" + record.date) ?? [];
    const through = event.at + windowMs;
    const after = rows.filter(b => b.at > event.at && b.receivedAt <= through);
    if (after.length) stats.book++;
    if (cn && after.some(b => b.limitSource && b.limitAt && b.limitAt <= through
      && b.upper != null && b.lower != null && b.upper >= b.ask! && b.lower <= b.bid! && b.lower > 0)) stats.limits++;
    if (after.some(b => b.actionSource && b.actionAt && b.actionAt <= through
      && b.split != null && b.split > 0 && b.cash != null && b.cash >= 0)) stats.actions++;
    // The executable quote's receipt is the latest time *all* evidence was
    // available, which can lag the moment the price alone was received.
    if (after.some(b => (b.knownAt ?? b.receivedAt) <= through
      && verified.has(bookKey(b, b.knownAt ?? b.receivedAt)))) stats.complete++;
  }
  return { captureVersion, asOf: Number.isFinite(latest) ? new Date(latest).toISOString() : null,
    backfilled, current, legacy,
    latency: { current: summarizeConfirmationTimings(timings.current), legacy: summarizeConfirmationTimings(timings.legacy) } };
}
