import { projectSettlement } from "./monitorClose.ts";
import { buildPortfolioRisk, type RiskQuote } from "../features/portfolio/portfolioRisk.ts";
import { holdingsStorageKey, readPositionBook, type StockHolding } from "./holdings.ts";
import { marketCadence } from "./marketCadence.ts";
import type { MonitorRow, PositionRow } from "./monitorStore.ts";
import { marketOf, stockStorageKey } from "./security.ts";

// Persist just enough of this reviewed view for all windows. The current
// incomplete session may occupy the 122nd slot. Keep O/H/L and raw precision
// because independent US close checks use them even for historical returns.
export function monitorRiskEvidence(view: RiskQuote) {
  const { code, dailyHistory, dailyFetch, dailyHistoryRetained, verifiedCloseDate, retainedClose,
    priceReview, profitPending, realtimeFetch, quoteRefreshFailed } = view;
  const bars = dailyHistory && Array.from(dailyHistory.bars.values()).slice(-122)
    .map(b => [b.date, b.open, b.high, b.low, b.close, b.volume, b.factor, b.rawPriceDigits] as const);
  return {
    version: 1, code, dailyFetch, dailyHistoryRetained, verifiedCloseDate, retainedClose,
    open: view.open, high: view.high, low: view.low, volume: view.volume,
    priceReview, profitPending, realtimeFetch, quoteRefreshFailed,
    history: dailyHistory && bars ? { ...dailyHistory, bars } : undefined,
  };
}

type Snapshot = Pick<RiskQuote, "date" | "time" | "price" | "previousClose" | "source" | "quoteKind" | "fetchedAt"> & {
  risk?: ReturnType<typeof monitorRiskEvidence>;
  evidence: Pick<RiskQuote, "crossCheck">;
  quality: { valuation: string; issues?: string[] };
};

function readQuote(row: MonitorRow, stock: StockHolding, now: Date): RiskQuote | string {
  const age = now.getTime() - Date.parse(row.captured_at);
  const cadence = marketCadence(marketOf(stock), now);
  if (!Number.isFinite(age) || age < 0 || age > Math.max(60_000, cadence.interval * 2)) return "盯盘快照过期或采集时点异常";
  const raw = JSON.parse(row.payload);
  const snapshot: Snapshot = raw.settlement ? projectSettlement(raw, marketOf(stock), now) : raw;
  if ("settlementStatus" in snapshot && raw.settlement.review) return raw.settlement.review;
  if (snapshot.risk?.version !== 1) return "等待后台采集风险样本";
  const { risk, evidence, quality, date, time, price, previousClose, source, quoteKind, fetchedAt } = snapshot;
  const { history, ...checks } = risk;
  if (quality.issues?.includes("报价时点倒退") && !("settlementStatus" in snapshot)) return "报价时点倒退";
  // Keep the conflict attached. markIssue rejects it unless a separate
  // regular close passes every risk-only check on the same series.
  if (quality.valuation !== "verified" && evidence.crossCheck?.status !== "conflict") {
    return risk.priceReview?.issue || "盯盘估值待核验";
  }
  if (risk.code !== stock.code || !fetchedAt || !(Date.parse(fetchedAt) <= Date.parse(row.captured_at))) {
    return "报价证券或采集时点异常";
  }
  const quote: RiskQuote = {
    ...checks, date, time, price, previousClose, source, quoteKind, fetchedAt, crossCheck: evidence.crossCheck,
  };
  if (history) {
    const bars = new Map(history.bars.map(([date, open, high, low, close, volume, factor, rawPriceDigits]) =>
      [date, { date, open, high, low, close, volume: volume ?? undefined, factor: factor ?? undefined,
        rawPriceDigits: rawPriceDigits ?? undefined }]));
    if (bars.size !== history.bars.length || bars.size > 122) return "盯盘日 K 样本异常";
    quote.dailyHistory = { ...history, bars };
  }
  return quote;
}

export async function readMonitorRisk(db: D1Database, user: string, now: Date, signal: AbortSignal) {
  signal.throwIfAborted();
  // One read transaction, same account revision as capturePosition's CAS.
  // Ignore retired symbols' old series and unrelated candidate/turnover rows.
  const [account, snapshots] = await db.batch([
    db.prepare("SELECT value,revision FROM account_data WHERE user_key=? AND key=?").bind(user, holdingsStorageKey),
    db.prepare(`SELECT s.key,s.captured_at,s.revision,s.payload FROM monitor_snapshots s
      JOIN account_data a ON a.user_key=s.user_key AND a.key=? AND a.revision=s.revision
      WHERE s.user_key=? AND (s.key GLOB 'US:*' OR s.key GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]')`)
      .bind(holdingsStorageKey, user),
  ]);
  signal.throwIfAborted();
  const book = account.results?.[0] as PositionRow | undefined;
  const active = readPositionBook(book?.value ?? null).active;
  const holdings = Object.fromEntries(active.map(stock => [stockStorageKey(stock), stock]));
  const stored = new Map((snapshots.results as MonitorRow[]).map(row => [row.key, row]));
  const quotes: Record<string, RiskQuote> = {};
  const issues = new Map<string, string>();
  for (const [key, stock] of Object.entries(holdings)) {
    const row = stored.get(key);
    if (!row) {
      issues.set(key, "当前持仓版本尚无盯盘快照");
      continue;
    }
    try {
      const quote = readQuote(row, stock, now);
      if (typeof quote === "string") issues.set(key, quote);
      else quotes[key] = quote;
    } catch {
      issues.set(key, "盯盘风险样本无法读取");
    }
  }
  function evidence(key: string) {
    const quote = quotes[key];
    return {
      capturedAt: stored.get(key)?.captured_at ?? null, fetchedAt: quote?.fetchedAt ?? null,
      quoteAt: quote ? quote.date + " " + quote.time : null,
      historyObservedAt: quote?.dailyHistory?.observedAt || null,
    };
  }
  const windowFor = (days: 20 | 60 | 120) => ({
    days,
    groups: buildPortfolioRisk(holdings, quotes, quotes, days, now).map(({ rows, excluded, ...group }) => ({
      ...group, included: rows.length,
      rows: rows.map(({ key, code, name, weight, varianceShare, retained, proof }) =>
        ({ key, code, name, weight, varianceShare, retained, ...(proof ? { proof } : {}), ...evidence(key) })),
      excluded: excluded.map(item => ({ ...item, reason: issues.get(item.key) ?? item.reason, ...evidence(item.key) })),
    })),
  });
  // Preserve the order and membership of the existing research series.
  const windows = [windowFor(60), windowFor(120)];
  return { asOf: now.toISOString(), holdingsRevision: book?.revision ?? 0, holdings: active.length,
    windows, shortWindow: windowFor(20) };
}
