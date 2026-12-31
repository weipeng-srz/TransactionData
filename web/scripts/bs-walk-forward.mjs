// Run from the repository root. Retrospective folds exercise the timing rules,
// they do not turn previously seen labels into out-of-sample evidence.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseCsvRecords } from "../app/lib/csv.ts";

const prior = "outputs/bs-retest-20261231";
const cache = ".cache/bs-retest-20261231/bars";
const control = ["stable", "v2", "v3"];
const horizons = [5, 10, 20];
const embargo = Math.max(...horizons);
const hash = data => createHash("sha256").update(data).digest("hex");
const read = path => readFileSync(path, "utf8");
const json = path => JSON.parse(read(path));
const mean = (total, n) => n ? total / n : null;
const validDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d))
  && new Date(d).toISOString().slice(0, 10) === d;
const key = (market, symbol) => market === "US" ? "US:" + symbol : symbol;
const id = (market, version, side, h) => [market, version, side, h].join("/");

function* rows(path, fields, digests) {
  const body = read(path);
  digests[path] = hash(body);
  const lines = body.replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);
  const header = lines[0].split(",");
  const indexes = fields.map(field => header.indexOf(field));
  assert(!indexes.includes(-1) && new Set(header).size === header.length, "表头不完整或重复 " + path);
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].includes('"') ? parseCsvRecords(lines[i])[0] : lines[i].split(",");
    assert.equal(cells.length, header.length, path + " 行 " + (i + 1));
    const result = {};
    for (let j = 0; j < fields.length; j++) result[fields[j]] = cells[indexes[j]];
    yield result;
  }
}

export function quarterWindows(firstYear, lastYear) {
  const day = (year, month, date) => new Date(Date.UTC(year, month, date)).toISOString().slice(0, 10);
  return Array.from({ length: (lastYear - firstYear + 1) * 4 }, (_, i) => ({
    quarter: (firstYear + Math.floor(i / 4)) + "Q" + (i % 4 + 1),
    start: day(firstYear, i * 3, 1), end: day(firstYear, i * 3 + 3, 0),
  }));
}

// A stock with missing sessions may have an earlier cutoff than its market.
// Never pad a halt or a gap with synthetic bars.
export function trainingCutoff(dates, start) {
  const next = dates.findIndex(date => date >= start);
  return dates[(next < 0 ? dates.length : next) - embargo] ?? null;
}

export function createFolds(windows) {
  return windows.map(window => ({
    window, train: 0, trainSum: 0, overlap: 0, embargoed: 0, priorUnfilled: 0,
    signals: 0, completed: 0, delayed: 0, blocked: 0, no_next: 0, pending: 0,
    exitedLater: 0, total: 0, withinTotal: 0, paired: 0, excess: 0, touch: 0, days: new Map(),
  }));
}

export function recordEvent(folds, cutoffs, event, asOf) {
  const { date, status, exit, side } = event;
  const completed = status === "done" || status === "delayed";
  const value = side === "B" ? event.net : event.move;
  assert(completed || ["pending", "blocked", "no_next"].includes(status), "未知成交状态 " + status);
  assert(validDate(date) && date <= asOf && ["B", "S"].includes(side), "信号日期或方向异常");
  const numeric = x => x != null && String(x).trim() !== "" && Number.isFinite(+x);
  if (completed) {
    assert(validDate(exit) && exit > date && exit <= asOf, "退出日期不在已观察区间");
    assert(numeric(value) && numeric(event.low), "已完成事件缺少收益或路径");
  } else {
    assert(!exit, "未完成事件不能有退出日期");
  }
  for (let i = 0; i < folds.length; i++) {
    const f = folds[i];
    if (date > f.window.end) continue;
    if (date < f.window.start) {
      if (!completed) f.priorUnfilled++;
      else if (exit >= f.window.start) f.overlap++;
      else if (!cutoffs[i] || exit >= cutoffs[i]) f.embargoed++;
      else {
        f.train++;
        f.trainSum += +value;
      }
      continue;
    }
    f.signals++;
    if (!completed) {
      f[status]++;
      continue;
    }
    f.completed++;
    f.total += +value;
    f.delayed += Number(status === "delayed");
    if (exit > f.window.end) f.exitedLater++;
    else f.withinTotal += +value;
    f.touch += Number(+event.low <= -5);
    const day = f.days.get(date) ?? { count: 0, total: 0, excess: 0, paired: 0 };
    day.count++;
    day.total += +value;
    if (side === "B" && numeric(event.excess)) {
      day.excess += +event.excess;
      day.paired++;
      f.paired++;
      f.excess += +event.excess;
    }
    f.days.set(date, day);
  }
}

