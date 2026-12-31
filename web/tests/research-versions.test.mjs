import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readLocalResearchVersion } from "../scripts/monitor-version.mjs";
import { equitySessionClose } from "../app/lib/equitySessions.ts";
import { calculateIndicators } from "../app/lib/market.ts";
import { backtestGuideSignals } from "../app/lib/research.ts";
import {
  compareStudies, prepareStudy, readStudy, researchFileLimit, saveStudy, studyMarkdown,
} from "../app/lib/researchVersions.ts";

const received = "2025-09-02T22:00:00.000Z";
const saved = "2025-09-02T22:01:00.000Z";

// Run the same indicator and execution engines as the stock page. No signals
// from the file are supplied to this independent reference calculation.
function calculate(study) {
  const { daily, benchmark, market, code, name, rule, fee } = study;
  const indicators = calculateIndicators(daily, { version: rule, benchmark });
  const result = backtestGuideSignals(daily, indicators, [5, 10, 20], {
    code, name, market, benchmark, ruleVersion: rule, roundTripCostPct: fee,
    positionValue: 80_000, costModel: "liquidity",
  });
  return { ...study, result };
}

function fixture(market = "CN", rule = "stable") {
  const code = market === "CN" ? "600000" : "AAPL";
  const benchmarkCode = market === "CN" ? "000300" : "SPY";
  const dates = Array.from({ length: 220 }, (_, i) => new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10))
    .filter(date => equitySessionClose(market, date)).slice(0, 115);
  const daily = dates.map((date, i) => {
    const close = 100 + 8 * Math.sin(i / 4) + i / 10;
    const volume = 10_000 + i * 321;
    return { date, open: close - 0.2, high: close + 0.5, low: close - 0.8, close, volume,
      amount: volume * close * 2, adjustedAmount: volume * close };
  });
  const benchmark = daily.map(row => ({ ...row, open: 100, high: 101, low: 99, close: 100 }));
  const bars = new Map(daily.map(({ date, open, high, low, close }) => [
    date, { date, open: open * 2, high: high * 2, low: low * 2, close: close * 2 },
  ]));
  const observedAt = "2025-09-02 16:01:00";
  const dataset = {
    codes: [code], priceBasis: "前复权", adjustmentSource: "测试复权源", amountBasis: "原始成交额",
    dailyContexts: Object.fromEntries(dates.map(date => [date, { date, adjustmentFactor: 2 }])),
    dailyHistory: { code, market, covered: true, source: "测试日线", updatedAt: received, observedAt, priceBasis: "不复权", bars },
  };
  const benchmarkDataset = {
    codes: [benchmarkCode], priceBasis: "不复权", dailyContexts: {}, provider: "测试基准", observedAt,
    requestedAt: new Date("2025-09-02T20:00:00Z"), receivedAt: received,
  };
  return calculate({ code, market, name: market === "CN" ? "样本证券" : "Sample", ready: true,
    benchmarkCode, benchmarkDataset, dataset, daily, benchmark, rule, fee: 0.25 });
}

