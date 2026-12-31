import assert from "node:assert/strict";
import test from "node:test";
import {
  isReplaySession, parseReplayQuotes, replayDefaults, replayEvents, replayHeader, replayMinutes, summarizeReplayOrders,
} from "../app/lib/minuteReplay.ts";

const ticker = "600410";
const day = "2026-12-21";
const tomorrow = "2026-12-22";
const cn = (time, date = day) => new Date(`${date}T${time}+08:00`).toISOString();
const change = (at, from, to, price = 10, delivery = {}) => ({ at, from, to, price, ruleVersion: "test-v1", availableAt: at, receivedAt: at, ...delivery });
const record = (time, changes, stockKey = ticker, date = day) => ({
  stockKey, timelineKey: [stockKey, date, time].join("|"),
  record: { period: "1m", date, time, changes, firstConfirmedAt: changes.find((c) => c.to.endsWith(" 已确认"))?.at,
    state: changes.at(-1).to.endsWith(" 已撤销") ? "withdrawn" : changes.at(-1).to.endsWith(" 观察") ? "watch" : "confirmed",
    price: changes.at(-1).price },
});
const buy = record("14:50", [change(cn("14:51:00"), "", "B4 已确认")]);
const sell = record("14:52", [change(cn("14:53:00"), "", "S3 已确认")]);
const row = (time, options = {}) => Object.values({
  stockKey: ticker, date: day, time, received: time, bid: 10, bidSize: 500, ask: 10.01, askSize: 500,
  status: "交易", upper: 11, lower: 9, split: 1, cash: 0, industry: "软件", volatility: "高",
  ...options,
}).join(",");
const quotes = (...lines) => parseReplayQuotes("\uFEFF" + [replayHeader, ...lines].join("\r\n") + "\r\n");
const play = (records, lines) => replayMinutes(replayEvents(records).events, quotes(...lines));

test("14:24 B and 14:32 S first seen together at 14:51 reject both directions without a 14:25 fill", () => {
  const reverse = record("14:32", [change(cn("14:51:00"), "", "S3 已确认")]);
  const result = play([reverse, record("14:24", buy.record.changes)], [row("14:25:00"), row("14:51:01")]);
  assert.equal(result.positions.size, 0);
  assert.deepEqual(result.rows.map((r) => [r.fill, r.notes]), Array(2).fill([undefined, ["迟到超过 120 秒，仅供复盘"]]));
  assert.equal(result.rows[0].event.at, Date.parse(cn("14:51:00")));
});

