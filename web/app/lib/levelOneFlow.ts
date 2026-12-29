import { parseCsvRecords } from "./csv.ts";
import { dailyTradeHeader, readDailyTradesMetadata, type DailyTradesRequest } from "./dailyTrades.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { readTradeAudit } from "./tradeIntegrity.ts";

const thresholds = [0, 3_000_000, 5_000_000];

type Slice = {
  time: string;
  seconds: number;
  cents: number;
  direction: "buy" | "sell" | "unknown";
  row: string[];
};

export type FlowBucket = {
  threshold: number;
  count: number;
  unknownCount: number;
  buy: number;
  sell: number;
  unknown: number;
  net: number | null;
  coverage: number | null;
};

export type LevelOneFlowSummary = {
  firstTime: string;
  lastTime: string;
  windowEnd: string | null;
  amountBasis: string;
  totals: FlowBucket[];
  exclusiveTotals: (FlowBucket & { upperExclusive: number | null })[];
  windows: { minutes: number; latest: FlowBucket[]; previous: FlowBucket[] }[];
  trend: { minutes: number; end: string; partial: boolean; buckets: FlowBucket[] }[];
  closingRows: string[][];
  afterCount: number;
  uncertainCount: number;
};

export function asSlice(row: string[], request: Pick<DailyTradesRequest, "code" | "date">): Slice {
  const [date, time, , code] = row;
  if (date !== request.date || code !== request.code) throw new Error("L1 记录与所选证券或交易日不一致");
  const cents = Math.round(Number(row[11]) * 100);
  if (row.length < 16 || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)
    || !row[11].trim() || !Number.isSafeInteger(cents) || cents < 0) throw new Error("L1 时间或成交金额不完整");
  const [hour, minute, second] = time.split(":").map(Number);
  // Do not infer an aggressor from price changes, auction prints, or a
  // provider's side label outside continuous trading.
  const continuous = row[14] === "连续竞价";
  const buy = continuous && row[12] === "买盘" && (row[13] === "2" || row[13] === "B");
  const sell = continuous && row[12] === "卖盘" && (row[13] === "1" || row[13] === "S");
  return { row, time, cents, seconds: hour * 3600 + minute * 60 + second, direction: buy ? "buy" : sell ? "sell" : "unknown" };
}

function summarize(slices: Slice[], exclusive = false): FlowBucket[] {
  return thresholds.map((threshold, i) => {
    let count = 0, unknownCount = 0, buy = 0, sell = 0, unknown = 0;
    for (const { cents, direction } of slices) {
      if (cents < threshold * 100 || (exclusive && cents >= (thresholds[i + 1] ?? Infinity) * 100)) continue;
      count++;
      if (direction === "buy") buy += cents;
      else if (direction === "sell") sell += cents;
      else {
        unknown += cents;
        unknownCount++;
      }
    }
    const known = buy + sell;
    return {
      threshold, count, unknownCount, buy: buy / 100, sell: sell / 100, unknown: unknown / 100,
      net: known ? (buy - sell) / 100 : null,
      coverage: known + unknown ? known / (known + unknown) : null,
    };
  });
}

// Exchange-aligned intervals complement the trailing windows. Gaps stay
// visible, and no interval spans lunch. Include the exact 09:30 / 13:00 print.
function sessionTrend(regular: Slice[], minutes: number) {
  const end = regular.at(-1)?.seconds ?? 0;
  const step = minutes * 60;
  return [9 * 3600 + 30 * 60, 13 * 3600].flatMap((start) => {
    if (start > end) return [];
    const length = Math.min(120 / minutes, Math.max(1, Math.ceil((end - start) / step)));
    const groups = Array.from({ length }, (): Slice[] => []);
    for (const slice of regular) {
      if (slice.seconds < start || slice.seconds > start + 7200) continue;
      const index = Math.max(0, Math.ceil((slice.seconds - start) / step) - 1);
      groups[index].push(slice);
    }
    return groups.map((group, index) => {
      const to = start + (index + 1) * step;
      const label = [Math.floor(to / 3600), (to / 60) % 60].map((n) => String(n).padStart(2, "0")).join(":");
      return { minutes, end: label, partial: to > end, buckets: summarize(group) };
    });
  });
}

