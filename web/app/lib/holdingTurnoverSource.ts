import { providerOk, readProviderText } from "./boundedText.ts";
import { matchesCnSeries, parseCnStockCode } from "./cnMarketValidation.ts";
import { getHoldingDailySession } from "./equitySessions.ts";
import { compareHoldingTurnover, parseTurnoverBar, sameClockReturn, turnoverClock, type HoldingTurnoverReading, type HoldingTurnoverReport, type IndustryReturn, type TurnoverBar } from "./holdingTurnover.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { parseTencentMarketProfile } from "./remoteMarket.ts";

const sinaKline = "https://quotes.sina.cn/cn/api/jsonp_v2.php/ticklens=/CN_MarketDataService.getKLineData";
const eastmoneyDirectory = "https://datacenter-web.eastmoney.com/api/data/v1/get";
const eastmoneyTrends = "/api/qt/stock/trends2/get";
const eastmoneyTrendsHosts = ["https://push2his.eastmoney.com", "https://7.push2his.eastmoney.com"];
const profileTtl = 6 * 60 * 60_000;
const historyTtl = 60_000;
const maximumCacheEntries = 192;

type Security = { code: string; name: string };
type Industry = { board: Security; peers: Security[]; peerBasis: string };
type CacheEntry<T> = { expiresAt: number; value: T };
const histories = new Map<string, CacheEntry<HoldingTurnoverReport>>();
const stockTurnovers = new Map<string, CacheEntry<HoldingTurnoverReading>>();
const industries = new Map<string, CacheEntry<Industry | null>>();
const indexHistories = new Map<string, CacheEntry<TurnoverBar[]>>();

async function sourceText(endpoint: string, params: Record<string, string>, referer: string, signal?: AbortSignal): Promise<string> {
  const deadline = createRequestDeadline(signal, 6_000);
  const url = new URL(endpoint);
  url.search = new URLSearchParams(params).toString();
  try {
    return await deadline.run(async () => {
      const response = await fetch(url, {
        headers: { Referer: referer, Accept: "*/*", "User-Agent": "Mozilla/5.0 (compatible; TrendSight/2.0)" },
        signal: deadline.signal,
      });
      if (!providerOk(response)) throw new Error(`行情源请求失败（HTTP ${response.status}）`);
      return readProviderText(response, 768 * 1024, deadline.signal);
    });
  } finally {
    deadline.dispose();
  }
}

async function cacheRequest<T>(cache: Map<string, CacheEntry<T>>, key: string, ttl: number, run: () => Promise<T>, cacheable?: (value: T) => boolean, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = await run();
  signal?.throwIfAborted();
  if (cacheable && !cacheable(value)) return value;
  if (cache.size >= maximumCacheEntries && !cache.has(key)) {
    const first = cache.keys().next().value;
    if (first != null) cache.delete(first);
  }
  cache.set(key, { expiresAt: Date.now() + ttl, value });
  return value;
}

function parseBars(values: readonly unknown[], fields: (value: unknown) => [unknown, unknown, unknown, unknown?]): TurnoverBar[] {
  return values.flatMap((value) => {
    const bar = parseTurnoverBar(...fields(value));
    return bar ? [bar] : [];
  });
}

async function fetchStockBars(code: string, limit: number, signal?: AbortSignal): Promise<TurnoverBar[]> {
  const symbol = `${code.startsWith("6") ? "sh" : "sz"}${code}`;
  const text = await sourceText(sinaKline, { symbol, scale: "5", ma: "no", datalen: String(limit) }, "https://finance.sina.com.cn/", signal);
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error("新浪未返回五分钟行情");
  const payload = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(payload)) throw new Error("新浪五分钟行情格式异常");
  if (payload.some(row => !row || typeof row !== "object" || !matchesCnSeries(row, symbol))) {
    throw new Error("五分钟行情与证券代码不匹配");
  }
  return payload.flatMap(row => {
    const bar = parseTurnoverBar(row.day, row.close, row.amount, row.volume);
    if (!bar) return [];
    const price = (v: unknown) => typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
    const open = price(row.open), high = price(row.high), low = price(row.low);
    return low > 0 && low <= Math.min(open, bar.close) && high >= Math.max(open, bar.close) && Number.isFinite(high)
      ? [{ ...bar, open, high, low }] : [bar];
  });
}

