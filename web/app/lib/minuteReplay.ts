import { parseCsvRecords } from "./csv.ts";
import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import type { MinuteReplayRecord } from "./holdingSignalTimeline.ts";
import { minuteChangeClock, minuteEpoch } from "./holdingSignalLatency.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { parseStockRoute } from "./security.ts";

export type ReplayQuote = {
  stockKey: string; date: string; time: string; at: number; receivedAt: number;
  bid: number | null; ask: number | null; bidSize: number; askSize: number;
  status: "trading" | "halted" | "unknown"; upper: number | null; lower: number | null;
  split: number; cash: number; industry: string; volatility: string;
  priorAt?: number; opposingShares?: number;
};
// Browser and older snapshots have prices only. The monitor can additionally
// attest to the daily terms it obtained before making the observation available.
export type ObservedBook = Pick<ReplayQuote, "stockKey" | "date" | "time" | "at" | "receivedAt"
  | "bid" | "ask" | "bidSize" | "askSize" | "status"> & {
    source: string; industry?: string; volatility?: string;
    upper?: number; lower?: number; limitAt?: number; limitSource?: "腾讯";
    split?: number; cash?: number; actionAt?: number; actionSource?: "东方财富实施分配与新浪日K";
    knownAt?: number;
  };

export function accountReplayBooks(input: readonly ObservedBook[]) {
  const unique = new Map<string, ObservedBook>();
  const daily = new Map<string, string>();
  const disputed = new Set<string>();
  const verified: ReplayQuote[] = [];
  for (const book of input) {
    const key = [book.stockKey, book.at, book.receivedAt].join("|");
    const prior = unique.get(key);
    if (!prior || (!prior.knownAt && book.knownAt)) unique.set(key, book);
  }
  const books = [...unique.values()];
  for (const book of books) {
    const { upper, lower, split, cash, limitAt, actionAt, knownAt, bid, ask, stockKey, date } = book;
    if (stockKey.startsWith("US:") || book.status !== "trading" || !bid || !ask || bid >= ask
      || ![book.askSize, book.bidSize].every(size => Number.isSafeInteger(size) && size > 0)
      || book.limitSource !== "腾讯" || book.actionSource !== "东方财富实施分配与新浪日K"
      || !limitAt || !actionAt || !knownAt || !upper || !lower || !split || cash == null
      || ![lower, upper, split, cash, limitAt, actionAt, knownAt].every(Number.isFinite)
      || !(lower > 0 && lower <= bid && ask <= upper && split > 0 && cash >= 0)
      || book.at !== Date.parse(date + "T" + book.time + "+08:00") || book.receivedAt < book.at
      || Math.max(book.receivedAt, limitAt, actionAt) > knownAt
      || !isReplaySession({ ...book, receivedAt: knownAt })) continue;
    const day = stockKey + date;
    const terms = JSON.stringify([upper, lower, split, cash]);
    if (daily.has(day) && daily.get(day) !== terms) disputed.add(day);
    daily.set(day, terms);
    verified.push({ ...book, upper, lower, split, cash, receivedAt: knownAt, industry: "", volatility: "" });
  }
  return { books, verified: verified.filter(q => !disputed.has(q.stockKey + q.date)) };
}
export type ReplayEvent = {
  transitionId: string;
  stockKey: string; timelineKey: string; date: string; time: string;
  side: "B" | "S"; score: number; at: number; trigger: number | null;
  ruleVersion?: string;
  confirmedAt?: string;
  evaluatedAt?: string;
  availableAt?: string | null;
  receivedAt?: string | null;
  exclusion?: string;
  estimated: boolean; kind: "confirm" | "withdraw" | "gap";
};
export const replayHeader = "证券,日期,盘口时刻,接收时刻,买一,买量,卖一,卖量,状态,涨停价,跌停价,每旧股换股数,每旧股派现,行业,波动状态";
export const replayQueueHeader = replayHeader + ",锁板同价对手成交股数";
const marketFor = (key: string) => key.startsWith("US:") ? "US" : "CN";

