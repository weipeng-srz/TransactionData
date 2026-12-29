import { equitySessionLabel, getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { ScreenerMarket } from "./screenerTypes.ts";

// Ordinary snapshots and outage fallbacks share this boundary. An explicitly
// frozen research round has its own cutoff and must not be re-dated here.
export function sameScreenerSession(market: ScreenerMarket, stamp: string, now: Date) {
  if (market === "US") return sameUSScoreSession(stamp, now);
  const start = new Date(stamp);
  if (!(start <= now)) return false;
  const prior = exchangeClock("CN", start);
  const current = exchangeClock("CN", now);
  const phase = equitySessionLabel("CN", prior.date, prior.time);
  return prior.date === current.date && phase !== "时段待核验"
    && phase === equitySessionLabel("CN", current.date, current.time);
}

// A US score uses a completed regular-session bar. Its date can legitimately
// precede the local calendar date, including throughout the next trading day.
export function usScoreDate(now: Date): string | null {
  if (!Number.isFinite(now.getTime())) return null;
  const session = getHoldingDailySession("US", now);
  if (!session) return null;
  if (session.date < session.localDate || session.localTime > session.closeTime) return session.date;
  return previousEquitySessions("US", session.date, 1)[0] ?? null;
}

export function sameUSScoreSession(stamp: string, now: Date) {
  const expected = usScoreDate(now);
  const start = new Date(stamp);
  return !!expected && start <= now && usScoreDate(start) === expected;
}

export function usScoreEvidence(tradeDate: string | undefined, now: Date) {
  const expectedTradeDate = usScoreDate(now);
  const scoreDateStatus = !tradeDate || !expectedTradeDate ? "unknown"
    : tradeDate === expectedTradeDate ? "aligned" : tradeDate < expectedTradeDate ? "lagging" : "future";
  return { expectedTradeDate, scoreDateStatus };
}