async function fetchIndexBars(security: Security, date: string, time: string, signal?: AbortSignal): Promise<TurnoverBar[]> {
  let incomplete: TurnoverBar[] | undefined;
  const mirrors = createRequestDeadline(signal, 6_000);
  const load = async (host: string) => {
    const text = await sourceText(host + eastmoneyTrends, {
      secid: `90.${security.code}`,
      fields1: "f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13", fields2: "f51,f52,f53,f54,f55,f56,f57,f58",
      ut: "bd1d9ddb04089700cf9c27f6f7426281", ndays: "2", iscr: "0", iscca: "0",
    }, "https://quote.eastmoney.com/", mirrors.signal);
    const { rc, data } = JSON.parse(text) as { rc?: number; data?: { code?: unknown; trends?: unknown } };
    if ((rc !== undefined && rc !== 0) || data?.code !== security.code || !Array.isArray(data.trends) || !data.trends.length) {
      throw new Error("东方财富未返回对应行业指数");
    }
    const bars = parseBars(data.trends, (raw) => {
      const fields = String(raw).split(",");
      return [fields[0], fields[2], fields[6]];
    });
    if (sameClockReturn(bars, date, time) != null) return bars;
    incomplete = bars;
    throw new Error("行业指数缺少同刻价格或前收");
  };
  try {
    return await Promise.any(eastmoneyTrendsHosts.map(load));
  } catch (reason) {
    signal?.throwIfAborted();
    // Preserve a normal missing observation when neither mirror has the
    // requested cutoff. Only a failure of both feeds is a transport error.
    if (incomplete) return incomplete;
    throw reason;
  } finally {
    mirrors.cancel();
    mirrors.dispose();
  }
}

async function directoryRows(filter: string, columns: string, size: number, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
  const text = await sourceText(eastmoneyDirectory, {
    reportName: "RPT_F10_ORG_BASICINFO", filter, columns, pageNumber: "1", pageSize: String(size),
  }, "https://data.eastmoney.com/", signal);
  const payload = JSON.parse(text) as { success?: boolean; result?: { data?: Record<string, unknown>[] } };
  if (!payload.success || !Array.isArray(payload.result?.data)) throw new Error("东方财富行业目录不可用");
  return payload.result.data;
}

async function fetchIndustry(code: string, signal?: AbortSignal): Promise<Industry | null> {
  const exchange = code.startsWith("6") ? "SH" : "SZ";
  const securityCode = `${code}.${exchange}`;
  const [profile] = await directoryRows(
    `(SECUCODE="${securityCode}")`,
    "SECUCODE,BOARD_CODE_BK_2LEVEL,BOARD_NAME_2LEVEL,BOARD_CODE_BK_3LEVEL,BOARD_NAME_3LEVEL",
    1, signal,
  );
  if (!profile) return null;
  if (profile.SECUCODE !== securityCode) throw new Error("东方财富行业目录证券代码不匹配");
  const boardCode = String(profile.BOARD_CODE_BK_2LEVEL ?? "");
  const boardName = String(profile.BOARD_NAME_2LEVEL ?? "").trim();
  if (!/^BK\d{4}$/.test(boardCode) || !boardName) return null;
  const narrowerCode = String(profile.BOARD_CODE_BK_3LEVEL ?? "");
  const field = /^BK\d{4}$/.test(narrowerCode) ? "BOARD_CODE_BK_3LEVEL" : "BOARD_CODE_BK_2LEVEL";
  const peerBoard = field === "BOARD_CODE_BK_3LEVEL" ? narrowerCode : boardCode;
  const rows = await directoryRows(
    `(${field}="${peerBoard}")`,
    `SECURITY_CODE,SECURITY_NAME_ABBR,${field}`,
    12, signal,
  );
  const peers = new Map<string, Security>();
  for (const row of rows) {
    const peerCode = String(row.SECURITY_CODE ?? "");
    const peerName = String(row.SECURITY_NAME_ABBR ?? "").trim();
    if (row[field] === peerBoard && peerCode !== code && /^[036]\d{5}$/.test(peerCode) && parseCnStockCode(peerCode) && peerName && !/^\*?ST/i.test(peerName)) {
      peers.set(peerCode, { code: peerCode, name: peerName });
    }
  }
  const peerBasis = field === "BOARD_CODE_BK_3LEVEL" ? String(profile.BOARD_NAME_3LEVEL || narrowerCode) + "（三级行业）" : boardName + "（二级行业）";
  return { board: { code: boardCode, name: boardName }, peers: [...peers.values()].slice(0, 4), peerBasis };
}

