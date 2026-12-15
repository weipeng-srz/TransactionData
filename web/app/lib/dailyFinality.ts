import { equitySessionClose } from "./equitySessions.ts";
import { exchangeClock, type QuoteEvidence } from "./quoteEvidence.ts";
import type { Candle } from "./market.ts";
import type { StockMarket } from "./security.ts";

type CloseQuote = Pick<QuoteEvidence, "date" | "time" | "price">;

// A benchmark requested before close remains provisional until a fresh post-close request.
export function benchmarkSignalBars(candles: Candle[], market: StockMarket, requestedAt: Date) {
  const date = candles.at(-1)?.date;
  if (!date) return candles;
  const close = equitySessionClose(market, date);
  const clock = exchangeClock(market, requestedAt);
  return dailySignalBars(candles, market, null, requestedAt, Boolean(close && clock.time > close));
}

// Preserve the live bar for charts. Consumers of completed outcomes stop at this boundary.
export function dailySignalBars(
  candles: Candle[], market: StockMarket, quote: CloseQuote | null, now = new Date(), verified?: boolean,
): Candle[] {
  const last = candles.at(-1);
  if (!last || last.provisional) return candles;
  const clock = exchangeClock(market, now);
  if (last.date < clock.date) return candles;
  const close = equitySessionClose(market, last.date);
  const time = quote?.time?.length === 5 ? quote.time + ":00" : quote?.time;
  const confirmed = verified ?? (close && clock.time > close && quote?.date === last.date
    && time === close && quote.price != null && Math.abs(quote.price - last.close) <= 0.001);
  if (last.date === clock.date && confirmed) return candles;
  return [...candles.slice(0, -1), { ...last, provisional: true }];
}
