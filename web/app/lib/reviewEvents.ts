import { parseCnStockCode, validMarketDay } from "./cnMarketValidation.ts";
import { disclosureStageText, type HoldingAnnouncementFeed } from "./holdingAnnouncements.ts";
import { groupRelatedNews, parseNewsCsv } from "./news.ts";
import { groupNewsEvents } from "./newsEvents.ts";
import { publicationTime } from "./predictionNews.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { validReviewCitation, type ReviewCitation } from "./reviewCitation.ts";
import { stockStorageKey, usStockSymbolPattern, type StockMarket } from "./security.ts";

type Target = { market: StockMarket; code: string };
export type ReviewEvent = { citation: ReviewCitation; subject: string; stage: string };
export type ReviewTimeline = {
  events: ReviewEvent[];
  coverage: string[];
  gaps: string[];
  through: string;
};

const industryTopics: Array<[string, RegExp]> = [
  ["订单与交付", /签单|订单|中标|交付|销量|出货|出口量|客流|吞吐量|\b(?:orders?|deliveries|shipments?|backlog)\b/i],
  ["供需与价格", /供需|供应链|库存|需求|涨价|降价|提价|报价|缺货|原材料|\b(?:supply|demand|prices?|inventory)\b/i],
  ["产能与投入", /产量|产能|扩产|投产|减产|开工率|资本开支|资本支出|设备投资|\b(?:capex|capacity|production)\b/i],
  ["产品与技术", /量产|新品|新产品|产品发布|产品迭代|获批上市|临床试验|技术突破|\b(?:product launch|clinical trial)\b/i],
  ["政策与贸易", /产业政策|行业政策|行业标准|补贴|关税|出口管制|禁运|\b(?:tariffs?|subsidies|export controls?)\b/i],
];

export function reviewIndustrySubject(title: string, sector = "") {
  const name = sector.trim();
  if (name && !["沪深A股", "其他行业", "股票", "ETF", "杠杆ETF", "信托"].includes(name) && title.includes(name)) return name;
  return industryTopics.find(([, pattern]) => pattern.test(title))?.[0] ?? "";
}

export function reviewEventStage(title: string) {
  const stage = disclosureStageText(title);
  if (/预约披露|披露预约|预计披露|预计发布|拟于.{0,32}披露/.test(title)) {
    return stage ? `预约 · ${stage}` : "预约";
  }
  return stage;
}

function dayBefore(day: string, n: number) {
  return new Date(Date.parse(day + "T00:00:00Z") - n * 86400000).toISOString().slice(0, 10);
}

async function readSource<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
  const deadline = createRequestDeadline(signal, 20_000);
  try {
    const data = await deadline.run(() => work(deadline.signal));
    return { data, receivedAt: new Date().toISOString() };
  } finally { deadline.dispose(); }
}

/** Only public security identity and date leave the client. Private tags, thesis and filter stay local. */
export async function loadReviewTimeline(
  target: Target, signal: AbortSignal, through?: string, fetchImpl = fetch, now = new Date(),
): Promise<ReviewTimeline> {
  const { code, market } = target;
  const today = exchangeClock(market, now).date;
  const end = through || today;
  if (!code || !(market === "CN" ? parseCnStockCode(code) === code : market === "US" && usStockSymbolPattern.test(code))
    || !validMarketDay(end) || end > today || (market === "US" && end !== today)) throw new Error("证券或事件截止日无效");
  const stock = stockStorageKey(target);
  const from = dayBefore(end, 14);
  const historical = end < today;
  const filingDay = dayBefore(end, 1);
  const filingsAvailable = market === "CN" && /^[036]\d{5}$/.test(code);
  const [news, filings] = await Promise.allSettled([
    readSource(signal, async abort => {
      const response = await fetchImpl(market === "CN" ? "/api/local-stock-news" : "/api/us-stock-news", {
        method: "POST", cache: "no-store", signal: abort, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, limit: 100, ...(historical && { through: end }) }),
      });
      if (!response.ok) throw new Error();
      return parseNewsCsv(await response.text(), code);
    }),
    filingsAvailable ? readSource(signal, async abort => {
      const response = await fetchImpl("/api/holding-announcements?" + new URLSearchParams({ stock, date: filingDay }),
        { signal: abort, cache: "no-store" });
      if (!response.ok) throw new Error();
      const feed = await response.json() as HoldingAnnouncementFeed;
      if (feed.from !== dayBefore(end, 2) || feed.to !== end || !Array.isArray(feed.items)
        || !["ready", "not-covered"].includes(feed.state) || typeof feed.truncated !== "boolean") throw new Error();
      return { ...feed, documents: feed.items.flatMap(item => item.disclosures ?? [item]) };
    }) : null,
  ]);
  signal.throwIfAborted();
  const events: ReviewEvent[] = [], coverage: string[] = [], gaps: string[] = [];
  const cutoff = exchangeClock(market, now);
  const until = cutoff.date + " " + cutoff.time + now.toISOString().slice(19, 23);
  let invalid = 0;
  function append(citation: ReviewCitation) {
    if (!validReviewCitation(citation, market, code) || citation.publishedAt > until) { invalid++; return; }
    events.push({ citation, subject: reviewIndustrySubject(citation.title), stage: reviewEventStage(citation.title) });
  }
  if (filings.status === "rejected") gaps.push("巨潮公告查询失败，请重试。");
  else if (filings.value?.data.state === "ready") {
    const { data, receivedAt } = filings.value;
    coverage.push(`巨潮公告 ${data.from} 至 ${data.to} · ${data.documents.length} 份`);
    if (data.truncated) gaps.push("部分公告被截断或未通过核验。");
    for (const item of data.documents) {
      const time = item?.publishedAt === null ? item.disclosureDate : publicationTime(item?.publishedAt, market);
      if (!time || time.slice(0, 10) !== item.disclosureDate || item.disclosureDate < data.from || item.disclosureDate > end) {
        invalid++; continue;
      }
      append({ stock, kind: "filing", source: "巨潮资讯", title: item.title, url: item.url, publishedAt: time, receivedAt });
    }
  } else gaps.push("该证券未覆盖独立公告查询。");

  if (news.status === "rejected") gaps.push("个股报道查询失败，请重试。");
  else {
    const { data, receivedAt } = news.value;
    invalid += data.skipped;
    const articles = data.items.flatMap(item => item.reports ?? [item]);
    const rows = articles.flatMap(item => {
      const time = publicationTime(item.publishedAt, market);
      if (!time || time > until) { invalid++; return []; }
      if (time.slice(0, 10) < from || time.slice(0, 10) > end) return [];
      return [{ ...item, publishedAt: time }];
    });
    coverage.push(`个股报道 ${from} 至 ${end} · 窗口内 ${rows.length} 篇`);
    if (articles.length + data.skipped >= 100) gaps.push("已达 100 篇检索上限，更早报道可能未返回。");
    // Re-select copies only after filtering. Keep amendments and later disclosures on their own dates.
    for (const { item } of groupNewsEvents(groupRelatedNews(rows), "全部", "study")) {
      if (events.some(({ citation }) => citation.kind === "filing" && citation.url === item.url && citation.title === item.title)) continue;
      append({ stock, kind: "news", source: item.media || item.portal || new URL(item.url).hostname, title: item.title,
        url: item.url, publishedAt: item.publishedAt, receivedAt });
    }
  }
  if (invalid) gaps.push(`${invalid} 条来源、字段或发布时间未通过核验。`);
  events.sort((a, b) => b.citation.publishedAt.localeCompare(a.citation.publishedAt));
  return { events, coverage, gaps, through: end };
}