export function fetchHoldingTurnover(code: string, now = new Date(), signal?: AbortSignal): Promise<HoldingTurnoverReading> {
  const { session, tradeDate: date, latest } = turnoverClock(now);
  const key = `${code}:${date}:${Math.floor(now.valueOf() / historyTtl)}`;
  return cacheRequest<HoldingTurnoverReading>(stockTurnovers, key, historyTtl, async () => {
    const base = { turnover: compareHoldingTurnover([], date, latest), turnoverFailed: false, updatedAt: now.toISOString(), source: "新浪 5 分钟 K 量额" };
    if (!session || latest < "09:35") return base;
    const symbol = `${code.startsWith("6") ? "sh" : "sz"}${code}`;
    const [bars, capital] = await Promise.allSettled([
      fetchStockBars(code, 1023, signal),
      sourceText(`https://qt.gtimg.cn/q=${symbol}`, {}, "https://gu.qq.com/", signal).then((body) => parseTencentMarketProfile(body, code)),
    ]);
    signal?.throwIfAborted();
    const profile = capital.status === "fulfilled" && capital.value?.date === date && capital.value.time
      && (date < session.localDate || capital.value.time <= session.localTime) ? capital.value : null;
    const profileError = profile ? "" : capital.status === "rejected"
      ? capital.reason?.name === "TimeoutError" ? "腾讯流通股本请求超时" : "腾讯流通股本拉取失败"
      : "缺少同日可核验流通 A 股本";
    const turnover = compareHoldingTurnover(bars.status === "fulfilled" ? bars.value : [], date, latest, profile);
    if (bars.status === "fulfilled") {
      const bars5m = bars.value.filter(b => b.date === date && b.time <= turnover.time && b.time !== "13:00");
      return { ...base, profile, profileError, turnover, bars5m };
    }
    const turnoverError = bars.reason?.name === "TimeoutError" ? "同刻量额请求超时" : "同刻量额拉取失败";
    return { ...base, profile, profileError, turnover, turnoverFailed: true, turnoverError };
  }, (reading) => !reading.turnoverFailed && !reading.turnover.delayed && !reading.profileError, signal);
}

async function gatherTurnoverReport(code: string, now: Date, signal?: AbortSignal, prepared?: HoldingTurnoverReading): Promise<HoldingTurnoverReport> {
  const [reading, directory] = await Promise.all([
    prepared ?? fetchHoldingTurnover(code, now, signal),
    cacheRequest(industries, code, profileTtl, () => fetchIndustry(code, signal), Boolean, signal).then(
      (industry) => ({ industry, failed: false }),
      () => ({ industry: null, failed: true }),
    ),
  ]);
  signal?.throwIfAborted();
  const { turnover } = reading;
  const { industry } = directory;
  const result: HoldingTurnoverReport = {
    ...reading, industryFailed: directory.failed, industryName: industry?.board.name ?? "", peerBasis: industry?.peerBasis,
    industry: null, peers: [],
  };
  if (!industry || !turnover.time) return result;
  const toReturn = (security: Security, bars: TurnoverBar[]): IndustryReturn | null => {
    const changePct = sameClockReturn(bars, turnover.date, turnover.time);
    return changePct == null ? null : { ...security, changePct };
  };
  const [index, ...peers] = await Promise.allSettled([
    cacheRequest(indexHistories, `${industry.board.code}:${turnover.date}:${turnover.time}`, historyTtl,
      () => fetchIndexBars(industry.board, turnover.date, turnover.time, signal),
      bars => sameClockReturn(bars, turnover.date, turnover.time) != null, signal)
      .then((bars) => toReturn(industry.board, bars)),
    ...industry.peers.map((peer) => fetchStockBars(peer.code, 100, signal).then((bars) => toReturn(peer, bars))),
  ]);
  signal?.throwIfAborted();
  result.industry = index.status === "fulfilled" ? index.value : null;
  result.industryFailed = index.status === "rejected";
  result.peers = peers.flatMap((peer) => peer.status === "fulfilled" && peer.value ? [peer.value] : []).slice(0, 3);
  return result;
}

export function fetchHoldingTurnoverReport(code: string, now = new Date(), signal?: AbortSignal, prepared?: HoldingTurnoverReading): Promise<HoldingTurnoverReport> {
  // Never place a session-specific result in the public report cache.
  if (prepared) return gatherTurnoverReport(code, now, signal, prepared);
  const session = getHoldingDailySession("CN", now);
  const timeBucket = Math.floor(now.valueOf() / historyTtl);
  return cacheRequest(histories, `${code}:${session?.date ?? ""}:${timeBucket}`, historyTtl, () => gatherTurnoverReport(code, now, signal),
    (report) => !report.turnoverFailed && !report.turnover.delayed && !report.profileError && !report.industryFailed
      && (!report.industryName || !report.turnover.time || report.industry != null), signal);
}
