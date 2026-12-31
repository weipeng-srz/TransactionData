import { benchmarkSignalBars } from "./dailyFinality.ts";
import { priorSignalVolume } from "./dailySignalInputs.ts";
import { equitySessionClose, getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";
import { aggregateCandles, type Candle, type GuidePoint } from "./market.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { BenchmarkDataset } from "./researchVersions.ts";
import type { StockMarket } from "./security.ts";
import { v3BenchmarkIssue } from "./signalGuideV3.ts";

export type BenchmarkReading = {
  key: string;
  dataset: BenchmarkDataset | null;
  candles: Candle[];
  status: string;
};

// Keep missing evidence distinct from an observed, weak relative return.
// Some b marks are watch-only even with a perfect benchmark.
export function benchmarkObservationNote(daily: Candle[], guides: Array<GuidePoint | null>) {
  let missing = 0, provisional = 0, candidates = 0;
  for (let i = 0; i < daily.length && !daily[i].provisional; i++) {
    const guide = guides[i];
    const issue = v3BenchmarkIssue(guide);
    if (!issue) continue;
    if (issue === "missing") missing++;
    else provisional++;
    if (guide?.setup !== "超跌反弹") continue;
    const prior = priorSignalVolume(daily, i);
    if (prior && daily[i].volume >= prior) candidates++;
  }
  if (!missing && !provisional) return "";
  return `定稿段内 ${missing + provisional} 个观察 b 缺基准证据（缺同期数据 ${missing}，未定稿 ${provisional}）。`
    + `其中 ${candidates} 个放量或平量超跌反弹暂不能确认 B，补齐后仍须核对相对强度。`;
}

// During the session, only an explicitly covered prior day is expected.
// A new post-close request must start strictly after the exchange close.
export function benchmarkSchedule(market: StockMarket, now = new Date()) {
  const session = getHoldingDailySession(market, now);
  if (!session) return { expected: "", closeDelay: null };
  const { date, closeTime, localDate, localTime } = session;
  if (date < localDate || localTime > closeTime) return { expected: date, closeDelay: null };
  const remaining = Date.parse(date + "T" + closeTime + "Z") - Date.parse(date + "T" + localTime + "Z");
  return { expected: previousEquitySessions(market, date, 1)[0] ?? "", closeDelay: remaining + 2_000 };
}

export function benchmarkBars(dataset: BenchmarkDataset, market: StockMarket) {
  if (dataset.priceBasis?.includes("待核验")) return [];
  const { requestedAt, observedAt, receivedAt } = dataset;
  const receipt = exchangeClock(market, new Date(receivedAt));
  if (!observedAt || observedAt > receipt.date + " " + receipt.time) throw new Error("基准采集时间无效");
  const daily = aggregateCandles(dataset.rows, dataset.codes[0], "1d");
  if (!daily.length || daily.at(-1)!.date > receipt.date) throw new Error("基准日期无效");
  return benchmarkSignalBars(daily, market, requestedAt).map(bar => {
    const close = equitySessionClose(market, bar.date);
    return close === null || (close && observedAt < bar.date + " " + close)
      ? { ...bar, provisional: true } : bar;
  });
}

const retryDelays = [15_000, 60_000, 180_000];

// Retries stay inside one selection and one exchange day. The close starts a
// fresh budget even if every intraday request failed or no live quote arrived.
export function watchBenchmark(
  key: string, market: StockMarket, timers: Pick<Window, "setTimeout" | "clearTimeout">,
  request: (signal: AbortSignal) => Promise<BenchmarkDataset>,
  publish: (reading: BenchmarkReading) => void,
) {
  const controller = new AbortController();
  let timer: number | undefined;
  let dataset: BenchmarkDataset | null = null;
  let candles: Candle[] = [];
  const load = async (attempt: number) => {
    const started = benchmarkSchedule(market);
    let failed = false;
    try {
      const result = await request(controller.signal);
      if (controller.signal.aborted) return;
      candles = benchmarkBars(result, market);
      dataset = result;
    } catch {
      if (controller.signal.aborted) return;
      failed = true;
    }
    const { expected, closeDelay } = benchmarkSchedule(market);
    const finalized = candles.findLast(bar => !bar.provisional)?.date;
    const pending = dataset?.priceBasis?.includes("待核验");
    const missing = expected && !candles.some(bar => bar.date === expected && !bar.provisional);
    const provisional = candles.find(bar => bar.provisional)?.date;
    const problem = failed || pending || missing || !finalized;
    const delay = problem ? retryDelays[attempt] : undefined;
    const crossed = started.closeDelay != null && closeDelay == null;
    const onClose = crossed || (closeDelay != null && (delay == null || delay >= closeDelay));
    const status = [
      failed && (dataset ? "补取失败，保留上次结果" : "加载失败"),
      pending && "权益待核验，已排除",
      finalized && "定稿至 " + finalized,
      provisional && "未定稿 " + provisional,
      !expected ? "日历覆盖不足，未推断上个交易日" : missing && !pending && "缺 " + expected + " 定稿数据",
      onClose ? "收盘后补取" : delay != null ? `${delay / 1000} 秒后重试（${attempt + 1}/${retryDelays.length}）`
        : problem && "本轮重试已结束",
    ].filter(Boolean).join(" · ");
    publish({ key, dataset, candles, status });
    if (onClose) timer = timers.setTimeout(() => void load(0), closeDelay ?? 0);
    else if (delay != null) timer = timers.setTimeout(() => void load(attempt + 1), delay);
  };
  void load(0);
  return () => {
    controller.abort();
    timers.clearTimeout(timer);
  };
}