// Both timestamps belong to the exchange date. Compute the offset on that date
// (including US DST), without consulting the browser's timezone.
function exchangeMidnight(key: string, date: string) {
  const noon = Date.parse(date + "T12:00:00Z");
  const { time } = exchangeClock(marketFor(key), new Date(noon));
  return noon - (Date.parse(date + "T" + time + "Z") - Date.parse(date + "T00:00:00Z"));
}

export function parseReplayQuotes(csv: string): ReplayQuote[] {
  const [header, ...rows] = parseCsvRecords(csv.replace(/^\uFEFF/, ""));
  if (![replayHeader, replayQueueHeader].includes(header?.join(","))) throw new Error("盘口表头不匹配，请使用模板。L1 成交切片缺少历史买卖盘。");
  const days = new Map<string, { midnight: number; terms: string }>();
  const times = new Set<string>();
  const quotes: ReplayQuote[] = [];
  for (const [i, row] of rows.entries()) {
    if (row.length === 1 && !row[0].trim()) continue;
    const [rawKey, date, time, receipt, bidText, bids, askText, asks, state, high, low, ratio, distribution, industry, volatility, opposing] =
      row.map((value) => value.trim());
    const stockKey = rawKey.toUpperCase();
    const error = (message: string): never => { throw new Error(`盘口第 ${i + 2} 行：${message}`); };
    const market = marketFor(stockKey);
    if (row.length !== header.length || !parseStockRoute(stockKey) || !equitySessionClose(market, date)) error("请核对列数、证券键和交易日");
    const number = (value: string, positive = false) => {
      const n = Number(value);
      if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(n) || n > 1e12 || (positive && n <= 0)) error("数值无效或缺失");
      return n;
    };
    const split = number(ratio, true);
    const cash = number(distribution);
    const upper = high ? number(high, true) : null;
    const lower = low ? number(low, true) : null;
    if ((upper == null) !== (lower == null) || (upper != null && lower != null && upper <= lower)) error("涨跌停区间无效");
    const id = stockKey + date;
    const terms = JSON.stringify([split, cash, upper, lower]);
    const day = days.get(id) ?? { midnight: exchangeMidnight(stockKey, date), terms };
    if (day.terms !== terms) error("同日除权或涨跌停字段不一致");
    days.set(id, day);
    const stamp = (clock: string) => {
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{3})?$/.test(clock)) error("时间须为 HH:mm:ss 或 HH:mm:ss.SSS");
      return day.midnight + Date.parse("1970-01-01T" + clock + "Z");
    };
    const at = stamp(time);
    const receivedAt = stamp(receipt);
    const key = stockKey + "|" + at;
    if (times.has(key) || receivedAt < at) error("盘口时间重复或接收早于报价");
    times.add(key);
    const bid = bidText ? number(bidText, true) : null;
    const ask = askText ? number(askText, true) : null;
    const bidSize = number(bids);
    const askSize = number(asks);
    if (!Number.isInteger(bidSize) || !Number.isInteger(askSize) || (!bid && bidSize) || (!ask && askSize)
      || (bid && ask && bid >= ask) || [bid, ask].some((p) => p != null && upper && lower && (p > upper || p < lower))) error("买卖价量或区间无效");
    if (!["交易", "停牌", "未知"].includes(state)) error("状态须为交易、停牌或未知");
    const opposingShares = opposing ? number(opposing) : undefined;
    if (opposingShares != null && !Number.isInteger(opposingShares)) error("排队成交量须为整股");
    quotes.push({ stockKey, date, time, at, receivedAt, bid, bidSize, ask, askSize, upper, lower, split, cash, industry, volatility, opposingShares,
      status: state === "交易" ? "trading" : state === "停牌" ? "halted" : "unknown" });
  }
  if (!quotes.length) throw new Error("文件没有盘口记录。");
  // A late packet must not retrospectively change an earlier queue interval.
  const prior = new Map<string, number>();
  for (const quote of quotes.sort((a, b) => a.receivedAt - b.receivedAt || b.at - a.at)) {
    quote.priorAt = prior.get(quote.stockKey);
    prior.set(quote.stockKey, quote.at);
  }
  return quotes;
}