test("local AI summary replays single-stock JSON and Markdown without sending private text, paths or candles", async t => {
  const folder = mkdtempSync(join(tmpdir(), "trendsight-version-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const study = fixture("US", "v3");
  const archive = await saveStudy(study, saved);
  const file = join(folder, "AAPL version.json");
  writeFileSync(file, JSON.stringify(archive));
  const summary = await readLocalResearchVersion(file);
  assert.equal(summary.id, archive.id);
  assert.equal(summary.period.endDate, study.daily.at(-1).date);
  assert.equal(summary.coverage.ratio, 1);
  assert.equal(summary.coverage.factors, study.daily.length);
  assert.equal(summary.buy.signalCount, study.result.buySignals);
  assert.equal(summary.sell.tradable, false);
  assert.equal(summary.buy.horizons[1].samples, study.result.directions.buy.horizons[1].samples);
  assert.equal(summary.parameters.ruleVersion, "v3");
  assert.doesNotMatch(JSON.stringify(summary), /AAPL version|private|adjustedAmount/);
  writeFileSync(file, "private notes" + studyMarkdown(archive));
  const wrapper = new URL("../scripts/monitor-version.mjs", import.meta.url);
  const read = `import { readLocalResearchVersion } from "${wrapper}";
    console.log(JSON.stringify(await readLocalResearchVersion(process.argv[1])))`;
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", read, file], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(result), summary);
  archive.result.signals.pop();
  writeFileSync(file, JSON.stringify(archive));
  await assert.rejects(readLocalResearchVersion(file), /复算失败/);
  writeFileSync(file, "x".repeat(researchFileLimit + 1));
  await assert.rejects(readLocalResearchVersion(file), /复算失败/);
});

for (const [market, rule] of [["CN", "stable"], ["US", "v2"], ["US", "v3"]]) {
  test(`${market} ${rule} preserves finalized prices, timing, fees and both B/S results across JSON and Markdown`, async () => {
    const study = fixture(market, rule);
    study.cachedAt = received;
    study.dataset.privateNote = "private data";
    study.daily[0].account = "private data";
    const version = await saveStudy(study, saved);
    const { inputs, result } = version;
    assert.ok(result.backtest.buySignals > 0 && result.backtest.sellSignals > 0);
    assert.ok(result.backtest.horizons[1].samples > 0);
    assert.deepEqual(result.backtest, study.result);
    assert.equal(result.signals.length, study.result.totalSignals);
    assert.equal(inputs.currency, market === "CN" ? "CNY" : "USD");
    assert.equal(inputs.daily.bars[0].factor, 2);
    assert.equal(inputs.daily.bars[0].raw[3], study.daily[0].close * 2);
    assert.equal(inputs.daily.bars[0].amount, study.daily[0].amount);
    assert.equal(inputs.daily.bars[0].adjustedAmount, study.daily[0].adjustedAmount);
    assert.equal(inputs.daily.receivedAt, received);
    assert.equal(inputs.cachedAt, received);
    assert.equal(inputs.benchmarkRequestedAt, study.benchmarkDataset.requestedAt.toISOString());
    assert.equal(inputs.benchmark.code, study.benchmarkCode);
    assert.equal(inputs.parameters.ruleVersion, rule);
    assert.equal(inputs.parameters.positionValue, 80_000);
    assert.deepEqual(inputs.parameters.periods, [5, 10, 20]);
    const json = JSON.stringify(version);
    assert.doesNotMatch(json, /private data/);
    const later = await saveStudy(study, "2025-09-02T22:02:00.000Z");
    assert.equal(later.id, version.id);
    assert.notEqual(later.sha256, version.sha256);
    // Reload without any live quotes or account data.
    const identity = { market, code: study.code };
    assert.deepEqual(await readStudy(json, identity), version);
    const markdown = "# 研究报告\n" + studyMarkdown(version);
    assert.deepEqual(await readStudy(markdown.replaceAll("\n", "\r\n"), identity), version);
  });
}

test("the first provisional date cuts off the entire stock series and every later benchmark observation", async () => {
  const study = fixture();
  study.daily[80].provisional = true;
  const version = await saveStudy(calculate(study), saved);
  assert.equal(version.inputs.excludedDate, study.daily[80].date);
  assert.equal(version.inputs.daily.bars.length, 80);
  assert.equal(version.inputs.benchmark.bars.at(-1).date, study.daily[79].date);
  assert.equal(version.result.backtest.throughDate, study.daily[79].date);
  for (const row of [...study.daily.slice(80), ...study.benchmark.slice(80)]) {
    row.high = row.close = 9000;
    row.volume *= 20;
  }
  assert.deepEqual(await saveStudy(calculate(study), saved), version);
});

test("V3 excludes a provisional benchmark endpoint instead of substituting a nearby session", async () => {
  const study = fixture("CN", "v3");
  const original = prepareStudy(study);
  const firstBuy = original.result.signals.find(signal => signal.direction === "buy");
  const endpoint = study.daily.findIndex(bar => bar.date === firstBuy.date) - 20;
  study.benchmark[endpoint].provisional = true;
  const version = await saveStudy(calculate(study), saved);
  assert.ok(!version.result.signals.some(signal => signal.date === firstBuy.date));
  assert.equal(version.inputs.benchmark.bars.length, study.daily.length - 1);
  assert.equal(compareStudies(original, version).benchmark.removed, 1);
  assert.deepEqual(await readStudy(JSON.stringify(version), study), version);
  const unavailable = prepareStudy(calculate({ ...study, benchmark: [], benchmarkCode: "399006" }));
  assert.equal(unavailable.inputs.benchmark.bars.length, 0);
  assert.equal(unavailable.inputs.benchmark.source, "");
  assert.equal(unavailable.result.backtest.buySignals, 0);
  assert.equal(compareStudies(original, unavailable).benchmark, null);
});

test("price revisions, source changes, model changes and fee changes are distinguished from appended observations", async () => {
  const study = fixture();
  const original = await saveStudy(study, saved);
  const costlier = await saveStudy(calculate({ ...study, fee: 0.75 }), saved);
  const feeDiff = compareStudies(original, costlier);
  assert.notEqual(costlier.id, original.id);
  assert.deepEqual(feeDiff.changes, ["交易摩擦"]);
  assert.equal(feeDiff.daily.revised, 0);
  assert.ok(Math.abs(original.result.backtest.horizons[1].averageReturn - costlier.result.backtest.horizons[1].averageReturn - 0.5) < 1e-9);
  const initialClose = study.daily[50].close;
  study.daily[50].close += 0.1;
  study.dataset.dailyHistory.source = "其他来源";
  study.dataset.adjustmentSource = "其他复权源";
  const newer = await saveStudy(calculate({ ...study, rule: "v3" }), saved);
  const diff = compareStudies(original, newer);
  assert.equal(original.inputs.daily.bars[50].close, initialClose);
  assert.equal(diff.daily.added, 0);
  assert.equal(diff.daily.removed, 0);
  assert.equal(diff.daily.revised, 1);
  assert.equal(diff.daily.examples[0].after.date, study.daily[50].date);
  assert.ok(diff.changes.includes("规则") && diff.changes.includes("本股复权口径") && diff.changes.includes("本股来源或成交额口径"));
  assert.ok(diff.signals.revised + diff.signals.removed + diff.signals.added > 0);
  const shorter = prepareStudy(calculate({ ...study, daily: study.daily.slice(0, -3) }));
  assert.equal(compareStudies(shorter, newer).daily.added, 3);
});

test("an input edit breaks the checksum and even a re-saved inconsistent result fails independent recalculation", async () => {
  const study = fixture();
  const version = await saveStudy(study, saved);
  const changed = structuredClone(version);
  changed.inputs.daily.bars[5].volume += 1;
  await assert.rejects(readStudy(JSON.stringify(changed), study), /摘要/);
  const { sha256, ...body } = version;
  body.result.backtest.totalSignals += 1;
  const recomputed = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  assert.notEqual(recomputed, sha256);
  await assert.rejects(readStudy(JSON.stringify({ ...body, sha256: recomputed }), study), /复算/);
  study.result.buySignals += 1;
  assert.throws(() => prepareStudy(study), /复算/);
});

test("reject mismatched identity, malformed data, unverified prices, time reversal and invalid capture clocks", async () => {
  const study = fixture();
  const version = await saveStudy(study, saved);
  const json = JSON.stringify(version);
  for (const identity of [{ code: study.code, market: "US" }, { code: "000001", market: study.market }]) {
    await assert.rejects(readStudy(json, identity), /证券|市场/);
  }
  assert.throws(() => compareStudies(version, prepareStudy(fixture("US"))), /同一证券/);
  for (const invalid of [
    s => { s.ready = false; },
    s => { s.dataset.dailyHistory.code = "000001"; },
    s => { s.dataset.priceBasis = "复权待核验"; },
    s => { s.daily[0].provisional = true; },
    s => { s.daily[1].date = s.daily[0].date; },
    s => { s.daily[0].low = s.daily[0].high + 1; },
    s => { s.daily[0].amount = -1; },
    s => { s.daily[0].volume = NaN; },
    s => { s.dataset.dailyHistory.observedAt = "2025-09-03 15:00:00"; },
    s => { s.dataset.dailyHistory.updatedAt = "2999-01-01T00:00:00.000Z"; },
    s => { s.benchmarkDataset.requestedAt = new Date(saved); },
    s => { s.fee = 6; },
  ]) {
    const candidate = structuredClone(study);
    invalid(candidate);
    assert.throws(() => prepareStudy(candidate), undefined, invalid.toString());
  }
});

test("a report escapes code fences, rejects duplicate attachments, oversized files and broken JSON", async () => {
  const study = fixture();
  study.name = "<details>```";
  const version = await saveStudy(study, saved);
  const report = studyMarkdown(version);
  assert.ok(!report.includes(study.name));
  assert.equal((await readStudy(report, study)).inputs.name, study.name);
  await assert.rejects(readStudy(report + report, study), /多份/);
  await assert.rejects(readStudy("x".repeat(researchFileLimit + 1), study), /超过/);
  await assert.rejects(readStudy('{"inputs":', study), /完整/);
});

test("an ST name affects the pre-reform limit and a signal's original turnover affects the execution cost", async () => {
  const study = fixture();
  const signal = prepareStudy(study).result.signals.find(row => row.direction === "buy");
  const i = study.daily.findIndex(bar => bar.date === signal.date);
  const entry = study.daily[i + 1];
  entry.open = study.daily[i].close * 1.06;
  entry.high = Math.max(entry.high, entry.open);
  const standard = await saveStudy(calculate(study), saved);
  const special = await saveStudy(calculate({ ...study, name: "ST样本" }), saved);
  assert.ok(special.result.backtest.skippedSignals > standard.result.backtest.skippedSignals);
  assert.deepEqual((await readStudy(JSON.stringify(special), study)).result, special.result);
  study.daily[i].amount *= 100;
  const liquid = prepareStudy(calculate(study));
  const cost = version => version.result.backtest.directions.buy.horizons[1].averageCostPct;
  assert.ok(cost(liquid) < cost(standard));
  assert.equal(compareStudies(standard, liquid).daily.revised, 1);
});

test("a retained US early close keeps acquisition and receipt times distinct and rejects a pre-close capture", async () => {
  const study = fixture("US");
  const date = "2025-07-03";
  const receipt = date + "T17:00:03.000Z";
  const observedAt = date + " 13:00:00";
  study.daily = [{ ...study.daily[0], date }];
  study.benchmark = [];
  study.benchmarkDataset = null;
  Object.assign(study.dataset.dailyHistory, { observedAt, updatedAt: receipt });
  study.closeProof = { source: "提前收盘日", observedAt, fetchedAt: receipt, retainedAt: date + "T17:00:05.000Z" };
  const version = await saveStudy(calculate(study), saved);
  assert.deepEqual((await readStudy(JSON.stringify(version), study)).inputs.closeProof, study.closeProof);
  study.dataset.dailyHistory.observedAt = date + " 12:59:59";
  assert.throws(() => prepareStudy(calculate(study)), /收盘/);
});

test("a later receipt cannot turn pre-close US or CN quotes into closing evidence", async () => {
  for (const market of ["US", "CN"]) {
    const study = fixture(market);
    const date = study.daily.at(-1).date;
    const close = equitySessionClose(market, date);
    const proof = { source: "测试报价", observedAt: date + " " + close, fetchedAt: received, retainedAt: "" };
    const version = await saveStudy({ ...study, closeProof: proof }, saved);
    assert.deepEqual((await readStudy(JSON.stringify(version), study)).inputs.closeProof, proof);
    for (const time of ["08:59:00", "09:31:00", market === "US" ? "15:59:00" : "14:59:59"]) {
      const closeProof = { ...proof, observedAt: date + " " + time };
      if (market === "US" && time === "09:31:00") closeProof.fetchedAt = date + "T14:00:00.000Z";
      await assert.rejects(saveStudy({ ...study, closeProof }, saved), /收盘核验/);
      version.inputs.closeProof = closeProof;
      await assert.rejects(readStudy(JSON.stringify(version), study), /收盘核验/);
    }
  }
});

test("independent US closes keep the exact last print only when fetched after regular or early close", async () => {
  for (const [date, time, utc] of [["2025-06-18", "15:59:00", 20], ["2025-07-03", "12:59:00", 17]]) {
    const study = fixture("US");
    study.daily.at(-1).date = date;
    const fetchedAt = date + "T" + utc + ":00:01.000Z";
    study.closeProof = { source: "独立核验", observedAt: date + " " + time, fetchedAt, retainedAt: "", independentClose: true };
    const version = await saveStudy(calculate(study), saved);
    assert.deepEqual((await readStudy(JSON.stringify(version), study)).inputs.closeProof, study.closeProof);
    study.closeProof.fetchedAt = date + "T" + (utc - 1) + ":59:59.000Z";
    await assert.rejects(saveStudy(study, saved), /独立收盘/);
    Object.assign(study.closeProof, { fetchedAt, observedAt: date + " 09:31:00" });
    await assert.rejects(saveStudy(study, saved), /独立收盘/);
  }
});

test("a request at or before the closing second cannot include the benchmark's current session", async () => {
  for (const [date, utc] of [["2025-06-18", "20"], ["2025-07-03", "17"]]) {
    const study = fixture("US");
    study.daily.at(-1).date = study.benchmark.at(-1).date = date;
    study.benchmarkDataset.requestedAt = new Date(date + "T" + utc + ":00:01Z");
    const version = await saveStudy(calculate(study), saved);
    assert.equal((await readStudy(JSON.stringify(version), study)).inputs.benchmark.bars.at(-1).date, date);
    for (const when of ["2025-06-17T21:00:00Z", date + "T13:00:00Z", date + "T" + utc + ":00:00Z"]) {
      study.benchmarkDataset.requestedAt = new Date(when);
      await assert.rejects(saveStudy(study, saved), /基准请求时末日/);
      version.inputs.benchmarkRequestedAt = study.benchmarkDataset.requestedAt.toISOString();
      await assert.rejects(readStudy(JSON.stringify(version), study), /基准请求时末日/);
    }
    study.benchmark.at(-1).provisional = true;
    const prior = await saveStudy(calculate(study), saved);
    assert.equal(prior.inputs.benchmark.bars.at(-1).date, study.benchmark.at(-2).date);
  }
  const historical = fixture("US");
  historical.daily = [{ ...historical.daily[0], date: "2024-12-31" }];
  historical.benchmark = [{ ...historical.benchmark[0], date: "2024-12-31" }];
  const previousYear = await saveStudy(calculate(historical), saved);
  assert.deepEqual(await readStudy(JSON.stringify(previousYear), historical), previousYear);
});

test("capture clocks must survive the same receipt checks as import and byte limits cover non-ASCII reports", async () => {
  const study = fixture();
  await assert.rejects(saveStudy(study, "2025-09-02T21:59:00.000Z"), /接收/);
  await assert.rejects(saveStudy(study, "2999-01-01T00:00:00.000Z"), /保存时间/);
  await assert.rejects(readStudy("字".repeat(researchFileLimit / 3 + 1), study), /超过/);
  const report = studyMarkdown(await saveStudy(study, saved));
  await assert.rejects(readStudy(report.slice(0, -12), study), /不完整/);
});

test("version controls download the current study, compare changed fees, import a report and reject a different stock", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const { default: ts } = await import("typescript");
  const versions = await import("../app/lib/researchVersions.ts");
  const source = readFileSync(new URL("../app/components/ResearchVersions.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const slots = [], links = [];
  let index = 0;
  const react = {
    useState(initial) {
      const pos = index++;
      slots[pos] ??= initial;
      return [slots[pos], v => { slots[pos] = v; }];
    },
    useMemo: fn => fn(),
    useRef: current => ({ current }),
  };
  const jsx = (type, props) => typeof type === "function" ? type(props) : { type, props };
  const modules = { react, "react/jsx-runtime": { jsx, jsxs: jsx }, "../lib/researchVersions": versions,
    "./AppSelect": { AppSelect: "AppSelect", SelectOption: "SelectOption" },
    "./ResearchVersions.module.css": { default: {} } };
  const exports = {};
  runInNewContext(code, {
    exports, Blob, Error, setTimeout: fn => fn(), require: name => modules[name],
    URL: { createObjectURL: blob => blob, revokeObjectURL() {} },
    document: { createElement: () => ({ click() { links.push(this.href); } }) },
  });
  const study = fixture();
  let root;
  const nodes = v => !v || typeof v !== "object" ? [] : Array.isArray(v) ? v.flatMap(nodes) : [v, ...nodes(v.props?.children)];
  const render = () => { index = 0; root = exports.default({ study }); };
  const button = title => nodes(root).find(n => n.type === "button" && n.props.children === title).props;
  const settle = async () => {
    for (let i = 0; i < 100; i++) {
      render();
      if (!button("导入并复算").disabled) return;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.fail("expected version action to settle");
  };
  const upload = async text => {
    nodes(root).find(n => n.type === "input").props.onChange({ currentTarget: { files: [new Blob([text])] } });
    await settle();
  };
  render();
  button("保存当前版本").onClick();
  await settle();
  assert.equal(links.length, 1);
  const snapshot = await readStudy(await links[0].text(), study);
  assert.equal(snapshot.inputs.parameters.roundTripCostPct, 0.25);
  Object.assign(study, calculate({ ...study, fee: 0.5 }));
  render();
  assert.match(JSON.stringify(root), /条件变化 · 交易摩擦/);
  button("保存当前版本").onClick();
  await settle();
  assert.equal(nodes(root).filter(n => n.type === "SelectOption").length, 2);
  button("移除").onClick();
  render();
  assert.equal(nodes(root).filter(n => n.type === "SelectOption").length, 1);
  await upload(studyMarkdown(snapshot));
  assert.match(JSON.stringify(root), /摘要核验及复算通过。相同输入已合并/);
  await upload(JSON.stringify(await saveStudy(fixture("US"))));
  assert.match(JSON.stringify(root), /证券、市场或币种不匹配/);
  assert.equal(nodes(root).filter(n => n.type === "SelectOption").length, 1);
});

test("known exchange holidays in a historical benchmark cannot enter a stock replay", async () => {
  for (const market of ["US", "CN"]) {
    const study = fixture(market);
    const version = await saveStudy(study, saved);
    const holiday = { ...study.benchmark[0], date: "2025-01-01" };
    study.benchmark.unshift(holiday);
    await assert.rejects(saveStudy(calculate(study), saved), /基准包含已知休市日/);
    version.inputs.benchmark.bars.unshift({ ...version.inputs.benchmark.bars[0], date: holiday.date });
    await assert.rejects(readStudy(JSON.stringify(version), study), /基准包含已知休市日/);
  }
});

test("an excluded live candle may postdate the historical receipt but never the exchange day at archive time", async () => {
  for (const [market, today, tomorrow] of [
    ["CN", "2025-09-04", "2025-09-05"],
    ["US", "2025-09-03", "2025-09-04"],
  ]) {
    const study = fixture(market);
    const cutoff = "2025-09-04T01:30:00.000Z";
    study.daily.push({ ...study.daily.at(-1), date: today, provisional: true });
    const version = await saveStudy(calculate(study), cutoff);
    assert.equal((await readStudy(JSON.stringify(version), study)).inputs.excludedDate, today);
    study.daily.at(-1).date = tomorrow;
    await assert.rejects(saveStudy(calculate(study), cutoff), /未定稿截断日期/);
    version.inputs.excludedDate = tomorrow;
    await assert.rejects(readStudy(JSON.stringify(version), study), /未定稿截断日期/);
  }
});

test("an excluded provisional date cannot mark a known market closure as a live session", async () => {
  for (const [market, closed] of [["CN", "2025-08-31"], ["US", "2025-09-01"]]) {
    const study = fixture(market);
    const version = await saveStudy(study, saved);
    study.daily.push({ ...study.daily.at(-1), date: closed, provisional: true });
    await assert.rejects(saveStudy(calculate(study), saved), /未定稿截断日期/);
    version.inputs.excludedDate = closed;
    await assert.rejects(readStudy(JSON.stringify(version), study), /未定稿截断日期/);
  }
});

test("new versions replay ex-date shares, original dollar turnover, price evidence and the participation cap", async () => {
  const study = fixture("US");
  const first = prepareStudy(study).result.signals.find(row => row.direction === "buy");
  const i = study.daily.findIndex(bar => bar.date === first.date);
  const bar = study.daily[i];
  study.dataset.adjustmentEvidence = "新浪美股复权 · 有明细";
  Object.assign(bar, { splitRatio: 4, rawClose: bar.close * 2, amountOutOfRange: true, amount: bar.amount * 0.8 });
  study.daily[i + 1].amountEstimated = true;
  study.result = backtestGuideSignals(study.daily, calculateIndicators(study.daily), [5, 10, 20], {
    ...study, ruleVersion: study.rule, roundTripCostPct: study.fee, positionValue: 80_000, costModel: "liquidity",
    maxParticipationPct: 2,
  });
  const version = await saveStudy(study, saved);
  assert.equal(version.format, "trendsight-daily-bs-v2");
  assert.equal(version.inputs.parameters.maxParticipationPct, 2);
  assert.equal(version.inputs.daily.adjustmentEvidence, study.dataset.adjustmentEvidence);
  const row = version.inputs.daily.bars[i];
  assert.equal(row.amount, bar.amount);
  assert.equal(row.rawClose, bar.rawClose);
  assert.equal(row.amountOutOfRange, true);
  assert.equal(row.splitRatio, 4);
  assert.equal(version.inputs.daily.bars[i + 1].amountEstimated, true);
  assert.deepEqual(await readStudy(studyMarkdown(version), study), version);
  for (const invalid of [{ splitRatio: 0 }, { rawClose: -1 }, { rawClose: bar.rawClose + 1 },
    { amountEstimated: true }, { amountOutOfRange: "yes" }]) {
    const copy = structuredClone(version);
    Object.assign(copy.inputs.daily.bars[i], invalid);
    await assert.rejects(readStudy(JSON.stringify(copy), study), /量价或复权/);
  }
  version.inputs.parameters.maxParticipationPct = 101;
  await assert.rejects(readStudy(JSON.stringify(version), study), /费用参数/);
});

test("the pre-upgrade V1 archive still verifies against its original digests and replays without inferred share ratios", async () => {
  // Digests from the US V3 fixture saved before the liquidity and execution
  // changes. Reconstruct the body to avoid checking in a large market file.
  const study = fixture("US", "v3");
  const version = await saveStudy(study, saved);
  const inputs = structuredClone(version.inputs);
  delete inputs.daily.adjustmentEvidence;
  delete inputs.benchmark.adjustmentEvidence;
  delete inputs.parameters.maxParticipationPct;
  const indicators = calculateIndicators(study.daily, { version: study.rule, benchmark: study.benchmark });
  const backtest = backtestGuideSignals(study.daily, indicators, inputs.parameters.periods, {
    ...inputs.parameters, ...study, legacyV1: true,
  });
  const original = {
    format: "trendsight-daily-bs-v1", inputs, result: { backtest, signals: version.result.signals },
    id: "b12e38532073e198e0ee15e13cb9b054ec09692406bd6323a8864204c3b3cfc0",
    savedAt: saved, sha256: "dfae394618a8fd21761a814515549fbaee850f24bfe7d53b8a724401cd31898f",
  };
  for (const content of [JSON.stringify(original), studyMarkdown(original)]) {
    const old = await readStudy(content, study);
    assert.deepEqual(old, original);
    assert.ok(compareStudies(old, version).changes.includes("回测引擎版本"));
  }
  await assert.rejects(readStudy(studyMarkdown(original) + studyMarkdown(version), study), /多份/);
  original.inputs.daily.bars[5].splitRatio = 2;
  await assert.rejects(readStudy(JSON.stringify(original), study), /量价或复权/);
});
