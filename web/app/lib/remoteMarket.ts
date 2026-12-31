import { providerOk, readProviderText } from "./boundedText.ts";
import { dailyResponse } from "./dailyTransport.ts";
import { lookupStock } from "./stockLookup.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { cnStockVenue, marketNumber as finiteNumber, matchesCnSeries, parseCnStockCode, validCnPrices, validMarketDay } from "./cnMarketValidation.ts";
import { equitySessionClose } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";

const sinaKlineEndpoint = "https://quotes.sina.cn/cn/api/jsonp_v2.php/ticklens=/CN_MarketDataService.getKLineData";
const sinaFactorBase = "https://finance.sina.com.cn/realstock/company";
const tencentQuoteEndpoint = "https://qt.gtimg.cn/q=";
const maxResponseBytes = 4 * 1024 * 1024;

export type RemoteMarketRequest = {
  code: string;
  days: number;
  kind: "stock" | "index";
};

type KlineRow = {
  code?: unknown;
  symbol?: unknown;
  day?: unknown;
  open?: unknown;
  high?: unknown;
  low?: unknown;
  close?: unknown;
  volume?: unknown;
};

type FactorEvent = { date: string; factor: number };
type MarketProfile = { date: string; listedAShares: number };

function cnIndexCode(rawCode: string): string {
  const value = rawCode.toLowerCase();
  // A legacy benchmark link uses this suffix. The explicit index kind selects
  // the Shanghai Composite, while the same code with stock kind is Shenzhen.
  if (value === "000001.sz") return "000001";
  const match = value.match(/^(sh|sz)?((?:000|399)\d{3})(?:\.(sh|sz))?$/);
  if (!match) return "";
  const [, prefix, code, suffix] = match;
  const venue = code.startsWith("000") ? "sh" : "sz";
  return (prefix && prefix !== venue) || (suffix && suffix !== venue) ? "" : code;
}

export function normalizeRemoteMarketRequest(value: unknown): RemoteMarketRequest {
  if (!value || typeof value !== "object") throw new Error("请求内容无效");
  const input = value as { code?: unknown; days?: unknown; kind?: unknown };
  if (input.kind !== undefined && input.kind !== "stock" && input.kind !== "index") throw new Error("行情类型必须为股票或指数");
  const rawCode = String(input.code ?? "").trim();
  const code = input.kind === "index" ? cnIndexCode(rawCode) : parseCnStockCode(rawCode);
  if (!code) throw new Error("请输入有效的 6 位沪深代码");
  const days = input.days == null ? 250 : Number(input.days);
  if (!Number.isInteger(days) || days < 20 || days > 1250) throw new Error("历史区间必须在 20 到 1250 个交易日之间");
  return { code, days, kind: input.kind === "index" ? "index" : "stock" };
}

export async function fetchRemoteMarketCsv(request: RemoteMarketRequest, signal?: AbortSignal): Promise<string> {
  const symbol = toSinaSymbol(request.code, request.kind);
  signal?.throwIfAborted();
  const batch = createRequestDeadline(signal, 14_000);
  // Lookup and float are optional. Give them a shorter shared budget so a
  // stalled response cannot exhaust the deadline for prices and factors.
  const details = createRequestDeadline(batch.signal, 2_500);
  const [{ rows, fetchedAt }, name, factors, marketProfile] = await batch.run(() => Promise.all([
    fetchKlines(symbol, request.days, batch.signal),
    resolveName(request.code, request.kind, details.signal),
    request.kind === "stock" ? fetchFactors(symbol, batch.signal) : Promise.resolve([] as FactorEvent[]),
    request.kind === "stock" ? fetchMarketProfile(symbol, request.code, details.signal).catch(() => null) : Promise.resolve(null),
  ])).finally(() => {
    // When a required source fails, stop the remaining optional lookups too.
    batch.cancel();
    details.dispose();
    batch.dispose();
  });
  if (!rows.length) throw new Error("行情服务没有返回可用的历史数据");
  // The float and adjustment providers can be a session ahead of the last
  // daily candle. Carry only today's metadata, never an extra OHLC bar.
  const today = exchangeClock("CN", new Date(fetchedAt)).date;
  const ahead = marketProfile?.date === today && rows.at(-1)!.date < today;
  const applicableProfile = marketProfile && (ahead || marketProfile.date === rows.at(-1)!.date) ? marketProfile : null;
  const metadata = [
    "#META",
    `股票代码=${request.code}`,
    `股票名称=${name}`,
    "价格口径=前复权",
    "成交数据级别=HTTPS日K聚合行情",
    "成交时间精度=日",
    "数据序号口径=每个交易日的OHLC合成点",
    "成交金额口径=典型价格×成交量代理",
    "数据来源=新浪公开K线",
    `采集时间=${fetchedAt}`,
  ];
  // An explicitly empty factor feed is displayable, but cannot attest to
  // adjacent-day factor continuity for an executable minute replay.
  if (factors.length) metadata.push(`复权因子起日=${factors.at(-1)!.date}`);
  if (applicableProfile) {
    metadata.push(
      `换手率口径=${applicableProfile.date}成交量(股)÷腾讯实时行情流通A股本`,
      `流通股本观察日=${applicableProfile.date}`,
    );
  }
  const lines: string[][] = [metadata];
  for (const row of ahead ? [...rows, { date: today }] : rows) {
    const factor = factorForDate(factors, row.date);
    const dailyContext = ["#DAY", `交易日期=${row.date}`, `前复权因子=${factor.toFixed(10)}`];
    if (applicableProfile?.date === row.date) {
      dailyContext.push(
        `流通A股本(股)=${applicableProfile.listedAShares}`,
        `流通股本观察日=${applicableProfile.date}`,
      );
    }
    lines.push(dailyContext);
  }
  lines.push([
    "交易日期", "成交时间", "数据序号", "股票代码", "股票名称", "原始成交价格(元)", "前复权成交价格(元)",
    "成交量(股)", "成交金额估算(元)", "性质", "原始性质代码", "交易时段", "数据级别",
  ]);
  rows.forEach((row) => {
    const factor = factorForDate(factors, row.date);
    const rawPrices = [row.open, row.high, row.low, row.close];
    const times = ["09:30:00", "10:30:00", "14:00:00", "15:00:00"];
    const volumeParts = splitVolume(row.volume, rawPrices.length);
    rawPrices.forEach((rawPrice, index) => {
      const volume = volumeParts[index];
      lines.push([
        row.date,
        times[index],
        String(index + 1),
        request.code,
        name,
        rawPrice.toFixed(4),
        (rawPrice / factor).toFixed(4),
        String(volume),
        (rawPrice * volume).toFixed(2),
        "",
        "",
        "连续竞价",
        "HTTPS日K聚合行情",
      ]);
    });
  });
  return `\uFEFF${lines.map((line) => line.map(csvCell).join(",")).join("\n")}`;
}