export function isReplaySession(quote: ReplayQuote | ObservedBook): boolean {
  const { stockKey, date, at, receivedAt } = quote;
  const market = marketFor(stockKey);
  const close = equitySessionClose(market, date);
  if (!close || receivedAt < at || receivedAt - at > 10_000) return false;
  const time = quote.time.slice(0, 8);
  const receipt = exchangeClock(market, new Date(receivedAt));
  if (receipt.date !== date || time < "09:30:00") return false;
  if (market === "US") return receipt.time < close;
  const morning = receipt.time < "11:30:00" || (receipt.time === "11:30:00" && receivedAt % 1000 === 0);
  return morning || (time >= "13:00:00" && receipt.time < "14:57:00");
}

// A revision identifies one change per bar. Older unnumbered changes keep their
// original append positions. Never merge separate bars just because clocks tie.
export function minuteRevisionLog(changes: MinuteReplayRecord["record"]["changes"]) {
  const seen = new Map<number, typeof changes[number]>();
  const unique: typeof changes = [];
  let prior = 0;
  let duplicates = 0;
  for (const change of changes) {
    const revision = change.revision;
    if (revision != null && seen.has(revision)) {
      const previous = seen.get(revision)!;
      if (JSON.stringify(previous, Object.keys(previous).sort()) !== JSON.stringify(change, Object.keys(change).sort())) {
        return { unique: [], duplicates, problem: "同一修订的内容冲突" };
      }
      duplicates++;
      continue;
    }
    if (revision == null ? prior > 0 : !Number.isSafeInteger(revision) || revision <= prior) {
      return { unique: [], duplicates, problem: "修订倒退或缺少编号" };
    }
    if (revision != null) {
      seen.set(revision, change);
      prior = revision;
    }
    unique.push(change);
  }
  return { unique, duplicates, problem: "" };
}

// The latest row can have a new score, price, side, or even a withdrawal.
// Only the transitions expose what could have been known at each instant.
export function replayEvents(entries: readonly MinuteReplayRecord[]) {
  const events: ReplayEvent[] = [];
  let unknown = 0;
  for (const entry of entries) {
    const { stockKey, timelineKey, record } = entry;
    if (record.period !== "1m") continue;
    const { date, time } = record;
    const { unique: changes, problem } = minuteRevisionLog(record.changes);
    if (problem) { unknown++; continue; }
    const confirmed = /^([BS])(\d+) 已确认$/;
    const first = record.firstConfirmedAt ?? record.confirmedAt;
    if (record.confirmationSource === "derived" || !first || !changes.length || changes[0].from !== "") {
      if (first || record.state === "confirmed" || changes.some((c) => confirmed.test(c.to) || confirmed.test(c.from))) unknown++;
      continue;
    }
    const version = changes[0].ruleVersion?.trim();
    const triggerAt = minuteEpoch(entry);
    const history: ReplayEvent[] = [];
    let active: ReplayEvent | undefined;
    let last = "";
    let prior = -Infinity;
    let started = false;
    for (const [index, change] of changes.entries()) {
      // Legacy audit logs have no revision. Their append-only index is stable across pages.
      const transitionId = timelineKey + "|" + (change.revision == null ? "legacy-" + index : "r" + change.revision);
      const { availableAt, receivedAt } = change;
      const { at, estimated, observed, available } = minuteChangeClock(change);
      if (!Number.isFinite(at) || at < prior) {
        // An undated or out-of-order break cannot safely bound the prior state.
        history.length = 0;
        unknown++;
        break;
      }
      if (change.from !== last || !/^[BSb]\d+ (?:形成中|观察|已确认|已撤销)$/.test(change.to)) {
        // Preserve earlier fills, but stop pending orders at the first known gap.
        if (active) history.push({ ...active, transitionId: transitionId + "|end", at, availableAt, receivedAt, estimated, kind: "gap" });
        unknown++;
        break;
      }
      last = change.to;
      prior = at;
      // Cancel open orders only when the failure became available. Earlier fills stand.
      const match = change.invalidatedTime ? null : confirmed.exec(change.to);
      if (active && match?.[1] === active.side) continue;
      if (active) {
        history.push({ ...active, transitionId: transitionId + "|end", at, availableAt, receivedAt, estimated, kind: "withdraw" });
        active = undefined;
      }
      if (!match) continue;
      const clock = exchangeClock(marketFor(stockKey), new Date(change.at));
      if ((!started && Date.parse(change.at) !== Date.parse(first)) || clock.date < date
        || (clock.date === date && clock.time.slice(0, 5) < time)) { unknown++; break; }
      started = true;
      const exclusion = changes[0].backfill ? "历史补录"
        : !version || /^(?:未知|unknown)$/i.test(version) || version !== change.ruleVersion ? "策略版本未知或不一致"
        : estimated ? "首次可用或账户投递无法核验"
        : !Number.isFinite(triggerAt) || at < triggerAt ? "触发时间无法核验"
        : at - triggerAt > 120_000 ? "迟到超过 120 秒，仅供复盘" : undefined;
      active = { stockKey, timelineKey, transitionId, date, time, at, kind: "confirm", estimated, confirmedAt: change.at,
        ...(change.evaluatedAt && observed <= Date.parse(change.evaluatedAt) && Date.parse(change.evaluatedAt) <= available
          ? { evaluatedAt: change.evaluatedAt } : {}),
        ruleVersion: version, availableAt, receivedAt, exclusion,
        trigger: change.price ?? null, side: match[1] as "B" | "S", score: Number(match[2]) };
      history.push(active);
    }
    events.push(...history);
  }
  return { events: events.sort((a, b) => a.at - b.at || a.timelineKey.localeCompare(b.timelineKey)), unknown };
}

