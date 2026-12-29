import { getHoldingDailySession, previousEquitySessions } from "./equitySessions.ts";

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
