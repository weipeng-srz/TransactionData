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

type SignalChange = TimelineSignal["changes"][number];

// A forming bar may first be seen before its end. Preserve that observation,
// but measure the 120 s window from the exchange minute, never the first poll.
export function minuteTiming(trigger: number, first: SignalChange | undefined, confirmation: SignalChange | undefined,
  notifiedAt?: string | null) {
  const seen = first?.from === "" ? epoch(first.at) : NaN;
  const initialCalculation = epoch(first?.evaluatedAt);
  const firstQueued = epoch(first?.availableAt);
  const firstCalculated = seen <= initialCalculation && initialCalculation <= firstQueued
    && firstQueued <= epoch(first?.receivedAt);
  const confirmed = epoch(confirmation?.at);
  const queued = epoch(confirmation?.availableAt);
  const received = epoch(confirmation?.receivedAt);
  const evaluated = epoch(confirmation?.evaluatedAt);
  const calculation = confirmed <= evaluated && evaluated <= queued && queued <= received ? evaluated : NaN;
  const verified = Number.isFinite(trigger) && seen <= confirmed && trigger <= confirmed && confirmed <= queued && queued <= received;
  const deadline = trigger + 120_000;
  const late = !first?.backfill && verified && received > deadline;
  // This is the first timestamp outside the window, not a claim about the
  // upstream cause. A missing intermediate clock leaves that split unknown.
  const lateStage = !late ? null : seen > deadline ? "firstSeen" : confirmed > deadline ? "confirmation"
    : calculation > deadline ? "calculation" : queued > deadline
      ? Number.isFinite(calculation) ? "enqueue" : "unsplit" : "receipt";
  const notification = epoch(notifiedAt);
  const notified = verified && received <= notification;
  const backfill = first?.backfill ?? null;
  return {
    firstSeenAt: Number.isFinite(seen) ? first?.at ?? null : null,
    firstEvaluatedAt: firstCalculated ? first?.evaluatedAt ?? null : null,
    firstConfirmedAt: confirmation?.at ?? null,
    evaluatedAt: Number.isFinite(calculation) ? confirmation?.evaluatedAt ?? null : null,
    availableAt: confirmation?.availableAt ?? null, receivedAt: confirmation?.receivedAt ?? null,
    notifiedAt: notified ? notifiedAt : null,
    firstSeenToCalculationMs: firstCalculated ? elapsed(seen, initialCalculation) : null,
    firstSeenToConfirmationMs: elapsed(seen, confirmed),
    confirmationToCalculationMs: elapsed(confirmed, calculation),
    calculationToQueueMs: elapsed(calculation, queued),
    queueToReceiptMs: elapsed(queued, received),
    triggerToReceiptMs: verified ? received - trigger : null,
    receiptToNoticeMs: notified ? notification - received : null,
    noticeLate: notified ? notification > deadline : null,
    backfill, retried: Boolean(confirmation?.retried),
    status: backfill ?? (!verified ? "unknown" : late ? "late" : "on-time"),
    lateStage,
  } as const;
}

type Timing = ReturnType<typeof minuteTiming>;

export function minuteTimingLabel(timing: Timing) {
  const phase = { firstSeen: "首现", confirmation: "确认快照", calculation: "计算完成",
    enqueue: "本机入队", receipt: "账户接收", unsplit: "确认至入队间，缺计算时刻" };
  return timing.status === "initial" ? "初始化补录" : timing.status === "gap" ? "缺口补采"
    : timing.lateStage ? "迟到 · 首次超窗于" + phase[timing.lateStage]
    : timing.status === "on-time" ? "账户在 120 秒内接收" : "时效未知";
}

export function confirmationDelivery(entry: MinuteReplayRecord & Pick<TimelineRecord, "notifiedAt">) {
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
    timing: minuteTiming(trigger, initial, record.confirmationSource === "recorded" ? change : undefined, entry.notifiedAt),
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

export function summarizeConfirmationTimings(items: readonly Timing[]) {
  const lateStage = { firstSeen: 0, confirmation: 0, calculation: 0, enqueue: 0, receipt: 0, unsplit: 0 };
  const counts = { "on-time": 0, late: 0, unknown: 0, initial: 0, gap: 0 };
  for (const item of items) {
    counts[item.status]++;
    if (item.status === "late" && item.lateStage) lateStage[item.lateStage]++;
  }
  return {
    counts, lateStage, retried: items.filter(item => item.retried).length,
    firstSeenToCalculationMs: distribution(items.map(item => item.firstSeenToCalculationMs)),
    firstSeenToConfirmationMs: distribution(items.map(item => item.firstSeenToConfirmationMs)),
    confirmationToCalculationMs: distribution(items.map(item => item.confirmationToCalculationMs)),
    calculationToQueueMs: distribution(items.map(item => item.calculationToQueueMs)),
    queueToReceiptMs: distribution(items.map(item => item.queueToReceiptMs)),
    triggerToReceiptMs: distribution(items.map(item => item.triggerToReceiptMs)),
  };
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
  const timing = summarizeConfirmationTimings(confirmed.map(item => item.timing));
  return {
    minutes: minutes.length,
    confirmed: confirmed.length, audit,
    initial: minutes.filter(({ record }) => record.changes[0]?.backfill === "initial").length,
    events,
    timing,
    stages: [
      { label: "首次观测 → 首次计算完成", ...timing.firstSeenToCalculationMs },
      { label: "首次观测 → 确认快照", ...timing.firstSeenToConfirmationMs },
      { label: "确认快照 → 计算完成", ...timing.confirmationToCalculationMs },
      { label: "计算完成 → 本机入队", ...timing.calculationToQueueMs },
      { label: "账户接收 → 系统通知送达", ...distribution(confirmed.map(item => item.timing.receiptToNoticeMs)) },
    ],
    rows: [
      { label: "触发 K 线 → 确认快照", ...distribution(confirmed.map((item) => item.snapshotMs)) },
      { label: "确认快照 → 本机可用", ...distribution(confirmed.map((item) => item.clientMs)) },
      { label: "本机可用 → 账户接收", ...distribution(confirmed.map((item) => item.syncMs)) },
      { label: "触发 K 线 → 账户接收", ...distribution(confirmed.map((item) => item.arrivalMs)) },
    ],
  };
}