export type ReplayConfig = { shares: number; commissionBps: number; minimumFee: number; sellBps: number; slipBps: number };
export const replayDefaults: ReplayConfig = { shares: 200, commissionBps: 3, minimumFee: 5, sellBps: 5, slipBps: 2 };

type Position = { date: string; through: string; shares: number; cost: number; cash: number; incomplete: boolean };
type Fill = { quote: ReplayQuote; shares: number; price: number; fee: number; slippage: number; profit: number | null; cash: number };
type ReplayRow = {
  event: ReplayEvent; notes: string[]; fill?: Fill;
  // One outcome per eligible confirmation. A later withdrawal cannot erase a fill.
  orderState?: "rejected" | "open" | "expired" | "withdrawn" | "interrupted" | "reversed" | "filled";
  firstBookAt?: number;
};
type Queue = { at: number; joined: number; outstanding: number };
const note = (row: ReplayRow, reason: string) => {
  if (!row.notes.includes(reason)) row.notes.push(reason);
};

const insufficientDepth = "对手一档不足";
const upperQueue = "涨停排队";
const lowerQueue = "跌停排队";
function blocked(quote: ReplayQuote, buy: boolean, shares: number) {
  if (quote.status !== "trading") return quote.status === "halted" ? "停牌" : "状态未知";
  if (!isReplaySession(quote)) return "非连续交易或盘口延迟超 10 秒";
  if (marketFor(quote.stockKey) === "CN" && (!quote.upper || !quote.lower)) return "缺涨跌停价";
  if (buy && quote.upper && quote.bid === quote.upper) return upperQueue;
  if (!buy && quote.lower && quote.ask === quote.lower) return lowerQueue;
  if (!quote.bid || !quote.ask) return "缺双边报价";
  if ((buy ? quote.askSize : quote.bidSize) < shares) return insufficientDepth;
  return "";
}

