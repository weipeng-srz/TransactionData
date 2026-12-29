import { providerOk, readProviderText } from "./boundedText.ts";
import { cnStockVenue, eastmoneyStockMarket, validMarketDay, validMarketTime } from "./cnMarketValidation.ts";

const eastmoneyNewsEndpoint = "https://np-listapi.eastmoney.com/comm/web/getListInfo";
const eastmoneyLookupEndpoint = "https://searchapi.eastmoney.com/api/suggest/get";
const eastmoneyLookupToken = "D43BF722C8E33BDC906FB84D85E326E8";
const maxResponseBytes = 4 * 1024 * 1024;
const newsCandidateLimit = 100;

export type StockNewsFallbackItem = {
  title: string;
  summary: string;
  url: string;
  media: string;
  publishedAt: number | null;
};

const publicationFormats = {
  "Asia/Shanghai": new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hourCycle: "h23" }),
  "America/New_York": new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short", timeStyle: "medium", hourCycle: "h23" }),
};

/** Preserve the source precision so e.g. 15:00:00.123 does not enter the 15:00 close. */
export function formatPublication(value: number | null, timeZone: "Asia/Shanghai" | "America/New_York"): string {
  if (value == null) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const local = publicationFormats[timeZone].format(date);
  const ms = date.getUTCMilliseconds();
  return ms === 0 ? local : local + "." + String(ms).padStart(3, "0");
}

// Keep a verified empty search distinct from a broken provider schema. A single
// corrupt row should not discard the rest of a usable search page.
export function parseSinaNewsList(payload: unknown): StockNewsFallbackItem[] {
  const rows = (payload as { data?: { list?: unknown } } | null)?.data?.list;
  if (!Array.isArray(rows)) throw new Error("新浪搜索未返回有效列表");
  const items = rows.slice(0, 100).flatMap((item) => {
    if (typeof item?.title !== "string" || !item.title.trim() || typeof item.url !== "string") return [];
    try {
      if (!["http:", "https:"].includes(new URL(item.url).protocol)) return [];
    } catch { return []; }
    const ctime = typeof item.ctime === "number" ? item.ctime
      : typeof item.ctime === "string" && /^\d+$/.test(item.ctime.trim()) ? Number(item.ctime) : NaN;
    return [{
      title: item.title,
      summary: String(item.searchSummary ?? item.intro ?? ""),
      url: item.url,
      media: String(item.media_show ?? "新浪"),
      publishedAt: Number.isSafeInteger(ctime) && ctime > 0 ? ctime * 1000 : null,
    }];
  });
  if (rows.length && !items.length) throw new Error("新浪新闻记录格式异常");
  return items;
}

export async function fetchEastmoneyStockNews(
  code: string,
  market: "CN" | "US",
  signal?: AbortSignal,
): Promise<StockNewsFallbackItem[]> {
  const quoteId = market === "CN" ? `${eastmoneyStockMarket(code)}.${code}` : await lookupUSQuoteId(code, signal);
  const endpoint = new URL(eastmoneyNewsEndpoint);
  endpoint.searchParams.set("cfh", "1");
  endpoint.searchParams.set("client", "web");
  endpoint.searchParams.set("mTypeAndCode", quoteId);
  endpoint.searchParams.set("type", "1");
  // Sector stories often fill the first rows. A small preview must search
  // the same candidate window as the full view before filtering by security.
  endpoint.searchParams.set("pageSize", String(newsCandidateLimit));

  const body = await fetchJsonText(endpoint, market === "CN"
    ? `https://quote.eastmoney.com/${cnStockVenue(code)}${code}.html`
    : `https://quote.eastmoney.com/us/${encodeURIComponent(code)}.html`, signal);
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("备用新闻源返回了异常内容");
  }
  const result = payload as { code?: unknown; data?: { list?: unknown } } | null;
  if ((result?.code !== 1 && result?.code !== "1") || !Array.isArray(result.data?.list)) {
    throw new Error("备用新闻源未返回有效列表");
  }

  const items = result.data.list.slice(0, newsCandidateLimit).flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    const title = typeof item.Art_Title === "string" ? item.Art_Title.trim() : "";
    const url = normalizeEastmoneyUrl(String(item.Art_Url ?? "")) || normalizeEastmoneyUrl(String(item.Art_OriginUrl ?? ""));
    if (!title || !url) return [];
    return [{
      title,
      summary: "",
      url,
      media: String(item.Author ?? "东方财富").trim() || "东方财富",
      publishedAt: parseEastmoneyTime(item.Art_ShowTime),
    }];
  });
  if (result.data.list.length && !items.length) throw new Error("备用新闻记录格式异常");
  return items;
}

async function lookupUSQuoteId(code: string, signal?: AbortSignal): Promise<string> {
  const endpoint = new URL(eastmoneyLookupEndpoint);
  endpoint.searchParams.set("input", code);
  endpoint.searchParams.set("type", "14");
  endpoint.searchParams.set("token", eastmoneyLookupToken);
  try {
    const body = await fetchJsonText(endpoint, "https://quote.eastmoney.com/", signal);
    const rows: unknown = JSON.parse(body)?.QuotationCodeTable?.Data;
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row?.Classify !== "UsStock" || row.Code !== code || typeof row.QuoteID !== "string") continue;
        if (/^(105|106|107)\./.test(row.QuoteID) && row.QuoteID.slice(4) === code) return row.QuoteID;
      }
    }
  } catch {
    signal?.throwIfAborted();
  }
  // The suggestion endpoint can return unrelated JSONP with HTTP 200. Verify
  // the exchange and exact symbol on the security's page without running it.
  const page = new URL(`https://quote.eastmoney.com/us/${encodeURIComponent(code)}.html`);
  const html = await fetchJsonText(page, "https://quote.eastmoney.com/", signal);
  const quote = html.match(/\bvar\s+quotecode\s*=\s*["']((?:105|106|107)\.([A-Z][A-Z0-9.-]{0,9}))["']/);
  if (!quote || quote[2] !== code) throw new Error("备用新闻源无法识别该美股代码");
  return quote[1];
}

async function fetchJsonText(endpoint: URL, referer: string, signal?: AbortSignal): Promise<string> {
  const readSignal = signal ?? AbortSignal.timeout(14_000);
  const response = await fetch(endpoint, {
    cache: "no-store",
    headers: {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Referer: referer,
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0 Safari/537.36",
    },
    signal: readSignal,
  });
  if (!providerOk(response)) throw new Error(`备用新闻源请求失败：HTTP ${response.status}`);
  const body = await readProviderText(response, maxResponseBytes, readSignal);
  return body;
}

function normalizeEastmoneyUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    if (url.protocol === "http:" && url.hostname.endsWith("eastmoney.com")) url.protocol = "https:";
    return url.toString();
  } catch {
    return "";
  }
}

function parseEastmoneyTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:(\.\d{1,3})0*)?(Z|[+-]\d\d:?\d\d)?$/);
  if (!match) return null;
  const [, date, clock, fraction = "", zone] = match;
  // Date.parse normalizes e.g. 29 February in a non-leap year to 1 March.
  if (!validMarketDay(date) || !validMarketTime(clock)) return null;
  const parsed = Date.parse(date + "T" + clock + fraction + (zone || "+08:00"));
  return Number.isFinite(parsed) ? parsed : null;
}
