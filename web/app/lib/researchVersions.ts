import { validMarketDay, validMarketTime } from "./cnMarketValidation.ts";
import { benchmarkSignalBars } from "./dailyFinality.ts";
import type { DailySignalInputs } from "./dailySignalInputs.ts";
import { equitySessionClose } from "./equitySessions.ts";
import type { HoldingDailyHistory } from "./holdingDailyLevels.ts";
import { calculateIndicators, type Candle, type ParsedDataset } from "./market.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { backtestGuideSignals, collectGuideSignals, type SignalBacktest } from "./research.ts";
import { cnStockCodePattern, usStockSymbolPattern, type StockMarket } from "./security.ts";

// Bump the engine revision when the guide rules, cost or execution model changes.
// Only the normalized market inputs used by this study leave the page.
const legacyFormat = "trendsight-daily-bs-v1";
const format = "trendsight-daily-bs-v2";
export const researchFileLimit = 3 * 1024 * 1024;
export const dailyStudyPeriods = [5, 10, 20];
export const dailyStudyExecution = {
  costModel: "liquidity", positionValue: 80_000, exitRule: "fixed", recentWindowPeriods: 252,
} as const;
type Identity = { market: StockMarket; code: string };
export type BenchmarkDataset = ParsedDataset & {
  requestedAt: Date; receivedAt: string; provider: string; observedAt: string;
};

export type DailyStudy = Identity & {
  name: string;
  rule: "stable" | "v2" | "v3";
  fee: number;
  daily: Candle[];
  benchmark: Candle[];
  benchmarkCode: string;
  benchmarkDataset: BenchmarkDataset | null;
  dataset: ParsedDataset & { dailyHistory?: HoldingDailyHistory };
  cachedAt?: string;
  ready: boolean;
  closeProof?: { source: string; fetchedAt: string; observedAt: string; retainedAt: string; independentClose?: true };
  result: SignalBacktest;
};

type Bar = Pick<Candle, "date" | "open" | "high" | "low" | "close" | "volume" | "amount" | "adjustedAmount"> & DailySignalInputs & {
  factor: number | null;
  raw: [number, number, number, number] | null;
};
type Series = {
  code: string; source: string; priceBasis: string; adjustmentSource: string; amountBasis: string;
  adjustmentEvidence?: string;
  observedAt: string; receivedAt: string; bars: Bar[];
};
type Inputs = Identity & {
  name: string;
  currency: "CNY" | "USD";
  daily: Series;
  cachedAt: string;
  excludedDate: string;
  closeProof: NonNullable<DailyStudy["closeProof"]> | null;
  benchmark: Series;
  benchmarkRequestedAt: string;
  parameters: typeof dailyStudyExecution & {
    ruleVersion: DailyStudy["rule"]; roundTripCostPct: number; periods: number[];
    maxParticipationPct?: number | null;
  };
};
type StudyResult = { backtest: SignalBacktest; signals: Array<{ date: string; direction: string; score: number }> };
type StudyBody = { format: string; inputs: Inputs; result: StudyResult };
export type ResearchVersion = StudyBody & { id: string; savedAt: string; sha256: string };

// Keep an explicit whitelist: uploaded files and live candles may have other,
// non-market fields. V1 never supplied any of these inputs.
function signalFields(bar: DailySignalInputs): DailySignalInputs {
  return {
    ...(bar.splitRatio !== undefined && { splitRatio: bar.splitRatio }),
    ...(bar.rawClose !== undefined && { rawClose: bar.rawClose }),
    ...(bar.amountEstimated && { amountEstimated: true }),
    ...(bar.amountOutOfRange && { amountOutOfRange: true }),
  };
}

function freezeSeries(
  dataset: ParsedDataset | undefined, bars: Candle[], code: string,
  source = "", observedAt = "", receivedAt = "", history?: HoldingDailyHistory,
): Series {
  return {
    code, source, observedAt, receivedAt, priceBasis: dataset?.priceBasis ?? "",
    adjustmentSource: dataset?.adjustmentSource ?? "", amountBasis: dataset?.amountBasis ?? "",
    adjustmentEvidence: dataset?.adjustmentEvidence ?? "",
    bars: bars.map(bar => {
      const { date, open, high, low, close, volume, amount, adjustedAmount } = bar;
      const raw = history?.priceBasis === "不复权" && history.bars.get(date);
      return {
        date, open, high, low, close, volume, amount, adjustedAmount,
        factor: dataset?.dailyContexts[date]?.adjustmentFactor ?? null,
        raw: raw ? [raw.open, raw.high, raw.low, raw.close] : null,
        ...signalFields(bar),
      };
    }),
  };
}

