import { CN_CLOSING_AUCTION_START_MINUTE } from "./cnTradingSession.ts";
import { equitySessionClose, getHoldingDailySession } from "./equitySessions.ts";
import type { SignalCoverage, SignalCoverageSpan, SignalObservation, SignalTradeDates } from "./holdingSignalTimeline.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { StockMarket } from "./security.ts";

const minuteLabel = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const minuteSession = (start: number) => Array.from({ length: 120 }, (_, index) => minuteLabel(start + index + 1));
const cnMinuteSessions = [minuteSession(9 * 60 + 30), minuteSession(13 * 60)];
const optionalAuctionMinutes = new Set(cnMinuteSessions.flat().slice(CN_CLOSING_AUCTION_START_MINUTE, -1));
const regularUSMinutes = Array.from({ length: 390 }, (_, index) => minuteLabel(571 + index));

// CN providers can skip 14:58 and 14:59. A supplied but provisional bar
// remains evidence of an incomplete evaluation, and 15:00 is still required.
function skippedAuctionMinute(market: StockMarket, time: string, evaluated: Record<string, boolean>) {
  return market === "CN" && optionalAuctionMinutes.has(time) && !Object.hasOwn(evaluated, time);
}

function minuteSessions(market: StockMarket, cutoff: string) {
  return market === "US" ? [regularUSMinutes.filter((time) => time <= cutoff)] : cnMinuteSessions;
}

export type StoredSignalCoverage = {
  stock_key: string;
  period: SignalObservation["period"];
  trade_date: string;
  observed_at: string;
  evaluated: string;
  verified_through: string;
  events: string;
};

export function signalTradeDates(now: Date): SignalTradeDates {
  return {
    CN: getHoldingDailySession("CN", now)?.date ?? "",
    US: getHoldingDailySession("US", now)?.date ?? "",
  };
}

export function auditSignalObservation(observation: SignalObservation) {
  if (!observation.audit) return null;
  const market = observation.stockKey.startsWith("US:") ? "US" : "CN";
  const clock = exchangeClock(market, new Date(observation.observedAt));
  const close = equitySessionClose(market, clock.date);
  if (!close) return null;
  const day = observation.bars.filter((bar) => bar.date === clock.date);
  if (!day.length) return null;
  const evaluated: Record<string, boolean> = Object.fromEntries(day.map(({ provisional, time }) => [
    time || close.slice(0, 5), !provisional && clock.time > (time ? time + ":00" : close),
  ]));
  let verifiedThrough = "";
  if (observation.period === "1d") {
    if (evaluated[close.slice(0, 5)]) verifiedThrough = close.slice(0, 5);
  } else {
    // Require a continuous same-session input from the open for a historical evaluation.
    for (const time of minuteSessions(market, close.slice(0, 5)).flat()) {
      if (skippedAuctionMinute(market, time, evaluated)) continue;
      if (!evaluated[time]) break;
      verifiedThrough = time;
    }
  }
  return { date: clock.date, evaluated, verifiedThrough };
}

export function describeSignalCoverage(row: StoredSignalCoverage, now: Date): SignalCoverage {
  const market: StockMarket = row.stock_key.startsWith("US:") ? "US" : "CN";
  const cutoff = equitySessionClose(market, row.trade_date)?.slice(0, 5) ?? "";
  const observed = exchangeClock(market, new Date(row.observed_at));
  const clock = exchangeClock(market, now);
  const evaluated = JSON.parse(row.evaluated) as Record<string, boolean>;
  const events = new Set<string>((JSON.parse(row.events) as string[]).map((time) => time || cutoff));
  const slots = Object.keys(evaluated).filter((time) => evaluated[time]).sort();
  const spans: SignalCoverageSpan[] = [];
  const sessions = row.period === "1d" ? [[cutoff]] : minuteSessions(market, cutoff);
  const asOf = row.trade_date < clock.date ? cutoff : clock.time.slice(0, 5);
  for (const session of sessions) {
    let previous: SignalCoverageSpan | undefined;
    for (const time of session) {
      if (!time || time > asOf) break;
      if (row.period === "1m" && skippedAuctionMinute(market, time, evaluated)) {
        previous = undefined; // Do not extend a no-signal span across unreported bars.
        continue;
      }
      const verified = time <= row.verified_through && evaluated[time];
      const attempted = row.period === "1m" && (observed.date > row.trade_date || observed.time > time + ":00");
      const state = verified ? (events.has(time) ? "evaluated" : "no-signal")
        : !Object.hasOwn(evaluated, time) && attempted ? "missing" : "unknown";
      if (previous?.state === state) previous.through = time;
      else {
        previous = { from: time, through: time, state };
        spans.push(previous);
      }
    }
  }
  return { stockKey: row.stock_key, period: row.period, date: row.trade_date, updatedAt: row.observed_at,
    from: slots[0] ?? "", through: slots.at(-1) ?? "", spans };
}
