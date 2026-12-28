import { providerOk, readProviderText } from "./boundedText.ts";
import { cnStockVenue, eastmoneyStockMarket, parseCnStockCode } from "./cnMarketValidation.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

const stockSearchEndpoint = "https://searchapi.eastmoney.com/api/suggest/get";
const stockSearchToken = "D43BF722C8E33BDC906FB84D85E326E8";
const maxLookupResponseBytes = 1024 * 1024;

export type StockLookupResult = {
  code: string;
  name: string;
};

export function normalizeStockLookupRequest(value: unknown): { query: string } {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const query = String((value as { query?: unknown }).query ?? "").trim();
  if (!query) throw new Error("请输入股票代码或名称");
  if (query.length > 40 || /[\u0000-\u001f\u007f]/.test(query)) {
    throw new Error("股票名称或代码格式无效");
  }
  if (/^(?:sh|sz|bj)?\d{6}(?:\.(?:sh|sz|bj))?$/i.test(query)) {
    const code = parseCnStockCode(query);
    if (!code) throw new Error("沪深证券代码或交易所不匹配");
    return { query: code };
  }
  return { query };
}

export function stockCandidates(value: unknown, query: string): StockLookupResult[] {
  const table = (value as {
    QuotationCodeTable?: {
      Data?: Array<{
        Code?: unknown;
        Name?: unknown;
        Classify?: unknown;
        QuoteID?: unknown;
      }>;
    };
  } | null)?.QuotationCodeTable;
  const items = Array.isArray(table?.Data) ? table.Data : [];
  const exactCode = /^\d{6}$/.test(query);
  const candidates = items.flatMap((item) => {
    if (!item || typeof item.Code !== "string" || typeof item.Name !== "string" || typeof item.QuoteID !== "string") return [];
    const code = item.Code.trim();
    const name = item.Name.trim();
    const quoteID = item.QuoteID.trim();
    if (!/^[036]\d{5}$/.test(code) || !parseCnStockCode(code) || !name || item.Classify !== "AStock" || (exactCode && code !== query)
      || quoteID !== `${eastmoneyStockMarket(code)}.${code}`) return [];
    return [{ code, name }];
  });
  const normalizedQuery = normalizeStockName(query);
  const exact = (item: StockLookupResult) => item.code === query || normalizeStockName(item.name) === normalizedQuery;
  return Array.from(new Map(candidates.map((item) => [item.code, item])).values())
    .sort((a, b) => Number(exact(b)) - Number(exact(a))).slice(0, 10);
}

export function pickStockLookupResult(value: unknown, query: string): StockLookupResult {
  const [result] = stockCandidates(value, query);
  if (!result) throw new Error(`没有找到与“${query}”匹配的沪深 A 股`);
  return result;
}

function parseLookupPayload(body: string): unknown {
  const value = body.trim();
  if (!value) throw new Error("股票名称查询返回了空响应");
  let payloadText = value;
  const jsonp = value.match(/^[\w$.]+\(([\s\S]*)\)\s*;?$/);
  if (jsonp) payloadText = jsonp[1];
  try {
    const payload = JSON.parse(payloadText);
    const table = payload?.QuotationCodeTable;
    if (payload?.success === false || !table || (table.Status !== undefined && table.Status !== 0)
      || (!Array.isArray(table.Data) && !(table.Data === null && table.TotalCount === 0))) {
      throw new Error("股票名称服务返回了异常数据，请稍后重试");
    }
    return payload;
  } catch (reason) {
    if (reason instanceof SyntaxError) throw new Error("股票名称服务返回了异常页面，请稍后重试");
    throw reason;
  }
}

export function parseStockLookupResponse(body: string, query: string): StockLookupResult {
  return pickStockLookupResult(parseLookupPayload(body), query);
}

export async function lookupStock(query: string, signal?: AbortSignal): Promise<StockLookupResult> {
  if (/^\d{6}$/.test(query)) {
    const [result] = await lookupStockCandidates(query, signal);
    if (!result) throw new Error(`没有找到与“${query}”匹配的沪深 A 股`);
    return result;
  }
  return parseStockLookupResponse(await requestLookup(query, signal), query);
}

