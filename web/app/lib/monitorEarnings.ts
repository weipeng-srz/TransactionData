import type { PortfolioQuote } from "../features/portfolio/types.ts";
import { readEarningsHistory, serializeEarningsHistory } from "./earningsStorage.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { holdingsStorageKey, readPositionBook } from "./holdings.ts";
import { earningsStorageKey, recordPortfolioEarnings, type EarningsQuote } from "./portfolioEarnings.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { marketOf, stockStorageKey, type StockMarket } from "./security.ts";

export function closeDate(market: StockMarket, now: Date) {
  const { date, time } = exchangeClock(market, now);
  const close = equitySessionClose(market, date);
  return close && time > close ? date : null;
}

// Late US confirmations can arrive after midnight in New York. They may
// repair an existing observation only, never start a new calendar entry.
// Do not extend the ordinary closing schedule or cross another midnight.
export function evidenceDate(market: StockMarket, now: Date) {
  const current = closeDate(market, now);
  if (current || market !== "US") return current;
  const { date, time } = exchangeClock(market, now);
  if (time >= "09:30:00") return null;
  const prior = new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);
  return equitySessionClose("US", prior) ? prior : null;
}

export function newUSCorrection(previous: EarningsQuote | undefined, next: EarningsQuote | undefined, now: Date) {
  if (!next || next.date !== evidenceDate("US", now) || next.date >= exchangeClock("US", now).date) return false;
  // Repeated polls of the same pair update capture times only. Reopen the
  // book on changed evidence, including a new contradiction or revocation.
  return !previous || previous.date !== next.date || previous.time !== next.time
    || previous.verifiedCloseDate !== next.verifiedCloseDate || previous.price !== next.price
    || previous.previousClose !== next.previousClose || previous.priceReview?.issue !== next.priceReview?.issue
    || previous.priceReview?.result?.change !== next.priceReview?.result?.change
    || (previous.crossCheck?.status === "conflict") !== (next.crossCheck?.status === "conflict");
}

// Project only the evidence consumed by recordPortfolioEarnings. The amount
// displayed by the reader is never an input, and extended quotes stay separate.
export function closeEvidence(view: PortfolioQuote, market: StockMarket, now: Date): EarningsQuote | undefined {
  if (view.date !== evidenceDate(market, now) || !view.fetchedAt) return;
  const { date, time, source, status, price, previousClose, fetchedAt, verifiedCloseDate, priceReview,
    quoteKind, marketStatus, dailyFetch, realtimeFetch, dailyHistory, crossCheck, profitPending } = view;
  const conflict = priceReview?.issue || crossCheck?.status === "conflict";
  if (!conflict && (verifiedCloseDate !== date || status !== "ready" || view.quoteRefreshFailed
    || !dailyHistory || !dailyHistory.bars.has(date) || !dailyHistory.updatedAt || view.retainedClose)) return;
  return {
    date, time, source, status, price, previousClose, fetchedAt, verifiedCloseDate, priceReview, quoteKind,
    marketStatus, dailyFetch, realtimeFetch, profitPending,
    crossCheck: crossCheck && { status: crossCheck.status },
    candles: dailyHistory?.bars.has(date) ? [{ date }] : [],
    dailyHistory: dailyHistory && { updatedAt: dailyHistory.updatedAt, unverifiedDates: dailyHistory.unverifiedDates },
  };
}

type AccountRow = { key: string; value: string | null; revision: number };
type Captured = { key: string; captured_at: string; evidence: string | null };