export function analyzeLevelOneCsv(csv: string, request: Pick<DailyTradesRequest, "code" | "date">) {
  const [meta, header, ...rows] = parseCsvRecords(csv.replace(/^\uFEFF/, ""));
  if (meta?.[0] !== "#META" || !meta.includes(`股票代码=${request.code}`) || !meta.includes(`交易日期=${request.date}`)
    || header?.[11] !== "成交金额(元)" || header[14] !== "交易时段" || !rows.length) {
    throw new Error("L1 文件缺少匹配的证券、交易日或有效明细");
  }
  const slices = rows.map((row) => asSlice(row, request)).sort((a, b) => a.seconds - b.seconds);
  const audit = readTradeAudit(meta, rows);
  const last = slices[slices.length - 1];
  // Anchor intraday comparisons to the last regular print, even if the
  // latest file contains subsequent fixed-price trades after the close.
  const regular = slices.filter(({ row }) => ["连续竞价", "开盘集合竞价", "收盘集合竞价"].includes(row[14]));
  const end = regular.at(-1);
  const closingRows = slices.filter(({ row }) => row[14] !== "连续竞价" && row[14] !== "开盘集合竞价").map(({ row }) => row);
  const flow: LevelOneFlowSummary = {
    firstTime: slices[0].time,
    lastTime: last.time,
    windowEnd: end?.time ?? null,
    totals: summarize(slices),
    exclusiveTotals: summarize(slices, true).map((bucket, i) => ({ ...bucket, upperExclusive: thresholds[i + 1] ?? null })),
    trend: [5, 15].flatMap((minutes) => sessionTrend(regular, minutes)),
    amountBasis: meta.find((cell) => cell.startsWith("成交金额口径="))?.slice("成交金额口径=".length) || "金额来源待核验",
    windows: [5, 15].map((minutes) => {
      const start = (end?.seconds ?? 0) - minutes * 60;
      return {
        minutes,
        latest: summarize(regular.filter(({ seconds }) => seconds > start)),
        previous: summarize(regular.filter(({ seconds }) => seconds > start - minutes * 60 && seconds <= start)),
      };
    }),
    closingRows,
    afterCount: closingRows.filter((row) => row[14] === "盘后交易").length,
    uncertainCount: closingRows.filter((row) => row[14].includes("待核验")).length,
  };
  const recordKind = meta.find((cell) => cell.startsWith("记录类型="))?.slice("记录类型=".length) || "类型待核验";
  // Guard the data, not just the main table. The evidence panel, threshold
  // bands, trend and previous-window deltas must all see the same gap.
  const stale = meta.includes("快照状态=过期");
  if (stale || audit?.mode === "暂停") {
    const buckets = [flow.totals, flow.exclusiveTotals, ...flow.windows.flatMap(w => [w.latest, w.previous]), ...flow.trend.map(t => t.buckets)];
    for (const group of buckets) for (const bucket of group) bucket.net = null;
  }
  const captured = meta.find(cell => cell.startsWith("采集时间="))?.slice("采集时间=".length) ?? "";
  return { ...readDailyTradesMetadata(csv), recordKind, audit, flow, captured, stale, count: slices.length };
}

export type LevelOneFile = { csv: string; metadata: ReturnType<typeof analyzeLevelOneCsv> };

// Keep the trade bytes, original capture and reference clocks. Only the
// metadata changes. Both download and cross-tab handoff use this same CSV.
export function staleLevelOneFile(csv: string, request: Pick<DailyTradesRequest, "code" | "date">, reason: string): LevelOneFile {
  const body = csv.indexOf("\n" + dailyTradeHeader.join(",")) + 1;
  if (!body) throw new Error("L1 文件缺少成交明细表头");
  const [meta] = parseCsvRecords(csv.slice(0, body).replace(/^\uFEFF/, ""));
  const cells = meta.filter(cell => !/^(净差口径|快照状态|过期原因)=/.test(cell));
  cells.push("净差口径=暂停", "快照状态=过期", "过期原因=" + (reason.trim().slice(0, 200) || "刷新失败"));
  const header = cells.map(cell => /[",\r\n]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell).join(",");
  const staleCsv = "\uFEFF" + header + "\r\n" + csv.slice(body);
  return { csv: staleCsv, metadata: analyzeLevelOneCsv(staleCsv, request) };
}

export async function loadLevelOneFile(url: string, request: DailyTradesRequest, signal: AbortSignal): Promise<LevelOneFile> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const deadline = createRequestDeadline(signal, 30_000);
    let retryable = true;
    try {
      const { response, csv } = await deadline.run(async () => {
        const response = await fetch(url, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), cache: "no-store",
          signal: deadline.signal,
        });
        return { response, csv: await response.text() };
      });
      if (!response.ok) {
        retryable = response.status >= 500;
        let message = `L1 加载失败（HTTP ${response.status}）`;
        try { message = String(JSON.parse(csv).error || message); } catch { /* keep HTTP status */ }
        throw new Error(message);
      }
      return { csv, metadata: analyzeLevelOneCsv(csv, request) };
    } catch (error) {
      if (signal.aborted || attempt > 0 || !retryable) throw error;
    } finally {
      deadline.dispose();
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
}
