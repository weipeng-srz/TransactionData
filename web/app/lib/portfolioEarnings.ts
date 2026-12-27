import { attributeDay, cleanProfit, holdingBasisDate, unverifiedOpening } from "./holdingTrades.ts";
import type { ClosedPosition, StockHoldings } from "./holdings.ts";
import { sessionPriceChange, type PriceReview } from "./corporateActions.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { provisionalProfitReason, type ProfitEvidence } from "./quoteEvidence.ts";
import { currencyOf, stockStorageKey, type StockCurrency } from "./security.ts";

export type EarningsQuote = ProfitEvidence & {
  fetchedAt?: string;
  source?: string;
  verifiedCloseDate?: string;
  retainedClose?: { at: string; reason: string };
  realtimeFetch?: string;
  dailyHistory?: { unverifiedDates?: string[] };
  priceReview?: PriceReview;
  quoteRefreshFailed?: boolean;
  status: "idle" | "loading" | "ready" | "error";
  partial?: boolean;
  price: number | null;
  previousClose: number | null;
  date: string;
  time: string;
  marketStatus?: string;
  candles?: Array<{ date: string }>;
};

export type EarningsDay = {
  date: string;
  currency: StockCurrency;
  profit: number | null;
  openingValue: number | null;
  positions: number;
  priced: number;
  provisional?: number;
  closeVerified?: true;
  closeVersion?: number;
  closeTimes?: number[];
  corrections?: { version: number; profit: number; observedAt: string }[];
  unrecordedExit?: true;
  holdingsRevision?: number;
  priceIssue?: true;
  retainedCloses?: number;
  signature: string;
  status: "estimated" | "holdings_changed" | "incomplete_quotes";
  observedAt: string;
  quoteTime: string;
  quoteSources?: { name: string; count: number }[];
};

export type EarningsHistory = { version: 1; days: EarningsDay[] };
export const earningsStorageKey = "ticklens.portfolio-earnings.v1";
const currencies: StockCurrency[] = ["CNY", "USD"];
const maxRecords = 3_660;

export function earningsMarketDate(currency: StockCurrency, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: currency === "USD" ? "America/New_York" : "Asia/Shanghai",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

export function parseEarningsHistory(value: unknown): EarningsHistory {
  const empty: EarningsHistory = { version: 1, days: [] };
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1
    || !("days" in value) || !Array.isArray(value.days)) return empty;
  const records = new Map<string, EarningsDay>();
  for (const item of value.days.slice(-maxRecords)) {
    if (!item || typeof item !== "object") continue;
    const row = item as EarningsDay;
    if (!isDate(row.date) || !currencies.includes(row.currency)
      || !["estimated", "holdings_changed", "incomplete_quotes"].includes(row.status)
      || !Number.isInteger(row.positions) || row.positions < 0 || row.positions > 200
      || !Number.isInteger(row.priced) || row.priced < 0 || row.priced > row.positions
      || (row.provisional !== undefined && (!Number.isInteger(row.provisional) || row.provisional < 0 || row.provisional > row.positions - row.priced))
      || (row.unrecordedExit !== undefined && (row.unrecordedExit !== true || row.status !== "holdings_changed"))
      || (row.holdingsRevision !== undefined && (!Number.isSafeInteger(row.holdingsRevision) || row.holdingsRevision < 1))
      || (row.priceIssue !== undefined && (row.priceIssue !== true || row.status !== "incomplete_quotes"))
      || (row.retainedCloses !== undefined && (!Number.isInteger(row.retainedCloses) || row.retainedCloses < 1 || row.retainedCloses > row.priced))
      || typeof row.signature !== "string" || row.signature.length > 24_000
      || typeof row.observedAt !== "string" || Number.isNaN(Date.parse(row.observedAt))
      || typeof row.quoteTime !== "string" || !/^$|^\d{2}:\d{2}(?::\d{2})?$/.test(row.quoteTime)) continue;
    const complete = row.status === "estimated";
    const sources = row.quoteSources;
    const validSources = Array.isArray(sources) && sources.length > 0 && sources.length <= row.priced
      && sources.every(item => item && typeof item.name === "string" && item.name.trim() && item.name.length <= 120
        && Number.isInteger(item.count) && item.count > 0)
      && sources.reduce((sum, item) => sum + item.count, 0) === row.priced;
    if (complete && (!isFiniteNumber(row.profit) || !isPositive(row.openingValue)
      || row.priced !== row.positions || row.positions === 0)) continue;
    const version = Number.isSafeInteger(row.closeVersion) && row.closeVersion! > 0 ? row.closeVersion : undefined;
    const times = Array.isArray(row.closeTimes) && row.closeTimes.length === row.positions
      && row.closeTimes.every(n => Number.isSafeInteger(n) && n >= 0 && n <= Date.parse(row.observedAt)) ? row.closeTimes : undefined;
    const corrections = Array.isArray(row.corrections) ? row.corrections.slice(-10)
      .filter(c => c && Number.isSafeInteger(c.version) && c.version > 0 && c.version <= (version ?? 0)
        && isFiniteNumber(c.profit) && typeof c.observedAt === "string" && Number.isFinite(Date.parse(c.observedAt)))
      .map(({ version, profit, observedAt }) => ({ version, profit, observedAt })) : [];
    const saved = records.get(`${row.currency}:${row.date}`);
    if (saved && saved.signature === row.signature && (saved.closeVersion ?? 0) > (version ?? 0)) continue;
    records.set(`${row.currency}:${row.date}`, {
      ...(version ? { closeVersion: version, ...(times ? { closeTimes: times } : {}),
        ...(corrections.length ? { corrections } : {}) } : {}),
      date: row.date, currency: row.currency, status: row.status,
      profit: complete ? row.profit : null,
      openingValue: complete ? row.openingValue : null,
      positions: row.positions, priced: row.priced, signature: row.signature,
      ...(complete && row.closeVerified === true ? { closeVerified: true } : {}),
      ...(row.provisional ? { provisional: row.provisional } : {}),
      ...(row.unrecordedExit ? { unrecordedExit: true } : {}),
      ...(row.holdingsRevision ? { holdingsRevision: row.holdingsRevision } : {}),
      ...(row.priceIssue ? { priceIssue: true } : {}),
      ...(row.retainedCloses ? { retainedCloses: row.retainedCloses } : {}),
      ...(validSources ? { quoteSources: sources.map(({ name, count }) => ({ name, count })) } : {}),
      observedAt: row.observedAt, quoteTime: row.quoteTime,
    });
  }
  return { version: 1, days: [...records.values()].sort(compareDays) };
}

