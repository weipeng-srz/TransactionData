import { createRequestDeadline } from "./requestDeadline.ts";
import { isUSStockSymbol, normalizeUSSymbol } from "./security.ts";
import { fetchEastmoneyStockNews, formatPublication, parseSinaNewsList, type StockNewsFallbackItem } from "./stockNewsFallback.ts";
import { lookupUSStock } from "./usStockLookup.ts";

const newsEndpoint = "https://search.sina.com.cn/api/news";
const maxResponseBytes = 4 * 1024 * 1024;
type WeightedTerm = { term: string; weight: number };
type EntityProfile = {
  ambiguousAliases: string[];
  strongAliases: string[];
  excludedContexts: string[];
};

const companyContexts = [
  "公司", "股价", "股票", "美股", "纳斯达克", "纽交所", "财报", "财季", "营收", "净利润", "市值", "投资者", "分析师", "评级", "目标价",
  "盘前", "盘后", "交易", "证券", "股份", "董事会", "高管", "首席执行官", "回购", "分红", "反垄断", "监管", "发布", "推出",
  "company", "corporation", "earnings", "shares", "stock", "nasdaq", "nyse", "revenue", "profit", "investor", "analyst", "rating", "price target",
  "chief executive", "ceo", "buyback", "dividend", "antitrust",
];

const entityProfiles: Record<string, EntityProfile> = {
  NVDA: {
    ambiguousAliases: [],
    strongAliases: ["英伟达", "英偉達", "輝達", "nvidia"],
    excludedContexts: [],
  },
  AAPL: {
    ambiguousAliases: ["苹果", "apple"],
    strongAliases: [
      "苹果公司", "apple inc", "apple computer", "苹果手机", "iphone", "ipad", "macbook", "apple watch", "airpods", "vision pro", "app store",
      "ios", "macos", "蒂姆库克", "蒂姆·库克", "tim cook",
    ],
    excludedContexts: [
      "水果", "果农", "果园", "果树", "苹果树", "果汁", "苹果汁", "果肉", "果品", "农产品", "种植", "采摘", "冷藏", "冰箱", "红富士",
      "期货", "食谱", "菜谱", "猪排", "apple fruit", "apple orchard", "apple juice", "apple cider", "apple pie", "apple recipe", "apple futures",
    ],
  },
};
const positive: WeightedTerm[] = toTerms([
  ["超预期", 2], ["增长", 1], ["回购", 1.4], ["分红", 1.2], ["获批", 1.4], ["创新高", 1.8],
  ["上调目标价", 1.5], ["上调评级", 1.5], ["上调指引", 1.5], ["上涨", 1.2], ["大涨", 1.2], ["暴涨", 1.2], ["评级获上调", 1.5],
  ["beat", 2], ["growth", 1], ["record high", 1.3], ["upgrade", 1.5], ["buyback", 1.4], ["dividend", 1.2], ["approval", 1.4], ["rally", 1.2],
  ["rise", 1.2], ["surge", 1.2], ["jump", 1.2], ["gain", 1.2], ["soar", 1.2],
]);
const negative: WeightedTerm[] = toTerms([
  ["亏损", 1.4], ["调查", 1.5], ["诉讼", 1.3], ["下跌", 1.2], ["裁员", 1.3], ["处罚", 1.6],
  ["下调目标价", 1.5], ["下调评级", 1.5], ["下调指引", 1.5], ["不及预期", 2], ["低于预期", 2], ["大跌", 1.2], ["暴跌", 1.2], ["评级遭下调", 1.5],
  ["遭标普降级", 1.5], ["遭穆迪降级", 1.5], ["遭惠誉降级", 1.5],
  ["miss", 1.8], ["downgrade", 1.5], ["lawsuit", 1.4], ["probe", 1.5], ["recall", 1.4], ["decline", 1.1], ["loss", 1.3], ["antitrust", 1.4], ["layoff", 1.3],
  ["fall", 1.2], ["drop", 1.2], ["slump", 1.2], ["tumble", 1.2], ["sell-off", 1.2], ["dump", 1.2],
]);

export function normalizeUSNewsRequest(value: unknown): { code: string; limit: number } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const input = value as { code?: unknown; limit?: unknown };
  const code = normalizeUSSymbol(input.code);
  const limit = input.limit == null ? 30 : Number(input.limit);
  if (!isUSStockSymbol(code)) throw new Error("请输入有效的美股代码，例如 AAPL 或 BRK.B");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("新闻数量必须在 1 到 100 之间");
  return { code, limit };
}

