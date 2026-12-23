import { parseCsvRecords } from "./csv.ts";
import { disclosureIdentity, disclosureStageText } from "./holdingAnnouncements.ts";
import { cnStockCodePattern, usStockSymbolPattern } from "./security.ts";

export type NewsSentiment = "正面" | "中性" | "负面";
export type NewsEventType = "财报与业绩" | "融资与资本动作" | "监管与诉讼" | "并购重组" | "产品与经营" | "分析师观点" | "其他事件";
export type NewsSourceQuality = "高" | "中" | "低";

export type NewsItem = {
  code: string;
  stockName: string;
  portal: string;
  channel: string;
  media: string;
  publishedAt: string;
  relevance: number;
  sentiment: NewsSentiment;
  sentimentScore: number;
  positiveTerms: string[];
  negativeTerms: string[];
  title: string;
  summary: string;
  url: string;
  fetchedAt: string;
  eventType?: NewsEventType;
  sourceQuality?: NewsSourceQuality;
  sourceQualityScore?: number;
  sourceQualityReason?: string;
  duplicateCount?: number;
  sources?: NewsSource[];
  // Original, ungrouped reports. A historical cutoff must precede source selection and weighting.
  reports?: NewsItem[];
};

export type NewsSource = Pick<NewsItem, "title" | "url" | "media" | "portal" | "publishedAt">;

export type NewsSummary = {
  total: number;
  positive: number;
  neutral: number;
  negative: number;
  averageScore: number;
  tone: NewsSentiment;
  portals: number;
  latestAt: string;
};

export type ParsedNewsDataset = {
  items: NewsItem[];
  codes: string[];
  stockNames: Record<string, string>;
  skipped: number;
  summary: NewsSummary;
};

const requiredHeaders = ["股票代码", "情绪倾向", "新闻标题", "原文链接"];

export function emptyNewsDataset(): ParsedNewsDataset {
  return {
    items: [],
    codes: [],
    stockNames: {},
    skipped: 0,
    summary: {
      total: 0,
      positive: 0,
      neutral: 0,
      negative: 0,
      averageScore: 0,
      tone: "中性",
      portals: 0,
      latestAt: "",
    },
  };
}

export function looksLikeNewsCsv(content: string): boolean {
  const firstRecord = parseCsvRecords(content.replace(/^\uFEFF/, ""))[0] ?? [];
  return firstRecord.includes("新闻标题") && firstRecord.includes("情绪倾向");
}

export function parseNewsCsv(content: string): ParsedNewsDataset {
  const records = parseCsvRecords(content.replace(/^\uFEFF/, ""));
  if (records.length === 0) throw new Error("新闻 CSV 是空文件");
  const headers = records[0].map((value) => value.trim());
  const missing = requiredHeaders.filter((header) => !headers.includes(header));
  if (missing.length > 0) throw new Error(`新闻 CSV 缺少字段：${missing.join("、")}`);

  const index = new Map(headers.map((header, position) => [header, position]));
  const value = (record: string[], header: string) => cleanCell(record[index.get(header) ?? -1] ?? "");
  const items: NewsItem[] = [];
  const codes = new Set<string>();
  const portals = new Set<string>();
  const stockNames: Record<string, string> = {};
  let skipped = 0;

  for (const record of records.slice(1)) {
    if (record.length === 1 && record[0].trim() === "") continue;
    const code = value(record, "股票代码");
    const title = value(record, "新闻标题");
    const articleUrl = safeArticleUrl(value(record, "原文链接"));
    const sentiment = normalizeSentiment(value(record, "情绪倾向"));
    if (!(cnStockCodePattern.test(code) || usStockSymbolPattern.test(code)) || !title || !articleUrl || !sentiment) {
      skipped += 1;
      continue;
    }
    const stockName = value(record, "股票名称");
    const portal = value(record, "检索入口");
    const score = clampNumber(value(record, "情绪得分"), -1, 1, 0);
    const item: NewsItem = {
      code,
      stockName,
      portal,
      channel: value(record, "频道"),
      media: value(record, "媒体来源"),
      publishedAt: value(record, "发布时间"),
      relevance: clampNumber(value(record, "相关性得分"), 0, 1, 0),
      sentiment,
      sentimentScore: score,
      positiveTerms: splitTerms(value(record, "正向词")),
      negativeTerms: splitTerms(value(record, "负向词")),
      title,
      summary: value(record, "新闻摘要"),
      url: articleUrl,
      fetchedAt: value(record, "采集时间"),
    };
    const sourceQuality = classifySourceQuality(item.media, item.portal, item.url);
    item.eventType = classifyNewsEvent(`${item.title} ${item.summary}`);
    item.sourceQuality = sourceQuality.label;
    item.sourceQualityScore = sourceQuality.score;
    item.sourceQualityReason = sourceQuality.reason;
    item.duplicateCount = 1;
    items.push(item);
    codes.add(code);
    if (stockName) stockNames[code] = stockName;
    if (portal) portal.split("；").forEach((name) => portals.add(name));
  }

  items.sort((left, right) => right.publishedAt.localeCompare(left.publishedAt));
  const groupedItems = groupRelatedNews(items);
  const positive = groupedItems.filter((item) => item.sentiment === "正面").length;
  const neutral = groupedItems.filter((item) => item.sentiment === "中性").length;
  const negative = groupedItems.filter((item) => item.sentiment === "负面").length;
  const averageScore = groupedItems.length
    ? groupedItems.reduce((sum, item) => sum + item.sentimentScore, 0) / groupedItems.length
    : 0;
  const tone: NewsSentiment = averageScore >= 0.15 ? "正面" : averageScore <= -0.15 ? "负面" : "中性";

  return {
    items: groupedItems,
    codes: [...codes].sort(),
    stockNames,
    skipped,
    summary: {
      total: groupedItems.length,
      positive,
      neutral,
      negative,
      averageScore,
      tone,
      portals: portals.size,
      latestAt: groupedItems[0]?.publishedAt ?? "",
    },
  };
}

