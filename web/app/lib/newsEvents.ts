import { disclosureIdentity, disclosureStageText } from "./holdingAnnouncements.ts";
import { announcementKeys, compareNewsCopies, repurchaseKeys, type NewsItem, type NewsSentiment, type NewsSource } from "./news.ts";

type EventSource = NewsSource & { official: boolean; stage: string };

export type NewsEvent = {
  key: string;
  item: NewsItem;
  stage: string;
  sources: EventSource[];
  disclosure?: EventSource;
};

export const recentNewsLimit = 30;
export const historicalNewsLimit = 100;

// A representative article may be the first publication of an event. Report the
// latest publication and actual search providers across all of its copies.
export function newsCoverage(items: NewsItem[]) {
  const reports = items.flatMap(item => item.reports ?? [item]);
  const portals = new Set(reports.flatMap(report => report.portal.split("；").map(name => name.trim()).filter(Boolean)));
  const latest = reports.reduce((last, report) => {
    const stamp = publicationStamp(report.publishedAt);
    return stamp > last ? stamp : last;
  }, "");
  return {
    articles: reports.length,
    source: [...portals].join("、") || "检索来源未标注",
    last: latest.replace("T", " "),
  };
}

export function newsWindowRange(cutoff: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoff) || !publicationStamp(cutoff)) return "截止日待核验";
  const start = new Date(Date.parse(cutoff) - 14 * 86_400_000).toISOString().slice(0, 10);
  return `${start} 至 ${cutoff}`;
}

function sourceKey(value: string): string {
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_\w+|spm|gclid|fbclid)$/i.test(key)) url.searchParams.delete(key);
    }
    if (/\.pdf$/i.test(url.pathname)) url.hash = "";
    return url.href;
  } catch {
    return value;
  }
}

// A media label containing “公告” is insufficient evidence of the original filing.
function officialFiling(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    if (url.hostname === "static.cninfo.com.cn") return /^\/finalpage\/\d{4}-\d{2}-\d{2}\/\d{6,20}\.pdf$/i.test(url.pathname);
    if (/(?:^|\.)(?:sse\.com\.cn|szse\.cn)$/.test(url.hostname)) return /^\/disclosure\/.+\.pdf$/i.test(url.pathname);
    return /^(?:www\.)?sec\.gov$/.test(url.hostname) && /^\/Archives\/edgar\/data\/\d+\/\d+\/.+\.(?:html?|txt|xml)$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function publicationStamp(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?)?$/.test(value)) return "";
  const stamp = value.replace(" ", "T");
  const date = new Date(stamp.slice(0, 10));
  return Number.isFinite(Date.parse(stamp)) && date.toISOString().startsWith(stamp.slice(0, 10)) ? stamp : "";
}

// Presentation only. Never attach a later filing's stage or sentiment to a model's earlier cutoff.
export function groupNewsEvents(items: NewsItem[], filter: NewsSentiment | "全部" = "全部", scope: "timeline" | "study" = "timeline"): NewsEvent[] {
  const groups = new Map<string, NewsItem[]>();
  const repurchases = repurchaseKeys(items);
  const announcements = announcementKeys(items, "timeline");
  for (const item of items) {
    // A timeline can link stages across days. A study needs each day's actual event.
    const announcement = announcements.get(item);
    const identity = repurchases.get(item) ?? disclosureIdentity(item.title) ?? announcement ?? sourceKey(item.url);
    const key = announcement && /^(?:departure|throughput|bunkering):/.test(announcement) ? announcement : JSON.stringify(scope === "study"
      ? [item.code, identity, item.publishedAt.slice(0, 10), disclosureStageText(item.title)]
      : [item.code, identity]);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const events: NewsEvent[] = [];
  for (const [key, articles] of groups) {
    const earliest = /^(?:departure|throughput|bunkering):/.test(key);
    articles.sort(earliest ? compareNewsCopies : (a, b) => publicationStamp(b.publishedAt).localeCompare(publicationStamp(a.publishedAt)));
    const item = (earliest ? articles.slice(0, 1) : articles).find((article) => filter === "全部" || article.sentiment === filter);
    if (!item) continue;
    const unique = new Map<string, EventSource>();
    for (const article of articles) {
      for (const source of article.sources ?? [article]) {
        const stage = disclosureStageText(source.title);
        const id = JSON.stringify([sourceKey(source.url), stage]);
        const previous = unique.get(id);
        const publishedAt = publicationStamp(source.publishedAt) ? source.publishedAt : "";
        if (previous && (!publishedAt || (previous.publishedAt && previous.publishedAt <= publishedAt))) continue;
        unique.set(id, { ...source, publishedAt, official: officialFiling(source.url), stage });
      }
    }
    // A date without a time remains a date, never local midnight or the ingestion time.
    const sources = [...unique.values()].sort((a, b) =>
      Number(!a.publishedAt) - Number(!b.publishedAt) || publicationStamp(a.publishedAt).localeCompare(publicationStamp(b.publishedAt)));
    const disclosure = sources.find((source) => source.official && source.publishedAt) ?? sources.find((source) => source.official);
    events.push({ key, item, stage: disclosureStageText(item.title), sources, disclosure });
  }
  return events.sort((a, b) => publicationStamp(b.item.publishedAt).localeCompare(publicationStamp(a.item.publishedAt)));
}
