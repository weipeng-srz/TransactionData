import assert from "node:assert/strict";
import test from "node:test";
import {
  CN_CLOSING_AUCTION_START_MINUTE,
  CN_TRADING_MINUTES,
  clockMinuteOfDay,
  cnClosingAuction,
  cnMinuteBarWindow,
  cnTradingAxisXRatio,
  cnTradingMinuteOffset,
  cnTradingMinutePhase,
  describeCnMinuteBar,
} from "../app/lib/cnTradingSession.ts";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";

test("maps the two A-share sessions onto one fixed four-hour axis", () => {
  assert.equal(CN_TRADING_MINUTES, 240);
  assert.equal(cnTradingMinuteOffset("2026-08-25 09:30:00"), 0);
  assert.equal(cnTradingMinuteOffset("2026-08-25 10:30:00"), 60);
  assert.equal(cnTradingMinuteOffset("2026-08-25 11:30:00"), 120);
  assert.equal(cnTradingMinuteOffset("2026-08-25 13:00:00"), 120);
  assert.equal(cnTradingMinuteOffset("2026-08-25 14:00:00"), 180);
  assert.equal(cnTradingMinuteOffset("2026-08-25 15:00:00"), 240);
  assert.equal(cnTradingMinuteOffset("2026-08-25 12:15:00"), null);
  assert.equal(cnTradingAxisXRatio("15:00"), 1);
});

test("distinguishes the closing auction and real post-market window", () => {
  assert.equal(CN_CLOSING_AUCTION_START_MINUTE, 237);
  assert.equal(cnTradingMinutePhase("14:56"), "afternoon");
  assert.equal(cnTradingMinutePhase("14:57"), "closing-auction");
  assert.equal(cnTradingMinutePhase("15:00"), "closing-auction");
  assert.equal(cnTradingMinutePhase("15:01"), "post-market");
  assert.equal(cnTradingMinutePhase("16:00"), "post-market");
  assert.equal(cnTradingMinutePhase("16:01"), "outside");
});

test("rejects invalid clocks rather than placing them on the chart", () => {
  assert.equal(clockMinuteOfDay("2026-08-25 25:00:00"), null);
  assert.equal(clockMinuteOfDay("not-a-time"), null);
  assert.equal(cnTradingAxisXRatio("2026-08-25 12:00:00"), null);
});

const bar = (time, volume, amount) => ({ time, open: 10, high: 10, low: 10, close: 10, volume, amount });
const continuous = bar("14:57", 867720, 8677200);
const auction = bar("15:00", 250000, 2500000);
const snapshot = {
  code: "601919", date: "2026-12-23", source: "测试", price: 10,
  time: "14:56:35", fetchedAt: "2026-12-23T06:56:35Z", minuteCandles: [continuous, auction],
};

test("14:57 is an auction clock but the minute ending then is entirely continuous trading", () => {
  assert.equal(cnTradingMinutePhase("14:57:00"), "closing-auction");
  assert.deepEqual(cnMinuteBarWindow("14:57"), { interval: "14:56–14:57", auction: false });
  assert.deepEqual(cnMinuteBarWindow("14:58"), { interval: "14:57–14:58", auction: true });
  assert.deepEqual(cnMinuteBarWindow("15:00"), { interval: "14:59–15:00", auction: true });
  for (const time of ["09:30", "12:15", "13:00", "15:01", "invalid"]) assert.equal(cnMinuteBarWindow(time), null);
  const series = inspectMinuteSignals(snapshot, "CN");
  assert.equal(series.lastTime, "14:57");
  const review = { closed: series.closed, stale: false, observedTime: snapshot.time };
  assert.match(describeCnMinuteBar(series.candles.at(-1), false, review), /14:56–14:57 连续竞价 · 形成中/);
  assert.match(describeCnMinuteBar(continuous, false, { ...review, observedTime: "14:58:00" }), /待下一根确认/);
  const summary = cnClosingAuction(series.candles, series.closed, false);
  assert.equal(summary.count, 0);
  assert.equal(summary.amount, null);
  assert.equal(summary.price, null);
});

test("a direct jump from 14:57 to 15:00 excludes continuous turnover and waits for matching close evidence", () => {
  const close = { ...snapshot, time: "15:00:00", fetchedAt: "2026-12-23T07:00:05Z" };
  const series = inspectMinuteSignals(close, "CN");
  assert.equal(series.closed, true);
  assert.match(describeCnMinuteBar(continuous, true, { closed: true, stale: false }), /连续竞价 · 已定稿/);
  assert.deepEqual(cnClosingAuction(series.candles, series.closed, false), {
    count: 1, status: "已定稿", price: 10, volume: 250000, amount: 2500000,
  });
  for (const variant of [
    { price: 9.9 }, { minuteFetchedAt: "2026-12-23T06:59:50Z" },
    { minuteCandles: [continuous, bar("15:00", 0, 0)] },
  ]) {
    const pending = inspectMinuteSignals({ ...close, ...variant }, "CN");
    assert.equal(pending.closed, false);
    assert.equal(cnClosingAuction(pending.candles, pending.closed, false).amount, null);
    assert.match(describeCnMinuteBar(auction, false, { closed: pending.closed, stale: false }), /待收盘核验/);
  }
  const stale = cnClosingAuction(series.candles, true, true);
  assert.equal(stale.status, "已过期");
  assert.equal(stale.amount, null);
});

test("only traded auction bars count and incomplete amount data is not a zero or partial total", () => {
  const rows = [continuous, bar("14:58", 0, 0), bar("14:59", 100, 1000), auction];
  assert.deepEqual(cnClosingAuction(rows, true, false), {
    count: 2, status: "已定稿", price: 10, volume: 250100, amount: 2501000,
  });
  assert.equal(cnClosingAuction([bar("14:59", 100, 0), auction], true, false).amount, null);
  assert.equal(cnClosingAuction([bar("14:59", 100, 1000)], true, false).amount, null);
});
