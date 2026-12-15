// Offline only. Run in web/ with the phase-backtest sample manifest and its candle cache.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { calculateIndicators } from "../app/lib/market.ts";
import { calculateV3Guides } from "../app/lib/signalGuideV3.ts";
import { collectGuideSignals, estimateLiquidityRoundTripCostPct, isGuideEntryTradable, resolveGuideExit } from "../app/lib/research.ts";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const pct = values => values.length ? 100 * mean(values.map(Number)) : null;
const versions = ["stable", "v2", "v3", "all-candidates"];

// Fixed, regularized logistic baseline for offline evaluation only. No model artifact is written.
function fitProbability(rows, target, features) {
  const observations = rows.map(row => ({ x: [1, ...features(row)], y: target(row) }));
  const weights = Array(observations[0].x.length).fill(0);
  const probability = x => 1 / (1 + Math.exp(-x.reduce((sum, feature, i) => sum + feature * weights[i], 0)));
  for (let step = 0; step < 120; step++) {
    const gradient = weights.map(() => 0);
    for (const { x, y } of observations) {
      const diff = y - probability(x);
      for (let i = 0; i < x.length; i++) gradient[i] += diff * x[i];
    }
    for (let i = 0; i < weights.length; i++) {
      weights[i] += 0.25 * (gradient[i] / rows.length - (i ? 0.01 * weights[i] : 0));
    }
  }
  return row => probability([1, ...features(row)]);
}

export function evaluateProbabilities(events) {
  const output = [];
  const years = [...new Set(events.map(event => Number(event.date.slice(0, 4))))].sort();
  for (const year of years.slice(2)) {
    const start = year + "-01-01", calibrationStart = (year-1) + "-01-01";
    const train = events.filter(row => !row.heldOut && row.exit < calibrationStart);
    const calibrate = events.filter(row => !row.heldOut && row.date >= calibrationStart && row.exit < start);
    const test = events.filter(row => row.heldOut && row.date >= start && row.date < (year+1) + "-01-01");
    if (train.length < 100 || calibrate.length < 50 || !test.length) continue;
    const evaluate = target => {
      const raw = fitProbability(train, target, row => row.x);
      const calibrated = fitProbability(calibrate, target, row => [10 * (raw(row) - .5)]);
      const historical = mean([...train, ...calibrate].map(target));
      const brier = predict => mean(test.map(row => (predict(row) - target(row)) ** 2));
      return { historicalBrier: brier(() => historical), rawBrier: brier(raw), calibratedBrier: brier(calibrated),
        predictedPct: 100 * mean(test.map(calibrated)), actualPct: 100 * mean(test.map(target)) };
    };
    output.push({ year, train: train.length, calibration: calibrate.length, test: test.length,
      profit: evaluate(row => Number(row.net > 0)), downside: evaluate(row => Number(row.low <= -.05)) });
  }
  return output;
}

