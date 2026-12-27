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

export function parseNewsCsv(content: string, expectedCode?: string): ParsedNewsDataset {
  const records = parseCsvRecords(content.replace(/^\uFEFF/, ""));
  if (records.length === 0) throw new Error("新闻 CSV 是空文件");
  const headers = records[0].map((value) => value.trim());
  if (expectedCode !== undefined && new Set(headers).size !== headers.length) throw new Error("新闻 CSV 含重复列");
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
    const scoreCell = value(record, "情绪得分");
    const relevanceCell = value(record, "相关性得分");
    const score = Number(scoreCell);
    const relevance = Number(relevanceCell);
    const badScore = expectedCode !== undefined && (
      (index.has("情绪得分") && (!scoreCell || !Number.isFinite(score) || Math.abs(score) > 1
        || (sentiment === "正面" && score <= 0) || (sentiment === "负面" && score >= 0)))
      || (index.has("相关性得分") && (!relevanceCell || !Number.isFinite(relevance) || relevance < 0 || relevance > 1))
    );
    if (!(cnStockCodePattern.test(code) || usStockSymbolPattern.test(code)) || !title || !articleUrl || !sentiment || badScore) {
      skipped += 1;
      continue;
    }
    if (expectedCode !== undefined && code !== expectedCode) throw new Error("新闻证券代码与查询不匹配");
    const stockName = value(record, "股票名称");
    const portal = value(record, "检索入口");
    const item: NewsItem = {
      code,
      stockName,
      portal,
      channel: value(record, "频道"),
      media: value(record, "媒体来源"),
      publishedAt: value(record, "发布时间"),
      relevance: clampNumber(relevanceCell, 0, 1, 0),
      sentiment,
      sentimentScore: clampNumber(scoreCell, -1, 1, 0),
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

  // Header-only responses are genuine empty searches. A response consisting
  // entirely of discarded articles cannot establish that there was no news.
  if (expectedCode !== undefined && skipped && !items.length) throw new Error("新闻响应没有可核验的记录");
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
      latestAt: items[0]?.publishedAt ?? "",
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
    /公告|交易所|证券时报|上海证券报|中国证券报|\bsec\b|公司官网/.test(source)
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

function filingNumber(text: string): string | null {
  const numbers = new Set(Array.from(
    text.matchAll(/(?:公告编号|证券简称:[^:]{1,15}编号):?(?:临)?(\d{4})[-—–](\d{1,6})(?!\d)/g),
    match => `${match[1]}-${match[2]}`,
  ));
  return numbers.size > 1 ? null : [...numbers][0] ?? "";
}

type Departure = {
  item: NewsItem;
  day: string;
  action: string;
  role: string;
  person: string;
  filing: string;
};

function departureEvidence(item: NewsItem, title: string, text: string, day: string, filing: string): Departure | null {
  // A resignation and the temporary assignment of its duties are often one headline.
  // Match the departing officer, never the name after the acting-role clause.
  if (!/离任|辞去|辞任|辞职|卸任|离职|不再担任/.test(title)
    || /否认|辟谣|传闻|网传|澄清|更正|修订|补充|撤回|取消|拟辞|将辞|未辞|未离任|并未|子公司/.test(title)) return null;
  const primary = title.split(/暨|代行|代任|接任|接替|暂代/)[0];
  const role = primary.match(/副总裁|总裁|副总经理|总经理|副董事长|董事长|董事会秘书|董秘|财务总监/)?.[0];
  if (!role) return null;
  const issuer = item.stockName?.normalize("NFKC").replace(/\s+/g, "");
  if (!issuer || (!text.includes(issuer) && !text.includes(item.code))) return null;
  const person = (value: string) => {
    const subject = value.replaceAll(issuer, " ").replace(/\((?:SH|SZ|BJ)?\d{6}(?:\.\w+)?\)/gi, " ");
    const candidates = subject.matchAll(/(?:副?总裁|副?总经理|副?董事长|董事会秘书|董秘|财务总监|^|[ :,])([\p{Script=Han}]{2,4}?)(?=先生|女士|因|于\d|递交|提交|申请辞|辞职|辞去|辞任|离任|卸任|离职|不再担任)/gu);
    for (const [, candidate] of candidates) {
      if (!/总裁|董事|经理|董秘|总监|公司|公告|调整|原因/.test(candidate)) return candidate;
    }
    return "";
  };
  const name = person(primary) || person(text.slice(title.length));
  const actions = new Set<string>();
  const announcements = new Set<string>();
  const dates = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日|(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
  for (const match of text.matchAll(dates)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const before = text.slice(Math.max(0, start - 5), start);
    const after = text.slice(end, end + 32).split(/(?:(?:\d{4})年)?\d{1,2}月\d{1,2}日|\d{4}-\d{2}-\d{2}|。/)[0];
    const action = /(?:离任|离职|辞职|生效)(?:时间|日期)?[为:于]?$/.test(before) || /收到|辞|离任|离职|卸任|生效/.test(after);
    if (!action && !after.includes("公告")) continue;
    const date = match[4] ? match[0] : `${match[1] ?? day.slice(0, 4)}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
    if (date > day || !Number.isFinite(Date.parse(date)) || !new Date(date).toISOString().startsWith(date)) return null;
    (action ? actions : announcements).add(date);
  }
  // A report about yesterday's resignation can also mention today's notice.
  const candidates = actions.size ? actions : announcements;
  if (candidates.size > 1) return null;
  return { item, day, action: [...candidates][0] ?? "", role: role === "董秘" ? "董事会秘书" : role, person: name, filing };
}

// Use an explicit period and quantity, never a similar headline or a YoY percentage alone.
function throughputIdentity(item: NewsItem, title: string) {
  if (!title.includes("吞吐量") || !item.stockName || !title.includes(item.stockName)
    || /更正|修订|预计|预测|目标|补充|撤回|子公司|同比下降至/.test(title)) return "";
  const periods = Array.from(title.matchAll(/(20\d\d)年((?:[1-9]|1[0-2])月?[-—至])?(1[0-2]|0?[1-9])月/g));
  const quantities = Array.from(title.matchAll(/(集装箱|货物)吞吐量(?:为|完成|达|达到|约为)?(\d+(?:\.\d+)?)(万?)(标准箱|标箱|TEU|吨)/gi));
  if (periods.length !== 1 || quantities.length !== 1 || (title.match(/吞吐量/g) ?? []).length !== 1) return "";
  const [, year, start, end] = periods[0];
  const [, metric, value, scale, unit] = quantities[0];
  if ((metric === "货物") !== (unit === "吨")) return "";
  const quantity = Number(value) * (scale ? 10000 : 1);
  if (!Number.isSafeInteger(quantity)) return "";
  return JSON.stringify([item.code, year, start ? parseInt(start, 10) : Number(end), Number(end), metric, quantity]);
}

// Publication day and event day differ for port operations. Do not bridge
// two different terminals, quantities, or dated operations via a vague copy.
function bunkeringEvent(item: NewsItem, raw: string, day: string) {
  const text = raw.replace(/(\d),(?=\d{3}(?:[^\d]|$))/g, "$1");
  if (!item.stockName || !/生物甲醇/.test(text) || (!text.includes(item.stockName) && !(item.stockName === "上港集团" && /上海港|洋山/.test(text)))
    || !/加注|加供/.test(text) || /拟|将于|预计|计划|修订|更正|撤回/.test(text)) return;
  const amounts = new Set([...text.matchAll(/(\d+(?:\.\d+)?)(万?)吨/g)].map(m => Number(m[1]) * (m[2] ? 10000 : 1)));
  const ports = new Set([...text.matchAll(/洋山(?:深水)?港(?:区)?|外高桥(?:港区)?|罗泾(?:港区)?|上海港|宁波舟山港|深圳港|青岛港|广州港/g)]
    .map(m => m[0].replace("深水", "").replace(/区$/, "").replace(/(外高桥|罗泾)港$/, "$1")));
  if ([...ports].some(p => ["洋山港", "外高桥", "罗泾"].includes(p))) ports.delete("上海港");
  if (amounts.size !== 1 || !([...amounts][0] > 0) || ports.size !== 1) return;
  const dates = new Set<string>();
  for (const m of text.matchAll(/(?:(20\d\d)年)?(\d{1,2})月(\d{1,2})日/g)) {
    const year = Number(m[1] || day.slice(0, 4));
    const suffix = "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0");
    const value = !m[1] && year + suffix > day ? (year - 1) + suffix : year + suffix;
    if (!Number.isFinite(Date.parse(value)) || !new Date(value).toISOString().startsWith(value)
      || value > day || Date.parse(day) - Date.parse(value) > 7 * 86400000) return;
    dates.add(value);
  }
  if (dates.size > 1) return;
  return { item, day, key: JSON.stringify([item.code, item.stockName, ...ports, ...amounts]), date: [...dates][0] };
}

// Build evidence within the supplied slice. A report without a name or filing
// must never connect conflicting officers, action dates or document numbers.
export function announcementKeys(items: NewsItem[], scope: "copies" | "timeline") {
  const keys = new Map<NewsItem, string>();
  const departures: Departure[] = [];
  const operations: NonNullable<ReturnType<typeof bunkeringEvent>>[] = [];
  const volumes: { item: NewsItem; identity: string; filing: string }[] = [];
  for (const item of items) {
    if (!cnStockCodePattern.test(item.code)) continue;
    const day = item.publishedAt.slice(0, 10);
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day)) || !new Date(day).toISOString().startsWith(day)) continue;
    const title = item.title.normalize("NFKC").replace(/\s+/g, "");
    const text = title + " " + (item.summary ?? "").normalize("NFKC").replace(/\s+/g, "");
    const filing = filingNumber(text);
    if (filing == null) continue;
    const departure = departureEvidence(item, title, text, day, filing);
    const identity = throughputIdentity(item, title);
    const operation = !filing && bunkeringEvent(item, text, day);
    if (operation) operations.push(operation);
    else if (departure) departures.push(departure);
    else if (identity) volumes.push({ item, identity, filing });
    else if (filing) keys.set(item, scope === "timeline"
      ? "filing:公告编号" + filing
      : JSON.stringify([item.code, filing, day, disclosureStageText(title)]));
  }
  const unique = (values: string[]) => {
    const known = new Set(values.filter(Boolean));
    return known.size === 1 ? [...known][0] : "";
  };
  for (const { item, key, day, date } of operations) {
    const eventDate = date || unique(operations.filter(other => other.key === key && other.date <= day
      && Date.parse(day) - Date.parse(other.date) <= 3 * 86400000).map(other => other.date));
    if (eventDate) keys.set(item, "bunkering:" + key + ":" + eventDate);
  }
  for (const { item, identity, filing } of volumes) {
    const known = volumes.filter(other => other.identity === identity).map(other => other.filing);
    keys.set(item, "throughput:" + identity + ":" + (filing || unique(known)));
  }
  // Resolve dates before linking names and filing numbers. A dated report
  // and a next-day numbered one may each contribute a different field.
  const dated = departures.map(entry => {
    const peers = departures.filter(other => entry.item.code === other.item.code && entry.role === other.role);
    const numbered = entry.filing ? peers.filter(other => other.filing === entry.filing) : [];
    const publication = numbered.length && !numbered.some(other => other.action)
      ? numbered.map(other => other.day).sort()[0] : entry.day;
    const action = entry.action || unique(peers.filter(other => other.action && (
      (entry.filing && entry.filing === other.filing)
      || (entry.person && entry.person === other.person && [0, 86_400_000].includes(Date.parse(entry.day) - Date.parse(other.action)))
    )).map(other => other.action)) || publication;
    return { ...entry, action };
  });
  for (const entry of dated) {
    const sameDay = dated.filter(other => entry.item.code === other.item.code && entry.role === other.role && entry.action === other.action);
    const person = entry.person || unique(sameDay.map(other => other.person));
    const filing = entry.filing || unique(sameDay.filter(other => !other.person || other.person === person).map(other => other.filing));
    const identity = [entry.item.code, entry.role, entry.action, person, filing];
    if (!person && !filing) identity.push(entry.item.url);
    keys.set(entry.item, "departure:" + JSON.stringify(identity));
  }
  return keys;
}

// Later coverage must not lend a quotation or sentiment to an earlier day.
export function compareNewsCopies(a: NewsItem, b: NewsItem) {
  return a.publishedAt.slice(0, 10).localeCompare(b.publishedAt.slice(0, 10))
    || (b.sourceQualityScore ?? 0) - (a.sourceQualityScore ?? 0)
    || b.publishedAt.localeCompare(a.publishedAt);
}

export function groupRelatedNews(items: NewsItem[]): NewsItem[] {
  const groups: NewsItem[] = [];
  const evidence: string[] = [];
  const eventKeys = new Map([...announcementKeys(items, "copies"), ...repurchaseKeys(items)]);
  for (const item of items) {
    const date = item.publishedAt.slice(0, 10);
    const titleKey = normalizedNewsTitle(item.title, item.stockName);
    const identity = copyEvidence(item.title);
    const eventKey = eventKeys.get(item);
    const existingIndex = groups.findIndex((candidate, index) => {
      if (eventKey || eventKeys.has(candidate)) return eventKey != null && eventKey === eventKeys.get(candidate);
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
    const preferred = compareNewsCopies(item, existing) < 0 ? item : existing;
    const grouped = { ...preferred, duplicateCount: sources.length, sources, reports };
    if (eventKey) eventKeys.set(grouped, eventKey);
    groups[existingIndex] = grouped;
  }
  return groups.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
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