export async function lookupStockCandidates(query: string, signal?: AbortSignal) {
  const primary = requestLookup(query, signal).then(body => stockCandidates(parseLookupPayload(body), query));
  if (/^\d{6}$/.test(query)) {
    const [first] = await Promise.allSettled([primary]);
    signal?.throwIfAborted();
    if (first.status === "fulfilled" && first.value.length) return first.value;
    // Suggestions can include unrelated securities. A fallback name is also
    // used for news matching, so require the exact code and a single name.
    const matches = await sinaStockMatches(query, signal).catch(() => []);
    signal?.throwIfAborted();
    const exact = matches.filter(item => item.code === query);
    if (new Set(exact.map(item => item.name)).size > 1) throw new Error("备用检索返回了冲突的证券名称");
    if (exact.length) return [exact[0]];
    if (first.status === "rejected") throw first.reason;
    return [];
  }
  const results = await Promise.allSettled([primary, sinaStockMatches(query, signal)]);
  signal?.throwIfAborted();
  const candidates = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  if (!candidates.length) {
    const error = results.find((result) => result.status === "rejected");
    if (error) throw error.reason;
  }
  const unique = new Map<string, StockLookupResult>();
  for (const item of candidates) if (!unique.has(item.code)) unique.set(item.code, item);
  return [...unique.values()].slice(0, 10);
}

async function sinaStockMatches(query: string, signal?: AbortSignal): Promise<StockLookupResult[]> {
  const url = new URL("https://suggest3.sinajs.cn/suggest/type=11");
  url.searchParams.set("key", query);
  url.searchParams.set("name", "trendsight");
  const deadline = createRequestDeadline(signal, 3_000);
  const body = await deadline.run(async () => {
    const response = await fetch(url, {
      headers: { Referer: "https://finance.sina.com.cn/" },
      signal: deadline.signal,
    });
    if (!providerOk(response)) throw new Error(`股票检索服务请求失败 HTTP ${response.status}`);
    return readProviderText(response, maxLookupResponseBytes, deadline.signal, "gbk");
  }).finally(deadline.dispose);
  const records = body.match(/^\s*(?:var\s+)?trendsight\s*=\s*"([^"]*)";?\s*$/)?.[1];
  if (records === undefined) throw new Error("新浪检索服务返回了异常数据");
  return records.split(";").flatMap((row) => {
    const [, type, code, identifier, name] = row.split(",");
    if (type !== "11" || !name?.trim() || !/^[036]\d{5}$/.test(code) || !parseCnStockCode(code) || identifier !== cnStockVenue(code) + code) return [];
    return [{ code, name: name.trim() }];
  });
}

async function requestLookup(query: string, signal?: AbortSignal) {
  const endpoint = new URL(stockSearchEndpoint);
  endpoint.searchParams.set("input", query);
  endpoint.searchParams.set("type", "14");
  endpoint.searchParams.set("token", stockSearchToken);
  endpoint.searchParams.set("cb", "ticklensLookup");
  const deadline = createRequestDeadline(signal, 10_000);
  try {
    return await deadline.run(async () => {
      const response = await fetch(endpoint, {
        headers: {
          Accept: "application/json",
          Referer: "https://quote.eastmoney.com/",
          "User-Agent": "Mozilla/5.0 (compatible; TickLens/1.0)",
        },
        signal: deadline.signal,
      });
      if (!providerOk(response)) throw new Error(`HTTP ${response.status}`);
      return readProviderText(response, maxLookupResponseBytes, deadline.signal);
    });
  } catch (reason) {
    if (deadline.signal.aborted) throw deadline.signal.reason;
    throw new Error(`股票名称查询失败：${reason instanceof Error ? reason.message : "网络连接异常"}`);
  } finally {
    deadline.dispose();
  }
}

function normalizeStockName(value: string): string {
  return value.replace(/\s+/g, "").toLocaleLowerCase("zh-CN");
}