export function compareDailySignals(stocks, benchmark, loadBars) {
  const index = new Map(benchmark.map((bar, i) => [bar.date, i]));
  const results = Object.fromEntries(versions.map(version => [version, {
    events: [], skipped: 0, pending: 0, paired: new Map(),
  }]));
  const codes = new Set();
  let rows = 0;
  const breadth = new Map();
  for (const [position, stock] of stocks.entries()) {
    const heldOut = position % 5 === 4;
    const bars = loadBars(stock);
    if (codes.has(stock.code) || !bars.length || bars.length !== stock.rows || bars[0].date !== stock.firstDate
        || bars.at(-1).date !== stock.lastDate || bars.some((bar, i) => (i && bars[i-1].date >= bar.date)
          || bar.provisional || !(bar.low > 0 && bar.low <= Math.min(bar.open, bar.close)
          && bar.high >= Math.max(bar.open, bar.close) && Number.isFinite(bar.volume) && Number.isFinite(bar.amount)))) {
      throw new Error("重复证券、缓存不完整或日期不匹配 " + stock.code);
    }
    codes.add(stock.code);
    rows += bars.length;
    const options = { market: "CN", code: stock.code, name: stock.name };
    const v3 = calculateIndicators(bars, { version: "v3", benchmark });
    const series = versions.map(version => {
      const guidePoints = version === "all-candidates" ? calculateV3Guides(bars, v3, benchmark, version)
        : version === "v3" ? v3.guidePoints : calculateIndicators(bars, { version }).guidePoints;
      const buys = collectGuideSignals(guidePoints).filter(s => s.guide.type === "buy");
      return { data: results[version], buys: new Map(buys.map(s => [s.index, s.guide])), guidePoints };
    });
    for (const [i, bar] of bars.entries()) {
      // Count observed signals before inspecting any future entry or exit. Exclude held-out names.
      if (!heldOut && i >= 20) {
        const daily = breadth.get(bar.date) ?? { n: 0, buys: 0 };
        daily.n++;
        const point = v3.guidePoints[i];
        if (point?.type === "buy" && point.confidence !== "watch") daily.buys++;
        breadth.set(bar.date, daily);
      }
      const entry = bars[i+1];
      const tradable = entry && isGuideEntryTradable(bars, i+1, "buy", options);
      const exit = tradable && resolveGuideExit(bars, i, 10, "buy", options);
      const cost = estimateLiquidityRoundTripCostPct(bar, 80000, 0.25);
      const net = target => (target.price / entry.open - 1) * 100 - cost;
      const j = index.get(bar.date);
      // Only the secondary comparison requires identical dates. The main study includes blocked exits.
      const sameWindow = i >= 19 && exit && !exit.delayed && j != null
        && benchmark[j+1]?.date === entry.date && benchmark[j+10]?.date === bars[exit.index].date;
      for (const { data, buys, guidePoints } of series) {
        const guide = buys.get(i);
        if (sameWindow) {
          const group = data.paired.get(bar.date) ?? { buy: 0, other: 0, nBuy: 0, nOther: 0 };
          if (guide) { group.buy += net(exit); group.nBuy++; }
          else { group.other += net(exit); group.nOther++; }
          data.paired.set(bar.date, group);
        }
        if (!guide) continue;
        if (!tradable) { data.skipped++; continue; }
        if (!exit) { data.pending++; continue; }
        const alt = resolveGuideExit(bars, i, 10, "buy", { ...options, exitRule: "sell-signal" }, guidePoints);
        let experiment;
        if (data === results.v3) {
          const start = bars[i-20];
          const market = benchmark[j].close / benchmark[index.get(start.date)].close - 1;
          const relative = bar.close / start.close - 1 - market;
          experiment = { heldOut, exit: bars[exit.index].date, x: [
            Math.min(3, bar.volume / v3.volumeMa5[i-1]) - 1, v3.rsi[i] / 50 - 1,
            Math.min(3, 20 * v3.atr14[i] / bar.close),
            Math.tanh(10 * market), Math.tanh(5 * relative),
          ] };
        }
        data.events.push({
          ...experiment,
          date: bar.date, setup: guide.setup, net: net(exit), delayed: exit.delayed,
          early: alt ? net(alt) : null,
          low: Math.min(...bars.slice(i+1, exit.index+1).map(row => row.low / entry.open - 1)),
        });
      }
    }
  }
  const summary = events => {
    const dates = new Map();
    for (const item of events) {
      if (!dates.has(item.date)) dates.set(item.date, []);
      dates.get(item.date).push(item.net);
    }
    return {
      samples: events.length, dates: dates.size, winPct: pct(events.map(row => row.net > 0)),
      meanPct: mean(events.map(row => row.net)), equalDatePct: mean([...dates.values()].map(mean)),
      touchMinus5Pct: pct(events.map(row => row.low <= -0.05)),
    };
  };
  return {
    stocks: codes.size, rows, horizon: 10, baseCostPct: 0.25, positionValue: 80000,
    probabilityStudy: evaluateProbabilities(results.v3.events.flatMap(row => {
      const daily = breadth.get(row.date);
      return daily ? [{ ...row, x: [...row.x, Math.sqrt(daily.buys / daily.n)] }] : [];
    })),
    versions: Object.fromEntries(versions.map(version => {
      const { events, skipped, pending, paired } = results[version];
      const pairs = [...paired.values()].filter(group => group.nBuy && group.nOther);
      const setups = [...new Set(events.map(row => row.setup).filter(Boolean))];
      const both = events.filter(row => row.early != null);
      return [version, {
        ...summary(events), skipped, pending, delayed: events.filter(row => row.delayed).length,
        matchedDates: pairs.length,
        matchedExcessPp: mean(pairs.map(row => row.buy / row.nBuy - row.other / row.nOther)),
        pairedExitSamples: both.length, sellExitDeltaPp: mean(both.map(row => row.early - row.net)),
        setups: Object.fromEntries(setups.map(key => [key, summary(events.filter(row => row.setup === key))])),
      }];
    })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , manifest = "outputs/phase-backtest-1000-20260827.json", cache = ".cache/phase-backtest"] = process.argv;
  const { sampledStocks, methodology } = read(manifest);
  if (!sampledStocks?.length || sampledStocks.length !== methodology.evaluatedStocks) throw new Error("样本清单不完整");
  const benchmark = read(join(cache, "sh000300-1500.json")).candles;
  if (!benchmark?.length || benchmark.at(-1).date !== methodology.lastDate) throw new Error("基准截止日不匹配");
  const result = compareDailySignals(sampledStocks, benchmark, stock =>
    read(join(cache, stock.symbol + "-2x640.json")).candles.map(row => ({ ...row, adjustedAmount: row.amount })));
  console.log(JSON.stringify({ from: methodology.firstDate, to: methodology.lastDate, ...result }, null, 2));
}
