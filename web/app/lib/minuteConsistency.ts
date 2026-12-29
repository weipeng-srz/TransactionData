import type { MinuteReplayRecord, MinuteReplayPage } from "./holdingSignalTimeline.ts";
import { confirmationDelivery, minuteChangeClock, minuteEpoch } from "./holdingSignalLatency.ts";
import {
  accountReplayBooks, minuteRevisionLog, replayEvents, replayMinutes, type ReplayConfig, type ReplayEvent, type ReplayQuote,
} from "./minuteReplay.ts";
import { minuteForwardStats } from "./minuteForwardStats.ts";
import { signalStateLabels } from "./signalEvidence.ts";

export type AuditStatus = "matched" | "different" | "unknown" | "skipped";
type Change = MinuteReplayRecord["record"]["changes"][number];
type AuditRow = {
  stockKey: string; date: string; time: string; timelineKey: string;
  status: AuditStatus; reason: string; revision?: number;
  current: string; stored: string; first: string; at?: number;
  incremental: number; replayed: number; duplicates: number;
};

function describe(label: string, price?: number | null, invalid?: string | null) {
  return label + (price == null ? "" : " · " + price) + (invalid ? " · 失效 " + invalid : "");
}

// Advance one bar as changes arrive. A score/price edit changes the displayed
// state, but the previously actionable side keeps its original trigger.
function auditBar(entry: MinuteReplayRecord, events: ReplayEvent[]): AuditRow {
  const { record, stockKey, timelineKey, stored } = entry;
  const { date, time } = record;
  const { unique: changes, problem, duplicates } = minuteRevisionLog(record.changes);
  const last = changes.at(-1);
  const row: AuditRow = {
    stockKey, timelineKey, date, time, revision: last?.revision, duplicates,
    status: "matched", reason: "", incremental: 0, replayed: events.length, first: "—",
    current: last ? describe(last.to, last.price, last.invalidatedTime) : "未取得",
    stored: stored ? describe(stored.side + stored.score + " " + signalStateLabels[stored.state], stored.price, stored.invalidatedTime) : "未取得",
  };
  const result = (status: AuditStatus, reason: string) => ({ ...row, status, reason });
  if (problem) return result("different", problem);
  if (!last || changes[0].from !== "") return result("unknown", "缺少完整的初始变更");
  if (changes[0].backfill) return result("skipped", "历史补录，不产生委托");

  // The live side of this comparison comes from the stored payload, not
  // record.state (that field may have been reconstructed from the same log).
  if (stored && (stored.revision !== last.revision || stored.observedAt !== last.at
    || last.to !== stored.side + stored.score + " " + signalStateLabels[stored.state]
    || (last.invalidatedTime ?? null) !== (stored.invalidatedTime ?? null)
    || (last.price ?? null) !== stored.price)) return result("different", "入库状态、修订或观测时刻与末次变更不同");

  const triggerAt = minuteEpoch(entry);
  const delivery = confirmationDelivery(entry);
  const rule = changes[0].ruleVersion;
  let active: Change | undefined;
  let prior = -Infinity;
  let previous = "";
  let firstRecorded: Change | undefined;
  let revisedAfterInvalidation = false;
  let missing = "";
  let difference = "";
  let late = false;
  // Compare an independent stream of incremental decisions with the batch
  // output, including withdrawal before the replacement in one reversal.
  function check(kind: "confirm" | "withdraw", origin: Change, change: Change, at: number) {
    const event = events[row.incremental++];
    if (!event || event.kind !== kind || event.at !== at || event.stockKey !== stockKey
      || event.side !== origin.to[0] || event.score !== Number(origin.to.split(" ")[0].slice(1))
      || event.trigger !== (origin.price ?? null) || event.ruleVersion !== rule
      || event.availableAt !== change.availableAt || event.receivedAt !== change.receivedAt
      || event.transitionId !== timelineKey + "|r" + change.revision + (kind === "withdraw" ? "|end" : "")) {
      difference ||= "增量与回放的事件顺序、方向、分数、触发价或时刻不同";
    } else if (kind === "confirm") {
      const delayed = at - triggerAt > 120_000;
      late ||= delayed;
      if (Boolean(event.exclusion || event.estimated) !== delayed) difference ||= "迟到与入场资格不同";
    }
  }
  for (const change of changes) {
    const { observed, at, estimated } = minuteChangeClock(change);
    if (!Number.isFinite(at) || at < prior || change.from !== previous || !/^[BSb]\d+ (形成中|观察|已确认|已撤销)$/.test(change.to)) {
      return result("unknown", "变更链中断或时间倒退，无法逐项核验");
    }
    prior = at;
    previous = change.to;
    if (change.barEndAt && Date.parse(change.barEndAt) !== triggerAt) {
      return result("different", "入库的触发时刻与交易所分钟不符");
    }
    if (change.revision == null) missing ||= "旧变更缺少修订编号";
    if (estimated) missing ||= "本机可用或账户接收时钟缺失、倒置";
    if (!rule?.trim() || /^(未知|unknown)$/i.test(rule.trim()) || change.ruleVersion !== rule) missing ||= "策略版本缺失或变化";
    const confirmedLabel = /^[BS]\d+ 已确认$/.test(change.to);
    // D1 freezes the first confirmed label even if the bar was already
    // invalidated at that observation. A later side change cannot replace it.
    if (confirmedLabel && !firstRecorded) {
      firstRecorded = change;
      if (record.confirmationSource !== "recorded" || !record.firstConfirmedAt) missing ||= "无独立首次确认";
      else if (record.firstConfirmedAt !== change.at || (!estimated && delivery.arrivalMs !== at - triggerAt)) {
        return result("different", "时间线首次确认或接收延迟与变更链不同");
      }
    }
    const confirmed = confirmedLabel && !change.invalidatedTime;
    if (active && (!confirmed || change.to[0] !== active.to[0])) {
      check("withdraw", active, change, at);
      active = undefined;
    }
    if (!confirmed || active) continue;
    if (firstRecorded?.invalidatedTime) {
      revisedAfterInvalidation = true;
      continue;
    }
    active = change;
    if (!Number.isFinite(triggerAt) || observed < triggerAt) missing ||= "确认早于触发或触发时钟缺失";
    if (change === firstRecorded) {
      row.first = describe(change.to, change.price);
      if (!estimated) row.at = at;
    }
    check("confirm", change, change, at);
  }
  if (firstRecorded?.invalidatedTime && events.length) return result("different", "首次确认已失效，回放却出现事件");
  if (revisedAfterInvalidation) return result("unknown", "首次确认时已失效，后续修订不能替代首次确认");
  if (!row.incremental && !events.length) return result("skipped", "没有生效的确认");
  if (missing) return result("unknown", missing);
  if (difference || row.incremental !== events.length) return result("different", difference || "增量与回放的事件数不同");
  if (!stored) return result("unknown", "快照缺独立入库终态，仅能核对变更链");
  return result("matched", late ? "含迟到确认，仅供复盘" : duplicates ? "已忽略相同修订的重传" : "事件及入库终态相符");
}

