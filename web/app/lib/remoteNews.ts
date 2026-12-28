import { providerOk, readProviderText } from "./boundedText.ts";
import { cnStockVenue, parseCnStockCode } from "./cnMarketValidation.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { lookupStock } from "./stockLookup.ts";
import { fetchEastmoneyStockNews, formatPublication, parseSinaNewsList, type StockNewsFallbackItem } from "./stockNewsFallback.ts";

const endpointBase = "https://search.sina.com.cn/api/news";
const maxResponseBytes = 4 * 1024 * 1024;

type WeightedTerm = { term: string; weight: number };
const positive: WeightedTerm[] = [
  ["超预期", 2], ["创新高", 1.8], ["大幅增长", 1.8], ["业绩预增", 1.8], ["扭亏为盈", 1.8], ["增持", 1.4], ["回购", 1.4],
  ["中标", 1.4], ["获批", 1.4], ["分红", 1.2], ["上涨", 1.2], ["增长", 1], ["盈利", 1], ["突破", 1], ["改善", 1], ["利好", 1.5],
].map(([term, weight]) => ({ term: String(term), weight: Number(weight) }));
const negative: WeightedTerm[] = [
  ["立案调查", 2], ["涉嫌违法", 2], ["重大亏损", 2], ["业绩预减", 1.8], ["退市风险", 2], ["警示函", 1.6], ["问询函", 1.3],
  ["处罚", 1.6], ["违规", 1.5], ["违约", 1.6], ["跌停", 1.6], ["下跌", 1.2], ["亏损", 1.3], ["减持", 1.2], ["终止", 1], ["诉讼", 1.2], ["风险", 0.7],
].map(([term, weight]) => ({ term: String(term), weight: Number(weight) }));

export function normalizeRemoteNewsRequest(value: unknown): { code: string; limit: number; through?: string } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const input = value as { code?: unknown; limit?: unknown; name?: unknown; through?: unknown };
  const code = parseCnStockCode(input.code);
  const limit = input.limit == null ? 30 : Number(input.limit);
  if (!code) throw new Error("请输入有效的 6 位沪深股票代码并核对交易所");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("新闻数量必须在 1 到 100 之间");
  if (input.through === undefined) return { code, limit };
  const through = input.through;
  if (typeof through !== "string" || !/^20\d\d-\d\d-\d\d$/.test(through)
    || !Number.isFinite(Date.parse(through)) || !new Date(through).toISOString().startsWith(through)
    || through > formatChinaTime(Date.now()).slice(0, 10)) throw new Error("请指定有效的历史截止日期");
  return { code, limit, through };
}

export async function fetchRemoteNewsCsv(code: string, limit: number, signal?: AbortSignal): Promise<string> {
  return (await fetchRemoteNews(code, limit, signal)).csv;
}

