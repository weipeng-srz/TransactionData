import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  backtestGuideSignals, estimateLiquidityRoundTripCostPct, isGuideEntryTradable, resolveGuideExit,
} from "../app/lib/research.ts";

const day = (date, price = 100) => ({
  date, open: price, close: price, high: price, low: price, volume: 100_000,
  amount: price * 100_000, adjustedAmount: price * 100_000,
});
const sequence = dates => dates.map(date => day(date));
const buy = { type: "buy", score: 3 };
const sell = { type: "sell", score: 3 };
const study = (bars, guides = [buy], options = {}, horizon = 2) =>
  backtestGuideSignals(bars, { guidePoints: guides }, [horizon], { market: "CN", roundTripCostPct: 0, ...options });
const result = (...args) => study(...args).directions.buy.horizons[0];

test("CN near-limit checks include equality on both sides for entry and exit, including adjusted quotes", () => {
  for (const [code, name, limit] of [["600000", "", 9.8], ["600000", "*ST样本", 4.8], ["300001", "", 19.8], ["920001", "", 29.8]]) {
    for (const base of [5, 15]) for (const sign of [1, -1]) for (const delta of [-0.01, -0.0001, 0, 0.01]) {
      const price = Number((base * (1 + sign * limit / 100) + sign * delta).toFixed(4));
      const bars = [day("2026-01-05", base), day("2026-01-06", base), day("2026-01-07", price), day("2026-01-08", price)];
      const options = { code, name, market: "CN" };
      const order = sign === 1 ? "buy" : "sell";
      const opposite = sign === 1 ? "sell" : "buy";
      assert.equal(isGuideEntryTradable(bars, 2, order, options), delta < 0);
      assert.equal(isGuideEntryTradable(bars, 2, opposite, options), true);
      assert.equal(resolveGuideExit(bars, 0, 2, opposite, options).index, delta < 0 ? 2 : 3);
      assert.equal(isGuideEntryTradable(bars, 2, order, { market: "US" }), true);
    }
  }
});

test("a missing session is counted from signal to actual exit, with a separate sensitivity excluding gaps", () => {
  const bars = sequence(["2026-01-05", "2026-01-07", "2026-01-08", "2026-01-09", "2026-01-12", "2026-01-13"]);
  bars[2].close = bars[2].high = 103;
  bars[5].close = bars[5].low = 98;
  const benchmark = [day("2026-01-06"), ...bars];
  const guides = [buy, null, null, buy];
  const h = result(bars, guides, { benchmark });
  assert.equal(h.samples, 2);
  assert.equal(h.gapSamples, 1);
  assert.equal(h.benchmarkGapSamples, 1);
  assert.equal(h.unknownCalendarSamples, 0);
  assert.ok(Math.abs(h.averageReturnExGaps + 2) < 1e-9);
  assert.ok(Math.abs(h.averageReturn - 0.5) < 1e-9);
  assert.equal(result(bars, guides).gapSamples, 1, "a maintained calendar works without a benchmark");
  const suspension = result(bars, guides, { suspendedDates: ["2026-01-06"], benchmark });
  assert.equal(suspension.suspendedEntries, 1);
  assert.equal(suspension.blockedEntries, 1);
  assert.equal(suspension.samples, 1);
  assert.equal(suspension.gapSamples, 0);
  const holiday = sequence(["2026-01-16", "2026-01-20", "2026-01-21"]);
  assert.equal(result(holiday, [buy], { market: "US" }).gapSamples, 0);
});

test("unknown calendars do not turn weekdays into missing sessions without separate evidence", () => {
  const bars = sequence(["2024-01-02", "2024-01-04", "2024-01-05"]);
  const unknown = result(bars);
  assert.equal(unknown.gapSamples, 0);
  assert.equal(unknown.unknownCalendarSamples, 1);
  const other = day("2024-01-03");
  const evidence = result(bars, [buy], { benchmark: [other] });
  assert.equal(evidence.unknownCalendarSamples, 1);
  assert.equal(evidence.benchmarkGapSamples, 1);
  assert.equal(evidence.averageReturnExGaps, null);
  other.provisional = true;
  assert.equal(result(bars, [buy], { benchmark: [other] }).gapSamples, 0);
});