export function foldSummary(f, asOf, missing = 0, side = "B") {
  const days = [...f.days.values()];
  const pairedDays = days.filter(d => d.paired);
  const flags = [];
  if (missing) flags.push("incomplete_universe");
  if (!f.train) flags.push("no_training_labels");
  if (!f.signals) flags.push("no_signals");
  if (!f.completed) flags.push("no_exits");
  else if (days.length < 8) flags.push("under_8_signal_dates");
  if (side === "B" && f.paired < f.completed) flags.push("missing_benchmark");
  if (asOf < f.window.end) flags.push("partial_quarter");
  if (f.pending || f.no_next) flags.push("unresolved");
  return {
    ...f.window, flags, missing, train: f.train, trainMean: mean(f.trainSum, f.train),
    overlap: f.overlap, embargoed: f.embargoed, priorUnfilled: f.priorUnfilled,
    signals: f.signals, completed: f.completed, delayed: f.delayed, blocked: f.blocked,
    noNext: f.no_next, pending: f.pending, exitedLater: f.exitedLater,
    withinQuarterMean: mean(f.withinTotal, f.completed - f.exitedLater),
    completionPct: mean(100 * f.completed, f.signals), mean: mean(f.total, f.completed),
    touchPct: mean(100 * f.touch, f.completed), dates: days.length,
    dateMean: mean(days.reduce((sum, d) => sum + d.total / d.count, 0), days.length),
    paired: f.paired, unpaired: side === "B" ? f.completed - f.paired : null,
    excess: mean(f.excess, f.paired), pairedDates: pairedDays.length,
    dateExcess: mean(pairedDays.reduce((sum, d) => sum + d.excess / d.paired, 0), pairedDays.length),
  };
}

// Dated documentary evidence only. An index change is not a continuous
// membership history. A renamed ticker is never joined to a return series.
export function extensionAudit(records, asOf, nominal) {
  return records.filter(r => {
    assert(validDate(r.known) && validDate(r.effective) && r.sources?.length, "缺公告日期或来源");
    return r.known <= asOf && r.effective <= asOf;
  }).map(({ prior20, firstObserved, ...r }) => {
    const turnover = prior20.map((row, i) => {
      assert(validDate(row.date) && row.date < r.effective && (!i || row.date > prior20[i - 1].date),
        "扩展样本包含事后或乱序行情");
      const amount = row.close * row.volume;
      assert(row.close > 0 && row.volume > 0 && Number.isFinite(amount));
      return amount;
    }).sort((a, b) => a - b);
    const median = turnover.length === 20 ? (turnover[9] + turnover[10]) / 2 : null;
    const observed = firstObserved?.date <= asOf ? firstObserved.date : null;
    if (r.kinds.includes("symbol_change")) assert(r.nextSymbol && r.nextSymbol !== r.symbol);
    return { ...r, lastPrior: prior20.at(-1)?.date ?? null, observed, median,
      participationPct: median ? 100 * nominal / median : null,
      abovePointOnePct: median ? nominal / median > 0.001 : null,
      needsReview: !median || (r.kinds.some(k => ["resumption", "symbol_change", "index_add"].includes(k))
        && observed !== r.effective) || (r.kinds.includes("delisting") && observed !== null) };
  });
}

export function writeOnce(directory, files) {
  mkdirSync(directory, { recursive: true });
  for (const name of Object.keys(files)) assert(!existsSync(join(directory, name)), "拒绝覆盖 " + name);
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(directory, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  }
}

