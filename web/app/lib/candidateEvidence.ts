import { equitySessionClose } from "./equitySessions.ts";
import { disputedUSClose } from "./usCloseEvidence.ts";
import { readHoldingDailyHistory, verifyHoldingDailyClose } from "./holdingDailyLevels.ts";
import { parseMarketCsv } from "./market.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { realtimeFeed } from "./realtimeFeed.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import type { CandidateBatch, CandidateResult } from "./candidateValidation.ts";
import type { HoldingAnnouncementFeed } from "./holdingAnnouncements.ts";
import type { HoldingTurnoverReport } from "./holdingTurnover.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";

type Progress = (done: number, total: number) => void;
type Job = { signal: AbortSignal; progress: Progress };

// Independent, user-triggered enrichment. Never hold the screener's deadline open.
async function mapCandidates<T>(symbols: string[], job: Job, task: (symbol: string, signal: AbortSignal) => Promise<T>) {
  const results = new Map<string, T | null>();
  let cursor = 0;
  const run = async () => {
    while (cursor < symbols.length) {
      job.signal.throwIfAborted();
      const symbol = symbols[cursor++];
      const deadline = createRequestDeadline(job.signal, 18_000);
      try {
        const value = await deadline.run(() => task(symbol, deadline.signal)).catch(() => null);
        job.signal.throwIfAborted();
        results.set(symbol, value);
        job.progress(results.size, symbols.length);
      } finally { deadline.dispose(); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, symbols.length) }, run));
  return results;
}

async function readFeed<T>(url: string, signal: AbortSignal): Promise<T | null> {
  try {
    const response = await fetch(url, { cache: "no-store", signal });
    return response.ok ? await response.json() as T : null;
  } catch { return null; }
}

export async function fetchCandidateEvidence(symbols: string[], date: string, job: Job) {
  const reports = await mapCandidates(symbols.filter((s) => /^[036]\d{5}$/.test(s)), job, async (symbol, signal) => {
    const [turnover, announcements] = await Promise.all([
      readFeed<HoldingTurnoverReport>("/api/holding-turnover?code=" + symbol, signal),
      readFeed<HoldingAnnouncementFeed>("/api/holding-announcements?" + new URLSearchParams({ stock: symbol, date }), signal),
    ]);
    return { turnover, announcements };
  });
  return new Map([...reports].map(([symbol, value]) => [symbol, value ?? { turnover: null, announcements: null }]));
}

export function candidateResult(batch: CandidateBatch, code: string, csv: string,
  quote: RealtimeSnapshot | null, now: Date): CandidateResult | null {
  const { market, target } = batch;
  const clock = exchangeClock(market, now);
  const close = equitySessionClose(market, target);
  if (!close || clock.date + clock.time < target + close) return null;
  const dataset = parseMarketCsv(csv);
  if (dataset.codes.length !== 1 || dataset.codes[0] !== code) return null;
  const history = readHoldingDailyHistory(dataset, code, market, "新浪日 K", now.toISOString(), csv);
  if (history.priceBasis !== "不复权" || history.unverifiedDates?.includes(target) || history.observedAt < target + " " + close
    || history.observedAt > clock.date + " " + clock.time || history.dataAt > clock.date) return null;
  const bar = history.bars.get(target);
  if (market === "US" && disputedUSClose(history, target)) return null;
  if (!bar || !bar.volume || bar.volume < 0) return null;
  if (target === clock.date && (quote?.code !== code || !verifyHoldingDailyClose(history, quote, market, now))) return null;
  return { open: bar.open, close: bar.close, verifiedAt: now.toISOString() };
}

export async function verifyCandidateBatch(batch: CandidateBatch, job: Job) {
  const { target, market } = batch;
  const clock = exchangeClock(market);
  const close = equitySessionClose(market, target);
  if (!close || clock.date + clock.time < target + close) throw new Error("等待目标交易日收盘后再核验");
  const symbols = batch.rows.filter((row) => !row.result).map((row) => row.symbol);
  const ageDays = (Date.parse(clock.date) - Date.parse(target)) / 86_400_000;
  const days = Math.min(1250, Math.max(20, ageDays + 2));
  const readings = await mapCandidates(symbols, job, async (code, signal) => {
    if (market === "CN" && !/^[036]/.test(code)) return null;
    const response = await fetch(market === "CN" ? "/api/local-stock-data" : "/api/us-stock-data", {
      method: "POST", signal, cache: "no-store", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, days }),
    });
    if (!response.ok) return null;
    const csv = await response.text();
    const quote = clock.date === target ? await realtimeFeed.request({ code, market }, signal) : null;
    return candidateResult(batch, code, csv, quote && !("quoteUnavailable" in quote) ? quote : null, new Date());
  });
  return {
    ...batch,
    rows: batch.rows.map((row) => {
      const result = readings.get(row.symbol);
      return result ? { ...row, result } : row;
    }),
  };
}
