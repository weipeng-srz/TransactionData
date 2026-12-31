import assert from "node:assert/strict";
import test from "node:test";
import { benchmarkBars, benchmarkObservationNote, benchmarkSchedule, watchBenchmark } from "../app/lib/benchmarkRecovery.ts";
import { emptyFinancialDataset } from "../app/lib/financials.ts";
import { emptyNewsDataset } from "../app/lib/news.ts";
import { backtestGuideSignals, buildResearchReport, dailyChartEvidence, dailyStudyStatus } from "../app/lib/research.ts";
import { dailySignalSamples, summarizeSignalPerformance } from "../app/lib/signalPerformance.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));
function dataset(options = {}) {
  return {
    codes: ["SPY"], priceBasis: "前复权", provider: "行情夹具", adjustmentEvidence: "文件无事件",
    requestedAt: new Date(), receivedAt: new Date().toISOString(), observedAt: "2026-12-24 13:00:01",
    rows: ["2026-12-23", "2026-12-24"].map(date =>
      ({ code: "SPY", date, price: 200, time: "16:00:00", volume: 100, amount: 20000, adjustedAmount: 20000 })),
    ...options,
  };
}

function timeline(context, now) {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(now) });
  return async ms => {
    context.mock.timers.tick(ms);
    await flush();
  };
}

test("post-close refresh follows both exchange clocks, holiday weekends and the calendar boundary", () => {
  for (const [market, when, expected, closeDelay] of [
    ["US", "2026-12-24T17:59:55Z", "2026-12-23", 7000],
    ["US", "2026-12-24T18:00:00Z", "2026-12-23", 2000],
    ["US", "2026-12-24T18:00:01Z", "2026-12-24", null],
    ["US", "2026-12-27T21:00:01Z", "2026-12-24", null],
    ["US", "2026-07-06T19:59:00Z", "2026-07-02", 62000],
    ["CN", "2026-12-24T06:59:50Z", "2026-12-23", 12000],
    ["CN", "2026-12-24T07:00:01Z", "2026-12-24", null],
    ["CN", "2025-01-02T03:00:00Z", "", 14402000],
    ["CN", "2028-03-02T08:45:01Z", "", null],
  ]) assert.deepEqual(benchmarkSchedule(market, new Date(when)), { expected, closeDelay });
});

test("a pre-close request, pre-close acquisition, holiday or pending equity basis cannot certify an endpoint", () => {
  const requestedAt = new Date("2026-12-24T18:00:00Z");
  const receivedAt = "2026-12-24T18:00:04Z";
  const after = new Date(receivedAt);
  const bars = options => benchmarkBars(dataset({ requestedAt, receivedAt, ...options }), "US");
  assert.equal(bars().at(-1).provisional, true);
  assert.equal(bars({ requestedAt: after, observedAt: "2026-12-24 12:59:59" }).at(-1).provisional, true);
  assert.equal(bars({ requestedAt: after }).at(-1).provisional, undefined);
  assert.deepEqual(bars({ priceBasis: "权益待核验" }), []);
  assert.throws(() => bars({ observedAt: "2026-12-24 13:01:00" }), /采集时间无效/);
  const rows = dataset().rows.map(bar => ({ ...bar, date: "2026-12-25" }));
  assert.ok(bars({ rows, requestedAt: new Date("2026-12-28T21:00:01Z"), receivedAt: "2026-12-28T21:00:02Z",
    observedAt: "2026-12-28 16:00:01" })[0].provisional);
});

test("a pre-close partial benchmark retries after an early close without an independent quote and stops on success", async context => {
  const tick = timeline(context, "2026-12-24T17:59:55Z");
  const readings = [];
  let count = 0;
  const stop = watchBenchmark("US:AAPL:SPY", "US", globalThis, async () => {
    if (++count === 1) return dataset({ observedAt: "2026-12-24 12:59:55" });
    if (count === 2) throw new Error("offline");
    if (count === 3) return dataset({ observedAt: "2026-12-24 12:59:59" });
    return dataset();
  }, value => readings.push(value));
  context.after(stop);
  await flush();
  assert.match(readings.at(-1).status, /定稿至 2026-12-23.*未定稿 2026-12-24.*收盘后补取/);
  await tick(6999);
  assert.equal(count, 1);
  await tick(1);
  assert.match(readings.at(-1).status, /补取失败.*15 秒后重试/);
  assert.equal(readings.at(-1).candles.at(-1).provisional, true);
  await tick(15_000);
  assert.match(readings.at(-1).status, /60 秒后重试/);
  await tick(60_000);
  assert.match(readings.at(-1).status, /定稿至 2026-12-24/);
  assert.equal(readings.at(-1).candles.at(-1).provisional, undefined);
  await tick(600_000);
  assert.equal(count, 4);
});