function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function text(s: unknown) {
  return typeof s === "string" && s.length <= 256 && !/[\r\n]/.test(s);
}

function shape(value: unknown, keys: string) {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(" ") === keys.split(" ").sort().join(" ");
}

function stamp(iso: string, max = Date.now()) {
  return typeof iso === "string" && Date.parse(iso) <= max && new Date(iso).toISOString() === iso;
}

function wallTime(s: string, market: StockMarket, receipt: string) {
  if (!text(s) || s.length !== 19 || s[10] !== " " || !validMarketDay(s.slice(0, 10)) || !validMarketTime(s.slice(11))) return false;
  const { date, time } = exchangeClock(market, new Date(receipt));
  return s <= date + " " + time;
}

function prices(values: number[]) {
  const [open, high, low, close] = values;
  return values.length === 4 && values.every(v => Number.isFinite(v) && v > 0 && v < 1e15)
    && low <= Math.min(open, close) && high >= Math.max(open, close);
}

function validateSeries(s: Series, market: StockMarket, max: number, benchmark: boolean, legacy: boolean) {
  const symbol = market === "CN" ? cnStockCodePattern : usStockSymbolPattern;
  requireValue(shape(s, "code source observedAt receivedAt priceBasis adjustmentSource amountBasis bars" + (legacy ? "" : " adjustmentEvidence"))
    && (legacy || text(s.adjustmentEvidence))
    && [s.code, s.source, s.observedAt, s.receivedAt, s.priceBasis, s.adjustmentSource, s.amountBasis].every(text)
    && symbol.test(s.code) && Array.isArray(s.bars) && s.bars.length <= 2000, "行情版本结构或证券代码无效");
  if (benchmark && !s.bars.length && !s.receivedAt && !s.observedAt) return;
  requireValue(stamp(s.receivedAt, max) && (!s.observedAt || wallTime(s.observedAt, market, s.receivedAt)), "行情采集或接收时刻无效");
  if (benchmark && !s.bars.length) return;
  requireValue(s.bars.length && !s.priceBasis.includes("待核验"), "缺定稿行情或价格口径待核验");
  const receipt = exchangeClock(market, new Date(s.receivedAt));
  let prior = "";
  for (const row of s.bars) {
    const extra = legacy || !row ? "" : Object.keys(signalFields(row)).map(key => " " + key).join("");
    requireValue(shape(row, "date open high low close volume amount adjustedAmount factor raw" + extra)
      && text(row.date) && validMarketDay(row.date) && row.date > prior && row.date <= receipt.date
      && prices([row.open, row.high, row.low, row.close])
      && [row.volume, row.amount, row.adjustedAmount].every(v => Number.isFinite(v) && v >= 0 && v < 1e30)
      && (row.factor === null || (Number.isFinite(row.factor) && row.factor > 0))
      && (row.splitRatio === undefined || (market === "US" && Number.isFinite(row.splitRatio) && row.splitRatio > 0 && row.splitRatio !== 1))
      && (row.rawClose === undefined || (Number.isFinite(row.rawClose) && row.rawClose > 0 && row.rawClose < 1e15))
      && (row.amountEstimated === undefined || row.amountEstimated === true)
      && (row.amountOutOfRange === undefined || (market === "US" && row.amountOutOfRange === true && !row.amountEstimated && row.rawClose))
      && (row.raw === null || (Array.isArray(row.raw) && prices(row.raw)
        && (row.rawClose === undefined || row.rawClose === row.raw[3]))), "日 K 日期、顺序、量价或复权数据无效");
    const close = equitySessionClose(market, row.date);
    requireValue(close !== null, benchmark ? "基准包含已知休市日" : "个股包含已知休市日");
    if (close) requireValue(row.date + " " + close <= (s.observedAt || receipt.date + " " + receipt.time), "日 K 早于收盘时刻采集");
    prior = row.date;
  }
}