type NewsEntry = StockNewsFallbackItem & { portal: string };

export async function fetchUSNewsCsv(code: string, limit: number, signal?: AbortSignal): Promise<string> {
  const request = normalizeUSNewsRequest({ code, limit });
  const deadline = createRequestDeadline(signal, 1800);
  const identity = await lookupUSStock(request.code, deadline.signal).catch(() => null).finally(() => deadline.dispose());
  signal?.throwIfAborted();
  const name = identity?.code === request.code ? identity.name : request.code;
  const items = await fetchNewsItems(request.code, name, request.limit, signal);
  const now = Date.now();
  const fetchedAt = formatNewYorkTime(now);
  const seenTitles = new Set<string>();
  const seenUrls = new Set<string>();
  // Keep the earliest complete report, never backdate the contents of a later
  // reprint. An undated copy must not displace a dated report.
  const chronological = items.sort((a, b) => (a.publishedAt ?? Infinity) - (b.publishedAt ?? Infinity));
  const rows = chronological.flatMap((item) => {
    if (item.publishedAt != null && (!Number.isFinite(item.publishedAt) || item.publishedAt > now)) return [];
    const title = cleanText(item.title);
    const summary = cleanText(item.summary);
    const url = safeUrl(item.url);
    const titleKey = normalizeTitleKey(title);
    const urlKey = normalizeArticleUrl(url);
    // Yahoo symbol feeds also include unrelated stories with a passing ticker mention.
    const relevance = matchEntityRelevance(request.code, name, title, item.portal === "Yahoo Finance RSS" ? "" : summary);
    if (!titleKey || !url || !relevance || seenTitles.has(titleKey) || seenUrls.has(urlKey)) return [];
    seenTitles.add(titleKey);
    seenUrls.add(urlKey);
    return [{ ...item, title, summary, url, relevance }];
  }).sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0)).slice(0, request.limit).map((item) => {
    const sentiment = analyzeSentiment(item.title, item.summary, request.code, name);
    const publishedAt = formatPublication(item.publishedAt, "America/New_York");
    return [
      request.code, name, item.portal, "美股/财经", cleanText(item.media), publishedAt,
      item.relevance.toFixed(2),
      sentiment.label, sentiment.score.toFixed(3), sentiment.positiveTerms.join("；"), sentiment.negativeTerms.join("；"), item.title, item.summary, item.url, fetchedAt,
    ];
  });
  const header = ["股票代码", "股票名称", "检索入口", "频道", "媒体来源", "发布时间", "相关性得分", "情绪倾向", "情绪得分", "正向词", "负向词", "新闻标题", "新闻摘要", "原文链接", "采集时间"];
  return `\uFEFF${[header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n")}`;
}

async function fetchNewsItems(code: string, name: string, limit: number, signal?: AbortSignal): Promise<NewsEntry[]> {
  // Search may succeed with only one stale page. Include symbol feeds even on HTTP 200.
  const sources = [
    { portal: "新浪搜索", load: (signal: AbortSignal) => fetchSinaNews(code, name, signal) },
    { portal: "东方财富个股资讯", load: (signal: AbortSignal) => fetchEastmoneyStockNews(code, "US", limit, signal) },
    { portal: "Yahoo Finance RSS", load: (signal: AbortSignal) => fetchYahooNews(code, signal) },
  ];
  const results = await Promise.allSettled(sources.map(async ({ portal, load }) => {
    const deadline = createRequestDeadline(signal, 4500);
    try {
      const items = await deadline.run(() => load(deadline.signal));
      return items.map((item) => ({ ...item, portal }));
    } finally {
      deadline.dispose();
    }
  }));
  signal?.throwIfAborted();
  if (results.every((result) => result.status === "rejected")) throw new Error("美股新闻服务暂不可用，新浪、东方财富和 Yahoo Finance 均未能返回有效数据");
  return results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
}