test("zero volume is not proof of suspension, and a bad placeholder cannot invent an adverse excursion", () => {
  const bars = sequence(["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]);
  bars[2].volume = bars[2].low = 0;
  const h = result(bars);
  assert.equal(h.delayedExits, 1);
  assert.equal(h.invalidSamples, 1);
  assert.equal(h.gapSamples, 1);
  assert.equal(h.suspendedSamples, 0);
  assert.equal(h.worstAdverseMove, 0);
  const known = result(bars, [buy], { suspendedDates: [bars[2].date] });
  assert.equal(known.suspendedSamples, 1);
  assert.equal(known.gapSamples, 0);
  bars[1].volume = 0;
  const invalid = result(bars);
  assert.equal(invalid.invalidEntries, 1);
  assert.equal(invalid.suspendedEntries, 0);
  assert.equal(invalid.blockedEntries, 1);
  assert.equal(invalid.noNextOpen, 0);
});

test("no next open, blocked entry, immature and unfilled exits have separate counts", () => {
  const bars = sequence(["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"]);
  bars[1].open = 109.8;
  const guides = [buy, null, null, buy, sell];
  const all = study(bars, guides, {}, 10);
  const h = all.horizons[0];
  assert.equal(h.noNextOpen, 1);
  assert.equal(h.limitBlockedEntries, 1);
  assert.equal(h.pendingExits, 1);
  assert.equal(h.immatureExits, 1);
  assert.equal(h.samples + h.pendingExits + h.noNextOpen + h.blockedEntries, all.totalSignals);
  assert.equal(all.skippedSignals, 2);
  bars[1].open = 100;
  bars[2].volume = bars[3].volume = bars[4].volume = 0;
  const blocked = result(bars, [buy, sell], { exitRule: "sell-signal" }, 10);
  assert.equal(blocked.pendingExits, 1);
  assert.equal(blocked.immatureExits, 0, "an earlier S already made the position due");
});

test("benchmark coverage counts only matching valid execution endpoints and gives entry precedence", () => {
  const bars = sequence(["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09", "2026-01-12"]);
  const guides = [buy, null, null, buy];
  bars[2].close = bars[2].high = 102;
  bars[5].close = bars[5].low = 97;
  const benchmark = bars.map(row => day(row.date));
  benchmark[5].close = 0;
  const first = result(bars, guides, { benchmark });
  assert.equal(first.benchmarkSamples, 1);
  assert.equal(first.missingBenchmarkExit, 1);
  assert.ok(first.averageExcessReturn > 0);
  benchmark[5].close = 100;
  benchmark[1].provisional = true;
  const second = result(bars, guides, { benchmark });
  assert.equal(second.missingBenchmarkEntry, 1);
  assert.ok(second.averageExcessReturn < 0);
  const absent = result(bars, guides);
  assert.equal(absent.benchmarkSamples, 0);
  assert.equal(absent.missingBenchmarkEntry, 2);
  assert.equal(absent.missingBenchmarkExit, 0);
  assert.equal(absent.averageExcessReturn, null);
});

test("market fee overrides and participation use only the signal day's cash basis", () => {
  const bars = sequence(["2026-01-05", "2026-01-06", "2026-01-07"]);
  Object.assign(bars[0], { amount: 1e9, amountOutOfRange: true, rawClose: 80 });
  const options = { market: "US", marketRoundTripCostPct: { US: 0.1, CN: 0.5 }, costModel: "liquidity", maxParticipationPct: 1 };
  const h = result(bars, [buy], options);
  assert.equal(h.samples, 1);
  assert.equal(h.averageCostPct, 0.25);
  assert.equal(h.amountOutOfRangeSamples, 1);
  assert.equal(h.amountProxySamples, 1);
  assert.equal(bars[0].amount, 1e9);
  bars[1].amount = bars[1].volume = 1;
  assert.equal(result(bars, [buy], options).averageCostPct, h.averageCostPct);
  const blocked = result(bars, [buy], { ...options, maxParticipationPct: 0.99 });
  assert.equal(blocked.capacityBlockedEntries, 1);
  assert.equal(blocked.samples, 0);
  assert.equal(isGuideEntryTradable(bars, 1, "buy", { ...options, maxParticipationPct: 0.99 }), false);
  assert.equal(study(bars, [buy], { ...options, market: "CN" }).roundTripCostPct, 0.5);
  assert.equal(study(bars).maxParticipationPct, null);
  delete bars[0].rawClose;
  assert.equal(result(bars, [buy], options).capacityBlockedEntries, 1);
  assert.equal(estimateLiquidityRoundTripCostPct(bars[0], 80_000, 0.1), 0.85);
});

test("recent labels require independent signal dates and positive evidence beyond the best event", () => {
  const bars = Array.from({ length: 24 }, (_, i) => day(new Date(Date.UTC(2026, 0, 5 + i)).toISOString().slice(0, 10)));
  const guides = bars.map((_, i) => i % 3 === 0 ? buy : null);
  const evaluate = () => study(bars, guides, { market: "US" }).recent;
  for (let i = 2; i < bars.length; i += 3) bars[i].close = bars[i].low = 99;
  bars[2].close = bars[2].high = 120;
  const recent = evaluate();
  const h = recent.buy.horizons[0];
  assert.equal(h.signalDays, 8);
  assert.ok(h.averageReturn > 0 && h.medianReturn < 0 && h.averageReturnExBest < 0);
  assert.equal(recent.status, "watch");
  assert.match(recent.label, /最佳一笔/);
  bars[5].close = bars[5].high = 120;
  assert.ok(evaluate().buy.horizons[0].averageReturnExBest > 0, "remove only one tied best trade");
  assert.equal(evaluate().status, "watch", "median remains negative");
  for (const bar of bars) bar.date = "2026-01-05";
  assert.equal(evaluate().buy.horizons[0].signalDays, 1);
  assert.equal(evaluate().status, "insufficient");
  assert.equal(result(bars, [buy], { market: "US" }).averageReturnExBest, null);
});

test("v1 replay preserves the pre-change near-limit result, fields and labels byte for byte", () => {
  const bars = Array.from({ length: 44 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 5 + i)).toISOString().slice(0, 10), open: i === 1 ? 16.47 : 15,
    high: 17, low: 14, close: i % 4 === 2 ? 15.8 : 15, volume: 10000, amount: 170000, adjustedAmount: 170000,
  }));
  const guidePoints = bars.map((_, i) => i % 4 === 0 ? buy : null);
  const legacy = backtestGuideSignals(bars, { guidePoints }, [2, 10], { market: "CN", costModel: "liquidity", benchmark: bars, legacyV1: true });
  assert.equal(createHash("sha256").update(JSON.stringify(legacy)).digest("hex"), "50975646d8847d7b537c27d554f36e69829fce6dc022061ea76034998c925793");
});