function validateCloseProof(proof: Inputs["closeProof"], market: StockMarket, end: string, max: number) {
  if (proof === null) return;
  const independent = proof?.independentClose === true;
  requireValue(shape(proof, "source fetchedAt observedAt retainedAt" + (independent ? " independentClose" : ""))
    && text(proof.source) && stamp(proof.fetchedAt, max)
    && wallTime(proof.observedAt, market, proof.fetchedAt) && proof.observedAt.slice(0, 10) === end
    && (proof.retainedAt === "" || (stamp(proof.retainedAt, max) && proof.retainedAt >= proof.fetchedAt)),
  "收盘核验来源或时刻无效");
  const close = equitySessionClose(market, end);
  const time = proof.observedAt.slice(11);
  if (independent) {
    // reviewUSCloseEvidence permits only this last print with a separate
    // completed-session source. Keep its actual timestamp in the archive.
    const fetched = exchangeClock(market, new Date(proof.fetchedAt));
    requireValue(market === "US" && close && time === (Number(close.slice(0, 2)) - 1) + ":59:00"
      && fetched.date + " " + fetched.time >= end + " " + close, "美股独立收盘核验时刻无效");
  } else if (close) {
    requireValue(market === "US" ? time === close : time >= close, "收盘核验报价不在有效收盘时段");
  }
}

function validateInputs(input: Inputs, security: Identity, max: number, legacy = false) {
  requireValue(shape(input, "market code name currency daily cachedAt excludedDate closeProof benchmark benchmarkRequestedAt parameters")
    && text(input.name) && text(input.excludedDate) && text(input.cachedAt) && text(input.benchmarkRequestedAt), "版本字段不完整");
  const { market, code, daily, benchmark, parameters, closeProof, excludedDate } = input;
  requireValue(code === security.code && market === security.market && daily?.code === code
    && input.currency === (market === "US" ? "USD" : "CNY"), "版本与当前证券、市场或币种不匹配，请先切换到对应证券");
  const cap = parameters?.maxParticipationPct;
  requireValue(shape(parameters, "ruleVersion roundTripCostPct periods costModel positionValue exitRule recentWindowPeriods"
    + (legacy ? "" : " maxParticipationPct"))
    && (legacy || cap === null || (cap !== undefined && Number.isFinite(cap) && cap >= 0 && cap <= 100))
    && ["stable", "v2", "v3"].includes(parameters.ruleVersion)
    && Number.isFinite(parameters.roundTripCostPct) && parameters.roundTripCostPct >= 0 && parameters.roundTripCostPct <= 5
    && JSON.stringify(parameters.periods) === JSON.stringify(dailyStudyPeriods)
    && Object.entries(dailyStudyExecution).every(([k, v]) => parameters[k as keyof typeof dailyStudyExecution] === v),
  "回测规则、观察期或费用参数不受支持");
  validateSeries(daily, market, max, false, legacy);
  validateSeries(benchmark, market, max, true, legacy);
  const end = daily.bars.at(-1)!.date;
  // A live candle may arrive after the historical series, but never after the archive.
  requireValue(!excludedDate || (validMarketDay(excludedDate) && equitySessionClose(market, excludedDate) !== null && excludedDate > end
    && excludedDate <= exchangeClock(market, new Date(max)).date), "未定稿截断日期无效");
  requireValue(!input.cachedAt || input.cachedAt === daily.receivedAt, "缓存时刻与原始接收时刻不符");
  requireValue(benchmark.receivedAt ? stamp(input.benchmarkRequestedAt, Date.parse(benchmark.receivedAt))
    : !input.benchmarkRequestedAt, "基准请求时间无效");
  if (benchmark.bars.length) {
    requireValue(benchmark.bars.at(-1)!.date <= end, "基准包含未来数据");
    const [last] = benchmarkSignalBars(restore(benchmark.bars.slice(-1)), market, new Date(input.benchmarkRequestedAt));
    requireValue(!last.provisional, "基准请求时末日尚未过收盘时刻");
  }
  validateCloseProof(closeProof, market, end, max);
}

// Include all price/volume fields consumed by the current engine. Recompute
// chart-only derived fields rather than importing indicators or guide decisions.
function restore(rows: Bar[]): Candle[] {
  return rows.map((bar, index) => {
    const { date, open, high, low, close, volume, amount, adjustedAmount } = bar;
    const previous = rows[index - 1]?.close ?? open;
    return {
      date, key: date, label: date.slice(5), time: "", open, high, low, close, volume, amount, adjustedAmount,
      ...signalFields(bar),
      turnoverPct: null, vwap: volume ? adjustedAmount / volume : close,
      change: close - previous, changePct: (close - previous) / previous * 100,
    };
  });
}