test("confirmation, review, receipt and executable exchange quote are distinct; first trigger and score never use a later revision", () => {
  const forming = change(cn("14:24:00"), "", "B3 形成中", 10.4);
  const confirmed = change(cn("14:51:00"), forming.to, "B4 已确认", 10.2,
    { availableAt: cn("14:51:01"), receivedAt: cn("14:51:02") });
  const revision = change(cn("14:52:00"), confirmed.to, "B5 已确认", 10.5);
  const { rows } = play([record("14:50", [forming, confirmed, revision])], [
    row("14:25:00"), row("14:51:00", { received: "14:51:03" }), row("14:51:02"),
    row("14:51:04", { received: "14:51:20" }), row("14:51:21"),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event.score, 4);
  assert.equal(rows[0].event.trigger, 10.2);
  assert.equal(rows[0].event.estimated, false);
  assert.equal(rows[0].fill.quote.time, "14:51:21");
  assert.equal(rows[0].fill.price, 10.01);
  assert.deepEqual(rows[0].notes, ["非连续交易或盘口延迟超 10 秒"]);
});

test("pre-fill withdrawal cancels, equal-time cancellation wins, post-fill withdrawal preserves the original trade", () => {
  const revocation = change(cn("14:51:10"), "B4 已确认", "B4 已撤销");
  const later = record("14:50", [...buy.record.changes, revocation]);
  const before = play([later], [row("14:51:09", { received: "14:51:10" }), row("14:51:11")]);
  assert.equal(before.rows.length, 2);
  assert.deepEqual(before.rows[0].notes, ["成交前撤回"]);
  assert.equal(before.positions.size, 0);
  const after = play([later], [row("14:51:01")]);
  assert.deepEqual(after.rows[0], play([buy], [row("14:51:01")]).rows[0]);
  assert.equal(after.positions.size, 1);
  const restored = record("14:50", [...later.record.changes, change(cn("14:51:15"), revocation.to, "B5 已确认")]);
  const again = play([restored], [row("14:51:11"), row("14:51:16")]);
  assert.equal(again.rows[2].event.score, 5);
  assert.equal(again.rows[2].fill.quote.time, "14:51:16");
});

test("CN exit carries T+1 through a halt and limit queues, applies ex-date split + cash once before fees and slippage", () => {
  const terms = { date: tomorrow, split: 2, cash: .5, upper: 5.5, lower: 4.5, bid: 5.2, ask: 5.21 };
  const result = play([sell, buy], [
    row("14:51:01", { bid: 11, ask: "", askSize: 0 }), row("14:51:02", { askSize: 199 }),
    row("14:51:03"), row("14:53:01"), row("09:31:00", { ...terms, status: "停牌" }),
    row("09:32:00", { ...terms, bid: "", bidSize: 0, ask: 4.5 }), row("09:33:00", terms), row("09:35:00", terms),
  ]);
  const [entry, exit] = result.rows;
  assert.equal(result.positions.size, 0);
  assert.deepEqual(entry.notes, ["涨停排队", "对手一档不足"]);
  assert.equal(entry.fill.shares, 200);
  assert.equal(entry.fill.fee, 5);
  assert.deepEqual(exit.notes, ["A 股 T+1 顺延", "停牌", "跌停排队"]);
  assert.equal(exit.fill.quote.date, tomorrow);
  assert.equal(exit.fill.quote.time, "09:33:00");
  assert.equal(exit.fill.price, 5.2);
  assert.equal(exit.fill.shares, 400);
  assert.equal(exit.fill.cash, 100);
  assert.equal(exit.fill.fee, 5 + 2080 * .0005);
  assert.ok(Math.abs(exit.fill.profit - (2080 - 2002 + 100 - 10 - 2080 * .0005 - 4082 * .0002)) < 1e-9);
});

test("missing book, absent limit prices, unknown session status, lunch, closing auction, crossed days and fractional entitlements do not yield fills", () => {
  assert.equal(replayMinutes(replayEvents([buy]).events, []).rows[0].fill, undefined);
  const result = play([buy], [row("14:51:01", { upper: "", lower: "" }), row("14:51:02", { upper: "", lower: "", status: "未知" })]);
  assert.deepEqual(result.rows[0].notes, ["缺涨跌停价", "状态未知", "未获后续可成交盘口"]);
  for (const quote of quotes(row("12:20:00"), row("14:57:00"), row("14:56:59", { received: "14:57:01" }))) {
    assert.equal(isReplaySession(quote), false);
  }
  for (const terms of [{ date: "2026-12-23" }, { date: tomorrow, split: 1.0005 }]) {
    const failed = play([buy, sell], [row("14:51:01"), row("09:31:00", terms)]);
    assert.equal(failed.positions.get(ticker).incomplete, true);
    assert.ok(failed.rows[1].notes.includes("缺交易日除权记录或存在零碎股"));
    assert.equal(failed.rows[1].fill, undefined);
  }
  assert.ok(play([buy], [row("14:53:01")]).rows[0].notes.includes("入场超时"));
  assert.throws(() => replayMinutes([], [], { ...replayDefaults, slipBps: -1 }));
});

test("reader rejects transaction slices, duplicates, inconsistent terms, malformed numbers, receipt inversion and non-trading dates", () => {
  assert.throws(() => parseReplayQuotes("#META,股票代码=600410"), /表头/);
  const first = row("14:51:01");
  assert.throws(() => quotes(first, first), /重复/);
  assert.throws(() => quotes(first, row("14:51:02", { cash: .25 })), /同日/);
  for (const options of [{ date: "2026-12-20" }, { cash: "" }, { ask: "NaN" }, { ask: 9 }, { received: "14:50:05" }, { bidSize: .1 }]) {
    assert.throws(() => quotes(row("14:51:01", options)));
  }
  const cnQuote = quotes(row("14:51:01.250", { stockKey: "000001" }))[0];
  assert.equal(cnQuote.at, Date.parse(cn("14:51:01.250")));
  assert.equal(cnQuote.stockKey, "000001");
});

test("unknown first confirmation stays excluded; missing delivery is marked estimated; only minute state transitions participate", () => {
  const legacy = record("14:50", [change(cn("14:51:00"), "", "B4 已确认", null, { receivedAt: null })]);
  const result = replayEvents([
    legacy, { ...buy, record: { ...buy.record, firstConfirmedAt: null } },
    { ...buy, record: { ...buy.record, period: "1d" } },
    record("14:24", [change(cn("14:24:00"), "", "b4 观察")]),
  ]);
  assert.equal(result.unknown, 1);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].estimated, true);
  assert.equal(result.events[0].trigger, null);
});

