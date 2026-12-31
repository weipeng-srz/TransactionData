import assert from "node:assert/strict";
import test from "node:test";
import { dailySignalSamples, observedPath, summarizeSignalPerformance } from "../app/lib/signalPerformance.ts";
import { minuteSignalSamples } from "../app/lib/minuteSignalPerformance.ts";
import { parseReplayQuotes, replayEvents, replayHeader } from "../app/lib/minuteReplay.ts";
import { buildResearchReport } from "../app/lib/research.ts";

const date = "2026-12-22";
const stockKey = "600410";
const stamp = time => new Date(date + "T" + time + "+08:00").toISOString();
const confirm = {
  stockKey, timelineKey: date + "|14:24|" + stockKey,
  record: {
    period: "1m", time: "14:50", date, side: "B", score: 5, state: "withdrawn",
    firstConfirmedAt: stamp("14:50:58"),
    changes: [
      { from: "", ruleVersion: "test-v1", to: "B4 已确认", at: stamp("14:50:58"), availableAt: stamp("14:50:59"), receivedAt: stamp("14:51:00"), price: 95 },
      { from: "B4 已确认", to: "B5 已确认", at: stamp("14:51:05") },
      { from: "B5 已确认", to: "B5 已撤销", at: stamp("14:52:01") },
    ],
  },
};
const events = replayEvents([confirm]).events;
function book(time, mid, receipt = time, industry = "待核对", volatility = "高") {
  return [stockKey, date, time, receipt, mid - 0.1, 200, mid + 0.1, 200,
    "交易", 115, 85, 1, 0, industry, volatility].join(",");
}
const quotes = parseReplayQuotes([replayHeader,
  book("14:25:00", 90), book("14:50:57", 91, "14:50:59", "软件", "低"),
  book("14:50:59", 92, "14:51:00"), book("14:51:00", 93),
  ...[100, 110, 99, 101, 101, 102].map((mid, idx) => book("14:" + (51 + idx) + ":01", mid)),
].join("\n"));

test("late B4 starts strictly after arrival, preserves original score and prior labels across withdrawal", () => {
  const { samples } = minuteSignalSamples([...events, ...events].reverse(), [...quotes].reverse(), 5);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].score, 4);
  assert.equal(samples[0].industry, "软件");
  assert.equal(samples[0].volatility, "低");
  assert.ok(Math.abs(samples[0].outcome.returnPct - 2) < 1e-9);
  assert.ok(Math.abs(samples[0].outcome.drawdownPct + 10) < 1e-9);
  const laterOnly = minuteSignalSamples(events, quotes.slice(-6), 5).samples[0];
  assert.equal(laterOnly.industry, "");
  assert.equal(laterOnly.volatility, "");
  assert.deepEqual(laterOnly.outcome, samples[0].outcome);
});

test("unverified timing, one-sided quotes, gaps and unfinished windows do not generate a zero return", () => {
  assert.deepEqual(minuteSignalSamples([], [], 5), { samples: [], estimated: 0 });
  assert.deepEqual(minuteSignalSamples([{ ...events[0], estimated: true }], quotes, 5), { samples: [], estimated: 1 });
  assert.equal(minuteSignalSamples(events, quotes, 15).samples[0].outcome, null);
  for (const book of [[], quotes.filter(q => q.time !== "14:53:01"),
    quotes.map(q => q.time === "14:53:01" ? { ...q, ask: null } : q),
    quotes.map(q => q.time === "14:54:01" ? { ...q, status: "halted" } : q)]) {
    const { samples } = minuteSignalSamples(events, book, 5);
    const [group] = summarizeSignalPerformance(samples, "industry");
    assert.equal(group.total, 1);
    assert.deepEqual(group.all, { count: 0, mean: null, winRate: null, worstDrawdown: null });
    assert.equal(group.brier, null);
  }
});

const sample = (day, endDate, move = 1) => ({
  date: day, market: "CN", score: 3, industry: "汽车", volatility: "高",
  outcome: { endDate, returnPct: move, drawdownPct: -3 },
});
test("rolling forecasts embargo overlapping outcomes and same-day results, independently by market, score and tag", () => {
  const earlier = Array.from({ length: 5 }, () => sample("2026-12-01", "2026-12-03"));
  const overlapping = sample("2026-12-02", "2026-12-08", -1);
  const sameDay = sample("2026-12-03", "2026-12-04", -1);
  const testCase = sample("2026-12-04", "2026-12-09", -1);
  const other = [
    { ...testCase, market: "US" }, { ...testCase, score: 4 }, { ...testCase, score: 5 },
    { ...testCase, industry: "软件", volatility: "低" },
  ];
  for (const dimension of ["industry", "volatility"]) {
    const groups = summarizeSignalPerformance([testCase, sameDay, overlapping, ...earlier, ...other], dimension);
    assert.equal(groups.length, 5);
    const result = groups.find(row => row.total === 8);
    assert.equal(result.validation.count, 1);
    assert.equal(result.validation.mean, -1);
    assert.equal(result.validation.winRate, 0);
    assert.equal(result.all.winRate, 62.5);
    assert.equal(result.brier, 1);
    assert.ok(groups.filter(row => row !== result).every(row => row.brier == null));
  }
});

