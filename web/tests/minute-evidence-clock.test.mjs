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
  const updated = inspectMinuteSignals({ ...snapshot, minuteFetchedAt: instant("06:32:03") }, "CN");
  assert.equal(updated.observedAt, instant("06:32:03"));
  assert.equal(updated.evaluatedBars[1].provisional, false);
  assert.equal(updated.evaluatedBars[2].provisional, true);
  const close = { ...snapshot, time: "15:00:00", minuteFetchedAt: instant("07:00:04"), minuteCandles: [bar("15:00")] };
  assert.equal(inspectMinuteSignals(close, "CN").closed, false);
  assert.equal(inspectMinuteSignals({ ...close, fetchedAt: instant("07:00:01") }, "CN").closed, true);
});