test("a failed load, lagged benchmark and unresolved equity basis have bounded retries", async context => {
  const tick = timeline(context, "2026-12-24T18:01:00Z");
  for (const kind of ["failure", "lag", "equity"]) {
    const readings = [];
    const stop = watchBenchmark("US:MSFT:SPY", "US", globalThis, async () => {
      if (kind === "failure") throw new Error("offline");
      return kind === "lag" ? dataset({ rows: dataset().rows.slice(0, 1) }) : dataset({ priceBasis: "复权待核验" });
    }, value => readings.push(value));
    await flush();
    for (const ms of [15_000, 60_000, 180_000, 500_000]) await tick(ms);
    assert.equal(readings.length, 4);
    assert.equal(readings.at(-1).candles.length, kind === "lag" ? 1 : 0);
    assert.match(readings.at(-1).status, /本轮重试已结束/);
    assert.match(readings.at(-1).status, kind === "failure" ? /加载失败/ : kind === "lag" ? /缺 2026-12-24/ : /权益待核验/);
    stop();
  }
});

test("a failed intraday load gets a fresh post-close attempt even after all retries are spent", async context => {
  const tick = timeline(context, "2026-12-24T17:50:00Z");
  const readings = [];
  let count = 0;
  const stop = watchBenchmark("US:AAPL:SPY", "US", globalThis, async () => {
    if (++count < 5) throw new Error("offline");
    return dataset();
  }, value => readings.push(value));
  context.after(stop);
  await flush();
  for (const ms of [15_000, 60_000, 180_000]) await tick(ms);
  assert.equal(count, 4);
  assert.match(readings.at(-1).status, /加载失败.*收盘后补取/);
  await tick(347_000);
  assert.equal(count, 5);
  assert.match(readings.at(-1).status, /定稿至 2026-12-24/);
});

test("cancelling a stock or market selection cancels queued timers and late uncooperative responses", async context => {
  const tick = timeline(context, "2026-12-24T18:01:00Z");
  const readings = [];
  let release, signal;
  const stop = watchBenchmark("US:AAPL:SPY", "US", globalThis, requestSignal => {
    signal = requestSignal;
    return new Promise(resolve => { release = resolve; });
  }, value => readings.push(value));
  stop();
  assert.equal(signal.aborted, true);
  release(dataset());
  await flush();
  assert.equal(readings.length, 0);
  const cancel = watchBenchmark("CN:600000:000300", "CN", globalThis, async () => { throw new Error("offline"); },
    value => readings.push(value));
  await flush();
  cancel();
  await tick(300_000);
  assert.equal(readings.length, 1);
  assert.equal(readings[0].key, "CN:600000:000300");
});

test("only volume-qualified rebound candidates in the finalized prefix can potentially recover to B", () => {
  const bars = Array.from({ length: 30 }, () => ({ volume: 100 }));
  const guides = Array(30).fill(null);
  const watch = { type: "buy", confidence: "watch", setup: "超跌反弹", benchmarkIssue: "missing" };
  guides[20] = watch;
  guides[23] = { ...watch, setup: "趋势回踩" };
  guides[26] = { ...watch, benchmarkIssue: "provisional" };
  bars[26].volume = 90;
  bars[27].provisional = true;
  guides[29] = watch;
  assert.match(benchmarkObservationNote(bars, guides), /3 个观察 b.*缺同期数据 2，未定稿 1.*其中 1 个/);
  assert.equal(benchmarkObservationNote(bars, []), "");
});

test("a missing V3 benchmark is distinct from an absent signal and from an unfilled one", () => {
  const daily = [{ date: "2026-12-24", key: "2026-12-24", close: 10, volume: 100 }];
  const guide = { type: "buy", setup: "超跌反弹", confidence: "watch", benchmarkIssue: "missing" };
  const backtest = backtestGuideSignals(daily, { guidePoints: [guide] }, [10], { market: "US", ruleVersion: "v3" });
  const report = buildResearchReport({
    code: "AAPL", market: "US", timeframe: "1d", candles: daily, backtest,
    newsDataset: emptyNewsDataset(), financialDataset: emptyFinancialDataset(), generatedAt: "2026-12-24T18:00:03Z",
  });
  const chart = dailyChartEvidence(backtest);
  assert.match(chart[1], /缺同期定稿基准.*暂无可验证的 B/);
  assert.match(chart[2], /没有正式 S 信号/);
  assert.ok(report.includes(chart[1]) && report.includes(chart[2]));
  assert.doesNotMatch(report, /没有正式 B 信号|净盈利|平均净收益/);
});