// One unlevered long position and at most one pending order per security.
// Arrival order matters: a delayed quote from before confirmation is not a fill.
export function replayMinutes(events: readonly ReplayEvent[], quotes: readonly ReplayQuote[], config = replayDefaults) {
  const { shares, commissionBps, minimumFee, sellBps, slipBps } = config;
  if (!Number.isSafeInteger(shares) || shares < 200 || shares % 100 || shares > 100_000
    || [commissionBps, minimumFee, sellBps, slipBps].some((n) => !Number.isFinite(n) || n < 0 || n > 1000)) {
    throw new Error("股数须为 200 至 100000 间的整百股，费用和滑点须在 0 至 1000 之间。");
  }
  const positions = new Map<string, Position>();
  const pending = new Map<string, ReplayRow>();
  const queues = new Map<ReplayRow, Queue>();
  const latestQuotes = new Map<string, number>();
  const rows: ReplayRow[] = [];
  const ordered = [...events].sort((a, b) => a.at - b.at || a.timelineKey.localeCompare(b.timelineKey));
  const books = [...quotes].sort((a, b) => a.receivedAt - b.receivedAt || b.at - a.at);
  let cursor = 0;
  function onQuote(quote: ReplayQuote) {
    const { stockKey: key, date, at } = quote;
    if ((latestQuotes.get(key) ?? -Infinity) >= at) return;
    latestQuotes.set(key, at);
    const position = positions.get(key);
    const market = marketFor(key);
    if (position && position.through < date) {
      const next = position.shares * quote.split;
      if (previousEquitySessions(market, date, 1)[0] !== position.through || !Number.isSafeInteger(Math.round(next))
        || Math.abs(next - Math.round(next)) > 1e-8 || next < 1) position.incomplete = true;
      if (!position.incomplete) {
        position.cash += quote.cash * position.shares;
        position.shares = Math.round(next);
      }
      position.through = date;
    }
    const row = pending.get(key);
    if (!row || at <= row.event.at) return;
    const buy = row.event.side === "B";
    if (buy && (date !== row.event.date || quote.receivedAt - row.event.at > 120_000)) {
      row.orderState = "expired";
      note(row, "入场超时");
      pending.delete(key);
      return;
    }
    if (position?.incomplete) return note(row, "缺交易日除权记录或存在零碎股");
    if (market === "CN" && position?.date === date) return note(row, "A 股 T+1 顺延");
    const size = position?.shares ?? shares;
    const reason = blocked(quote, buy, size);
    const waiting = queues.get(row);
    queues.delete(row);
    let price = buy ? quote.ask : quote.bid;
    // Only count books actually examined while the order was live. Insufficient
    // depth and a visible locked queue are observable even without a fill.
    if (!reason || reason === insufficientDepth) row.firstBookAt ??= quote.receivedAt;
    if (reason) {
      note(row, reason);
      const ahead = buy ? quote.bidSize : quote.askSize;
      if (price != null || !ahead || (reason !== upperQueue && reason !== lowerQueue)) return;
      row.firstBookAt ??= quote.receivedAt;
      // At a locked limit we join behind the entire displayed queue. Allow
      // only observed, same-price opposing executions after joining to reduce
      // the queue. Disappearing orders need not have traded.
      const queue = waiting && waiting.at === quote.priorAt && at - waiting.at <= 60_000
        ? waiting : { at, joined: quote.receivedAt, outstanding: ahead + size };
      if (queue.at !== at && queue.at >= queue.joined) queue.outstanding -= quote.opposingShares ?? 0;
      if (queue.outstanding > 0) {
        queues.set(row, { ...queue, at });
        return;
      }
      note(row, "同价对手成交量达到模拟排队门槛");
      price = buy ? quote.upper : quote.lower;
    }
    if (price == null) return;
    const value = size * price;
    const slippage = value * slipBps / 10_000;
    const fee = Math.max(minimumFee, value * commissionBps / 10_000) + (buy ? 0 : value * sellBps / 10_000);
    const profit = position ? value - fee - slippage + position.cash - position.cost : null;
    row.orderState = "filled";
    row.fill = { quote, price, shares: size, fee, slippage, profit, cash: position?.cash ?? 0 };
    if (buy) positions.set(key, { date, through: date, shares, cost: value + fee + slippage, cash: 0, incomplete: false });
    else positions.delete(key);
    pending.delete(key);
  }

  for (let i = 0; i < ordered.length; ) {
    const at = ordered[i].at;
    while (cursor < books.length && books[cursor].receivedAt < at) onQuote(books[cursor++]);
    const sides = new Map<string, Set<string>>();
    const cancellations: ReplayEvent[] = [];
    const changes: ReplayEvent[] = [];
    let priorKey: string | undefined;
    while (i < ordered.length && ordered[i].at === at) {
      const event = ordered[i++];
      // Cancel earlier orders before considering new bars in this delivery.
      // Keep same-bar confirm → withdraw sequences in their original order.
      if (event.kind !== "confirm" && event.timelineKey !== priorKey) cancellations.push(event);
      else changes.push(event);
      priorKey = event.timelineKey;
      if (event.kind !== "confirm" || event.exclusion || event.estimated) continue;
      const batch = sides.get(event.stockKey) ?? new Set<string>();
      batch.add(event.side);
      sides.set(event.stockKey, batch);
    }
    for (const event of [...cancellations, ...changes]) {
      const key = event.stockKey;
      const row: ReplayRow = { event, notes: [] };
      rows.push(row);
      let previous = pending.get(key);
      if (previous?.event.side === "B" && at - previous.event.at > 120_000) {
        previous.orderState = "expired";
        note(previous, "入场超时");
        pending.delete(key);
        previous = undefined;
      }
      if (event.kind !== "confirm") {
        if (previous?.event.timelineKey === event.timelineKey) {
          previous.orderState = event.kind === "gap" ? "interrupted" : "withdrawn";
          note(previous, event.kind === "gap" ? "变更证据中断" : "成交前撤回");
          pending.delete(key);
          note(row, "取消待成交委托");
        } else note(row, "无待成交委托，保留原成交");
        continue;
      }
      if (event.exclusion || event.estimated || !event.ruleVersion) {
        note(row, event.exclusion ?? "时钟或策略版本证据不足");
        continue;
      }
      const conflict = sides.get(key)?.size === 2;
      if (previous && (conflict || event.side !== previous.event.side)) {
        previous.orderState = "reversed";
        note(previous, "反向信号取消");
        pending.delete(key);
      }
      row.orderState = "rejected";
      if (conflict) note(row, "同批反向，不成交");
      else if (event.side === "S" && !positions.has(key)) note(row, "空仓");
      else if (event.side === "B" && positions.has(key)) note(row, "已有持仓");
      else if (previous?.event.side === event.side) note(row, "同向已有委托");
      else {
        if (marketFor(key) === "CN" && positions.get(key)?.date === event.date) note(row, "A 股 T+1 顺延");
        row.orderState = "open";
        pending.set(key, row);
      }
    }
  }
  while (cursor < books.length) onQuote(books[cursor++]);
  for (const row of pending.values()) note(row, "未获后续可成交盘口");
  return { rows, positions };
}

