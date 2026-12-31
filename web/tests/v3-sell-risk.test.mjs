import assert from "node:assert/strict";
import test from "node:test";
import { calculateIndicators, formatGuide } from "../app/lib/market.ts";
import { collectGuideSignals, resolveGuideExit } from "../app/lib/research.ts";
import { calculateV3Guides, v3BenchmarkIssue } from "../app/lib/signalGuideV3.ts";
import { v3SellRiskStudy, v3SellUpgrades } from "../app/lib/v3SellRisk.ts";

function bars(length = 35) {
  return Array.from({ length }, (_, i) => ({
    date: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10), time: "",
    open: 100, high: 101, low: 99, close: 100, volume: 1000, amount: 100000, adjustedAmount: 100000,
  }));
}

test("all-candidates requires the same two final benchmark closes as daily V3", () => {
  const daily = bars(), benchmark = bars(), v = calculateIndicators(daily);
  v.rsi.splice(19, 3, 29, 31, 33);
  v.macdHist.splice(19, 3, 0, 1, 2);
  for (const study of ["daily", "all-candidates"]) {
    const run = series => calculateV3Guides(daily, v, series, study);
    assert.equal(formatGuide(run(benchmark)[20]), "B3");
    assert.equal(v3BenchmarkIssue(run([])[20]), "missing");
    for (const index of [0, 20]) {
      for (const [issue, input] of [
        ["missing", benchmark.filter((_, i) => i !== index)],
        ["missing", benchmark.map((bar, i) => i === index ? { ...bar, close: Infinity } : bar)],
        ["provisional", benchmark.map((bar, i) => i === index ? { ...bar, provisional: true } : bar)],
      ]) {
        const guides = run(input);
        assert.equal(formatGuide(guides[20]), "b2");
        assert.equal(v3BenchmarkIssue(guides[20]), issue);
        assert.equal(formatGuide(guides[21]), "B3");
        assert.equal(v3BenchmarkIssue(guides[21]), null);
      }
    }
  }
  daily[19].provisional = true;
  const forming = calculateV3Guides(daily, v, benchmark, "all-candidates")[20];
  assert.equal(formatGuide(forming), "b2");
  assert.equal(v3BenchmarkIssue(forming), null);
});

function breakdown() {
  const daily = bars();
  daily[20].close = 99.5;
  Object.assign(daily[21], { close: 98, low: 97, volume: 1500 });
  Object.assign(daily[22], { close: 96, low: 95, volume: 2000 });
  Object.assign(daily[23], { close: 94, low: 93, volume: 2400 });
  return daily;
}
const v3 = daily => calculateIndicators(daily, { version: "v3" }).guidePoints;

test("the first S2 escalation is append-only, neither an exit nor a cooldown reset", () => {
  const daily = breakdown(), guides = v3(daily);
  const initial = v3(daily.slice(0, 21));
  assert.equal(formatGuide(initial[20]), "S2");
  assert.deepEqual(guides.slice(0, 21), initial);
  const before = structuredClone(guides);
  const { rows, upgrades } = v3SellRiskStudy(daily, guides);
  assert.deepEqual(upgrades, [{ sourceIndex: 20, sourceDate: daily[20].date,
    index: 21, date: daily[21].date, close: 98, brokenLow: 99, volumeRatio: 1.5 }]);
  assert.deepEqual(rows.map(row => row.alerts), [1, 1, 1]);
  assert.equal(rows[2].samples, 1);
  assert.equal(rows[2].touchRate, 100);
  const oneBar = v3SellRiskStudy(daily, guides, 1).rows;
  assert.equal(oneBar[0].touchRate, 0);
  assert.equal(oneBar[2].touchRate, 100);
  assert.ok(Math.abs(oneBar[2].meanMove + 4) < 1e-10);
  assert.deepEqual(guides, before);
  assert.deepEqual(collectGuideSignals(guides).filter(s => s.guide.type === "sell").map(s => s.index), [20, 23]);
  assert.equal(formatGuide(guides[23]), "强S3");
  const exit = resolveGuideExit(daily, 20, 10, "buy", { market: "US", exitRule: "sell-signal" }, guides);
  assert.equal(exit.index, 24);
  for (let n = 21; n <= daily.length; n++) {
    const prefix = daily.slice(0, n);
    assert.deepEqual(v3SellUpgrades(prefix, v3(prefix)), upgrades.filter(row => row.index < n));
  }
});

test("upgrades respect the first provisional bar, split units and the original event date", () => {
  const daily = breakdown();
  daily[21].volume--;
  const guides = v3(daily);
  assert.equal(v3SellUpgrades(daily, guides)[0].index, 22);
  assert.deepEqual(v3SellUpgrades(daily, guides, daily[21].date), []);
  daily[21].provisional = true;
  const incomplete = v3SellRiskStudy(daily, guides);
  assert.equal(incomplete.sessions, 21);
  assert.equal(incomplete.rows[0].samples, 0);
  assert.equal(incomplete.rows[0].touchLift, null);
  assert.deepEqual(incomplete.upgrades, []);
  daily[21].provisional = false;
  daily[21].splitRatio = 2;
  assert.deepEqual(v3SellUpgrades(daily, v3(daily)), []);
  daily[21].volume = 3000;
  assert.equal(v3SellUpgrades(daily, v3(daily))[0].volumeRatio, 1.5);
});

test("risk increments weight each alert against its own year, including ordinary and event windows", () => {
  const daily = bars(6), dates = ["2024-12-27", "2024-12-30", "2024-12-31", "2025-01-02", "2025-01-03", "2025-01-06"];
  daily.forEach((bar, i) => Object.assign(bar, { date: dates[i], high: 107,
    low: [99, 95, 98, 95, 94, 94][i], close: [100, 105, 100, 95, 105, 106][i] }));
  const weak = { type: "sell", confidence: "risk", setup: "动能转弱", score: 2 };
  const strong = { ...weak, setup: "放量破位", score: 3 };
  const guides = [weak, { ...weak, confidence: "watch" }, strong, weak, null, strong];
  const { rows: [s2, s3, upgrade] } = v3SellRiskStudy(daily, guides, 1);
  assert.equal(s2.alerts, 2);
  assert.equal(s2.per100Bars, 200 / 6);
  assert.equal(s2.touchRate, 100);
  assert.equal(s2.riseRate, 100);
  assert.ok(Math.abs(s2.touchLift - 100 / 6) < 1e-10);
  assert.ok(Math.abs(s2.riseLift - 100 / 3) < 1e-10);
  assert.equal(s3.alerts, 2);
  assert.equal(s3.samples, 1);
  assert.equal(s3.downRate, 100);
  assert.ok(Math.abs(s3.riseLift + 100 / 3) < 1e-10);
  assert.equal(upgrade.meanMove, null);
  daily[1].volume = 0;
  daily[4].close = NaN;
  assert.equal(v3SellRiskStudy(daily, guides, 1).rows[0].samples, 0);
  assert.equal(v3SellRiskStudy([], []).rows[0].per100Bars, null);
  assert.throws(() => v3SellRiskStudy(daily, guides, 0), RangeError);
});