test("Markdown reconciles all B score groups including B6+ against the finalized daily series", () => {
  const daily = Array.from({ length: 15 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 11, i + 1)).toISOString().slice(0, 10),
    open: 10, high: 11, low: 9, close: 10, amount: 1000, volume: 100, provisional: i === 14,
  }));
  const guidePoints = daily.map((_, i) => i % 4 === 0 ? { type: "buy", score: i === 4 ? 3 : 7 } : null);
  const backtest = backtestGuideSignals(daily, { guidePoints }, [10], { market: "US" });
  const scoreGroups = summarizeSignalPerformance(dailySignalSamples(daily, guidePoints, "US"), "score");
  const input = {
    code: "AAPL", market: "US", timeframe: "1m", candles: [], backtest, scoreGroups,
    newsDataset: emptyNewsDataset(), financialDataset: emptyFinancialDataset(), generatedAt: "2026-12-15T18:00:03Z",
  };
  const report = buildResearchReport(input);
  assert.match(report, /入组 4\/4.*完成收盘观察 1 个/);
  assert.match(report, /美股 B6\+ 完成 1\/3.*未定稿截断 2/);
  assert.match(report, /美股 B3 完成 0\/1.*未定稿截断 1/);
  assert.doesNotMatch(buildResearchReport({ ...input, pricePending: true }), /入组|美股 B6|美股 B3/);
});

test("the chart and report identify the same verified pair, evidence scope and incomplete windows", () => {
  const daily = ["21", "22", "24", "28", "29", "30"].map(day => ({
    date: "2026-12-" + day, key: "2026-12-" + day, volume: 100, open: 10, close: 10, low: 9, high: 11,
    amount: 1000, amountEstimated: true, provisional: day === "30",
  }));
  daily[2].volume = 0;
  const guidePoints = [{ type: "buy", setup: "超跌反弹" }, null, null, { type: "buy" }, { type: "sell" }, null];
  const benchmark = daily.slice(0, 2);
  const backtest = backtestGuideSignals(daily, { guidePoints }, [2, 10], {
    benchmark, ruleVersion: "v3", code: "AAPL", market: "US", positionValue: 100, costModel: "liquidity", roundTripCostPct: 0.125,
  });
  const study = {
    daily, result: backtest, market: "US", rule: "v3", benchmarkCode: "SPY", benchmarkDataset: dataset(), benchmark,
    dataset: { adjustmentEvidence: "已核对股比", dailyHistory: { source: "日线夹具", observedAt: "2026-12-29 16:00:03" } },
    closeProof: { observedAt: "2026-12-29 16:00:00" },
  };
  const status = dailyStudyStatus(study, { benchmarkDetail: "缺定稿数据", phase: "success", pricePending: false,
    verifiedAt: "2026-12-29T21:00:05Z", observations: "观察 b 缺同期数据" });
  const input = {
    code: "AAPL", market: "US", name: "Apple", timeframe: "1m", candles: [], backtest, ...status,
    newsDataset: emptyNewsDataset(), financialDataset: emptyFinancialDataset(),
    priceBasis: "前复权", benchmarkName: "SPY", generatedAt: "2026-12-30T21:00:01Z",
  };
  const report = buildResearchReport(input);
  for (const detail of Object.values(status)) assert.ok(report.includes(detail));
  for (const part of [
    "本次定稿核验 2026-12-29T21:00:05Z", "首个未定稿日 2026-12-30", "个股权益 已核对股比",
    "基准权益 文件无事件", "与个股定稿日期匹配 2/5", "往返摩擦基础值 0.125%", "名义金额 100 USD", "B 净收益 =", "S 方向净收益 =",
    "2 期完成 1/2", "未到观察期 1", "已完成中延期退出 1", "无次开 1", "基准配对 0/1",
    "仅缺退出 1", "跨缺口或坏行 1/1", "全部正式 S",
  ]) assert.ok(report.includes(part), part);
  assert.doesNotMatch(report, /NaN|undefined|Infinity/);
  const missing = buildResearchReport({ ...input, marketLoad: { phase: "error" } });
  assert.match(missing, /行情加载失败/);
  assert.doesNotMatch(missing, /观察 b 缺同期数据|本次定稿核验|共识别/);
  const pending = dailyStudyStatus({ ...study, benchmark: [], benchmarkDataset: null },
    { benchmarkDetail: "加载失败", phase: "success", pricePending: true, observations: "旧信号" });
  assert.match(pending.stockStatus, /等待核验/);
  assert.match(pending.benchmarkStatus, /加载失败.*无法确认 B/);
  assert.doesNotMatch(pending.benchmarkStatus, /旧信号/);
});