function replay(inputs: Inputs, legacyV1 = false): StudyResult {
  const { market, code, name, parameters, excludedDate } = inputs;
  const daily = restore(inputs.daily.bars);
  const benchmark = restore(inputs.benchmark.bars);
  const indicators = calculateIndicators(daily, { version: parameters.ruleVersion, benchmark });
  const backtest = backtestGuideSignals(daily, indicators, parameters.periods, {
    ...parameters, market, code, name, benchmark, legacyV1, maxParticipationPct: parameters.maxParticipationPct ?? undefined,
  });
  if (excludedDate) backtest.excludedDate = excludedDate;
  const signals = collectGuideSignals(indicators.guidePoints).map(({ index, guide }) => ({
    date: daily[index].date, direction: guide.type, score: guide.score,
  }));
  return { backtest, signals };
}

export function prepareStudy(study: DailyStudy, cutoff = Date.now()): StudyBody {
  const { market, code, daily, benchmark, dataset, benchmarkCode, benchmarkDataset, result } = study;
  const history = dataset.dailyHistory;
  requireValue(study.ready && history?.covered && history.code === code && history.market === market
    && dataset.codes.length === 1 && dataset.codes[0] === code, "等待本股日 K 加载及核验完成");
  const boundary = daily.findIndex(bar => bar.provisional);
  const finished = boundary < 0 ? daily : daily.slice(0, boundary);
  const end = finished.at(-1)?.date;
  requireValue(end, "暂无定稿日 K，不能保存版本");
  const index = benchmarkDataset?.codes[0] === benchmarkCode ? benchmarkDataset : undefined;
  const inputs: Inputs = {
    market, code, name: study.name, currency: market === "CN" ? "CNY" : "USD",
    daily: freezeSeries(dataset, finished, code, history.source, history.observedAt, history.updatedAt, history),
    cachedAt: study.cachedAt ?? "", excludedDate: daily[boundary]?.date ?? "",
    closeProof: study.closeProof?.observedAt.slice(0, 10) === end ? { ...study.closeProof } : null,
    benchmark: freezeSeries(index, benchmark.filter(bar => !bar.provisional && bar.date <= end),
      benchmarkCode, index?.provider, index?.observedAt, index?.receivedAt),
    benchmarkRequestedAt: index?.requestedAt.toISOString() ?? "",
    parameters: { ...dailyStudyExecution, ruleVersion: study.rule, roundTripCostPct: study.fee,
      maxParticipationPct: result.maxParticipationPct ?? null, periods: [...dailyStudyPeriods] },
  };
  validateInputs(inputs, study, cutoff);
  const saved = replay(inputs);
  requireValue(JSON.stringify(saved.backtest) === JSON.stringify(result), "复算与当前回测不一致，停止保存，请重试");
  return { format, inputs, result: saved };
}

async function digest(value: unknown) {
  requireValue(globalThis.crypto?.subtle, "请使用 HTTPS 或 localhost 保存和核验版本");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}

export async function saveStudy(study: DailyStudy, savedAt = new Date().toISOString()): Promise<ResearchVersion> {
  requireValue(stamp(savedAt), "版本保存时间无效");
  const body = prepareStudy(study, Date.parse(savedAt));
  const id = await digest({ format, inputs: body.inputs });
  const archive = { ...body, id, savedAt };
  return { ...archive, sha256: await digest(archive) };
}

const heading = "## 日 K 回测版本";
const prefix = /<!-- (trendsight-daily-bs-v[12]) -->\n\n```json\n/;

export function studyMarkdown(version: ResearchVersion) {
  const data = JSON.stringify(version).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("`", "\\u0060");
  return "\n\n" + heading + "\n\n输入摘要（SHA-256） `" + version.id
    + "`\n\n在专业视图「模型与风险 → 研究数据版本」导入本报告，可用存档日 K 与基准重新计算当次 B/S。"
    + "仅核验内嵌版本，未验证报告其他内容或数据来源。\n\n<details>\n<summary>日 K 输入与复算结果</summary>\n\n"
    + "<!-- " + version.format + " -->\n\n```json\n" + data + "\n```\n\n</details>\n";
}

