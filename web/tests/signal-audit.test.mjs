import assert from "node:assert/strict";
import test from "node:test";
import { backtestGuideSignals } from "../app/lib/research.ts";
import { signalAuditLines } from "../app/lib/signalAudit.ts";
import { dailySignalSamples } from "../app/lib/signalPerformance.ts";

const sell = { type: "sell", score: 2, setup: "动能转弱", confidence: "risk", reasons: [] };
const buy = { type: "buy", score: 3, confidence: "confirmed", reasons: [] };
const series = count => Array.from({ length: count }, (_, i) => ({
  date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
  open: 100, high: 101, low: 99, close: 100, volume: 1000, amount: 100000,
}));
const run = (bars, guidePoints, options) => backtestGuideSignals(bars, { guidePoints }, [10], options);

// Frozen windows from the 2026-12-31 cross-market study. Supply the known signal
// at t=0 so these two fixtures test path and execution logic without a warm-up.
const unpack = rows => rows.map(([date, open, high, low, close, volume, amount]) =>
  ({ date, open, high, low, close, volume, amount }));

test("金风科技 2026-01-15 remains in all S paths when the next open is blocked", () => {
  const bars = unpack([
    ["2026-01-15",30.0983,31.3165,29.7517,29.7517,180717032,5515935609.219999],
    ["2026-01-16",26.7805,26.7805,26.7805,26.7805,69043500,1866936240],
    ["2026-01-19",24.1064,28.2364,24.1064,27.4341,711645193,18661116074.92],
    ["2026-01-20",26.6715,27.0677,25.4038,25.8099,499095375,13222284220.890001],
    ["2026-01-21",25.691,26.3249,25.1364,25.2057,333692997,8621792809.599998],
    ["2026-01-22",25.384,26.929,25.0968,26.6319,430490807,11305764820.72],
    ["2026-01-23",27.4242,29.2961,27.4242,29.2961,348966174,9992646394.380001],
    ["2026-01-26",29.5041,30.237,27.7412,28.1274,576971449,16837469309.66],
    ["2026-01-27",27.969,29.207,27.8204,28.3156,340380657,9735737741.83],
    ["2026-01-28",28.0383,28.484,26.9885,27.4441,308117957,8629613680.38],
    ["2026-01-29",27.2163,28.1968,26.5527,26.6418,289889354,7947316638.88],
  ]);
  const result = run(bars, [sell], { market: "CN", code: "sz002202", ruleVersion: "v3" });
  const path = result.pathAudit.sell;
  assert.equal(result.directions.sell.horizons[0].samples, 0);
  assert.equal(result.directions.sell.horizons[0].limitBlockedEntries, 1);
  assert.equal(path.complete, 1);
  assert.equal(path.skippedTouched, 1);
  assert.equal(path.worst.low, 24.1064);
  assert.equal(path.averageGap.toFixed(2), "-9.99");
  assert.equal(path.worst.move.toFixed(2), "-18.97");
  assert.equal(path.recovered, 0);
  assert.equal(path.averageRecoveryBars, null);
  assert.match(signalAuditLines(result.pathAudit).join(" "), /最低价 24.1064（-18.97%，未能减仓）/);
});

test("CVS 2024-11-05 compares close-to-close with the same signal's executable net result", () => {
  const bars = unpack([
    ["2024-11-05",50.70781947,51.49867537,50.53103992,51.48937118,11114958,611741000],
    ["2024-11-06",57.40683415,58.92341664,56.58806569,57.32309647,29141143,1797040000],
    ["2024-11-07",57.02536248,57.39752996,53.08969136,53.09899554,22292301,1305620000],
    ["2024-11-08",53.21064579,53.29438347,51.59171724,51.67545492,13650265,768436000],
    ["2024-11-11",51.71267167,52.50352757,51.32189582,51.92666797,11570603,646338000],
    ["2024-11-12",51.74988842,51.74988842,49.78670495,50.27052268,15970304,863575000],
    ["2024-11-13",50.14026406,50.8287739,49.94487613,50.49382317,8050497,437054000],
    ["2024-11-14",50.26121849,51.34980838,50.1123515,51.25676651,8792255,481571000],
    ["2024-11-15",51.16372464,51.22885394,49.04236999,49.48897096,16695404,889952000],
    ["2024-11-18",49.99139707,52.82917412,49.73087983,52.14996846,18703757,1043570000],
    ["2024-11-19",51.70336748,52.76404481,51.43354606,51.88945123,12128488,677386000],
  ]);
  const result = run(bars, [buy], { market: "US", costModel: "liquidity" });
  const { worstReversal, closePositive, positiveToNonpositive } = result.pathAudit.buy;
  assert.equal(closePositive, 1);
  assert.equal(positiveToNonpositive, 1);
  assert.equal(worstReversal.closeMove, dailySignalSamples(bars, [buy], "US")[0].outcome.returnPct);
  assert.equal(worstReversal.closeMove.toFixed(2), "0.78");
  assert.equal(worstReversal.openingGap.toFixed(2), "11.49");
  assert.equal(worstReversal.net.toFixed(2), "-9.88");
  assert.equal(result.horizons[0].worstAdverseMove.toFixed(2), "-14.57");
  assert.match(signalAuditLines(result.pathAudit).join(" "), /收盘涨而净收益 ≤ 0 为 1\/1/);
});