test("US regular session only: reject LNOK overnight and premarket, respect early closes and DST, permit same-day exit", () => {
  const key = "US:LNOK";
  const terms = { stockKey: key, upper: "", lower: "" };
  assert.throws(() => quotes(row("21:00:00", { ...terms, date: "2026-12-20" })));
  const [overnight, pre, normal, early] = quotes(row("01:00:00", terms), row("08:00:00", terms),
    row("09:30:00", terms), row("13:00:00", { ...terms, date: "2026-12-24" }));
  assert.deepEqual([overnight, pre, normal, early].map(isReplaySession), [false, false, true, false]);
  assert.equal(normal.at, Date.parse("2026-12-21T14:30:00Z"));
  assert.equal(quotes(row("09:30:00", { ...terms, date: "2026-06-22" }))[0].at, Date.parse("2026-06-22T13:30:00Z"));
  const usBuy = record("09:31", [change("2026-12-21T14:32:00Z", "", "B3 已确认")], key);
  const usSell = record("09:33", [change("2026-12-21T14:34:00Z", "", "S3 已确认")], key);
  const { rows } = play([usBuy, usSell], [row("09:32:01", terms), row("09:34:01", terms)]);
  assert.equal(rows[1].fill.price, 10);
});

test("limit queue uses only subsequent same-price opposing executions, never disappearing liquidity or delayed pre-order volume", () => {
  const lines = [
    ["14:51:01", 500, 9999, "14:51:02"], // observe a visible queue of 500 and join behind it
    ["14:51:03", 1, 9999], // includes time before we joined, cannot use this volume
    ["14:51:04", 1, 699], // 500 in front + 200 required
    ["14:51:05", 1, ""],
    ["14:51:06", 1, 1],
  ].map(([time, bidSize, qty, received = time]) =>
    row(time, { bid: 11, ask: "", askSize: 0, bidSize, received }) + "," + qty);
  const header = replayHeader + ",锁板同价对手成交股数";
  const run = (rows) => replayMinutes(replayEvents([buy]).events, parseReplayQuotes([header, ...rows].join("\n")));
  assert.equal(run(lines.slice(0, -1)).positions.size, 0);
  const result = run(lines);
  assert.equal(result.rows[0].fill.quote.time, "14:51:06");
  assert.equal(result.rows[0].fill.price, 11);
  assert.equal(run([...lines, row("14:51:05.500", { received: "14:51:07" }) + ","]).rows[0].fill.price, 11);
  assert.equal(run([...lines.slice(0, -1), lines.at(-1).replaceAll("14:51:06", "14:52:10")]).positions.size, 0);
});

