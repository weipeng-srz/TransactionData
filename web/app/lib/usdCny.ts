/** One US dollar in onshore yuan. Never accept CNH, central parity, or a reversed pair. */
export type UsdCnyQuote = {
  pair: "USD/CNY";
  rate: number;
  source: "腾讯财经" | "新浪财经";
  quotedAt: string;
  fetchedAt: string;
  freshness: "live" | "delayed" | "stale";
};

const minute = 60_000;

// This is an age guard, not a trading calendar. A closed market can keep
// its last dated reference over the weekend, but it can never renew its age.
export function usdCnyFreshness(quotedAt: string, now: number): UsdCnyQuote["freshness"] {
  const age = now - Date.parse(quotedAt);
  if (!Number.isFinite(age) || age < 0 || age > 96 * 60 * minute) return "stale";
  if (age <= 5 * minute) return "live";
  const local = new Date(now + 480 * minute);
  const day = local.getUTCDay();
  const clock = local.getUTCHours() * 60 + local.getUTCMinutes();
  const weekdayHours = (day >= 1 && day <= 5 && clock >= 570) || (day >= 2 && day <= 6 && clock < 180);
  return weekdayHours && age > 30 * minute ? "stale" : "delayed";
}

function canonicalTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function validUsdCny(value: unknown, now: number): value is UsdCnyQuote {
  const data = value as Partial<UsdCnyQuote> | null;
  return data?.pair === "USD/CNY" && (data.source === "腾讯财经" || data.source === "新浪财经")
    && typeof data.rate === "number" && data.rate > 1 && data.rate < 20
    && canonicalTime(data.quotedAt) && canonicalTime(data.fetchedAt)
    && Date.parse(data.quotedAt) <= Date.parse(data.fetchedAt) && Date.parse(data.fetchedAt) <= now
    && (data.freshness === "live" || data.freshness === "delayed" || data.freshness === "stale");
}