export async function fetchLatestRemotePrice(code: string, kind: "stock" | "index" = "stock"): Promise<number> {
  const { rows } = await fetchKlines(toSinaSymbol(code, kind), 20);
  const latest = rows.at(-1);
  if (!latest) throw new Error("没有可用的最新价格");
  return latest.close;
}

async function fetchKlines(symbol: string, days: number, signal?: AbortSignal) {
  const endpoint = new URL(sinaKlineEndpoint);
  endpoint.searchParams.set("symbol", symbol);
  endpoint.searchParams.set("scale", "240");
  endpoint.searchParams.set("ma", "no");
  endpoint.searchParams.set("datalen", String(days));
  const body = await safeFetchText(endpoint, "https://finance.sina.com.cn/", signal);
  // Attribute the observation to the K-line body, before parsing or waiting
  // for name, capital and adjustment lookups that might straddle the close.
  const fetchedAt = new Date().toISOString();
  const { date: today, time } = exchangeClock("CN", new Date(fetchedAt));
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error("行情服务返回了异常内容");
  let value: unknown;
  try {
    value = JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new Error("行情服务返回了无法解析的数据");
  }
  if (!Array.isArray(value)) throw new Error("行情服务返回了异常内容");
  const seen = new Set<string>();
  const rows = value.flatMap((item) => {
    if (!item || typeof item !== "object") throw new Error("日 K 记录不完整");
    const row = item as KlineRow;
    if (!matchesCnSeries(row, symbol)) throw new Error("日 K 证券代码不匹配");
    const date = typeof row.day === "string" ? row.day : "";
    // A provider can publish today's placeholder before the opening auction
    // matches. It is not a trade and must not displace the previous close.
    if (date === today && time < "09:25:00") return [];
    const open = finiteNumber(row.open);
    const high = finiteNumber(row.high);
    const low = finiteNumber(row.low);
    const close = finiteNumber(row.close);
    const volume = finiteNumber(row.volume);
    if (!validMarketDay(date) || date > today || seen.has(date) || equitySessionClose("CN", date) === null) {
      throw new Error("日 K 日期无效或重复");
    }
    if (open == null || high == null || low == null || close == null || !validCnPrices(open, high, low, close)
      || volume == null || !Number.isSafeInteger(volume) || volume < 0) throw new Error(`${date} 日 K 价格或成交量异常`);
    seen.add(date);
    return [{ date, open, high, low, close, volume }];
  }).sort((left, right) => left.date.localeCompare(right.date));
  return { rows, fetchedAt };
}