test("an unfilled order expires without a book and cannot suppress a later valid confirmation", () => {
  const next = record("14:54", [change(cn("14:55:01"), "", "B3 已确认")]);
  const result = play([buy, next], [row("14:55:02")]);
  assert.deepEqual(result.rows[0].notes, ["入场超时"]);
  assert.equal(result.rows[1].fill.quote.time, "14:55:02");
});

test("a chain gap blocks pending orders from its own timestamp, preserving prior fills; undated or backward chains are unusable", () => {
  const broken = record("14:50", [...buy.record.changes, change(cn("14:51:02"), "B3 已确认", "B3 已撤销")]);
  const { events, unknown } = replayEvents([broken]);
  assert.equal(unknown, 1);
  assert.deepEqual(events.map((e) => e.kind), ["confirm", "gap"]);
  assert.equal(play([broken], [row("14:51:01")]).positions.size, 1);
  for (const time of ["14:51:02", "14:51:04"]) {
    const replay = play([broken], [row(time)]);
    assert.equal(replay.positions.size, 0);
    assert.ok(replay.rows[0].notes.includes("变更证据中断"));
  }
  for (const at of ["", cn("14:50:59")]) {
    const invalid = record("14:50", [...buy.record.changes, change(at, "B4 已确认", "B4 已撤销")]);
    assert.deepEqual(replayEvents([invalid]), { events: [], unknown: 1 });
  }
});

test("same-batch withdrawal precedes another bar's replacement irrespective of label order; intra-bar transitions remain ordered", () => {
  const when = cn("14:51:02");
  const withdrawn = record("14:50", [...buy.record.changes, change(when, "B4 已确认", "B4 已撤销")]);
  for (const time of ["14:50", "14:51"]) {
    const replacement = record(time, [change(when, "", "B5 已确认")]);
    const { rows } = play([withdrawn, replacement], [row("14:51:04")]);
    assert.deepEqual(rows.map((r) => r.event.kind), ["confirm", "withdraw", "confirm"]);
    assert.equal(rows[2].event.time, time);
    assert.equal(rows[2].fill.quote.time, "14:51:04");
  }
  const sameBar = record("14:50", [change(when, "", "B4 已确认"), change(when, "B4 已确认", "B4 已撤销")]);
  assert.equal(play([sameBar], [row("14:51:04")]).positions.size, 0);
});

test("an actual opposing quote at the price limit is distinguishable from an empty locked book", () => {
  assert.equal(play([buy], [row("14:51:04", { bid: 10.99, ask: 11 })]).rows[0].fill.price, 11);
});

test("late, backfilled, unversioned and undelivered confirmations remain auditable without orders", () => {
  for (const overrides of [{ ruleVersion: undefined }, { ruleVersion: "unknown" }, { backfill: "gap" }, { receivedAt: cn("14:52:00.001") },
    { availableAt: null }, { receivedAt: cn("14:50:59") }]) {
    const result = play([record("14:50", [{ ...buy.record.changes[0], ...overrides }])], [row("14:52:01")]);
    assert.ok(result.rows[0].event.exclusion);
    assert.equal(result.positions.size, 0);
  }
});

test("replay transition IDs remain unique across reversal and stable across later revisions", () => {
  const first = { ...buy.record.changes[0], revision: 15 };
  const reverse = { ...change(cn("14:51:30"), first.to, "S3 已确认"), revision: 16 };
  const events = replayEvents([record("14:50", [first, reverse])]).events;
  assert.equal(events[0].transitionId, replayEvents([record("14:50", [first])]).events[0].transitionId);
  assert.equal(new Set(events.map(event => event.transitionId)).size, 3);
});