export async function fetchRemoteNews(rawCode: string, requestedLimit: number, signal?: AbortSignal, through?: string) {
  const { code, limit } = normalizeRemoteNewsRequest({ code: rawCode, limit: requestedLimit });
  const lookup = createRequestDeadline(signal, 1_800);
  const identity = await lookupStock(code, lookup.signal).catch(() => null).finally(lookup.dispose);
  signal?.throwIfAborted();
  const name = identity?.code === code ? identity.name : code;
  const { items, portal, source } = await fetchNewsItems(code, name, limit, signal, through);
  const fetchedAt = formatChinaTime(Date.now());
  const rows = items.map(({ title, summary, url, media, publishedAt, inTitle, mentions }) => {
    const sentiment = analyzeSentiment(title, summary, mentions);
    return [
      code, name, portal, "新闻/财经", cleanText(media), formatPublication(publishedAt, "Asia/Shanghai"), inTitle ? "1.00" : "0.85",
      sentiment.label, sentiment.score.toFixed(3), sentiment.positiveTerms.join("；"), sentiment.negativeTerms.join("；"), title, summary, url, fetchedAt,
    ];
  });
  const header = ["股票代码", "股票名称", "检索入口", "频道", "媒体来源", "发布时间", "相关性得分", "情绪倾向", "情绪得分", "正向词", "负向词", "新闻标题", "新闻摘要", "原文链接", "采集时间"];
  const csv = "\uFEFF" + [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n");
  return { csv, source };
}

async function fetchSinaNews(name: string, signal: AbortSignal, start?: string, through?: string) {
  const endpoint = new URL(endpointBase);
  endpoint.searchParams.set("q", name);
  if (start && through) {
    endpoint.searchParams.set("stime", String(Date.parse(start + "T00:00:00+08:00") / 1000));
    endpoint.searchParams.set("etime", String(Date.parse(through + "T23:59:59+08:00") / 1000));
    endpoint.searchParams.set("size", "20");
  }
  const items: StockNewsFallbackItem[] = [];
  for (let page = 1; page <= (through ? 5 : 1); page++) {
    if (through) endpoint.searchParams.set("page", String(page));
    const response = await fetch(endpoint, {
      headers: { Accept: "application/json", Referer: "https://search.sina.com.cn/", "User-Agent": "Mozilla/5.0 (compatible; TickLens/2.0)" },
      signal,
    });
    if (!providerOk(response)) throw new Error("新浪搜索请求失败");
    const body = await readProviderText(response, maxResponseBytes, signal);
    const payload = JSON.parse(body);
    if (through && payload?.code === 0 && payload.data?.total === 0 && payload.data.list === null) break;
    items.push(...parseSinaNewsList(payload));
    if (!through || payload.data.list.length < 20 || !(payload.data.total > page * 20)) break;
  }
  return items;
}

function matchingArticles(items: StockNewsFallbackItem[], code: string, name: string) {
  const now = Date.now();
  const seen = new Set<string>();
  // Reject conflicting venue markers, e.g. 000001.SH is the Shanghai index.
  // When the name lookup fails, never infer a stock from an index reference.
  const exchange = cnStockVenue(code);
  const venues = [exchange, exchange === "sh" ? "xshg" : "xshe"];
  const symbol = new RegExp("(?:^|[^a-z0-9])(?:(sh|sz|bj|xshg|xshe)[.:]?)?" + code + "(?:\\.([a-z]+))?(?![a-z0-9])", "gi");
  const identity = (text: string, allowBare: boolean) => {
    let matches = name !== code && text.includes(name);
    for (const [, prefix, suffix] of text.normalize("NFKC").matchAll(symbol)) {
      if ((prefix && !venues.includes(prefix.toLowerCase())) || (suffix && !venues.includes(suffix.toLowerCase()))) return null;
      if (prefix || suffix || allowBare) matches = true;
    }
    return matches;
  };
  return items.flatMap((item) => {
    if (item.publishedAt != null && (!Number.isFinite(item.publishedAt) || item.publishedAt > now)) return [];
    const title = cleanText(item.title);
    const summary = cleanText(item.summary);
    const url = safeUrl(item.url);
    const allowBare = name === code && !/上证指数|上证综指|上证综合指数|沪指|指数代码/.test(title + " " + summary);
    const inTitle = identity(title, allowBare);
    const inSummary = identity(summary, allowBare);
    if (inTitle == null || inSummary == null || (!inTitle && !inSummary)) return [];
    // Keep separate publications for dated events and historical cutoffs.
    const publication = JSON.stringify([url, item.publishedAt, title]);
    if (!title || !url || seen.has(publication)) return [];
    seen.add(publication);
    return [{ ...item, title, summary, url, inTitle, mentions: (text: string) => identity(text, allowBare) === true }];
  }).sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
}

async function fetchNewsItems(code: string, name: string, limit: number, signal?: AbortSignal, through?: string) {
  const start = through && new Date(Date.parse(through) - 14 * 86400000).toISOString().slice(0, 10);
  const sources = [
    { portal: "新浪搜索", source: "sina-news-search", load: (signal: AbortSignal) => fetchSinaNews(name, signal, start, through) },
    { portal: "东方财富个股资讯", source: "eastmoney-stock-news", load: (signal: AbortSignal) => fetchEastmoneyStockNews(code, "CN", limit, signal) },
  ];
  // Leave room in the page's 15 s budget for a second source and body reads.
  let empty;
  for (const { portal, source, load } of through ? sources.slice(0, 1) : sources) {
    const deadline = createRequestDeadline(signal, through ? 14_000 : 4_500);
    try {
      const articles = await deadline.run(() => load(deadline.signal));
      const items = matchingArticles(articles, code, name).filter(item => {
        if (!through || !start) return true;
        const day = formatPublication(item.publishedAt, "Asia/Shanghai").slice(0, 10);
        return day >= start && day <= through;
      }).slice(0, limit);
      if (items.length) return { portal, source, items };
      empty ??= { portal, source, items };
    } catch {
      signal?.throwIfAborted();
    } finally {
      deadline.dispose();
    }
  }
  if (empty) return empty;
  if (through) throw new Error("历史窗口查询失败，未使用最新资讯代替");
  throw new Error("新闻服务暂不可用，新浪和东方财富均未能返回有效数据");
}

// Remove an explicitly negated phrase as a whole so "未大幅增长" does not
// score the nested "增长". This is a keyword rule, not a sentiment inversion.
const keywords = [...positive, ...negative].map(({ term }) => term).sort((a, b) => b.length - a.length).join("|");
const negatedPhrase = new RegExp("(?:没有|并非|未|不|无)(?:" + keywords + ")", "g");
const continuedAction = new RegExp("^(?:仍有|并|已)?(?:" + keywords + ")");

function analyzeSentiment(title: string, summary: string, mentions: (text: string) => boolean) {
  // In a market roundup retain the named issuer's clause and an immediate
  // action without another subject. Leave the displayed original intact.
  const evidence = (text: string) => text.split(/[，,。；;！？!?|]/).filter((part, i, parts) =>
    mentions(part) || (i > 0 && continuedAction.test(part.trim()) && mentions(parts[i - 1]))
  ).join(" ").replace(negatedPhrase, " ");
  const titleEvidence = evidence(title);
  const summaryEvidence = evidence(summary);
  const scoreTerms = (terms: WeightedTerm[]) => terms.reduce((result, item) => {
    const count = countOf(titleEvidence, item.term) * 2 + countOf(summaryEvidence, item.term);
    if (count) { result.score += count * item.weight; result.terms.push(item.term); }
    return result;
  }, { score: 0, terms: [] as string[] });
  const up = scoreTerms(positive);
  const down = scoreTerms(negative);
  const total = up.score + down.score;
  const score = total ? Math.max(-1, Math.min(1, (up.score - down.score) / total)) : 0;
  return { label: score >= 0.2 ? "正面" : score <= -0.2 ? "负面" : "中性", score, positiveTerms: up.terms.sort(), negativeTerms: down.terms.sort() };
}

function countOf(value: string, term: string): number { return value.split(term).length - 1; }
function cleanText(value: string): string { return value.replace(/<[^>]*>/g, "").replaceAll("&nbsp;", " ").replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replace(/\s+/g, " ").trim(); }
function safeUrl(value: string): string { try { const url = new URL(value); return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : ""; } catch { return ""; } }
function formatChinaTime(value: number): string { return new Date(value).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai", hour12: false }).replace("T", " "); }
function csvCell(value: string): string { const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value; return `"${safe.replaceAll('"', '""')}"`; }