// Only the local summary reader passes null. The page always binds imports to its active security.
export async function readStudy(content: string, security: Identity | null): Promise<ResearchVersion> {
  requireValue(content.length <= researchFileLimit && new TextEncoder().encode(content).byteLength <= researchFileLimit,
    "文件超过 3 MiB，无法读取");
  const source = content.trim().replaceAll("\r\n", "\n");
  const parts = source.split(prefix);
  requireValue(parts.length <= 3, "存在多份版本，请分别导入");
  if (parts.length === 3) requireValue(parts[2].endsWith("\n```\n\n</details>"), "研究报告附件不完整");
  const json = parts.length === 3 ? parts[2].split("\n```", 1)[0] : source;
  let archive: ResearchVersion;
  try { archive = JSON.parse(json); } catch { throw new Error("请导入完整的版本 JSON 或包含版本的研究报告"); }
  requireValue(shape(archive, "format inputs result id savedAt sha256") && [format, legacyFormat].includes(archive.format)
    && (parts.length === 1 || parts[1] === archive.format)
    && stamp(archive.savedAt) && typeof archive.id === "string" && typeof archive.sha256 === "string", "版本格式或保存时间不受支持");
  const { inputs, result, id, savedAt, sha256 } = archive;
  const legacy = archive.format === legacyFormat;
  requireValue(inputs?.market === "CN" || inputs?.market === "US", "版本市场无效");
  validateInputs(inputs, security === null ? inputs : security, Date.parse(savedAt), legacy);
  requireValue(id === await digest({ format: archive.format, inputs })
    && sha256 === await digest({ format: archive.format, inputs, result, id, savedAt }),
    "版本摘要不匹配，文件可能被改动");
  const computed = replay(inputs, legacy);
  requireValue(JSON.stringify(computed) === JSON.stringify(result), "回测复算与存档不符，规则或数据可能已变化");
  return { format: archive.format, inputs, result: computed, id, savedAt, sha256 };
}

function compareRows<T extends { date: string }>(before: T[], after: T[]) {
  const prior = new Map(before.map(row => [row.date, row]));
  const next = new Map(after.map(row => [row.date, row]));
  const added = after.filter(row => !prior.has(row.date));
  const removed = before.filter(row => !next.has(row.date));
  const revised = after.filter(row => prior.has(row.date) && JSON.stringify(row) !== JSON.stringify(prior.get(row.date)));
  return {
    added: added.length, removed: removed.length, revised: revised.length,
    examples: revised.slice(-3).map(row => ({ before: prior.get(row.date)!, after: row })),
  };
}

export function compareStudies(before: StudyBody, after: StudyBody) {
  const a = before.inputs, b = after.inputs;
  requireValue(a.market === b.market && a.code === b.code, "仅支持比较同一市场的同一证券");
  const changes: string[] = [];
  if (before.format !== after.format) changes.push("回测引擎版本");
  if (a.name !== b.name) changes.push("证券名称");
  if (a.parameters.ruleVersion !== b.parameters.ruleVersion) changes.push("规则");
  if (a.parameters.roundTripCostPct !== b.parameters.roundTripCostPct) changes.push("交易摩擦");
  if ((a.parameters.maxParticipationPct ?? null) !== (b.parameters.maxParticipationPct ?? null)) changes.push("成交额占比上限");
  if (a.benchmark.code !== b.benchmark.code) changes.push("计算基准");
  if (a.excludedDate !== b.excludedDate) changes.push("未定稿截点");
  for (const key of ["daily", "benchmark"] as const) {
    const label = key === "daily" ? "本股" : "基准";
    if (a[key].priceBasis !== b[key].priceBasis || a[key].adjustmentSource !== b[key].adjustmentSource) changes.push(label + "复权口径");
    if ((a[key].adjustmentEvidence ?? "") !== (b[key].adjustmentEvidence ?? "")) changes.push(label + "权益核对");
    if (a[key].source !== b[key].source || a[key].amountBasis !== b[key].amountBasis) changes.push(label + "来源或成交额口径");
    if (a[key].receivedAt !== b[key].receivedAt || a[key].observedAt !== b[key].observedAt) changes.push(label + "采集或接收时间");
  }
  if (a.cachedAt !== b.cachedAt || a.benchmarkRequestedAt !== b.benchmarkRequestedAt
    || JSON.stringify(a.closeProof) !== JSON.stringify(b.closeProof)) changes.push("缓存、请求或收盘证据");
  return {
    changes, daily: compareRows(a.daily.bars, b.daily.bars),
    benchmark: a.benchmark.code === b.benchmark.code ? compareRows(a.benchmark.bars, b.benchmark.bars) : null,
    signals: compareRows(before.result.signals, after.result.signals),
  };
}
