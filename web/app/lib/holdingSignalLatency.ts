import type { MinuteReplayRecord, TimelineRecord, TimelineSignal } from "./holdingSignalTimeline.ts";
import { exchangeClock } from "./quoteEvidence.ts";

function epoch(time?: string | null) {
  return time ? Date.parse(time) : NaN;
}

function elapsed(start: number, end: number) {
  return Number.isFinite(start) && Number.isFinite(end) && start <= end ? end - start : null;
}

// Use the exchange offset on the bar's own date, including US daylight saving.
export function minuteEpoch({ stockKey, record }: MinuteReplayRecord) {
  if (record.period !== "1m" || !/^\d\d:\d\d$/.test(record.time)) return NaN;
  const local = epoch(`${record.date}T${record.time}:00Z`);
  if (!Number.isFinite(local)) return NaN;
  const clock = exchangeClock(stockKey.startsWith("US:") ? "US" : "CN", new Date(local));
  return local + (local - epoch(`${clock.date}T${clock.time}Z`));
}

// A later timestamp cannot repair a missing or inverted link in the delivery chain.
export function minuteChangeClock(change: TimelineSignal["changes"][number]) {
  const observed = epoch(change.at);
  const available = epoch(change.availableAt);
  const received = epoch(change.receivedAt);
  return {
    observed, available, received,
    at: Math.max(observed, change.availableAt ? available : observed, change.receivedAt ? received : observed),
    estimated: !(observed <= available && available <= received),
  };
}

export function confirmationDelivery(entry: MinuteReplayRecord) {
  const { record } = entry;
  const confirmedAt = record.firstConfirmedAt;
  // Never use a later reconfirmation or the last review to repair missing evidence.
  const change = confirmedAt ? record.changes.find((item) =>
    item.at === confirmedAt && /^[BS]\d+ 已确认$/.test(item.to)) : undefined;
  const trigger = minuteEpoch(entry);
  const initial = record.changes[0];
  const firstReceipt = epoch(initial?.receivedAt ?? initial?.availableAt ?? initial?.at);
  const confirmed = epoch(confirmedAt);
  const { available, received } = change ? minuteChangeClock(change) : { available: NaN, received: NaN };
  const snapshotMs = elapsed(trigger, confirmed);
  const clientMs = elapsed(confirmed, available);
  const syncMs = elapsed(available, received);
  const arrivalMs = snapshotMs != null && confirmed <= received ? elapsed(trigger, received) : null;
  return {
    deliveryStatus: !change || confirmed > received || !Number.isFinite(received) ? "投递未知"
      : change.retried ? "重传后账户已接收" : "账户已接收",
    evaluatedAt: record.confirmationSource === "recorded" && confirmed <= epoch(change?.evaluatedAt)
      && epoch(change?.evaluatedAt) <= available ? change?.evaluatedAt : null,
    availableAt: clientMs != null ? change?.availableAt : null,
    receivedAt: confirmed <= received ? change?.receivedAt : null,
    snapshotMs, clientMs, syncMs, arrivalMs,
    firstReceiptMs: firstReceipt >= epoch(initial?.at) ? elapsed(trigger, firstReceipt) : null,
    retried: Boolean(change?.retried),
  };
}

function distribution(values: (number | null)[]) {
  const known = values.filter((value) => value != null).sort((a, b) => a - b);
  const percentile = (p: number) => known[Math.ceil(p * known.length) - 1] ?? null;
  return { count: known.length, missing: values.length - known.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1) };
}

export function summarizeMinuteLatency(records: readonly TimelineRecord[]) {
  const minutes = records.filter(({ record }) => record.period === "1m");
  const first = minutes.filter(({ record }) => record.firstConfirmedAt);
  const confirmed = first.map(confirmationDelivery);
  // Group by actual receipt of the first confirmation, before any later side changes.
  const batches = new Map<string, { buy: number; sell: number }>();
  first.forEach(({ stockKey, record }, index) => {
    const receipt = confirmed[index].receivedAt;
    if (!receipt) return;
    const label = record.changes.find(change => change.at === record.firstConfirmedAt && /^[BS]\d+ 已确认$/.test(change.to))?.to;
    if (!label) return;
    const key = stockKey + "|" + Math.floor(epoch(receipt) / 1000);
    const batch = batches.get(key) ?? { buy: 0, sell: 0 };
    if (label.startsWith("B")) batch.buy++;
    else batch.sell++;
    batches.set(key, batch);
  });
  const audit = {
    mixed: [...batches.values()].reduce((count, { buy, sell }) => count + (buy && sell ? buy + sell : 0), 0),
    missingConfirmation: minutes.filter(({ record }) => record.confirmationSource !== "recorded").length,
    missingRule: minutes.filter(({ record }) => !record.ruleVersion).length,
    withdrawn: first.filter(({ record }) => record.changes.some(change =>
      epoch(change.at) > epoch(record.firstConfirmedAt) && change.to.endsWith(" 已撤销"))).length,
  };
  const events = minutes.flatMap((entry) => entry.record.changes
    .filter((change) => change.backfill === "gap" || change.retried
      || (/ 已撤销$/.test(change.to) && !/ 已撤销$/.test(change.from)))
    .map((change) => ({ entry, change })));
  return {
    minutes: minutes.length,
    confirmed: confirmed.length, audit,
    initial: minutes.filter(({ record }) => record.changes[0]?.backfill === "initial").length,
    events,
    rows: [
      { label: "触发 K 线 → 确认快照", ...distribution(confirmed.map((item) => item.snapshotMs)) },
      { label: "确认快照 → 本机可用", ...distribution(confirmed.map((item) => item.clientMs)) },
      { label: "本机可用 → 账户接收", ...distribution(confirmed.map((item) => item.syncMs)) },
      { label: "触发 K 线 → 账户接收", ...distribution(confirmed.map((item) => item.arrivalMs)) },
    ],
  };
}
