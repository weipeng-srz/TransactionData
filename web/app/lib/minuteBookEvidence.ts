import { providerOk, readProviderText } from "./boundedText.ts";
import { validMarketDay } from "./cnMarketValidation.ts";
import { previousEquitySessions } from "./equitySessions.ts";
import type { HoldingDailyHistory } from "./holdingDailyLevels.ts";
import { marketCadence } from "./marketCadence.ts";
import { isReplaySession, type ObservedBook } from "./minuteReplay.ts";
import type { RealtimeSnapshot } from "./realtimeMarket.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

type Terms = { split: number; cash: number };
type DailyEvidence = HoldingDailyHistory & { factorStart?: string };
type Distribution = {
  SECURITY_CODE: string; EX_DIVIDEND_DATE: string; NOTICE_DATE: string;
  ASSIGN_PROGRESS: string; IMPL_PLAN_PROFILE: string; BONUS_IT_RATIO: number | null;
  PRETAX_BONUS_RMB: number | null;
};
export type DistributionDay = { date: string; at: number; terms: ReadonlyMap<string, Terms | null> };

// Require the implementation text to account for every missing amount. E.g.
// "10派3元" explicitly describes cash only. A null field alone says nothing.
function termsOf(row: Distribution): Terms | null {
  const notice = row.NOTICE_DATE?.slice(0, 10);
  if (row.ASSIGN_PROGRESS !== "实施分配" || !notice || !validMarketDay(notice) || notice >= row.EX_DIVIDEND_DATE.slice(0, 10)) return null;
  const plan = String(row.IMPL_PLAN_PROFILE ?? "").normalize("NFKC").split("(")[0].replace(/\s/g, "");
  const parsed = /^10(?:送(\d+(?:\.\d+)?)股?)?(?:转(?:增)?(\d+(?:\.\d+)?)股?)?(?:派(\d+(?:\.\d+)?)元)?$/.exec(plan);
  if (!parsed) return null;
  const distribution = Number(parsed[1] ?? 0) + Number(parsed[2] ?? 0);
  const cash = Number(parsed[3] ?? 0);
  if (!(distribution > 0 || cash > 0) || !Number.isFinite(distribution + cash)
    || (row.BONUS_IT_RATIO ?? 0) !== distribution || (row.PRETAX_BONUS_RMB ?? 0) !== cash) return null;
  return { split: 1 + distribution / 10, cash: cash / 10 };
}

export function parseDistributionDay(payload: unknown, date: string, at: number): DistributionDay | undefined {
  const body = payload as { success?: boolean; result?: { pages: number; count: number; data: Distribution[] } };
  const result = body?.result;
  if (body?.success !== true || !result || result.pages !== 1 || !Array.isArray(result.data)
    || !result.data.length || result.count !== result.data.length) return;
  const terms = new Map<string, Terms | null>();
  for (const row of result.data) {
    if (!row || typeof row.SECURITY_CODE !== "string" || !/^\d{6}$/.test(row.SECURITY_CODE)
      || row.EX_DIVIDEND_DATE !== date + " 00:00:00") return;
    const key = row.SECURITY_CODE;
    terms.set(key, terms.has(key) ? null : termsOf(row));
  }
  return { date, at, terms };
}

// One public market-wide response. No personal symbols, credentials or live
// promises are cached. A failed optional lookup cannot block quote collection.
let recent: { date: string; until: number; day?: DistributionDay } | undefined;
export async function fetchDistributionDay(signal: AbortSignal) {
  const now = new Date();
  const { date, session } = marketCadence("CN", now);
  if (session !== "连续竞价") return;
  if (recent?.date === date && now.getTime() < recent.until) return recent.day;
  const deadline = createRequestDeadline(signal, 1500);
  try {
    const day = await deadline.run(async () => {
      const query = new URLSearchParams({
        reportName: "RPT_SHAREBONUS_DET", pageNumber: "1", pageSize: "1000", source: "WEB", client: "WEB",
        filter: "(EX_DIVIDEND_DATE='" + date + "')",
        columns: "SECURITY_CODE,EX_DIVIDEND_DATE,BONUS_IT_RATIO,PRETAX_BONUS_RMB,ASSIGN_PROGRESS,IMPL_PLAN_PROFILE,NOTICE_DATE",
      });
      const response = await fetch("https://datacenter-web.eastmoney.com/api/data/v1/get?" + query, {
        cache: "no-store", headers: { Referer: "https://data.eastmoney.com/", Accept: "application/json" }, signal: deadline.signal,
      });
      if (!providerOk(response)) return;
      const text = await readProviderText(response, 1024 * 1024, deadline.signal);
      return parseDistributionDay(JSON.parse(text), date, Date.now());
    }).catch(() => undefined);
    signal.throwIfAborted();
    if (day || !recent || recent.until <= now.getTime()) recent = { date, until: Date.now() + (day ? 600_000 : 60_000), day };
    return day;
  } finally { deadline.dispose(); }
}