function makePlan(options, digests) {
  const versions = options.versions?.split(",") ?? control;
  const protocol = json(options.protocol);
  const year = Number(protocol.asOf.slice(0, 4)) + 1;
  const allowed = [...control, ...Object.keys(protocol.rules)];
  assert.deepEqual(versions, versions.length === control.length ? control : allowed, "版本与登记不符");
  const symbols = [...rows(join(prior, "summary/coverage.csv"),
    ["market", "symbol", "from", "to", "n", "warmup"], digests)];
  assert.equal(new Set(symbols.map(s => key(s.market, s.symbol))).size, 383);
  const eligible = new Set(symbols.map(s => key(s.market, s.symbol)));
  const review = [], candidates = new Set();
  for (const r of rows(join(prior, "summary/全部候选.csv"),
    ["市场", "代码", "结果", "截止", "权益或跳空待核验日期"], digests)) {
    const security = key(r.市场, r.代码);
    assert(!candidates.has(security), "候选重复 " + security);
    candidates.add(security);
    assert.equal(r.结果 === "入样", eligible.has(security), security);
    if (r.结果 !== "入样") {
      const dates = r.权益或跳空待核验日期.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
      review.push({ security, reason: r.结果, through: r.截止, dates });
    }
  }
  assert.equal(candidates.size, 400);
  assert.equal(review.length, 17);
  const original = versions.length === control.length;
  const sources = original ? [prior + "/engine.sha256", prior + "/run.mjs"] :
    ["web/scripts/bs-cohort.mjs", ...["market", "signalGuideV3", "research", "researchVersions",
      "guideExecution", "trendStudy", "signalPerformance", "equitySessions", "usDailyAmount",
      "dailySignalInputs", "usActionReview", "signalAudit", "usCorporateActions", "v3SellRisk"]
      .map(name => "web/app/lib/" + name + ".ts")];
  for (const path of [...sources, prior + "/bars.sha256", "web/scripts/bs-walk-forward.mjs", "web/app/lib/csv.ts"]) {
    digests[path] = hash(readFileSync(path));
  }
  return {
    protocol, versions, horizons, embargo, dates: quarterWindows(year, year), symbols, review, digests,
    evaluation: "Signal quarter. B net %, S stock move %. Paired B excess in pp. Equal dates after within-day means. Touch from entry open to low <= -5%. Flag fewer than 8 completed signal dates.",
    timing: "Training exits strictly before the last 20 observed stock bars preceding quarter start. No fitting. Outcomes through asOf, with later exits also counted separately. Missing metrics are null.",
  };
}

function loadCalendars(plan, bars, windows, asOf) {
  const expected = new Map(read(prior + "/bars.sha256").trim().split(/\r?\n/).map(line =>
    [line.split("/").at(-1), line.split(" ")[0]]));
  const stocks = new Map();
  for (const s of plan.symbols) {
    const name = s.symbol + ".json";
    const file = join(bars, name);
    const stock = { ...s, counts: {}, expected: {}, issues: [] };
    stocks.set(key(s.market, s.symbol), stock);
    if (!existsSync(file)) {
      stock.issues.push("missing_bars");
      continue;
    }
    const data = read(file);
    const { candles } = JSON.parse(data);
    const history = asOf === plan.protocol.asOf ? data : read(join(cache, name));
    assert.equal(hash(history), expected.get(name), "冻结行情摘要不符 " + name);
    if (asOf !== plan.protocol.asOf) {
      const prefix = candles.filter(c => c.date <= plan.protocol.asOf);
      assert.equal(hash(JSON.stringify(prefix)), hash(JSON.stringify(JSON.parse(history).candles)), "历史前缀变更 " + name);
    }
    const dates = candles.map(c => c.date);
    assert(dates.every((d, i) => validDate(d) && (!i || d > dates[i - 1]) && d <= asOf && !candles[i].provisional), name);
    assert.equal(dates[+s.warmup], s.from);
    assert.equal(dates[+s.warmup + +s.n - 1], s.to);
    if (dates.at(-1) < asOf) stock.issues.push("stale_tail");
    Object.assign(stock, { dates, cutoffs: windows.map(w => trainingCutoff(dates, w.start)), sha256: hash(data) });
  }
  return stocks;
}

export function verifyRegistration(plan, frozen, asOf) {
  assert(validDate(asOf), "需提供有效的截止日");
  if (frozen) assert.deepEqual(plan, frozen.plan, "冻结规则、输入或样本发生变化");
  if (asOf === plan.protocol.asOf) return;
  const start = plan.dates[0].start;
  assert(frozen && asOf >= start && Date.parse(frozen.registeredAt) < Date.parse(start),
    "扩展区间须复用首季开始前的冻结清单");
}