function classifyNewsEvent(value: string): NewsEventType {
  const text = value.toLowerCase();
  if (/财报|财季|业绩|营收|净利润|预增|预减|earnings|revenue|guidance/.test(text)) return "财报与业绩";
  if (/回购|增持|减持|分红|派息|发行|融资|定增|可转债|buyback|dividend|offering/.test(text)) return "融资与资本动作";
  if (/监管|调查|处罚|诉讼|仲裁|问询|警示函|召回|antitrust|lawsuit|probe|regulat/.test(text)) return "监管与诉讼";
  if (/并购|收购|重组|合并|要约|acquisition|merger|takeover/.test(text)) return "并购重组";
  if (/中标|订单|获批|发布|推出|产能|产品|合作|签约|launch|approval|contract/.test(text)) return "产品与经营";
  if (/评级|目标价|研报|分析师|上调|下调|upgrade|downgrade|price target|analyst/.test(text)) return "分析师观点";
  return "其他事件";
}

function classifySourceQuality(media: string, portal: string, value: string): { label: NewsSourceQuality; score: number; reason: string } {
  const source = `${media} ${portal}`.toLowerCase();
  let host = "";
  try { host = new URL(value).hostname.toLowerCase(); } catch { /* Invalid URLs are rejected before this point. */ }
  if (
    /公告|交易所|证券时报|上海证券报|中国证券报|sec|公司官网/.test(source)
    || /(?:^|\.)(?:sec\.gov|cninfo\.com\.cn|sse\.com\.cn|szse\.cn)$/.test(host)
  ) return { label: "高", score: 1, reason: "监管披露、公司原始信息或主流证券媒体" };
  if (/新浪|东方财富|财联社|路透|彭博|华尔街日报|央视|中新|证券/.test(source)) return { label: "中", score: 0.75, reason: "具名财经或综合媒体" };
  return { label: "低", score: 0.45, reason: "来源身份或原始出处不足" };
}

function copyEvidence(title: string): string {
  const numbers = title.normalize("NFKC").match(/\d+(?:\.\d+)?%?/g) ?? [];
  return JSON.stringify([disclosureIdentity(title), disclosureStageText(title), numbers]);
}

function newsSource({ title, url, media, portal, publishedAt }: NewsItem): NewsSource {
  return { title, url, media, portal, publishedAt };
}

// Limit semantic matching to explicit executions. Plans, cancellations, multiple
// quantities and other developments must not be collapsed just because a number matches.
function repurchaseEvidence(item: NewsItem) {
  if (!item.title.includes("回购") || !cnStockCodePattern.test(item.code)) return null;
  const day = item.publishedAt.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return null;
  let title = item.title.normalize("NFKC").replace(/\s+/g, "").replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, "");
  const issuer = item.stockName?.normalize("NFKC").replace(/\s+/g, "");
  if (issuer && title.startsWith(issuer)) title = title.slice(issuer.length);
  title = title.replace(/^\((\d{6})(?:\.(?:SH|SZ|BJ))?\)/i, (text, code) => code === item.code ? "" : text);
  const match = title.match(/^:?(截至(?:\d{4}年)?\d{1,2}月\d{1,2}日)?(?:公司)?已?(累计|首次)回购(?:公司)?(?:股份|股票)?(?:数量)?[为达]?(\d+(?:\.\d+)?)(万|亿)?股(?:股份)?/);
  if (!match) return null;
  const [, asOf, action, quantity, unit] = match;
  const payment = title.slice(match[0].length).match(/^(?:[,、]?(?:成交总金额|支付金额|支付总金额|成交金额|耗资)[为达]?(?:人民币)?(\d+(?:\.\d+)?)(万|亿)?元)?[。.]?$/);
  if (!payment) return null;
  // Scale the decimal string once. Multiplication after parsing can turn 8.13万 into 81300.00000000001.
  const exponent = (unit: string) => unit === "亿" ? 8 : unit === "万" ? 4 : 0;
  const shares = Number(`${quantity}e${exponent(unit)}`);
  const cents = payment[1] ? Number(`${payment[1]}e${exponent(payment[2]) + 2}`) : null;
  if (!Number.isSafeInteger(shares) || shares <= 0 || (cents != null && (!Number.isSafeInteger(cents) || cents <= 0))) return null;
  return { key: JSON.stringify([item.code, day, asOf, action, shares]), cents };
}

