import assert from "node:assert/strict";
import test from "node:test";
import { inspectMinuteSignals } from "../app/lib/signalEvidence.ts";
import { parseSignalObservations } from "../app/lib/holdingSignalStore.ts";

const date = "2026-12-21";
const instant = (time) => date + "T" + time + ".000Z";
const bar = (time) => ({ time, open: 10, high: 11, low: 9, close: 10, volume: 100, amount: 1000 });
const snapshot = { date, price: 10, source: "测试行情", fetchedAt: instant("06:24:01"), minuteCandles: ["14:24", "14:32", "14:33"].map(bar) };

test("14:24:01 cannot evaluate later CN minutes or confirm a 14:32 signal, even after reconnect", () => {
  const series = inspectMinuteSignals(snapshot, "CN");
  assert.deepEqual(series.evaluatedBars, [{ date, time: "14:24", provisional: true }]);
  const read = (time, provisional) => parseSignalObservations([{ stockKey: "600410", period: "1m", source: "测试行情",
    observedAt: snapshot.fetchedAt, bars: [{ date, time, provisional, signal: null }] }], instant("06:51:00"));
  assert.equal(read("14:32", false), null);
  assert.equal(read("14:32", true), null);
  assert.equal(read("14:25", false), null);
  assert.equal(read("14:25", true).length, 1);
});

test("fallback minutes use their true observation time but cannot convert a pre-close quote to a final close", () => {
  const at = instant("06:32:03");
  const gap = inspectMinuteSignals({ ...snapshot, minuteFetchedAt: at }, "CN");
  assert.equal(gap.minuteIssue, "gap");
  assert.deepEqual(gap.evaluatedBars, []);
  const updated = inspectMinuteSignals({ ...snapshot, minuteFetchedAt: at, minuteCandles: ["14:31", "14:32", "14:33"].map(bar) }, "CN");
  assert.equal(updated.observedAt, instant("06:32:03"));
  assert.equal(updated.evaluatedBars[1].provisional, false);
  assert.equal(updated.evaluatedBars[2].provisional, true);
  const close = { ...snapshot, time: "15:00:00", minuteFetchedAt: instant("07:00:04"), minuteCandles: [bar("15:00")] };
  assert.equal(inspectMinuteSignals(close, "CN").closed, false);
  assert.equal(inspectMinuteSignals({ ...close, fetchedAt: instant("07:00:01") }, "CN").closed, true);
});

test("CN lunch and the single 15:00 auction print are not outages", () => {
  const auction = inspectMinuteSignals({ ...snapshot, time: "14:59:59", fetchedAt: instant("06:59:59"),
    minuteCandles: ["14:56", "14:57"].map(bar) }, "CN");
  assert.equal(auction.minuteIssue, undefined);
  assert.equal(auction.evaluatedBars.length, 2);
  assert.equal(auction.evaluatedBars.at(-1).provisional, true);
  for (const labels of [["11:29", "11:30", "13:01"], ["14:56", "14:57", "15:00"]]) {
    const data = inspectMinuteSignals({ ...snapshot, fetchedAt: instant("07:00:04"),
      time: labels.at(-1) + ":00", minuteCandles: labels.map(bar) }, "CN");
    assert.equal(data.evaluatedBars.length, 3);
    assert.equal(data.minuteIssue, undefined);
  }
});