// No caller-supplied trading date. A prior session must already have its own
// observation, and is never manufactured from the current account balance.
export async function finalizeMonitorEarnings(db: D1Database, user: string, market: StockMarket, now: Date) {
  const date = evidenceDate(market, now);
  if (!date) return { status: "outside-close" };
  const currency = market === "US" ? "USD" : "CNY";
  const [account, snapshots] = await db.batch([
    db.prepare("SELECT key,value,revision FROM account_data WHERE user_key=? AND key IN (?,?)")
      .bind(user, holdingsStorageKey, earningsStorageKey),
    db.prepare(`SELECT s.key,s.captured_at,s.payload->>'earnings' AS evidence FROM monitor_snapshots s
      JOIN account_data a ON a.user_key=s.user_key AND a.key=? AND a.revision=s.revision
      WHERE s.user_key=? AND s.key GLOB ?`).bind(holdingsStorageKey, user, market === "US" ? "US:*" : "[0-9][0-9][0-9][0-9][0-9][0-9]"),
  ]);
  const rows = account.results as AccountRow[];
  const book = rows.find(row => row.key === holdingsStorageKey);
  if (!book?.value) return { status: "no-book" };
  const positions = readPositionBook(book.value);
  const holdings = Object.fromEntries(positions.active.filter(h => marketOf(h) === market).map(h => [stockStorageKey(h), h]));
  const calendar = rows.find(row => row.key === earningsStorageKey);
  const history = readEarningsHistory(calendar?.value ?? null);
  const prior = history.days.find(day => day.currency === currency && day.date === date);
  if (!prior && date < exchangeClock(market, now).date) return { status: "outside-close" };
  const captures = new Map((snapshots.results as Captured[]).map(row => [row.key, row]));
  const stamps: Record<string, string | null> = {};
  const quotes: Record<string, EarningsQuote> = {};
  for (const key of Object.keys(holdings)) {
    const row = captures.get(key);
    stamps[key] = row?.captured_at ?? null;
    if (!row?.evidence) continue;
    const proof: EarningsQuote = JSON.parse(row.evidence);
    const at = Date.parse(row.captured_at);
    if (!proof || proof.date !== date || !(at <= now.getTime()) || !(Date.parse(proof.fetchedAt ?? "") <= at)
      || (proof.verifiedCloseDate && !(Date.parse(proof.dailyHistory?.updatedAt ?? "") <= at))) continue;
    quotes[key] = proof;
  }

  // Use a single currency/day slice. Passing a partial portfolio to an
  // all-currency history would otherwise look like exits in the other market.
  const day = recordPortfolioEarnings({ version: 1, days: prior ? [prior] : [] }, holdings, quotes, now,
    book.revision, [...positions.closed.values()]).days.find(d => d.currency === currency && d.date === date);
  // A browser may already have written the close or revoked one. Preserve
  // that exact observed version, including when another book supersedes it.
  const preserve = prior?.holdingsRevision && calendar && (prior.closeVerified || prior.closeVersion)
    ? [db.prepare(`INSERT INTO monitor_earnings(user_key,market,trade_date,holdings_revision,calendar_revision,payload)
        SELECT ?1,?2,?3,?4,revision,?5 FROM account_data WHERE user_key=?1 AND key=?6 AND revision=?7
        ON CONFLICT(user_key,market,trade_date,holdings_revision) DO UPDATE SET
          calendar_revision=excluded.calendar_revision,payload=excluded.payload
        WHERE monitor_earnings.calendar_revision<excluded.calendar_revision AND monitor_earnings.payload<>excluded.payload`)
      .bind(user, market, date, prior.holdingsRevision, JSON.stringify(prior), earningsStorageKey, calendar.revision)]
    : [];
  if (!day || day === prior) {
    if (preserve.length) await db.batch(preserve);
    return { status: prior?.closeVerified ? "unchanged" : "pending", date };
  }
  const days = [...history.days.filter(d => d !== prior), day].sort((a, b) =>
    a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency)).slice(-3660);
  const raw = serializeEarningsHistory({ version: 1, days });
  const revision = calendar?.revision ?? 0;
  const id = crypto.randomUUID();
  // D1 batch is atomic. Guard against a browser edit, a changed holding AND
  // an intervening quote conflict. Retry from fresh reads on the next tick.
  const writes = await db.batch([
    ...preserve,
    db.prepare(`INSERT INTO account_data(user_key,key,value,revision,mutation_id,updated_at)
      SELECT ?1,?2,?3,?4+1,?5,?6 WHERE EXISTS
        (SELECT 1 FROM account_data WHERE user_key=?1 AND key=?7 AND revision=?8)
        AND coalesce((SELECT revision FROM account_data WHERE user_key=?1 AND key=?2),0)=?4
        AND NOT EXISTS (SELECT 1 FROM json_each(?9) j LEFT JOIN monitor_snapshots s
          ON s.user_key=?1 AND s.key=j.key AND s.revision=?8 WHERE j.value IS NOT s.captured_at)
      ON CONFLICT(user_key,key) DO UPDATE SET value=excluded.value, revision=excluded.revision,
        mutation_id=excluded.mutation_id,updated_at=excluded.updated_at`)
      .bind(user, earningsStorageKey, raw, revision, id, now.toISOString(), holdingsStorageKey, book.revision, JSON.stringify(stamps)),
    db.prepare(`INSERT INTO monitor_earnings(user_key,market,trade_date,holdings_revision,calendar_revision,payload)
      SELECT ?1,?2,?3,?4,revision,?5 FROM account_data WHERE user_key=?1 AND key=?6 AND mutation_id=?7
      ON CONFLICT(user_key,market,trade_date,holdings_revision) DO UPDATE SET
        calendar_revision=excluded.calendar_revision,payload=excluded.payload RETURNING calendar_revision`)
      .bind(user, market, date, book.revision, JSON.stringify(day), earningsStorageKey, id),
  ]);
  return { status: !writes.at(-1)?.results?.length ? "retry" : day.closeVerified ? "verified" : day.status,
    date, holdingsRevision: book.revision, priced: day.priced, positions: day.positions };
}