// Bar-level capture is measured separately by minuteForwardStats. Reconfirmation
// after a withdrawal starts another decision, never another first confirmation.
export function summarizeReplayOrders(rows: readonly ReplayRow[]) {
  const empty = () => ({
    confirmed: 0, available: 0, delivered: 0, eligible: 0, rejected: 0, submitted: 0, quoted: 0,
    filled: 0, withdrawn: 0, interrupted: 0, reversed: 0, expired: 0, open: 0, withdrawals: 0, gaps: 0,
  });
  const counts = { total: empty(), CN: empty(), US: empty() };
  for (const { event, orderState, firstBookAt } of rows) {
    const available = Date.parse(event.confirmedAt ?? "") <= Date.parse(event.availableAt ?? "");
    for (const group of [counts.total, counts[marketFor(event.stockKey)]]) {
      if (event.kind === "withdraw") { group.withdrawals++; continue; }
      if (event.kind === "gap") { group.gaps++; continue; }
      group.confirmed++;
      if (available) group.available++;
      if (!event.estimated) group.delivered++;
      if (!orderState) continue;
      group.eligible++;
      group[orderState]++;
      if (orderState === "rejected") continue;
      group.submitted++;
      if (firstBookAt != null) group.quoted++;
    }
  }
  return counts;
}