test("S recovery uses the first close back at the signal after the first touch within ten bars", () => {
  const bars = series(12);
  bars[2].low = 95;
  assert.equal(run(bars, [sell]).pathAudit.sell.averageRecoveryBars, 0);
  for (let i = 2; i <= 4; i++) Object.assign(bars[i], { low: 94, close: 98 });
  const recovered = run(bars, [sell]).pathAudit.sell;
  assert.equal(recovered.touched, 1);
  assert.equal(recovered.averageRecoveryBars, 3);
  for (let i = 5; i <= 10; i++) Object.assign(bars[i], { low: 94, close: 98 });
  assert.equal(run(bars, [sell]).pathAudit.sell.recovered, 0);
  bars[9].volume = 0;
  assert.equal(run(bars, [sell]).pathAudit.sell.invalid, 1);
  bars[2].provisional = true;
  const pending = run(bars, [sell, null, null, sell]).pathAudit.sell;
  assert.equal(pending.total, 1);
  assert.equal(pending.gapSamples, 1);
  assert.equal(pending.pending, 1);
  assert.equal(pending.worst, null);
});

test("B pairs exclude no-fill, open and incomplete paths while allowing exactly zero net", () => {
  const bars = series(24);
  bars[1].open = 101;
  bars[10].close = 101;
  bars[12].open = 110;
  bars[12].high = 110;
  bars[21].close = 101;
  const guides = new Array(24).fill(null);
  guides[0] = guides[11] = guides[22] = buy;
  let result = run(bars, guides, { roundTripCostPct: 0 });
  const { total, closeSamples, paired, closePositive, positiveToNonpositive } = result.pathAudit.buy;
  assert.deepEqual([total, closeSamples, paired, closePositive, positiveToNonpositive], [3, 2, 1, 1, 1]);
  assert.equal(result.pathAudit.buy.worstReversal.net, 0);
  bars[9].close = NaN;
  result = run(bars, guides);
  assert.equal(result.pathAudit.buy.paired, 0);
  assert.equal(result.pathAudit.buy.closeSamples, 1);
  assert.equal(result.pathAudit.buy.worstReversal, null);
});

test("S2 escalations and unverified b are evidence only and respect the finalized cutoff", () => {
  const bars = series(25);
  Object.assign(bars[11], { low: 96, close: 97, volume: 1900 });
  const guides = new Array(25).fill(null);
  guides[2] = { ...buy, confidence: "watch", benchmarkIssue: "provisional" };
  guides[10] = sell;
  const result = run(bars, guides, { ruleVersion: "v3" });
  const { risk, watch } = result.pathAudit;
  assert.equal(result.totalSignals, 1);
  assert.equal(watch.unverified, 1);
  assert.equal(risk.lastUpgrade.sourceDate, bars[10].date);
  assert.equal(risk.lastUpgrade.date, bars[11].date);
  assert.deepEqual(risk.rows.map(row => row.alerts), [1, 0, 1]);
  const text = signalAuditLines(result.pathAudit).join(" ");
  assert.match(text, /S2 升级 完整 1\/1/);
  assert.match(text, /触跌率.*增量/);
  guides[2].benchmarkIssue = "missing";
  assert.deepEqual(run(bars, guides, { ruleVersion: "v3" }).pathAudit, result.pathAudit);
  bars[11].provisional = true;
  assert.equal(run(bars, guides, { ruleVersion: "v3" }).pathAudit.risk.lastUpgrade, null);
});