async function fetchSinaNews(code: string, name: string, signal: AbortSignal): Promise<StockNewsFallbackItem[]> {
  const endpoint = new URL(newsEndpoint);
  endpoint.searchParams.set("q", buildNewsSearchQuery(code, name));
  const response = await fetch(endpoint, {
    headers: { Accept: "application/json", Referer: "https://search.sina.com.cn/", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.text();
  if (new TextEncoder().encode(body).byteLength > maxResponseBytes) throw new Error("响应超过安全上限");
  return parseSinaNewsList(JSON.parse(body));
}

async function fetchYahooNews(code: string, signal: AbortSignal): Promise<StockNewsFallbackItem[]> {
  const endpoint = new URL("https://feeds.finance.yahoo.com/rss/2.0/headline");
  endpoint.search = new URLSearchParams({ s: code.replaceAll(".", "-"), region: "US", lang: "en-US" }).toString();
  const response = await fetch(endpoint, {
    headers: { Accept: "application/rss+xml, application/xml", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.text();
  if (new TextEncoder().encode(body).byteLength > maxResponseBytes || !/<rss\b/i.test(body)
    || !/<channel\b[^>]*>/i.test(body) || !/<\/channel>\s*<\/rss>/i.test(body)) throw new Error("Yahoo Finance 资讯格式异常");
  // Only read Yahoo's four text fields. Do not resolve XML entities or follow links.
  const entries = body.split(/<item\b[^>]*>/i).slice(1, 101);
  const items = entries.flatMap((chunk) => {
    const end = chunk.search(/<\/item>/i);
    if (end < 0) return [];
    const item = chunk.slice(0, end);
    const field = (tag: string) => (item.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"))?.[1] ?? "")
      .trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1").replaceAll("&amp;", "&").replaceAll("&quot;", '"').replace(/&(?:apos|#39);/g, "'");
    const date = field("pubDate");
    // Check the civil day before applying the offset. Date.parse alone silently
    // rolls 29 February on a non-leap year into the next month.
    const calendar = /^(?:[a-z]{3},\s+)?(\d{1,2})\s+([a-z]{3})\s+(\d{4})\s+(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\s+(?:GMT|UTC|[+-]\d{4})$/i.exec(date);
    if (!calendar || new Date(calendar.slice(1).join(" ") + " 00:00:00 GMT").getUTCDate() !== Number(calendar[1])) return [];
    const timestamp = Date.parse(date);
    const url = safeUrl(field("link"));
    const title = field("title");
    if (!url || !title || !Number.isFinite(timestamp)) return [];
    return [{
      title, summary: field("description"), url,
      media: new URL(url).hostname, publishedAt: timestamp,
    }];
  });
  if (entries.length && !items.length) throw new Error("Yahoo Finance 新闻记录格式异常");
  return items;
}

function buildNewsSearchQuery(code: string, name: string): string {
  if (name === code) return code;
  const profile = entityProfiles[code];
  const normalizedName = normalizeMatchText(name);
  const ambiguous = profile?.ambiguousAliases.some((alias) => containsEntityTerm(normalizedName, alias));
  return ambiguous ? `${code} ${name}公司` : `${code} ${name}`;
}

function matchEntityRelevance(code: string, name: string, title: string, summary: string): number | null {
  if (containsTicker(title, code)) return 1;
  if (containsTicker(summary, code)) return 0.94;
  const titleText = normalizeMatchText(title);
  const summaryText = normalizeMatchText(summary);

  const profile = entityProfiles[code];
  if (profile) {
    if (profile.strongAliases.some((alias) => containsEntityTerm(titleText, alias))) return 0.99;
    if (profile.strongAliases.some((alias) => containsEntityTerm(summaryText, alias))) return 0.92;

    const aliasInTitle = profile.ambiguousAliases.some((alias) => containsEntityTerm(titleText, alias));
    const aliasInSummary = profile.ambiguousAliases.some((alias) => containsEntityTerm(summaryText, alias));
    const combinedText = `${titleText} ${summaryText}`;
    const excluded = profile.excludedContexts.some((term) => containsEntityTerm(combinedText, term));
    const companyContext = companyContexts.some((term) => containsEntityTerm(combinedText, term));
    if (excluded || !companyContext) return null;
    if (aliasInTitle) return 0.95;
    if (aliasInSummary) return 0.88;
    return null;
  }

  const normalizedName = normalizeMatchText(name);
  if (normalizedName.length <= 1 || normalizedName === normalizeMatchText(code)) return null;
  if (containsEntityTerm(titleText, normalizedName)) return 0.96;
  if (containsEntityTerm(summaryText, normalizedName)) return 0.86;
  return null;
}

function normalizeMatchText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function containsTicker(value: string, code: string): boolean {
  // Lowercasing first would count ordinary words like "now" as ticker NOW.
  // A single letter or the generic acronym AI needs an explicit ticker marker.
  const text = value.normalize("NFKC");
  // Yahoo uses BRK-B for BRK.B. Keep the share class in the match.
  const symbol = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\\.", "[.-]");
  const end = "(?![A-Za-z0-9]|\\.[A-Za-z])";
  const marked = new RegExp("(?:\\$|\\b(?:NASDAQ|NYSE|AMEX)\\s*:\\s*)" + symbol + end
    + "|(?:^|[^A-Z0-9.-])" + symbol + "\\.US\\b", "i");
  if (marked.test(text)) return true;
  if (code.length === 1 || code === "AI") return new RegExp("\\(\\s*" + symbol + "\\s*\\)").test(text);
  return new RegExp("(^|[^A-Za-z0-9])" + symbol + end).test(text);
}

function containsEntityTerm(value: string, term: string): boolean {
  const normalizedTerm = normalizeMatchText(term);
  if (!normalizedTerm) return false;
  if (/^[a-z0-9][a-z0-9 .&-]*$/i.test(normalizedTerm)) {
    const escaped = normalizedTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, "i").test(value);
  }
  return value.includes(normalizedTerm);
}

function normalizeTitleKey(value: string): string {
  return normalizeMatchText(value).replace(/[\s\p{P}\p{S}]/gu, "");
}

function normalizeArticleUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    [...url.searchParams.keys()].forEach((key) => {
      if (/^(utm_.+|from|source|spm|ref|\.tsrc)$/i.test(key)) url.searchParams.delete(key);
    });
    url.searchParams.sort();
    return url.toString();
  } catch {
    return value;
  }
}

function analyzeSentiment(title: string, summary: string, code: string, name: string) {
  // A market roundup can mention several issuers moving in opposite directions.
  const mentions = (text: string) => text.split(/[，,。；;！？!?|]|\.(?=\s)/)
    .filter((part) => matchEntityRelevance(code, name, part, "") !== null).join(" ").toLowerCase();
  const textTitle = mentions(title);
  const textSummary = mentions(summary);
  const scoreTerms = (terms: WeightedTerm[]) => terms.reduce((result, item) => {
    const count = countOf(textTitle, item.term) * 2 + countOf(textSummary, item.term);
    if (count) { result.score += count * item.weight; result.terms.push(item.term); }
    return result;
  }, { score: 0, terms: [] as string[] });
  const up = scoreTerms(positive);
  const down = scoreTerms(negative);
  // Also accept a signed move written as “NVDA涨0.2%”, preserving the matched text.
  for (const [text, weight] of [[textTitle, 2], [textSummary, 1]] as const) {
    for (const match of text.matchAll(/(?:^|[^上下大暴未不])((涨|跌)(?:超|逾|近|约)?\d+(?:\.\d+)?%)/g)) {
      const result = match[2] === "涨" ? up : down;
      result.score += 1.2 * weight;
      result.terms.push(match[1]);
    }
  }
  const total = up.score + down.score;
  const score = total ? Math.max(-1, Math.min(1, (up.score - down.score) / total)) : 0;
  return { label: score >= 0.2 ? "正面" : score <= -0.2 ? "负面" : "中性", score, positiveTerms: up.terms.sort(), negativeTerms: down.terms.sort() };
}

function toTerms(items: Array<[string, number]>): WeightedTerm[] { return items.map(([term, weight]) => ({ term: term.toLowerCase(), weight })); }
function countOf(value: string, term: string): number {
  if (!value.includes(term)) return 0;
  // Match "missed" but not "commission", and avoid scoring direct negations.
  const pattern = /^[a-z]/.test(term) ? new RegExp(`\\b${term}(?:s|d|ed|es)?\\b`, "g") : new RegExp(term, "g");
  let count = 0;
  for (const match of value.matchAll(pattern)) {
    if (!/(?:未|并未|不会|不|无|没有|\b(?:not|no|without)\s+)$/.test(value.slice(0, match.index))) count++;
  }
  return count;
}
function cleanText(value: string): string { return value.replace(/<[^>]*>/g, "").replaceAll("&nbsp;", " ").replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replace(/\s+/g, " ").trim(); }
function safeUrl(value: string): string { try { const url = new URL(value); return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : ""; } catch { return ""; } }
function formatNewYorkTime(value: number): string { return new Date(value).toLocaleString("sv-SE", { timeZone: "America/New_York", hour12: false }).replace("T", " "); }
function csvCell(value: string): string { const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value; return `"${safe.replaceAll('"', '""')}"`; }