function verifiedTerms(q: RealtimeSnapshot, history?: DailyEvidence, day?: DistributionDay) {
  const { code, date, previousClose } = q;
  if (!/^(?:60[0135]|68[89]|00[0123]|30[01])\d{3}$/.test(code) || !history || history.code !== code || history.market !== "CN"
    || history.priceBasis !== "不复权" || history.covered !== true || history.adjustmentUnavailable || history.adjustmentGap
    || history.unverifiedDates?.includes(date) || !history.observedAt.startsWith(date + " ")
    || !day || day.date !== date || !Number.isFinite(day.at)) return;
  const priorDate = previousEquitySessions("CN", date, 1)[0];
  if (!priorDate || !history.factorStart || !validMarketDay(history.factorStart) || history.factorStart > priorDate) return;
  const prior = history.bars.get(priorDate);
  const current = history.bars.get(date)?.factor ?? (history.liveContext?.date === date ? history.liveContext.factor : undefined);
  if (!prior?.factor || !current || !(prior.factor > 0 && current > 0 && prior.close > 0)) return;
  const actionAt = Math.max(day.at, Date.parse(history.updatedAt));
  if (!Number.isFinite(actionAt)) return;
  const actionSource = "东方财富实施分配与新浪日K" as const;
  // No distribution requires complete dated coverage AND identical raw
  // previous close and adjacent adjustment factors. Missing data never imply 1/0.
  if (!day.terms.has(code)) return prior.factor === current && prior.close === previousClose
    ? { split: 1, cash: 0, actionAt, actionSource } : undefined;
  const terms = day.terms.get(code);
  if (!terms || prior.factor === current || terms.cash >= prior.close) return;
  const reference = (prior.close - terms.cash) / terms.split;
  const cents = (n: number) => Math.round(Math.round(n * 1e8) / 1e6);
  if (cents(reference) !== cents(prior.close * current / prior.factor) || cents(reference) !== cents(previousClose)) return;
  return { ...terms, actionAt, actionSource };
}

export function captureMinuteBook(book: ObservedBook | undefined, q: RealtimeSnapshot,
  history: DailyEvidence | undefined, day: DistributionDay | undefined, now: Date): ObservedBook | undefined {
  if (!book || !isReplaySession(book) || q.crossCheck?.status === "conflict" || q.date !== book.date
    || q.code !== book.stockKey || q.time !== book.time || book.receivedAt !== Date.parse(q.fetchedAt)
    || !book.bid || !book.ask || !(book.bid > 0 && book.bid < book.ask)
    || ![book.bidSize, book.askSize].every(n => Number.isSafeInteger(n) && n > 0)
    || book.receivedAt > now.getTime()) return;
  const evidence: ObservedBook = { ...book, knownAt: now.getTime() };
  const qq = [q.crossCheck?.primary, q.crossCheck?.secondary].find(row => row?.provider === "腾讯"
    && row.code === q.code && row.date === q.date && row.previousClose === q.previousClose);
  if (qq?.limits) {
    const { upper, lower } = qq.limits;
    const limitAt = Date.parse(qq.fetchedAt);
    if (limitAt >= Date.parse(qq.date + "T" + qq.time + "+08:00") && limitAt <= now.getTime()
      && lower > 0 && lower <= Math.min(book.bid, q.low) && upper >= Math.max(book.ask, q.high) && Number.isFinite(upper))
      Object.assign(evidence, { upper, lower, limitSource: "腾讯", limitAt });
  }
  const action = verifiedTerms(q, history, day);
  if (action && action.actionAt <= now.getTime()) Object.assign(evidence, action);
  return evidence;
}
