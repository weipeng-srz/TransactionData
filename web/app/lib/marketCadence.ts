import { equitySessionClose, equitySessionLabel } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import type { StockMarket } from "./security.ts";

export function marketCadence(market: StockMarket, now: Date) {
  const { date, time } = exchangeClock(market, now);
  const close = equitySessionClose(market, date);
  const session = equitySessionLabel(market, date, time);
  const active = ["连续竞价", "收盘集合竞价", "常规盘"].includes(session);
  const settling = !!close && time >= close && time < close.slice(0, 2) + ":20:00";
  const next = close && (time < "09:30:00" ? "09:30:00" : session === "午休" ? "13:00:00" : undefined);
  const untilOpen = next ? Date.parse(date + "T" + next + "Z") - Date.parse(date + "T" + time + "Z") : Infinity;
  return { date, session, active, settling, untilOpen, interval: active ? 15_000 : settling ? 60_000 : 900_000 };
}

export function pollInterval(market: StockMarket, activeMs: number, now = new Date()) {
  const phase = marketCadence(market, now);
  const extended = ["盘前", "夜盘时段", "盘后", "开盘集合竞价"].includes(phase.session);
  const delay = phase.active ? activeMs : phase.settling ? 15_000 : extended ? 60_000 : 300_000;
  return Math.min(delay, phase.untilOpen);
}

// Rearm only at a cadence change. A single mixed portfolio must not poll a
// closed market at the open market's frequency.
export function pollMarket(clock: Window, markets: StockMarket[], activeMs: number, run: () => void) {
  const unique = [...new Set(markets)];
  const interval = () => Math.min(300_000, ...unique.map(market => pollInterval(market, activeMs)));
  let delay = interval();
  let timer = clock.setInterval(tick, delay);
  function tick() {
    const next = interval();
    if (next !== delay) {
      clock.clearInterval(timer);
      delay = next;
      timer = clock.setInterval(tick, delay);
    }
    return run();
  }
  return () => clock.clearInterval(timer);
}