/** Records observed mark-to-market estimates only; never reconstructs trades or missing days. */
export function recordPortfolioEarnings(
  history: EarningsHistory,
  holdings: StockHoldings,
  quotes: Record<string, EarningsQuote | undefined>,
  now = new Date(),
  holdingsRevision?: number,
  closed?: readonly ClosedPosition[],
): EarningsHistory {
  return observePortfolioEarnings(history, holdings, quotes, now, holdingsRevision, closed).history;
}

/** Keep this round's evidence separate from the best account snapshot, in one pass. */
export function observePortfolioEarnings(
  history: EarningsHistory,
  holdings: StockHoldings,
  quotes: Record<string, EarningsQuote | undefined>,
  now: Date,
  holdingsRevision?: number,
  closed: readonly ClosedPosition[] = [],
) {
  const current: Partial<Record<StockCurrency, EarningsDay>> = {};
  let days = history.days;
  for (const currency of currencies) {
    const today = earningsMarketDate(currency, now);
    const positions = Object.values(holdings).filter((holding) => currencyOf(holding) === currency)
      .sort((a, b) => stockStorageKey(a).localeCompare(stockStorageKey(b)));
    const signature = positions.map((holding) => `${stockStorageKey(holding)}:${holding.shares}:${holding.cost}:${holding.updatedAt}`).join("|");
    const currentQuotes = positions.map((holding) => quotes[stockStorageKey(holding)]);
    // On weekends only repair an existing day with the exact same positions.
    const priorDate = currentQuotes.find(q => q?.verifiedCloseDate && q.date === q.verifiedCloseDate)?.date;
    const repair = priorDate && priorDate < today && currentQuotes.every(q => !q?.date || q.date === priorDate)
      && days.some(row => row.currency === currency && row.date === priorDate && row.signature === signature);
    const date = repair ? priorDate : today;
    const existing = days.find((row) => row.currency === currency && row.date === date);
    // Yesterday's close shown on a holiday/weekend must not become a new day's return.
    if (!existing && !currentQuotes.some((quote) => isQuoteForDay(quote, currency, date))) continue;
    const priorRows = existing?.signature.split("|").filter(Boolean) ?? [];
    const liveRows = signature.split("|");
    const documented = positions.filter(h => {
      const last = h.trades?.at(-1);
      return last && !unverifiedOpening(h, date) && (last.date === date
        || (h.trades?.[0].before === 0 && last.date < date));
    });
    const explained = documented.length > 0 && priorRows.every(row =>
      liveRows.includes(row) || documented.some(h => row.startsWith(stockStorageKey(h) + ":")))
      && positions.every((h, i) => documented.includes(h) || priorRows.includes(liveRows[i]));
    // A removed balance has no exit proceeds. A different position's fills
    // cannot explain the missing sale on a later refresh or another device.
    const exitedToday = (at: string) => earningsMarketDate(currency, new Date(at)) === date;
    const unrecordedExit = existing?.unrecordedExit
      || closed.some(({ position, closedAt }) => currencyOf(position) === currency && exitedToday(closedAt))
      || positions.some(holding => holding.priorClosedAt && exitedToday(holding.priorClosedAt))
      || priorRows.some(row => !positions.some(h => row.startsWith(stockStorageKey(h) + ":")));
    const changed = unrecordedExit || (!explained && (existing?.status === "holdings_changed"
      || (existing !== undefined && existing.signature !== signature)))
      || positions.some(h => !documented.includes(h) && earningsMarketDate(currency, new Date(h.updatedAt)) >= date);
    let profit = 0;
    let openingValue = 0;
    let priced = 0;
    let provisional = 0;
    let retainedCloses = 0;
    const quoteTimes: string[] = [];
    const sources = new Map<string, number>();
    positions.forEach((holding, index) => {
      const quote = currentQuotes[index];
      if (!quote || quote.status !== "ready" || !isQuoteForDay(quote, currency, date)
        || !isPositive(quote.price) || !isPositive(quote.previousClose)) return;
      const change = sessionPriceChange(quote);
      if (change == null) return;
      // A suspect event before this position was recorded cannot change its share basis.
      const unresolved = quote.dailyHistory?.unverifiedDates;
      if (unresolved?.length) {
        const recorded = holdingBasisDate(holding, currency === "USD" ? "US" : "CN");
        if (unresolved.some(day => day === date || (day > recorded && day < date))) return;
      }
      if (provisionalProfitReason(quote)) {
        provisional++;
        return;
      }
      const hasDailyAndQuote = quote.dailyFetch === "ready" && quote.realtimeFetch === "ready" && quote.candles?.length;
      if (quote.partial && !hasDailyAndQuote) return;
      const attribution = attributeDay(holding, date, quote.price, quote.previousClose, change);
      if (!attribution) return;
      priced += 1;
      const source = quote.source?.trim().slice(0, 120) || "来源未知";
      sources.set(source, (sources.get(source) ?? 0) + 1);
      if (quote.verifiedCloseDate === date && quote.retainedClose) retainedCloses++;
      profit += attribution.profit;
      openingValue += attribution.basis;
      quoteTimes.push(quote.time);
    });
    const complete = positions.length > 0 && priced === positions.length
      && Number.isFinite(profit) && Number.isFinite(openingValue);
    const invalidated = currentQuotes.some(quote => quote?.date === date && quote.priceReview?.issue);
    const next: EarningsDay = {
      date, currency, signature, positions: positions.length, priced,
      ...(holdingsRevision ? { holdingsRevision } : {}),
      ...(retainedCloses ? { retainedCloses } : {}),
      ...(!changed && !complete && (invalidated || existing?.priceIssue) ? { priceIssue: true as const } : {}),
      ...(provisional ? { provisional } : {}),
      ...(unrecordedExit ? { unrecordedExit: true } : {}),
      ...(!changed && complete && currentQuotes.every(quote => quote?.verifiedCloseDate === date)
        ? { closeVerified: true as const } : {}),
      status: changed ? "holdings_changed" : complete ? "estimated" : "incomplete_quotes",
      profit: !changed && complete ? cleanProfit(profit, openingValue) : null,
      openingValue: !changed && complete ? openingValue : null,
      observedAt: now.toISOString(),
      quoteTime: quoteTimes.sort()[0] ?? "",
      ...(sources.size ? { quoteSources: Array.from(sources, ([name, count]) => ({ name, count })) } : {}),
    };
    if (repair && !next.closeVerified && (next.status !== "incomplete_quotes" || !existing
      || existing.status !== "incomplete_quotes" || next.priced <= existing.priced)) continue;
    if (!repair) current[currency] = next;
    const prior = existing?.signature === signature ? existing : undefined;
    if (next.closeVerified || prior?.closeVersion || prior?.closeVerified) {
      const times = currentQuotes.map(q => Date.parse(q?.retainedClose?.at || q?.fetchedAt || "") || 0);
      if (times.some(t => t > now.getTime() || t < 0)) continue;
      // The same exchange close clock can arrive in multiple vendor corrections.
      // Compare each constituent using the stable, sorted holding signature.
      if (prior?.closeTimes && times.some((t, i) => (next.closeVerified || !!currentQuotes[i]?.priceReview?.issue) && t < prior.closeTimes![i])) continue;
      const before = prior?.closeVersion ?? (prior?.closeVerified ? 1 : 0);
      const corrected = prior?.closeVerified && prior.profit != null
        && (prior.profit !== next.profit || prior.openingValue !== next.openingValue);
      if (corrected && next.closeVerified && !times.some((t, i) => t > (prior?.closeTimes?.[i] ?? 0))) continue;
      next.closeVersion = before + Number(!!next.closeVerified && (!prior?.closeVerified || corrected));
      next.closeTimes = next.closeVerified ? times : prior?.closeTimes;
      const changes = [...(prior?.corrections ?? [])];
      if (corrected) changes.push({ version: before, profit: prior!.profit!, observedAt: prior!.observedAt });
      if (changes.length) next.corrections = changes.slice(-10);
    }
    // Keep the last complete observation during a transient refresh, with its original timestamp.
    if (!changed && !complete && existing?.status === "estimated" && existing.signature === signature && !invalidated) continue;
    // A slower tab may have less coverage, or an earlier quote than the one already saved.
    if (existing && existing.signature === signature && existing.status === next.status && existing.priceIssue === next.priceIssue
      && (next.priced < existing.priced || (next.priced === existing.priced && next.quoteTime < existing.quoteTime))) continue;
    if (existing?.closeVerified && existing.signature === signature && next.status === "estimated" && !next.closeVerified) continue;
    if (existing && sameObservation(existing, next)) continue;
    days = [...days.filter((row) => row.currency !== currency || row.date !== date), next];
  }
  const observed: EarningsHistory = days === history.days ? history : { version: 1, days: days.sort(compareDays).slice(-maxRecords) };
  return { history: observed, current };
}

