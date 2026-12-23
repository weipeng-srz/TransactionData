import { equitySessionClose } from "./equitySessions.ts";
import type { HoldingDailyHistory, HoldingLevelQuote } from "./holdingDailyLevels.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { usMinuteSource } from "./usMinuteSession.ts";

type OfficialClose = {
  code: string;
  date: string;
  venue: string;
  price: number;
  publishedAt: string;
  reference: string;
};

// A documented dispute survives reloads and a roll to the next trading day.
// There is deliberately no preferred price here. Resolve against the primary listing.
const disputes = new Map([["MSOX:2026-12-22", "NYSE Arca"]]);
const venues = new Set(["NYSE", "NYSE Arca", "NYSE American", "Nasdaq", "Cboe BZX"]);

function localStamp(instant?: string) {
  if (!instant || !Number.isFinite(Date.parse(instant))) return "";
  const { date, time } = exchangeClock("US", new Date(instant));
  return date + " " + time;
}

// Input is a deployment-managed extract of primary-market notices, never a
// user request parameter. Only return the public fields for the requested symbol.
export function officialUSCloses(json: string | undefined, code: string, asOf: string): OfficialClose[] {
  if (!json || !asOf) return [];
  let rows: unknown;
  try { rows = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const records = new Map<string, OfficialClose | null>();
  for (const row of rows) {
    if (row?.code !== code || typeof row.date !== "string") continue;
    const { date, venue, price, publishedAt, reference } = row;
    const close = equitySessionClose("US", date);
    const expected = disputes.get(code + ":" + date);
    if (!close || !venues.has(venue) || (expected && expected !== venue)
      || !Number.isFinite(price) || price <= 0 || price !== Number(price.toFixed(4))
      || typeof reference !== "string" || !reference.trim() || reference.length > 160 || /[\r\n]/.test(reference)
      || typeof publishedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(publishedAt)) continue;
    const stamp = localStamp(publishedAt);
    if (!stamp || new Date(publishedAt).toISOString() !== publishedAt.slice(0, -1) + ".000Z"
      || stamp < date + " " + close || stamp > asOf) continue;
    // Duplicate entries must be reconciled at the source, regardless of ordering.
    records.set(date, records.has(date) ? null : { code, date, venue, price, publishedAt, reference });
  }
  return [...records.values()].filter((item): item is OfficialClose => item !== null);
}

function samePrice(left: number, right: number) {
  // The raw daily CSV preserves four USD decimals. Never compare UI-rounded prices.
  return left.toFixed(4) === right.toFixed(4);
}

export function disputedUSClose(history: HoldingDailyHistory | undefined, date: string) {
  const official = history?.officialCloses?.find(item => item.date === date);
  const raw = history?.bars.get(date)?.close;
  return official ? !raw || !samePrice(official.price, raw) : disputes.has(history?.code + ":" + date);
}

export function reviewUSCloseEvidence(
  history: HoldingDailyHistory | undefined, quote: HoldingLevelQuote | null,
  date: string, closeTime: string, asOf: string,
) {
  const target = date + " " + closeTime;
  if (asOf < target) return;
  const official = history?.officialCloses?.find(item => item.date === date && localStamp(item.publishedAt) <= asOf);
  const expected = disputes.get((history?.code ?? quote?.code) + ":" + date);
  const daily = history?.priceBasis === "不复权" && history.observedAt >= target && history.observedAt <= asOf
    ? history.bars.get(date)?.close : undefined;
  const sameDay = quote && quote.date === date && (!history?.code || !quote.code || quote.code === history.code);
  const fetched = localStamp(quote?.fetchedAt);
  const reported = sameDay && quote.time?.padEnd(8, ":00") === closeTime && fetched >= target && fetched <= asOf
    && quote.quoteKind !== "daily-close" && quote.quoteKind !== "daily-bar" ? quote.price ?? quote.priceReview?.price : undefined;
  const tail = sameDay && quote.minuteStatus === "ready" && usMinuteSource(quote.minuteSource) ? quote.minuteCandles?.at(-1) : undefined;
  const minuteAt = localStamp(quote?.minuteFetchedAt);
  const minute = tail && tail.time.padEnd(8, ":00") === closeTime && tail.volume > 0
    && minuteAt > target && minuteAt <= asOf ? tail.close : undefined;
  const entries = [
    ["常规报价", reported], ["原始日 K", daily], ["末分钟", minute], [official?.venue + " 官方收盘", official?.price],
  ] as const;
  const prices = entries.flatMap(([label, price]) =>
    price && Number.isFinite(price) && price > 0 ? [{ label, price }] : []);
  const differing = prices.some(item => !samePrice(item.price, prices[0].price));
  // A final print can differ from the official closing auction. It cannot
  // overrule an official value supported by both the quote and the raw day bar.
  const resolved = official && reported && daily && samePrice(official.price, reported) && samePrice(official.price, daily);
  const conflict = Boolean((differing || expected) && !resolved);
  const authority = official ? `${official.reference} · 发布于 ${official.publishedAt}` : `${expected ?? "上市交易所"} 官方收盘价待核验`;
  const values = prices.map(item => item.label + " $" + item.price.toFixed(4));
  const detail = [...values, authority].join(" · ");
  return { date, conflict, official, detail, minuteDiffers: Boolean(differing && resolved) };
}
