// Offline comparison on the 2026-12-31 frozen cohort. Never fetch or extend it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { parseCsvRecords } from "../app/lib/csv.ts";
import { calculateIndicators } from "../app/lib/market.ts";
import { withSinaDailyInputs, priorSignalVolume } from "../app/lib/dailySignalInputs.ts";
import { usCashHoldingReturn } from "../app/lib/usCorporateActions.ts";
import { backtestGuideSignals, collectGuideSignals, estimateLiquidityRoundTripCostPct, isGuideEntryTradable, resolveGuideExit } from "../app/lib/research.ts";
import { dailyStudyExecution, dailyStudyPeriods } from "../app/lib/researchVersions.ts";
import { dailyTrendReadings, filterV3Guides } from "../app/lib/trendStudy.ts";
import { v3SellRiskStudy } from "../app/lib/v3SellRisk.ts";

const { values: { prior, cache, out } } = parseArgs({ options: {
  prior: { type: "string" }, cache: { type: "string" }, out: { type: "string" },
}});
if (!prior || !cache || !out || existsSync(out)) throw new Error("请指定 --prior、--cache 和空缺的新目录 --out");
const read = path => readFileSync(path, "utf8").replace(/^\uFEFF/, "");
const pct = (a, b) => (a / b - 1) * 100;
const average = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const sha = data => createHash("sha256").update(data).digest("hex");
const sums = new Map(read(join(prior, "bars.sha256")).trim().split(/\r?\n/).map(line => {
  const [digest, filename] = line.split(/\s+/);
  return [basename(filename), digest];
}));
const source = read(join(prior, "summary/coverage.csv"));
assert.equal(sha(source), "46bc07f58fdfbcc6e1e1327e4f81288cfc12ea63816269cc2c5a36b4ab6de0f2", "入样清单已变化");
assert.equal(sha(read(join(prior, "bars.sha256"))), "fcc6199df918035533d57e3deccb95e44b789de021c967ab4208c71c650e4477", "行情清单已变化");
const [header, ...lines] = parseCsvRecords(source.trim());
const stocks = lines.map(line => Object.fromEntries(header.map((key, i) => [key, line[i]])));
assert.equal(stocks.length, 383);
assert.equal(new Set(stocks.map(row => row.symbol)).size, 383);
assert.equal(stocks.filter(row => row.market === "CN").length, 200);
assert.equal(new Set(stocks.map(row => row.group)).size, 10);
const versions = ["stable", "v2", "v3", "quality", "trend", "combined"];
const load = symbol => {
  assert(/^(?:(?:sh|sz)\d{6}|[A-Z]+)$/.test(symbol));
  const file = symbol + ".json";
  const original = readFileSync(join(cache, file));
  assert.equal(sha(original), sums.get(file), "冻结行情摘要不符 " + symbol);
  const frozen = JSON.parse(original);
  const bars = frozen.candles;
  assert.equal(bars.at(-1).date, "2026-12-30");
  assert(bars.every((bar, i) => !bar.provisional && (!i || bar.date > bars[i - 1].date)
    && bar.volume > 0 && bar.low > 0 && bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close)));
  return frozen;
};
const save = (name, data) => {
  const fields = Object.keys(data[0]);
  const cell = value => {
    if (value == null) return "";
    if (typeof value === "number") {
      assert(Number.isFinite(value), "非有限值 " + name);
      return Number(value.toFixed(8));
    }
    assert(!/[,"\n\r]/.test(value), "非预期的名单字段");
    return value;
  };
  const content = [fields.join(","), ...data.map(row => fields.map(key => cell(row[key])).join(","))];
  writeFileSync(join(out, name + ".csv"), content.join("\n") + "\n", { flag: "wx" });
};

function signalsFor(candles, benchmark) {
  const results = {};
  for (const version of versions.slice(0, 3)) results[version] = calculateIndicators(candles, { version, benchmark });
  const trend = dailyTrendReadings(candles);
  for (const rule of versions.slice(3)) results[rule] = {
    ...results.v3, guidePoints: filterV3Guides(results.v3.guidePoints, trend, rule),
  };
  return { results, trend };
}

function evaluate(c, lookup, opt, points, i, side, h) {
  const direction = side === "B" ? "buy" : "sell";
  const entry = c[i + 1], bar = c[i];
  const ok = isGuideEntryTradable(c, i + 1, direction, opt);
  const exit = ok && resolveGuideExit(c, i, h, direction, opt, points);
  const row = {
    status: !entry ? "no_next" : !ok ? "blocked" : !exit ? "pending" : exit.delayed ? "delayed" : "done",
    exit: null, exitPrice: null, cost: null, net: null, excess: null, move: null, low: null, high: null,
    gapIn: null, independent: null, untilS: null, early: null,
    closePath: c[i+h] && pct(c[i+h].close, bar.close),
    touchFromClose: c[i+h] && pct(Math.min(...c.slice(i+1,i+h+1).map(x=>x.low)), bar.close),
    exitIdx: null, capacityOK: Number(isGuideEntryTradable(c, i + 1, direction, { ...opt, maxParticipationPct: 0.1 })),
  };
  if (!exit) return row;
  const target = c[exit.index], path = c.slice(i+1,exit.index+1);
  const move = pct(exit.price, entry.open), sign = side === "B" ? 1 : -1;
  const cost = estimateLiquidityRoundTripCostPct(bar, opt.positionValue, opt.roundTripCostPct);
  const net = sign * move - cost;
  const excess = net - sign * pct(lookup.get(target.date).close, lookup.get(entry.date).open);
  const gapIn = Number(lookup.get(target.date).i - lookup.get(bar.date).i !== exit.index - i);
  Object.assign(row, { exit: target.date, exitPrice: exit.price, cost, net, excess, move, gapIn, exitIdx: exit.index,
    low: pct(Math.min(...path.map(x=>x.low)), entry.open), high: pct(Math.max(...path.map(x=>x.high)), entry.open) });
  if (h === 10 && side === "B") {
    const alt = resolveGuideExit(c, i, h, direction, { ...opt, exitRule: "sell-signal" }, points);
    if (alt) Object.assign(row, { untilS: pct(alt.price, entry.open) - cost, early: Number(alt.execution === "open") });
  }
  return row;
}

function verify(rows, ref) {
  for (const [key, side] of [["buy","B"],["sell","S"]]) for (const a of ref.directions[key].horizons) {
    const sub = rows.filter(r => r.side === side && r.h === a.periods);
    const valid = sub.filter(r => r.net != null);
    assert.equal(a.samples, valid.length);
    assert.equal(a.wins, valid.filter(r => r.net > 0).length);
    assert.equal(a.delayedExits, sub.filter(z => z.status === "delayed").length);
    assert.equal(a.pendingExits, sub.filter(z => z.status === "pending").length);
    assert.equal(a.benchmarkSamples, valid.length);
    for (const [k, prop] of [["net","averageReturn"],["excess","averageExcessReturn"],["cost","averageCostPct"]]) {
      if (!valid.length) assert.equal(a[prop], null);
      else assert(Math.abs(average(valid.map(x => x[k])) - a[prop]) < 1e-8);
    }
  }
  assert.equal(ref.skippedSignals, rows.filter(z => z.h === 10 && ["no_next","blocked"].includes(z.status)).length);
}

mkdirSync(out);
for (const group of new Set(stocks.map(r => r.group))) {
  assert(/^(cn|us)_[a-z_]+$/.test(group));
  const market = group.startsWith("cn_") ? "CN" : "US";
  const benchmark = load(market === "CN" ? "sh000300" : "SPY").candles;
  const lookup = new Map(benchmark.map((bar,i) => [bar.date, { ...bar, i }]));
  const events = [], checks = [], risk = [], coverage = [], watch = [];
  for (const stock of stocks.filter(s => s.group === group)) {
    const { symbol, sector, name } = stock, id = { market, group, sector, symbol, name };
    assert.equal(market, stock.market);
    const frozen = load(symbol);
    const c = market === "US" ? withSinaDailyInputs(frozen.candles, frozen.splits, frozen.raw)
      : frozen.candles.map(r => ({ ...r, amountEstimated: true }));
    const first = Math.max(60, c.findIndex(r => r.date >= "2022-01-01"));
    assert.equal(c[first].date, stock.from);
    assert.equal(c.length - first, +stock.n);
    const cash = market === "US" ? usCashHoldingReturn(frozen.raw.slice(first), symbol, frozen.events) : null;
    if (market === "US") assert(cash, "待核权益 " + symbol);
    coverage.push({ ...stock, cashReturn: cash?.totalPct, amountOutOfRange: c.slice(first).filter(b=>b.amountOutOfRange).length,
      splits: c.filter(b => b.splitRatio).length });
    const opt = { market, code: symbol, name, benchmark, roundTripCostPct: 0.25, ...dailyStudyExecution };
    const cut = c.findIndex(x => x.date >= "2026-01-01");
    const { results, trend } = signalsFor(c, benchmark);
    const seen = signalsFor(c.slice(0,cut), benchmark.filter(b => b.date < "2026-01-01"));
    assert.deepEqual(seen.trend, trend.slice(0,cut));
    const study = v3SellRiskStudy(c, results.v3.guidePoints, 10, stock.from);
    for (const row of study.rows) risk.push({ ...id, sessions: study.sessions, ...row });
    for (const [i, point] of results.v3.guidePoints.entries()) {
      if (i < first || point?.type !== "buy" || point.confidence !== "watch") continue;
      // Counterfactual only. These are never offered to the capital allocator.
      const result = evaluate(c, lookup, opt, results.v3.guidePoints, i, "B", 10);
      watch.push({ ...id, date: c[i].date, setup: point.setup, status: result.status,
        net: result.net, excess: result.excess, low: result.low });
    }
    for (const version of versions) {
      const v = results[version], g = v.guidePoints;
      assert.deepEqual(seen.results[version].guidePoints, g.slice(0,cut));
      const sliced = g.map((x,i) => i < first ? null : x);
      const formal = collectGuideSignals(sliced);
      const ref = backtestGuideSignals(c, { ...v, guidePoints: sliced }, dailyStudyPeriods, { ...opt, ruleVersion: version });
      const rows = [], through = { B: -1, S: -1 };
      for (const { index: i, guide } of formal) {
        const r = c[i], entry = c[i+1], side = guide.type === "buy" ? "B" : "S";
        const market20 = pct(lookup.get(r.date).close, lookup.get(c[i-20].date).close);
        const info = { ...id, version, side, score: guide.score, setup: guide.setup ?? guide.confidence,
          date: r.date, idx: i, entry: entry?.date, open: entry?.open, signalClose: r.close,
          gapPct: entry && pct(entry.open, r.close), volumeRatio: r.volume / priorSignalVolume(c, i),
          market20, relative20: pct(r.close,c[i-20].close)-market20, atr: 100*v.atr14[i]/r.close,
          nine: Number(guide.reasons.some(s => s.includes("九转"))) };
        for (const h of dailyStudyPeriods) {
          const result = evaluate(c, lookup, opt, g, i, side, h);
          if (result.net != null && h === 10) {
            result.independent = Number(through[side] <= i);
            if (result.independent) through[side] = result.exitIdx;
          }
          rows.push({ ...info, h, ...result, adx: trend[i].adx, kama: trend[i].kama, strongDown: Number(trend[i].strongDown) });
        }
      }
      verify(rows, ref);
      const recent = ref.recent.buy.horizons.find(h => h.periods === 10);
      checks.push({ ...id, version, formal: formal.length, prechecked: cut,
        watchB: sliced.filter(z=>z?.confidence==="watch"&&z.type==="buy").length,
        watchS: sliced.filter(z=>z?.confidence==="watch"&&z.type==="sell").length,
        recent: ref.recent.status, n: recent.samples, net: recent.averageReturn, trim: recent.averageReturnExBest });
      events.push(...rows);
    }
  }
  for (const [tag, data] of Object.entries({ events, checks, risk, coverage, watch })) save(group + "-" + tag, data);
  console.log(group, coverage.length, "stocks", checks.length, "verified", events.length / 3, "events");
}
writeFileSync(join(out, "manifest.json"), JSON.stringify({ versions, cohort: sha(source), bars: sha(read(join(prior, "bars.sha256"))),
  n: stocks.length, periods: dailyStudyPeriods, execution: dailyStudyExecution, roundTripCostPct: 0.25 }, null, 2), { flag: "wx" });