export function isRetainedEarningsDay(snapshot: EarningsDay, current?: EarningsDay) {
  return snapshot.status === "estimated" && (!current || current.currency !== snapshot.currency
    || current.date !== snapshot.date || !sameObservation(snapshot, current));
}

export function summarizeEarnings(days: EarningsDay[], currency: StockCurrency, month?: string) {
  const rows = days.filter((row) => row.currency === currency && (!month || row.date.startsWith(`${month}-`))).sort(compareDays);
  const available = rows.filter((row) => row.status === "estimated" && row.profit !== null);
  const best = [...available].sort((a, b) => b.profit! - a.profit!)[0] ?? null;
  const worst = [...available].sort((a, b) => a.profit! - b.profit!)[0] ?? null;
  return {
    rows,
    profit: available.length ? available.reduce((sum, row) => sum + row.profit!, 0) : null,
    recordedDays: available.length,
    unavailableDays: rows.length - available.length,
    winningDays: available.filter((row) => row.profit! > 0).length,
    losingDays: available.filter((row) => row.profit! < 0).length,
    flatDays: available.filter((row) => row.profit === 0).length,
    best,
    worst,
  };
}

export function earningsDayReturn(day: EarningsDay | undefined): number | null {
  return day?.profit !== null && day?.profit !== undefined && isPositive(day.openingValue)
    ? day.profit / day.openingValue * 100 : null;
}