export function repurchaseKeys(items: NewsItem[]): Map<NewsItem, string> {
  const evidence = new Map<NewsItem, { key: string; cents: number | null }>();
  const amounts = new Map<string, Set<number>>();
  for (const item of items) {
    const fact = repurchaseEvidence(item);
    if (!fact) continue;
    evidence.set(item, fact);
    if (fact.cents == null) continue;
    const values = amounts.get(fact.key) ?? new Set<number>();
    values.add(fact.cents);
    amounts.set(fact.key, values);
  }
  // An amount-free repost must never bridge two conflicting amounts, in either input order.
  const keys = new Map<NewsItem, string>();
  for (const [item, { key, cents }] of evidence) {
    keys.set(item, (amounts.get(key)?.size ?? 0) > 1 ? `${key}:${cents ?? "unknown"}` : key);
  }
  return keys;
}

export function groupRelatedNews(items: NewsItem[]): NewsItem[] {
  const groups: NewsItem[] = [];
  const evidence: string[] = [];
  const repurchases = repurchaseKeys(items);
  for (const item of items) {
    const date = item.publishedAt.slice(0, 10);
    const titleKey = normalizedNewsTitle(item.title, item.stockName);
    const identity = copyEvidence(item.title);
    const repurchase = repurchases.get(item);
    const existingIndex = groups.findIndex((candidate, index) => {
      if (repurchase || repurchases.has(candidate)) return repurchase != null && repurchase === repurchases.get(candidate);
      if (candidate.code !== item.code || candidate.publishedAt.slice(0, 10) !== date
        || candidate.eventType !== item.eventType || evidence[index] !== identity) return false;
      const other = normalizedNewsTitle(candidate.title, candidate.stockName);
      if (titleKey.includes("回购") || other.includes("回购")) return titleKey === other;
      return titleSimilarity(other, titleKey) >= 0.82;
    });
    if (existingIndex < 0) {
      groups.push(item);
      evidence.push(identity);
      continue;
    }
    const existing = groups[existingIndex];
    const sources = [...(existing.sources ?? [newsSource(existing)]), newsSource(item)];
    const reports = [...(existing.reports ?? [existing]), item];
    const preferred = (item.sourceQualityScore ?? 0) > (existing.sourceQualityScore ?? 0) ? item : existing;
    const grouped = { ...preferred, duplicateCount: sources.length, sources, reports };
    if (repurchase) repurchases.set(grouped, repurchase);
    groups[existingIndex] = grouped;
  }
  return groups;
}

function normalizedNewsTitle(title: string, stockName: string): string {
  return title.normalize("NFKC").toLowerCase().replaceAll(stockName.toLowerCase(), "").replace(/[\s\p{P}\p{S}]/gu, "");
}

function titleSimilarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (Math.min(left.length, right.length) >= 8 && (left.includes(right) || right.includes(left))) return Math.min(left.length, right.length) / Math.max(left.length, right.length);
  const grams = (value: string) => new Set(Array.from({ length: Math.max(0, value.length - 1) }, (_, index) => value.slice(index, index + 2)));
  const a = grams(left);
  const b = grams(right);
  if (!a.size || !b.size) return 0;
  const intersection = [...a].filter((value) => b.has(value)).length;
  return intersection / (a.size + b.size - intersection);
}

function normalizeSentiment(value: string): NewsSentiment | null {
  if (value === "正面" || value === "中性" || value === "负面") return value;
  return null;
}

function cleanCell(value: string): string {
  const cleaned = value.trim();
  return /^'[=+\-@]/.test(cleaned) ? cleaned.slice(1) : cleaned;
}

function splitTerms(value: string): string[] {
  return value.split(/[；;,]/).map((term) => term.trim()).filter(Boolean).slice(0, 12);
}

function clampNumber(value: string, minimum: number, maximum: number, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(minimum, Math.min(maximum, parsed)) : fallback;
}

function safeArticleUrl(value: string): string {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}