async function fetchFactors(symbol: string, signal?: AbortSignal): Promise<FactorEvent[]> {
  const today = exchangeClock("CN").date;
  const endpoint = `${sinaFactorBase}/${symbol}/qfq.js?d=${today}`;
  const body = await safeFetchText(endpoint, "https://finance.sina.com.cn/", signal);
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("前复权因子服务返回了异常内容，无法确认价格口径");
  // Anonymous wrappers are allowed. Validate any identity within the JSON
  // independently, even when the wrapper itself names the correct security.
  const prefix = body.slice(0, start).trim();
  const declared = prefix.match(/^(?:(?:var|let|const)\s+)?(\w+)\s*=$/)?.[1].toLowerCase();
  if (prefix && declared !== "factor" && declared !== symbol + "qfq") throw new Error("前复权因子证券代码或口径不匹配");
  type Identity = { code?: unknown; symbol?: unknown };
  const payload = JSON.parse(body.slice(start, end + 1)) as Identity & {
    total?: unknown; data?: Array<Identity & { d?: unknown; f?: unknown }>;
  };
  if (!matchesCnSeries(payload, symbol)) throw new Error("前复权因子证券代码不匹配");
  if (!Array.isArray(payload.data)) throw new Error("前复权因子服务缺少数据，无法确认价格口径");
  if (payload.total !== undefined && finiteNumber(payload.total) !== payload.data.length) throw new Error("前复权因子数量不完整");
  const seen = new Set<string>();
  return payload.data.map((item) => {
    if (item && !matchesCnSeries(item, symbol)) throw new Error("前复权因子证券代码不匹配");
    const date = item?.d;
    const factor = finiteNumber(item?.f);
    if (typeof date !== "string" || !validMarketDay(date) || seen.has(date) || factor == null || Number(factor.toFixed(10)) <= 0) {
      throw new Error("前复权因子数据不完整，无法确认价格口径");
    }
    seen.add(date);
    return { date, factor };
  }).sort((left, right) => right.date.localeCompare(left.date));
}

async function fetchMarketProfile(symbol: string, expectedCode: string, signal?: AbortSignal): Promise<MarketProfile | null> {
  const body = await safeFetchText(`${tencentQuoteEndpoint}${symbol}`, "https://gu.qq.com/", signal);
  const profile = parseTencentMarketProfile(body, expectedCode);
  const clock = exchangeClock("CN");
  return profile && (profile.date < clock.date || (profile.date === clock.date && profile.time <= clock.time)) ? profile : null;
}

export function parseTencentMarketProfile(body: string, expectedCode: string) {
  const match = body.match(/^\s*v_((?:sh|sz)\d{6})\s*=\s*"([^"]*)";?\s*$/);
  if (!match || match[1] !== cnStockVenue(expectedCode) + expectedCode) return null;
  const fields = match[2].split("~");
  if (String(fields[2] ?? "").trim() !== expectedCode) return null;
  const timestamp = String(fields[30] ?? "").trim().match(/^(\d{4})(\d{2})(\d{2})(?:([01]\d|2[0-3])([0-5]\d)([0-5]\d))?$/);
  const listedAShares = [fields[72], fields[76]].map(finiteNumber).find(value => value != null && Number.isSafeInteger(value) && value > 0);
  if (!timestamp || !listedAShares) return null;
  const date = `${timestamp[1]}-${timestamp[2]}-${timestamp[3]}`;
  if (!validMarketDay(date) || equitySessionClose("CN", date) === null) return null;
  const quoted = fields[38]?.trim() ? finiteNumber(fields[38]) : null;
  return {
    date,
    time: timestamp[4] ? `${timestamp[4]}:${timestamp[5]}:${timestamp[6]}` : "",
    listedAShares,
    quotedTurnoverPct: quoted != null && quoted >= 0 ? quoted : null,
  };
}

async function resolveName(code: string, kind: "stock" | "index", signal?: AbortSignal): Promise<string> {
  if (kind === "index") return ({ "000300": "沪深300", "000001": "上证指数", "399001": "深证成指", "399006": "创业板指" } as Record<string, string>)[code] ?? code;
  try {
    return (await lookupStock(code, signal)).name;
  } catch {
    return code;
  }
}

function toSinaSymbol(code: string, kind: "stock" | "index"): string {
  if (kind === "index") {
    if (!code || cnIndexCode(code) !== code) throw new Error("沪深指数代码无效");
    return (code.startsWith("000") ? "sh" : "sz") + code;
  }
  if (!code || parseCnStockCode(code) !== code) throw new Error("沪深证券代码无效");
  return cnStockVenue(code) + code;
}

async function safeFetchText(endpoint: string | URL, referer: string, signal?: AbortSignal): Promise<string> {
  const deadline = createRequestDeadline(signal, 14_000);
  try {
    return await deadline.run(async () => {
      const response = await dailyResponse(endpoint, {
        cache: "no-store",
        headers: { Accept: "application/json,text/javascript,*/*;q=0.8", Referer: referer, "User-Agent": "Mozilla/5.0 (compatible; TickLens/2.0)" },
        signal: deadline.signal,
      });
      if (!providerOk(response)) throw new Error(`HTTP ${response.status}`);
      return readProviderText(response, maxResponseBytes, deadline.signal);
    });
  } catch (reason) {
    throw new Error(`行情网络请求失败：${reason instanceof Error ? reason.message : "连接异常"}`);
  } finally {
    deadline.dispose();
  }
}

function factorForDate(events: FactorEvent[], date: string): number {
  return events.find((event) => event.date <= date)?.factor ?? 1;
}

function splitVolume(volume: number, count: number): number[] {
  const base = Math.floor(volume / count);
  return Array.from({ length: count }, (_, index) => index === count - 1 ? volume - base * (count - 1) : base);
}

function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}
