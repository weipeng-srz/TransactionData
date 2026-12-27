import { equitySessionClose } from "./equitySessions.ts";
import { groupRelatedNews, type NewsItem } from "./news.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { newsAgeDays } from "./researchWindows.ts";
import type { StockMarket } from "./security.ts";

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

// CSV clocks are local to the security's exchange. Only explicitly zoned timestamps
// should pass through Date, otherwise the browser's own zone can change the day.
export function publicationTime(value: string, market: StockMarket): string | null {
  const parts = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d(?::\d\d)?)(\.\d+)?(Z|[+-]\d\d:?\d\d)?)?$/.exec(value?.trim());
  if (!parts) return null;
  const [, date, time, fraction = "", zone] = parts;
  if (newsAgeDays(date, date) == null) return null;
  if (!time) return date;
  if (!clock.test(time) || (fraction && time.length === 5)) return null;
  const stamp = `${date}T${time.length === 5 ? time + ":00" : time}`;
  const suffix = /[1-9]/.test(fraction) ? fraction : "";
  if (!zone) return stamp.replace("T", " ") + suffix;
  const instant = new Date(stamp + zone);
  if (!Number.isFinite(instant.valueOf())) return null;
  const local = exchangeClock(market, instant);
  return `${local.date} ${local.time}${suffix}`;
}

/** Rebuild the evidence available by published time, before choosing a preferred copy. */
export function newsAtCutoff(
  items: NewsItem[],
  market: StockMarket,
  cutoffDate: string,
  cutoffTime: string | null | undefined = equitySessionClose(market, cutoffDate),
): NewsItem[] {
  if (!cutoffTime || !clock.test(cutoffTime)) return [];
  const cutoff = `${cutoffDate} ${cutoffTime.length === 5 ? cutoffTime + ":00" : cutoffTime}`;
  const available = items.flatMap((item) => item.reports ?? [item]).flatMap((item) => {
    const publishedAt = publicationTime(item.publishedAt, market);
    if (!publishedAt || publishedAt > cutoff || newsAgeDays(publishedAt, cutoffDate) == null) return [];
    // A date without a clock proves availability only on a subsequent day.
    if (publishedAt === cutoffDate) return [];
    return [publishedAt === item.publishedAt ? item : { ...item, publishedAt }];
  });
  // Later reports can also split groups (e.g. two conflicting buyback amounts).
  // Restore the raw publication order and repeat grouping on the slice alone.
  available.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  return groupRelatedNews(available.map((item) => item.title && item.stockName != null
    ? item
    : { ...item, title: item.title ?? "", stockName: item.stockName ?? "" }));
}