test("rolling calibration retains at most the last 20 settled outcomes", () => {
  const samples = [
    sample("2026-12-01", "2026-12-02", -1),
    ...Array.from({ length: 20 }, () => sample("2026-12-02", "2026-12-03")),
    sample("2026-12-04", "2026-12-07"),
  ];
  const [result] = summarizeSignalPerformance(samples, "score");
  assert.equal(result.validation.count, 1);
  assert.equal(result.brier, 0);
});

test("boundary ties share the remaining weight and are invariant to input order", () => {
  const tied = Array.from({ length: 10 }, (_, i) => sample("2026-12-01", "2026-12-03", i < 3 ? 0.1 : -0.2));
  const recent = Array.from({ length: 17 }, () => sample("2026-12-01", "2026-12-04", 0.3));
  const rows = [
    sample("2026-12-01", "2026-12-02", -2), ...tied, ...recent,
    sample("2026-12-01", "2026-12-07", -3), // settles on the forecast date
    sample("2026-12-01", "2026-12-08", 2), // still open
    sample("2026-12-07", "2026-12-09", 1),
    sample("2026-12-07", "2026-12-10", -1),
  ];
  const [result] = summarizeSignalPerformance(rows, "score");
  const probability = (17 + 3 * 3 / 10) / 20;
  assert.equal(result.validation.count, 2);
  assert.ok(Math.abs(result.brier - (probability ** 2 + (1 - probability) ** 2) / 2) < 1e-12);
  for (const reordered of [rows.toReversed(), rows.slice(5).concat(rows.slice(0, 5))]) {
    assert.deepEqual(summarizeSignalPerformance(reordered, "score"), [result]);
  }
});

test("one settlement day can fill the entire window without favoring a subset", () => {
  const ties = Array.from({ length: 25 }, (_, i) => sample("2026-12-01", "2026-12-01", i < 10 ? 1 : 0));
  const target = sample("2026-12-02", "2026-12-02", -1);
  const [result] = summarizeSignalPerformance([...ties, target], "score");
  assert.equal(result.validation.count, 1);
  assert.equal(result.brier, (10 / 25) ** 2);
  assert.deepEqual(summarizeSignalPerformance([target, ...ties.toReversed()], "score"), [result]);
});

test("daily B6+ preserves raw scores and reconciles completed and excluded paths", () => {
  const bars = Array.from({ length: 50 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 9, i + 1)).toISOString().slice(0, 10),
    volume: 20, close: 100 + i,
  }));
  const guides = bars.map((_, i) => {
    if (i === 0) return { type: "buy", score: 2 };
    if (i === 4) return { type: "buy", score: 6, confidence: "watch" };
    if (i === 5) return { type: "buy", score: 6 };
    if (i === 6) return { type: "buy", score: 8 }; // same-direction cooldown
    if (i === 16) return { type: "buy", score: 7 };
    if (i === 27) return { type: "buy", score: 9 };
    if (i === 38) return { type: "buy", score: 5 };
    if (i === 41) return { type: "buy", score: 6 };
    return null;
  });
  bars[17].volume = 0;
  bars[29].close = NaN;
  const rows = dailySignalSamples(bars, guides, "CN");
  assert.deepEqual(rows.map(row => row.score), [6, 7, 9, 5, 6]);
  const groups = summarizeSignalPerformance(rows, "score");
  assert.deepEqual(groups.map(row => [row.name, row.total, row.all.count]), [["A 股 B5", 1, 1], ["A 股 B6+", 4, 1]]);
  assert.deepEqual(groups[1].missing, { unfinished: 1, provisional: 0, volume: 1, close: 1, date: 0 });
  assert.equal(groups[1].validation.count, 0);
  assert.equal(groups[1].brier, null);
  bars[49].provisional = true;
  assert.equal(dailySignalSamples(bars, guides, "CN").at(-1).dailyIssue, "provisional");
  assert.deepEqual(minuteSignalSamples([{ ...events[0], score: 6 }], quotes, 5).samples, []);
});

test("daily windows require ten finalized bars, use trailing volatility, and exclude watch points", () => {
  const rows = Array.from({ length: 31 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 10, i + 1)).toISOString().slice(0, 10),
    volume: 20, close: i <= 20 ? 10 : 11,
  }));
  const guides = rows.map((_, i) => i === 20 ? { type: "buy", score: 5 }
    : i === 10 ? { type: "buy", score: 3, confidence: "watch" } : null);
  const [result] = dailySignalSamples(rows, guides, "US");
  assert.equal(result.market, "US");
  assert.equal(result.score, 5);
  assert.equal(result.volatility, "波动 < 2%");
  assert.ok(Math.abs(result.outcome.returnPct - 10) < 1e-9);
  rows[22].provisional = true;
  assert.equal(dailySignalSamples(rows, guides, "US")[0].outcome, null);
  rows[20].provisional = true;
  assert.deepEqual(dailySignalSamples(rows, guides, "US"), []);
  assert.equal(observedPath([1, 0, 1], date), null);
});

test("minute chart reports identify daily validation and suppress unverified prices", () => {
  const report = buildResearchReport({
    timeframe: "1m", candles: [], code: stockKey, priceBasis: "复权待核验",
    backtest: { totalSignals: 23, roundTripCostPct: 0.25 },
    financialDataset: { analysis: {} }, newsDataset: { summary: { averageScore: 0 }, items: [] },
  });
  assert.match(report, /只验证日 K/);
  assert.match(report, /暂停日 K 回测/);
  assert.doesNotMatch(report, /23 个去重信号/);
});
