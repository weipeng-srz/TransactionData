import { validMarketDay } from "./cnMarketValidation.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { stockStorageKey, type StockMarket } from "./security.ts";

export const maxReviewCitations = 3;

export type ReviewCitation = {
  stock: string;
  kind: "news" | "filing";
  title: string;
  url: string;
  source: string;
  publishedAt: string; // Exchange-local date, optionally with a known time.
  receivedAt: string; // UTC timestamp when this lookup returned, never a substitute for publication.
};

export function reviewCitationId(item: ReviewCitation) {
  return JSON.stringify([item.stock, item.kind, item.url, item.publishedAt, item.title]);
}

/** Also applied to imported account backups before rendering any external links. */
export function validReviewCitation(raw: unknown, market: StockMarket, code: string): raw is ReviewCitation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const item = raw as ReviewCitation;
  if (Object.keys(item).length !== 7 || !code || item.stock !== stockStorageKey({ market, code })
    || (item.kind !== "news" && item.kind !== "filing")
    || typeof item.title !== "string" || !item.title.trim() || item.title.length > 500
    || typeof item.source !== "string" || !item.source.trim() || item.source.length > 120
    || typeof item.url !== "string" || item.url.length > 2048 || !/^https?:\/\//i.test(item.url)
    || typeof item.publishedAt !== "string" || !/^\d{4}-\d\d-\d\d(?: (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?)?$/.test(item.publishedAt)
    || !validMarketDay(item.publishedAt.slice(0, 10))
    || typeof item.receivedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item.receivedAt)) return false;
  const received = new Date(item.receivedAt);
  if (!Number.isFinite(received.valueOf()) || received.toISOString() !== item.receivedAt) return false;
  const { date, time } = exchangeClock(market, received);
  if (item.publishedAt > date + " " + time + item.receivedAt.slice(19, 23)) return false;
  try {
    const url = new URL(item.url);
    if (url.href !== item.url || url.username || url.password) return false;
    if (item.kind === "filing") return market === "CN" && item.source === "巨潮资讯"
      && /^https:\/\/static\.cninfo\.com\.cn\/finalpage\/\d{4}-\d{2}-\d{2}\/\d{6,20}\.pdf$/i.test(item.url);
    return true;
  } catch { return false; }
}