export function runWalkForward(options) {
  const frozen = options.freeze ? json(options.freeze) : null;
  const plan = makePlan({ ...options, versions: options.versions ?? frozen?.plan.versions.join(",") }, {});
  const asOf = options.asOf ?? plan.protocol.asOf;
  verifyRegistration(plan, frozen, asOf);
  assert(asOf === plan.protocol.asOf || options.bars !== cache, "扩展区间需独立的行情目录");
  const windows = [...quarterWindows(+plan.protocol.start.slice(0, 4), +plan.protocol.asOf.slice(0, 4)),
    ...plan.dates.filter(d => d.start <= asOf)];
  const stocks = loadCalendars(plan, options.bars, windows, asOf);
  const groups = new Map();
  for (const market of ["CN", "US"]) for (const version of plan.versions)
    for (const side of ["B", "S"]) for (const h of horizons)
      groups.set(id(market, version, side, h), { market, version, side, h, folds: createFolds(windows) });
  const files = {}, seen = new Map();
  let events = 0;
  const fields = ["market", "symbol", "version", "side", "h", "date", "idx", "entry", "exit", "exitIdx",
    "status", "net", "move", "excess", "low"];
  const names = readdirSync(options.runs).sort();
  // Both cohort runners emit formal counts. Distinguish a proven zero from
  // an absent event file or a fully missing symbol/version.
  for (const file of names.filter(f => f.endsWith("-checks.csv"))) {
    for (const r of rows(join(options.runs, file), ["market", "symbol", "version", "formal"], files)) {
      const stock = stocks.get(key(r.market, r.symbol));
      assert(stock && plan.versions.includes(r.version) && /^\d+$/.test(r.formal), "核对表身份或计数异常");
      assert(!Object.hasOwn(stock.expected, r.version), "重复核对记录");
      stock.expected[r.version] = +r.formal;
    }
  }
  for (const file of names.filter(f => f.endsWith("-events.csv"))) {
    for (const r of rows(join(options.runs, file), fields, files)) {
      const security = key(r.market, r.symbol), stock = stocks.get(security);
      const group = groups.get(id(r.market, r.version, r.side, r.h));
      assert(stock && group && stock.market === r.market, "主池之外的证券或版本 " + security);
      if (!stock.dates) continue;
      const unique = [security, r.version, r.side, r.date].join("/");
      const bit = 1 << horizons.indexOf(+r.h), previous = seen.get(unique) ?? 0;
      assert(!(previous & bit), "重复事件 " + unique);
      seen.set(unique, previous | bit);
      events++;
      assert.equal(stock.dates[+r.idx], r.date, unique);
      assert(r.date >= stock.from && r.date <= asOf, unique);
      assert.equal(stock.dates[+r.idx + 1] ?? "", r.entry, unique);
      assert.equal(r.status === "no_next", !r.entry, unique);
      if (r.exit) {
        assert(r.entry && +r.exitIdx >= +r.idx + +r.h, unique);
        assert.equal(stock.dates[+r.exitIdx], r.exit, unique);
      }
      const counts = stock.counts[r.version] ??= { 5: 0, 10: 0, 20: 0, distinct: 0 };
      if (!previous) counts.distinct++;
      counts[r.h]++;
      recordEvent(group.folds, stock.cutoffs, r, asOf);
    }
  }
  const coverage = [...stocks.values()].map(stock => {
    const { market, symbol, issues, expected, counts, sha256, dates } = stock;
    const missing = plan.versions.filter(v => expected[v] !== (counts[v]?.distinct ?? 0) ||
      horizons.some(h => (counts[v]?.[h] ?? 0) !== expected[v]));
    return { market, symbol, issues, missing, expected, counts, sha256, through: dates?.at(-1) ?? null };
  });
  const quarterly = [...groups.values()].flatMap(({ folds, ...group }) => {
    const missing = coverage.filter(s => s.market === group.market &&
      (s.issues.length || s.missing.includes(group.version))).length;
    return folds.map(f => ({ ...group, ...foldSummary(f, asOf, missing, group.side),
      retrospective: f.window.start <= plan.protocol.asOf }));
  });
  const evidence = options.extensions ? json(options.extensions) : null;
  if (evidence) assert(evidence.through <= asOf, "不能引用截止日后的扩展证据");
  const extensions = extensionAudit(evidence?.records ?? [], asOf, plan.protocol.nominal);
  const historical = [...seen.keys()].filter(k => k.slice(-10) <= plan.protocol.asOf).sort();
  const signalHash = hash(historical.join("\n"));
  if (frozen && coverage.every(c => !c.issues.includes("missing_bars"))) {
    assert.equal(signalHash, frozen.signalHash, "历史信号不符，禁止回填或修改历史");
  }
  const audit = { asOf, files, coverage, extensionHash: options.extensions ? hash(read(options.extensions)) : null,
    freezeHash: frozen ? hash(read(options.freeze)) : null };
  const result = { "quarterly.json": quarterly, "audit.json": audit, "extensions.json": extensions };
  if (!frozen) result["freeze.json"] = { registeredAt: new Date().toISOString(), plan, signalHash };
  writeOnce(options.output, result);
  return { events, signals: seen.size, folds: quarterly.length, tracked: coverage.length, extensions: extensions.length,
    incomplete: coverage.filter(c => c.issues.length || c.missing.length).length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    runs: { type: "string", default: prior + "/runs" }, output: { type: "string" },
    bars: { type: "string", default: cache }, protocol: { type: "string", default: "outputs/bs-opt-20261231/protocol.json" },
    versions: { type: "string" }, extensions: { type: "string" }, freeze: { type: "string" }, asOf: { type: "string" },
  } });
  assert(values.output, "需指定 --output");
  console.log(runWalkForward(values));
}
