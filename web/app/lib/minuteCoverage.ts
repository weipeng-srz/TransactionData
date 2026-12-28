import { clockMinuteOfDay, CN_CLOSING_AUCTION_START_MINUTE } from "./cnTradingSession.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { PortfolioRealtimeSnapshot } from "./realtimeMarket.ts";
import type { StockMarket } from "./security.ts";

// Count actual observations, independently of trading eligibility. Never count
// a missing auction print, lunch, a future slot or a carried chart price as a bar.
export function minuteCoverage(market: StockMarket, input: PortfolioRealtimeSnapshot | null) {
  if (!input) return null;
  const close = equitySessionClose(market, input.date);
  const stamp = new Date(("minuteFetchedAt" in input && input.minuteFetchedAt) || input.fetchedAt);
  if (!close || !Number.isFinite(stamp.valueOf())) return null;
  const clock = exchangeClock(market, stamp);
  if (clock.date < input.date) return null;
  const quoteTime = "time" in input && input.time ? input.time : clock.time;
  const traded = new Set(input.minuteCandles.filter(bar => bar.volume > 0).map(bar => bar.time));
  const zero = new Set("noTradeMinutes" in input ? input.noTradeMinutes : []);
  const end = clock.date > input.date || clock.time >= close ? close.slice(0,5)
    : [clock.time.slice(0,5), [quoteTime.slice(0,5), ...traded, ...zero].sort().at(-1)!].sort()[0];
  const through = clockMinuteOfDay(end);
  if (!through || through < 571) return null;
  let prints = 0, noTrade = 0, optional = 0;
  const gaps: string[] = [];
  for (let i = 571; i <= through; i++) {
    if (market === "CN" && i > 690 && i <= 780) continue;
    const time = String(Math.floor(i / 60)).padStart(2, "0") + ":" + String(i % 60).padStart(2, "0");
    if (traded.has(time)) prints++;
    else if (zero.has(time)) noTrade++;
    else if (market === "CN" && i > 660 + CN_CLOSING_AUCTION_START_MINUTE && i < 900) optional++;
    else gaps.push(time);
  }
  return { date: input.date, through: end, expected: prints + noTrade + gaps.length + optional,
    traded: prints, noTrade, optional, unknown: gaps.length, gaps,
    source: input.minuteSource, note: "minuteBackupNote" in input ? input.minuteBackupNote : undefined };
}