test("execution audit separates local availability, receipt, eligibility and books for each market", () => {
  const missingReceipt = record("14:50", [{ ...buy.record.changes[0], receivedAt: null }], "600001");
  const inverted = record("14:50", [{ ...buy.record.changes[0], availableAt: cn("14:50:59") }], "600002");
  const late = record("14:50", [{ ...buy.record.changes[0], receivedAt: cn("14:52:00.001") }], "600003");
  const us = record("09:31", [change("2026-12-21T14:32:00Z", "", "B3 已确认")], "US:ABC");
  const { rows } = play([buy, missingReceipt, inverted, late, us], [
    row("14:51:01", { askSize: 50 }), row("14:51:03"),
    row("09:32:01", { stockKey: "US:ABC", upper: "", lower: "", askSize: 50 }),
  ]);
  const { total, CN, US } = summarizeReplayOrders(rows);
  assert.deepEqual([CN.confirmed, CN.available, CN.delivered, CN.eligible, CN.submitted, CN.quoted, CN.filled],
    [4, 3, 2, 1, 1, 1, 1]);
  assert.deepEqual([US.confirmed, US.quoted, US.filled, US.open], [1, 1, 0, 1]);
  for (const key of Object.keys(total)) assert.equal(total[key], CN[key] + US[key]);
  const filled = rows.find(r => r.fill);
  assert.equal(filled.event.confirmedAt, cn("14:51:00"));
  assert.equal(filled.firstBookAt, Date.parse(cn("14:51:01")));
  assert.equal(filled.fill.quote.receivedAt, Date.parse(cn("14:51:03")));
});

test("withdrawal events count separately from cancellations, including a reconfirmation after withdrawal", () => {
  const pulled = change(cn("14:51:10"), "B4 已确认", "B4 已撤销");
  const reissued = change(cn("14:51:15"), pulled.to, "B5 已确认");
  const entry = record("14:50", [...buy.record.changes, pulled, reissued, change(cn("14:51:20"), reissued.to, "B5 已撤销")]);
  const { rows } = play([entry], [
    row("14:51:00"), row("14:51:09", { received: "14:51:10" }), row("14:51:11"), row("14:51:16"),
  ]);
  const { total } = summarizeReplayOrders(rows);
  assert.deepEqual([total.confirmed, total.submitted, total.withdrawals, total.withdrawn, total.quoted, total.filled],
    [2, 2, 2, 1, 1, 1]);
  assert.equal(rows[0].firstBookAt, undefined);
  assert.equal(rows[2].event.confirmedAt, reissued.at);
});

test("order outcomes separate rejected, interrupted, reversed, expired and unresolved simulations", () => {
  const audit = (records, lines) => summarizeReplayOrders(play(records, lines).rows).total;
  const broken = record("14:50", [...buy.record.changes, change(cn("14:51:02"), "B3 已确认", "B3 已撤销")]);
  const gap = audit([broken], [row("14:51:02")]);
  assert.deepEqual([gap.gaps, gap.interrupted, gap.withdrawals, gap.quoted], [1, 1, 0, 0]);
  const reversed = audit([buy, sell], [row("14:53:01")]);
  assert.deepEqual([reversed.eligible, reversed.submitted, reversed.rejected, reversed.reversed], [2, 1, 1, 1]);
  const expired = audit([buy], [row("14:51:01", { received: "14:51:12" }), row("14:53:01")]);
  assert.deepEqual([expired.quoted, expired.expired, expired.open], [0, 1, 0]);
  const locked = audit([buy], [row("14:51:01", { bid: 11, ask: "", askSize: 0 })]);
  assert.deepEqual([locked.submitted, locked.quoted, locked.filled, locked.open], [1, 1, 0, 1]);
  const deferred = audit([buy, sell], [row("14:51:01"), row("14:53:01")]);
  assert.deepEqual([deferred.submitted, deferred.quoted, deferred.filled, deferred.open], [2, 1, 1, 1]);
});