export function compareMinuteEvents(records: readonly MinuteReplayRecord[], events: readonly ReplayEvent[]) {
  const byKey = new Map<string, ReplayEvent[]>();
  for (const event of events) {
    const group = byKey.get(event.timelineKey) ?? [];
    group.push(event);
    byKey.set(event.timelineKey, group);
  }
  const counts = { matched: 0, different: 0, unknown: 0, skipped: 0 };
  const blocked = new Set<string>();
  const rows: AuditRow[] = [];
  let duplicates = 0;
  for (const entry of records) {
    if (entry.record.period !== "1m") continue;
    const row = auditBar(entry, byKey.get(entry.timelineKey) ?? []);
    rows.push(row);
    counts[row.status]++;
    duplicates += row.duplicates;
    if (row.status === "different") blocked.add(row.stockKey);
  }
  const order = { different: 0, unknown: 1, matched: 2, skipped: 3 };
  rows.sort((a, b) => order[a.status] - order[b.status]);
  return { counts, rows, blocked, duplicates };
}

export function runVerifiedReplay(selection: MinuteReplayPage, quotes: ReplayQuote[], config: ReplayConfig) {
  const eligible = selection.records.filter(row => !row.record.changes[0]?.backfill);
  const { events: raw, unknown } = replayEvents(eligible);
  const audit = compareMinuteEvents(selection.records, raw);
  // A broken order can change all later position-dependent decisions for this
  // security. Preserve its trace but do not present fills or performance.
  const { books, verified } = accountReplayBooks(selection.books ?? []);
  const quoteSource = quotes.length ? "file" : verified.length ? "account" : "none";
  const matched = new Set(audit.rows.filter(row => row.status === "matched").map(row => row.timelineKey));
  const current = new Set(eligible.filter(row => row.record.changes[0]?.captureVersion === "forward-v1").map(row => row.timelineKey));
  const events = raw.map(event => event.kind === "confirm" && audit.blocked.has(event.stockKey)
    ? { ...event, exclusion: "一致性差异，暂停本证券模拟" } : event);
  // Additional account fill requirements must not erase previously eligible
  // price paths merely because a later capture added the first complete book.
  const executionEvents = quoteSource !== "account" ? events : events.map(event =>
    event.kind === "confirm" && !event.exclusion && (!current.has(event.timelineKey) || !matched.has(event.timelineKey))
      ? { ...event, exclusion: "账户盘口仅用于新增且一致性相符的记录" } : event);
  const forward = minuteForwardStats({ ...selection, books }, raw, audit, verified);
  const execution = quotes.length ? quotes : verified;
  const replay = replayMinutes(executionEvents, execution, config);
  return {
    ...replay, audit, events, unknown, quotes: execution, books, forward, quoteSource, version: selection.version,
    recordCount: selection.records.length, backfilled: selection.records.length - eligible.length,
    estimated: events.filter(item => item.estimated && item.kind === "confirm").length,
    opposite: replay.rows.filter(row => row.notes.includes("同批反向，不成交")).length,
  };
}