export function earningsCalendar(month: string): Array<{ date: string; day: number } | null> {
  if (!/^\d{4}-\d{2}$/.test(month) || !isDate(`${month}-01`)) return [];
  const first = new Date(`${month}-01T12:00:00Z`);
  const offset = (first.getUTCDay() + 6) % 7;
  const count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return [
    ...Array.from({ length: offset }, () => null),
    ...Array.from({ length: count }, (_, index) => ({ date: `${month}-${String(index + 1).padStart(2, "0")}`, day: index + 1 })),
  ];
}

function isFiniteNumber(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
function isPositive(value: unknown): value is number { return isFiniteNumber(value) && value > 0; }
function isQuoteForDay(quote: EarningsQuote | undefined, currency: StockCurrency, date: string): boolean {
  if (!quote || quote.date !== date) return false;
  const close = equitySessionClose(currency === "CNY" ? "CN" : "US", date);
  if (!close) return false;
  if (currency === "CNY") return true;
  if (quote.quoteKind === "delayed") return quote.time >= "09:30:00" && quote.time <= close;
  if (quote.quoteKind === "daily-close" || quote.quoteKind === "daily-bar") return false;
  return quote.marketStatus !== "盘前" && quote.time >= "09:30:00"
    && Boolean(quote.candles?.some((candle) => candle.date === date));
}
function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function compareDays(a: EarningsDay, b: EarningsDay): number { return a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency); }
function sameObservation(a: EarningsDay, b: EarningsDay): boolean {
  // A revision change alone (e.g. an edit in the other currency) must not
  // re-date an existing snapshot or assign a version to a legacy record.
  return a.signature === b.signature && a.unrecordedExit === b.unrecordedExit && a.profit === b.profit && a.openingValue === b.openingValue
    && a.status === b.status && a.positions === b.positions && a.priced === b.priced && a.priceIssue === b.priceIssue
    && a.closeVerified === b.closeVerified && a.provisional === b.provisional && a.quoteTime === b.quoteTime;
}
