import { readProviderText } from "./boundedText.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import { indexSession } from "./globalMarketCalendars.ts";
import { equitySessionClose, previousEquitySessions } from "./equitySessions.ts";
import { hasCurrentUSCashQuote, openBreadthMaxAgeMs, parsePayloads as parseIndexPayloads, parseUSMarketResponse, resolveUSMarketPhase, US_INDEXES, US_QUOTE_SYMBOLS, type USIndexSessionQuote } from "./usMarketIndexes.ts";

const quoteEndpoint = "https://hq.sinajs.cn/list=";
const vixHistoryEndpoint = "https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv";
const shanghaiHistoryEndpoint = "https://q.stock.sohu.com/hisHq";
const maxResponseBytes = 512 * 1024;
const maxVixHistoryBytes = 1024 * 1024;
const maxShanghaiHistoryBytes = 2 * 1024 * 1024;
const vixHistoryCacheTtlMs = 6 * 60 * 60 * 1000;
const shanghaiHistoryCacheTtlMs = 5 * 60 * 1000;

let vixHistoryCache: { candles: FearGaugeCandle[]; expiresAt: number } | null = null;
let shanghaiHistoryCache: { candles: ShanghaiIndexCandle[]; expiresAt: number } | null = null;

export type GlobalRegion = "美洲" | "欧洲" | "亚太" | "A股";

export type GlobalIndexDefinition = {
  id: string;
  symbol: string;
  code: string;
  name: string;
  city: string;
  country: string;
  region: GlobalRegion;
  timezone: string;
  session: { open: string; close: string; breakStart?: string; breakEnd?: string };
  map?: { longitude: number; latitude: number; anchor: "top" | "right" | "bottom" | "left" };
};

export type GlobalIndexQuote = Omit<GlobalIndexDefinition, "session" | "map"> & {
  price: number;
  change: number;
  changePct: number;
  date: string;
  time: string;
  marketStatus: string;
  priceDigits?: number;
  timestampKind?: "quote" | "collection";
  map?: GlobalIndexDefinition["map"];
};

export type GlobalIndexFeed = {
  quotes: GlobalIndexQuote[];
  usQuotes: USIndexSessionQuote[];
  fearGauges: FearGaugeQuote[];
  shanghaiHistory: ShanghaiIndexCandle[];
  historyIssues?: string[];
  source: string;
  fetchedAt: string;
};

export type FearGaugeQuote = {
  id: "a-share-fear" | "us-vix";
  market: "A股" | "美股";
  code: string;
  name: string;
  value: number;
  change: number | null;
  changePct: number | null;
  level: string;
  description: string;
  updatedAt: string;
  source: string;
  official: boolean;
  history: FearGaugeCandle[];
  formula: string;
  components: Array<{ label: string; value: string }>;
  historyPercentile: number | null;
};

export type FearGaugeCandle = {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
};

export type ShanghaiIndexCandle = FearGaugeCandle & {
  amountCny: number;
  closeDigits?: number;
};

export type ShanghaiVolumeState = "放量" | "缩量" | "量能平稳";

export type ShanghaiIndexAnalysis = {
  date: string;
  volumeState: ShanghaiVolumeState;
  amountChangePct: number;
  amountVs5DayPct: number | null;
  amountVs20DayPct: number | null;
  priceChangePct: number;
  fiveDayPriceChangePct: number | null;
  signal: "价涨量增" | "价涨量缩" | "价跌量增" | "价跌量缩" | "量价变化温和";
  headline: string;
  detail: string;
};

export const GLOBAL_INDEXES: GlobalIndexDefinition[] = [
  { id: "tsx", symbol: "b_GSPTSE", code: "GSPTSE", name: "加拿大 S&P/TSX", city: "多伦多", country: "加拿大", region: "美洲", timezone: "America/Toronto", session: { open: "09:30", close: "16:00" }, map: { longitude: -79.3841, latitude: 43.6486, anchor: "top" } },
  { id: "bovespa", symbol: "b_IBOV", code: "IBOV", name: "巴西 BOVESPA", city: "圣保罗", country: "巴西", region: "美洲", timezone: "America/Sao_Paulo", session: { open: "10:00", close: "17:55" }, map: { longitude: -46.6356, latitude: -23.5456, anchor: "right" } },
  { id: "ftse", symbol: "b_FTSE", code: "FTSE", name: "英国富时 100", city: "伦敦", country: "英国", region: "欧洲", timezone: "Europe/London", session: { open: "08:00", close: "16:30" }, map: { longitude: -0.0994, latitude: 51.5151, anchor: "left" } },
  { id: "dax", symbol: "b_DAX", code: "GDAXI", name: "德国 DAX", city: "法兰克福", country: "德国", region: "欧洲", timezone: "Europe/Berlin", session: { open: "09:00", close: "17:30" }, map: { longitude: 8.6777, latitude: 50.1151, anchor: "top" } },
  { id: "cac", symbol: "b_CAC", code: "FCHI", name: "法国 CAC 40", city: "巴黎", country: "法国", region: "欧洲", timezone: "Europe/Paris", session: { open: "09:00", close: "17:30" }, map: { longitude: 2.3522, latitude: 48.8566, anchor: "bottom" } },
  { id: "sensex", symbol: "b_SENSEX", code: "SENSEX", name: "印度 SENSEX", city: "孟买", country: "印度", region: "亚太", timezone: "Asia/Kolkata", session: { open: "09:15", close: "15:30" }, map: { longitude: 72.8777, latitude: 18.9297, anchor: "left" } },
  { id: "shanghai", symbol: "s_sh000001", code: "000001", name: "上证指数", city: "上海", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" }, map: { longitude: 121.475, latitude: 31.2359, anchor: "left" } },
  { id: "csi300", symbol: "s_sh000300", code: "000300", name: "沪深 300", city: "沪深", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" } },
  { id: "szse", symbol: "s_sz399001", code: "399001", name: "深证成指", city: "深圳", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" } },
  { id: "chinext", symbol: "s_sz399006", code: "399006", name: "创业板指", city: "深圳", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" } },
  { id: "star50", symbol: "s_sh000688", code: "000688", name: "科创 50", city: "上海", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" } },
  { id: "sse50", symbol: "s_sh000016", code: "000016", name: "上证 50", city: "上海", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" } },
  { id: "csi500", symbol: "s_sh000905", code: "000905", name: "中证 500", city: "沪深", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" } },
  { id: "csi1000", symbol: "s_sh000852", code: "000852", name: "中证 1000", city: "沪深", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" } },
  { id: "bse50", symbol: "s_bj899050", code: "899050", name: "北证 50", city: "北京", country: "中国", region: "A股", timezone: "Asia/Shanghai", session: { open: "09:30", close: "15:00", breakStart: "11:30", breakEnd: "13:00" } },
  { id: "hsi", symbol: "b_HSI", code: "HSI", name: "恒生指数", city: "香港", country: "中国香港", region: "亚太", timezone: "Asia/Hong_Kong", session: { open: "09:30", close: "16:00", breakStart: "12:00", breakEnd: "13:00" }, map: { longitude: 114.1589, latitude: 22.2847, anchor: "bottom" } },
  { id: "nikkei", symbol: "b_NKY", code: "N225", name: "日经 225", city: "东京", country: "日本", region: "亚太", timezone: "Asia/Tokyo", session: { open: "09:00", close: "15:30", breakStart: "11:30", breakEnd: "12:30" }, map: { longitude: 139.7777, latitude: 35.6827, anchor: "right" } },
  { id: "kospi", symbol: "b_KOSPI", code: "KS11", name: "韩国 KOSPI", city: "首尔", country: "韩国", region: "亚太", timezone: "Asia/Seoul", session: { open: "09:00", close: "15:30" }, map: { longitude: 126.924, latitude: 37.5234, anchor: "top" } },
  { id: "sti", symbol: "b_STI", code: "STI", name: "新加坡海峡时报", city: "新加坡", country: "新加坡", region: "亚太", timezone: "Asia/Singapore", session: { open: "09:00", close: "17:00", breakStart: "12:00", breakEnd: "13:00" }, map: { longitude: 103.8507, latitude: 1.2791, anchor: "left" } },
  { id: "asx", symbol: "b_AS51", code: "AS51", name: "澳大利亚 ASX 200", city: "悉尼", country: "澳大利亚", region: "亚太", timezone: "Australia/Sydney", session: { open: "10:00", close: "16:00" }, map: { longitude: 151.2094, latitude: -33.8648, anchor: "right" } },
];

export type IndexBreadth = { rising: number; flat: number; falling: number; available: number; missing: number; risingPct: number | null };

function countBreadth(moves: Array<number | null>): IndexBreadth {
  const rising = moves.filter((value) => value != null && value > 0).length;
  const falling = moves.filter((value) => value != null && value < 0).length;
  const flat = moves.filter((value) => value === 0).length;
  const available = rising + falling + flat;
  return { rising, flat, falling, available, missing: moves.length - available, risingPct: available ? Math.round(rising / available * 100) : null };
}

// Freeze the possible interpretations at collection. A future stamp must not
// become credible merely because the page retained the snapshot long enough.
function cashExpiry(definition: GlobalIndexDefinition, quote: GlobalIndexQuote, collected: Date) {
  const offset = overseasOffsetClock(definition, quote.date, quote.time);
  if (offset) {
    // An explicit offset identifies one instant. Never retry a rejected
    // instant as an unzoned venue or Beijing reading.
    const instant = new Date(offset.epoch);
    const date = zonedDate(collected, definition.timezone);
    const session = indexSession(definition, date);
    if (typeof session === "string" || instant > collected || zonedDate(instant, definition.timezone) !== date) return NaN;
    const start = session.breakEnd && zonedTime(collected, definition.timezone) >= session.breakEnd ? session.breakEnd : session.open;
    return zonedTime(instant, definition.timezone) >= start ? offset.epoch + openBreadthMaxAgeMs : NaN;
  }
  if (!sourceClock([quote.date, quote.time], 0) || !inOpenSession(definition, quote, collected)) return NaN;
  const date = zonedDate(collected, definition.timezone);
  const time = zonedTime(collected, definition.timezone);
  const venueClock = Date.parse(`${date}T${time}Z`) + collected.getUTCMilliseconds();
  const venueEpoch = Date.parse(`${quote.date}T${quote.time}Z`) + collected.getTime() - venueClock;
  const beijingEpoch = Date.parse(`${quote.date}T${quote.time}+08:00`);
  const stamps = [venueEpoch, beijingEpoch].filter(stamp => stamp <= collected.getTime());
  return Math.max(...stamps) + openBreadthMaxAgeMs;
}

/** Count distinct venues covered by open indices, separately from cash quote coverage. */
export function summarizeIndexBreadth(quotes: GlobalIndexQuote[], usQuotes: USIndexSessionQuote[], collected: Date | null, asOf = collected) {
  const now = collected && asOf && asOf > collected ? asOf : collected;
  // Session boundaries and US cash timestamps have minute precision. Other
  // exchanges can have a nearer, second-precision quote expiry.
  let nextCheckAt = now ? (Math.floor(now.getTime() / 60_000) + 1) * 60_000 : null;
  const global = new Map(quotes.map((quote) => [quote.id, quote]));
  const us = new Map(usQuotes.map((quote) => [quote.id, quote]));
  const venues = new Set<string>();
  const statuses = new Map<string, string>();
  const staleOpenIds = new Set<string>();
  const includedIds = new Set<string>();
  const expiredIds = new Set<string>();
  const snapshot: Array<number | null> = [];
  const open: Array<number | null> = [];
  const record = (id: string, pct: number | null | undefined, trading: boolean, exchanges: string[], current: boolean) => {
    const change = pct != null && Number.isFinite(pct) ? pct : null;
    snapshot.push(change);
    if (!trading) return;
    if (change != null && current) includedIds.add(id);
    if (change != null && !current) staleOpenIds.add(id);
    open.push(current ? change : null);
    for (const exchange of exchanges) venues.add(exchange);
  };
  for (const definition of GLOBAL_INDEXES) {
    const quote = global.get(definition.id);
    const status = now ? resolveMarketStatus(definition, now) : quote?.marketStatus;
    if (status) statuses.set(definition.id, status);
    let current = status === "交易中" && quote?.timestampKind === "quote"
      && (!collected || now === collected || resolveMarketStatus(definition, collected) === "交易中");
    if (current && quote && collected && now) {
      const expiresAt = cashExpiry(definition, quote, collected);
      current = now.getTime() < expiresAt;
      if (now.getTime() >= expiresAt) expiredIds.add(definition.id);
      if (current && nextCheckAt != null) nextCheckAt = Math.min(nextCheckAt, expiresAt);
    }
    record(definition.id, quote?.changePct, status === "交易中", definition.city === "沪深" ? ["上海", "深圳"] : [definition.city], current);
  }
  const phase = now ? resolveUSMarketPhase(now) : usQuotes[0]?.phase;
  for (const definition of US_INDEXES) {
    const quote = us.get(definition.id);
    if (phase) statuses.set(definition.id, phase);
    record(definition.id, quote?.cashChangePct, phase === "盘中", ["纽交所", "纳斯达克"], hasCurrentUSCashQuote(quote, collected, now));
  }
  const pressure = collected ? aSharePressure(global, collected, statuses, staleOpenIds) : undefined;
  return { venues: [...venues], open: countBreadth(open), snapshot: countBreadth(snapshot), statuses, staleOpenIds, includedIds, expiredIds, nextCheckAt, pressure };
}

// Adopt the snapshot atomically. A broken refresh must leave both the previous
// prices and their collection time intact, including data in inactive tabs.
export function validSnapshot(data: GlobalIndexFeed) {
  if (!Array.isArray(data?.quotes) || !Array.isArray(data.usQuotes) || !(data.quotes.length + data.usQuotes.length)
    || typeof data.fetchedAt !== "string" || !Number.isFinite(Date.parse(data.fetchedAt))) return false;
  const digits = (n?: number) => n == null || (Number.isInteger(n) && n >= 0 && n <= 100);
  const candle = (row: FearGaugeCandle) => row && typeof row.date === "string"
    && [row.open, row.high, row.low, row.close].every(n => Number.isFinite(n) && n > 0)
    && row.high >= Math.max(row.open, row.close) && row.low <= Math.min(row.open, row.close);
  if (!data.quotes.every(q => q && GLOBAL_INDEXES.some(d => d.id === q.id && d.timezone === q.timezone)
    && Number.isFinite(q.price) && q.price > 0 && Number.isFinite(q.changePct) && digits(q.priceDigits)
    && typeof q.date === "string" && typeof q.time === "string")
    || !data.usQuotes.every(q => q && US_INDEXES.some(d => d.id === q.id)
      && typeof q.cashUpdatedAt === "string" && Number.isFinite(q.cashPrice) && q.cashPrice! > 0 && Number.isFinite(q.cashChangePct)
      && (q.phaseChangePct == null || Number.isFinite(q.phaseChangePct)))) return false;
  const ids = [...data.quotes, ...data.usQuotes].map(q => q.id);
  return new Set(ids).size === ids.length
    && (data.shanghaiHistory == null || (Array.isArray(data.shanghaiHistory)
      && data.shanghaiHistory.every(row => candle(row) && digits(row.closeDigits) && Number.isFinite(row.amountCny))))
    && (data.fearGauges == null || (Array.isArray(data.fearGauges) && data.fearGauges.every(g => g
      && Number.isFinite(g.value) && (g.changePct == null || Number.isFinite(g.changePct))
      && Array.isArray(g.components) && g.components.every(c => c && typeof c.label === "string" && typeof c.value === "string")
      && Array.isArray(g.history) && g.history.every(candle))))
    && (data.historyIssues == null || (Array.isArray(data.historyIssues) && data.historyIssues.every(item => typeof item === "string")));
}

export async function fetchGlobalIndexFeed(now = new Date(), signal?: AbortSignal, { includeHistory = true }: { includeHistory?: boolean } = {}): Promise<GlobalIndexFeed> {
  signal?.throwIfAborted();
  const cashSymbols = GLOBAL_INDEXES.flatMap((item) => [item.symbol, detailedSymbol(item)].filter(Boolean));
  const symbols = [...new Set([...cashSymbols, ...US_QUOTE_SYMBOLS, "b_VIX"])].join(",");
  // Cancel optional work as soon as the required quote feed fails, including
  // a successful HTTP response with insufficient usable rows.
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", forwardAbort, { once: true });
  const scope = controller.signal;
  const required = fetchQuoteText(`${quoteEndpoint}${symbols}`, scope).then(body => {
    scope.throwIfAborted();
    const quotes = parseGlobalIndexResponse(body, now);
    const usQuotes = parseUSMarketResponse(body, now);
    if (quotes.length < Math.ceil(GLOBAL_INDEXES.length / 2) && usQuotes.length < Math.ceil(US_INDEXES.length / 2)) {
      throw new Error("全球行情服务暂未返回足够的有效指数");
    }
    return { body, quotes, usQuotes };
  });
  const [{ body, quotes, usQuotes }, vixHistory, shanghaiHistory] = await Promise.all([
    required,
    includeHistory ? fetchVixHistory(scope) : null,
    includeHistory ? fetchShanghaiIndexHistory(now, scope) : null,
  ]).finally(() => {
    signal?.removeEventListener("abort", forwardAbort);
    controller.abort();
  });
  signal?.throwIfAborted();
  const fearGauges = parseFearGaugeQuotes(body, quotes, now, vixHistory?.candles);
  const historyIssues = [vixHistory?.issue, shanghaiHistory?.issue].filter((issue): issue is string => Boolean(issue));
  return {
    quotes, usQuotes, fearGauges, shanghaiHistory: shanghaiHistory?.candles ?? [],
    ...(historyIssues.length ? { historyIssues } : {}),
    source: includeHistory ? "新浪财经全球指数、搜狐财经上证与深证综指历史日线、CBOE VIX、ETF 延长时段与指数期货 HTTPS 行情" : "新浪财经全球指数、ETF 延长时段与指数期货 HTTPS 行情",
    fetchedAt: now.toISOString(),
  };
}

export function parseFearGaugeQuotes(body: string, quotes: GlobalIndexQuote[], now = new Date(), vixHistory: FearGaugeCandle[] = []): FearGaugeQuote[] {
  const gauges: FearGaugeQuote[] = [];
  const vixPayload = parseIndexPayloads(body).get("b_VIX");
  if (vixPayload) {
    const fields = vixPayload.split(",").map((item) => item.trim());
    const value = finiteNumber(fields[1]);
    const change = finiteNumber(fields[2]);
    const changePct = finiteNumber(fields[3]);
    if (value != null && value > 0) {
      const clock = sourceClock(fields);
      const today = zonedDate(now, "America/New_York");
      const history = vixHistory.filter((candle) => candle.date <= today).slice(-160);
      gauges.push({
        id: "us-vix",
        market: "美股",
        code: "VIX",
        name: "CBOE VIX 恐慌指数",
        value,
        change,
        changePct,
        level: fearLevel(value),
        description: "基于标普 500 期权隐含波动率，数值越高表示市场预期波动越大。",
        updatedAt: clock ? `${clock.date} ${clock.time}` : `${today} ${zonedTime(now, "America/New_York")}`,
        source: `CBOE VIX · 新浪延时行情 · ${clock ? "源时间" : "纽约采集（源时间未知）"}`,
        official: true,
        history,
        formula: "CBOE 基于标普 500 期权报价计算的 30 天预期波动率指数",
        components: [{ label: "当日涨跌", value: changePct == null ? "—" : `${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%` }],
        historyPercentile: historyPercentile(history.map((candle) => candle.close), value),
      });
    }
  }

  const gauge = summarizeIndexBreadth(quotes, [], now).pressure?.gauge;
  if (gauge) gauges.unshift(gauge);
  return gauges;
}

export type ASharePressure = {
  status: string;
  coverage: string;
  stamp: string;
  description: string;
  gauge?: FearGaugeQuote;
};

// Use the same distinct cash rows, trading status and expiry decisions as
// open breadth. The retained snapshot is evidence only, never a live score.
function aSharePressure(quotes: Map<string, GlobalIndexQuote>, collected: Date, statuses: Map<string, string>, staleOpenIds: Set<string>): ASharePressure {
  const definitions = GLOBAL_INDEXES.filter(({ region }) => region === "A股");
  const snapshot = definitions.flatMap(({ id }) => {
    const quote = quotes.get(id);
    return quote && Number.isFinite(quote.changePct) ? [quote] : [];
  });
  const phase = statuses.get("shanghai") ?? "日历待核验";
  const current = snapshot.filter(({ id }) => statuses.get(id) === "交易中" && !staleOpenIds.has(id));
  const open = phase === "交易中";
  const coverage = open ? `当前有效 ${current.length}/${definitions.length}` : `最近快照 ${snapshot.length}/${definitions.length}`;
  const rows = current.length ? current : snapshot;
  const clocks = rows.flatMap(q => q.timestampKind === "quote" && sourceClock([q.date, q.time], 0)
    ? [`${q.date} ${q.time}`] : []).sort();
  const first = clocks[0], last = clocks.at(-1);
  const range = first === last ? first : `${first} 至 ${last}`;
  const sourceTime = clocks.length ? `源时间 ${range}${clocks.length < rows.length ? "（部分未知）" : ""}` : "源时间未知";
  const updatedAt = `${zonedDate(collected, "Asia/Shanghai")} ${zonedTime(collected, "Asia/Shanghai")}`;
  const stamp = `北京时间 · ${sourceTime} · 采集 ${updatedAt}`;
  const rule = `仅计本时段源时间已核验且距今不足 ${openBreadthMaxAgeMs / 60_000} 分钟的现货。`;
  if (!current.length) {
    const status = open ? "无有效样本" : phase;
    const description = `${coverage}，暂停当前压力评级。${open ? rule : ""}${snapshot.length ? "指数快照仅供回看。" : ""}`;
    return { status, coverage, stamp, description };
  }

  const { rising, falling } = countBreadth(current.map(q => q.changePct));
  const decliningRatio = falling / current.length;
  const average = current.reduce((sum, quote) => sum + quote.changePct, 0) / current.length;
  const averageLabel = `${average >= 0 ? "+" : ""}${average.toFixed(2)}%`;
  const value = Math.round(clamp(15 + decliningRatio * 55 + Math.max(0, -average) * 10, 0, 100) * 10) / 10;
  const status = aShareFearLevel(value);
  const description = `${coverage}。综合 ${current.length} 个核心指数，上涨 ${rising}、下跌 ${falling}，平均涨跌 ${averageLabel}。${rule}不与 VIX 比较。`;
  const gauge: FearGaugeQuote = {
    id: "a-share-fear", market: "A股", code: "CN-PRESSURE", name: "A股市场压力温度",
    value, change: null, changePct: null, level: status, description, updatedAt,
    source: `TrendSight 市场压力代理模型 · 北京时间 · ${sourceTime} · 采集`,
    official: false, history: [], historyPercentile: null,
    formula: "15 + 核心指数下跌占比 × 55 + max(0, -核心指数平均涨跌幅%) × 10，结果截断至 0–100",
    components: [
      { label: "核心指数下跌占比", value: `${(decliningRatio * 100).toFixed(1)}%（${falling}/${current.length}）` },
      { label: "核心指数平均涨跌", value: averageLabel },
    ],
  };
  return { status, coverage, stamp, description, gauge };
}

function historyPercentile(values: number[], current: number): number | null {
  const valid = values.filter((value) => Number.isFinite(value));
  if (valid.length < 20) return null;
  return valid.filter((value) => value <= current).length / valid.length;
}

// Conflicting observations for a date stay excluded even if the first
// observation is repeated later in the same response.
function addHistoryRow<T extends FearGaugeCandle & { amountCny?: number }>(rows: Map<string, T | null>, row: T) {
  const prior = rows.get(row.date);
  if (prior === null) return;
  if (prior && (prior.open !== row.open || prior.high !== row.high || prior.low !== row.low
    || prior.close !== row.close || prior.amountCny !== row.amountCny)) {
    rows.set(row.date, null);
  } else {
    rows.set(row.date, row);
  }
}

export function parseVixHistoryCsv(value: string): FearGaugeCandle[] {
  const lines = value.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const headers = lines[0].split(",").map((item) => item.trim().toUpperCase());
  const dateIndex = headers.indexOf("DATE");
  const openIndex = headers.indexOf("OPEN");
  const highIndex = headers.indexOf("HIGH");
  const lowIndex = headers.indexOf("LOW");
  const closeIndex = headers.indexOf("CLOSE");
  if ([dateIndex, openIndex, highIndex, lowIndex, closeIndex].some((index) => index < 0)) return [];

  const candles = new Map<string, FearGaugeCandle | null>();
  for (const line of lines.slice(1)) {
    const fields = line.split(",").map((item) => item.trim());
    const date = normalizeCboeDate(fields[dateIndex]);
    const open = finiteNumber(fields[openIndex]);
    const high = finiteNumber(fields[highIndex]);
    const low = finiteNumber(fields[lowIndex]);
    const close = finiteNumber(fields[closeIndex]);
    if (
      !date
      || open == null
      || high == null
      || low == null
      || close == null
      || open <= 0
      || high < Math.max(open, close)
      || low > Math.min(open, close)
      || low <= 0
    ) continue;
    addHistoryRow(candles, { date, open, high, low, close });
  }
  return [...candles.values()].filter((row) => row != null).sort((left, right) => left.date.localeCompare(right.date)).slice(-160);
}

export function parseShanghaiIndexHistory(value: string, expectedCode?: "zs_000001" | "zs_399106"): ShanghaiIndexCandle[] {
  try {
    return parseSohuSeries(JSON.parse(value), expectedCode);
  } catch {
    return [];
  }
}

function parseSohuSeries(payload: unknown, expectedCode?: "zs_000001" | "zs_399106"): ShanghaiIndexCandle[] {
  if (!Array.isArray(payload)) return [];
  const matches = expectedCode ? payload.filter((item) => item?.code === expectedCode) : payload;
  if (matches.length !== 1) return [];
  const [series] = matches;
  if (!Array.isArray(series?.hq) || (series.status !== undefined && series.status !== 0 && series.status !== "0")) return [];

  const candles = new Map<string, ShanghaiIndexCandle | null>();
  for (const item of series.hq) {
    if (!Array.isArray(item)) continue;
    const date = String(item[0] ?? "").trim();
    const open = finiteNumber(item[1]);
    const close = finiteNumber(item[2]);
    const low = finiteNumber(item[5]);
    const high = finiteNumber(item[6]);
    const amountTenThousandCny = finiteNumber(item[8]);
    if (
      !isCalendarDate(date)
      || open == null
      || close == null
      || low == null
      || high == null
      || amountTenThousandCny == null
      || open <= 0
      || close <= 0
      || low <= 0
      || high < Math.max(open, close)
      || low > Math.min(open, close)
      || amountTenThousandCny <= 0 || !Number.isFinite(amountTenThousandCny * 10_000)
    ) continue;
    addHistoryRow(candles, { date, open, high, low, close, closeDigits: String(item[2]).split(".")[1]?.length ?? 0, amountCny: amountTenThousandCny * 10_000 });
  }
  return [...candles.values()].filter((row) => row != null).sort((left, right) => left.date.localeCompare(right.date)).slice(-260);
}

export function mergeShanghaiIndexWithShenzhenTurnover(
  shanghaiCandles: ShanghaiIndexCandle[],
  shenzhenCandles: ShanghaiIndexCandle[],
): ShanghaiIndexCandle[] {
  const shenzhenByDate = new Map(shenzhenCandles.map((candle) => [candle.date, candle]));
  return shanghaiCandles.flatMap((candle) => {
    const shenzhen = shenzhenByDate.get(candle.date);
    return shenzhen ? [{ ...candle, amountCny: candle.amountCny + shenzhen.amountCny }] : [];
  });
}

export function analyzeShanghaiIndexHistory(candles: ShanghaiIndexCandle[]): ShanghaiIndexAnalysis | null {
  if (candles.length < 2) return null;
  const latest = candles.at(-1)!;
  const previous = candles.at(-2)!;
  const expected = previousEquitySessions("CN", latest.date, 20);
  if (expected[0] !== previous.date) return null;
  const complete = (count: number) => expected.length >= count
    && expected.slice(0, count).every((date, index) => candles.at(-index - 2)?.date === date);
  const previousFive = candles.slice(-6, -1);
  const previousTwenty = candles.slice(-21, -1);
  const amountChangePct = percentChange(latest.amountCny, previous.amountCny);
  const amountVs5DayPct = complete(5) ? percentChange(latest.amountCny, average(previousFive.map((item) => item.amountCny))) : null;
  const amountVs20DayPct = complete(20) ? percentChange(latest.amountCny, average(previousTwenty.map((item) => item.amountCny))) : null;
  const priceChangePct = percentChange(latest.close, previous.close);
  const fiveDayPriceChangePct = complete(5) ? percentChange(latest.close, previousFive[0].close) : null;
  const volumeState: ShanghaiVolumeState = amountChangePct > 5 ? "放量" : amountChangePct < -5 ? "缩量" : "量能平稳";
  const priceDirection = priceChangePct > .15 ? "up" : priceChangePct < -.15 ? "down" : "flat";
  const amountDirection = amountChangePct > 5 ? "up" : amountChangePct < -5 ? "down" : "flat";
  const signal = priceDirection === "up" && amountDirection === "up" ? "价涨量增"
    : priceDirection === "up" && amountDirection === "down" ? "价涨量缩"
      : priceDirection === "down" && amountDirection === "up" ? "价跌量增"
        : priceDirection === "down" && amountDirection === "down" ? "价跌量缩"
          : "量价变化温和";
  const headline = signal === "价涨量增" ? "量价配合偏强"
    : signal === "价涨量缩" ? "上涨但跟量不足"
      : signal === "价跌量增" ? "放量回落，抛压偏强"
        : signal === "价跌量缩" ? "缩量回落，抛压边际减弱"
          : "量价变化仍在常态区间";
  const amountHundredMillion = latest.amountCny / 100_000_000;
  const comparison = amountVs20DayPct == null ? "前20个交易日成交额不完整"
    : amountVs20DayPct === 0 ? "与前20日均额持平"
      : `${amountVs20DayPct > 0 ? "高于" : "低于"}前20日均额 ${Math.abs(amountVs20DayPct).toFixed(1)}%`;
  const dayMovement = amountChangePct === 0 ? "持平" : `${amountChangePct > 0 ? "增加" : "减少"} ${Math.abs(amountChangePct).toFixed(1)}%`;
  return {
    date: latest.date,
    volumeState,
    amountChangePct,
    amountVs5DayPct,
    amountVs20DayPct,
    priceChangePct,
    fiveDayPriceChangePct,
    signal,
    headline,
    detail: `${latest.date} 沪深两市成交额 ${amountHundredMillion.toFixed(0)} 亿元，较前一交易日${dayMovement}，${comparison}。`,
  };
}

type HistoryResult<T> = { candles: T[]; issue?: string };

function checkHistoryCoverage(candles: FearGaugeCandle[], cached?: FearGaugeCandle[]) {
  if (candles.length < 20) throw new Error("历史数据不足");
  if (candles.at(-1)!.date < (cached?.at(-1)?.date ?? "")) throw new Error("历史数据末日倒退");
}

function historyFallback<T extends FearGaugeCandle>(name: string, candles: T[]): HistoryResult<T> {
  const latest = candles.at(-1);
  return { candles, issue: latest ? `${name}刷新失败，沿用截至 ${latest.date} 的缓存。` : `${name}暂不可用。` };
}

async function fetchVixHistory(signal?: AbortSignal): Promise<HistoryResult<FearGaugeCandle>> {
  signal?.throwIfAborted();
  const now = Date.now();
  if (vixHistoryCache && vixHistoryCache.expiresAt > now) return { candles: vixHistoryCache.candles };
  const deadline = createRequestDeadline(signal, 10_000);
  try {
    return await deadline.run(async () => {
      const response = await fetch(vixHistoryEndpoint, {
        cache: "no-store",
        headers: { Accept: "text/csv" },
        signal: deadline.signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${response.status}`);
      }
      const body = await readProviderText(response, maxVixHistoryBytes, deadline.signal);
      const today = zonedDate(new Date(now), "America/New_York");
      const candles = parseVixHistoryCsv(body).filter((candle) => candle.date <= today);
      checkHistoryCoverage(candles, vixHistoryCache?.candles);
      deadline.signal.throwIfAborted();
      if (!vixHistoryCache || vixHistoryCache.expiresAt <= now + vixHistoryCacheTtlMs) {
        vixHistoryCache = { candles, expiresAt: now + vixHistoryCacheTtlMs };
      }
      return { candles };
    });
  } catch {
    signal?.throwIfAborted();
    return historyFallback("VIX 历史", vixHistoryCache?.candles ?? []);
  } finally {
    deadline.dispose();
  }
}

async function fetchShanghaiIndexHistory(now: Date, signal?: AbortSignal): Promise<HistoryResult<ShanghaiIndexCandle>> {
  signal?.throwIfAborted();
  const cacheNow = Date.now();
  const today = zonedDate(now, "Asia/Shanghai");
  const time = zonedTime(now, "Asia/Shanghai");
  const isCompleted = ({ date }: ShanghaiIndexCandle) => {
    const close = equitySessionClose("CN", date);
    return Boolean(close && (date < today || (date === today && time >= close)));
  };
  if (shanghaiHistoryCache && shanghaiHistoryCache.expiresAt > cacheNow) {
    return { candles: shanghaiHistoryCache.candles.filter(isCompleted) };
  }
  try {
    const start = new Date(now.getTime() - 550 * 24 * 60 * 60 * 1000);
    const startDate = zonedDate(start, "Asia/Shanghai").replaceAll("-", "");
    const endDate = today.replaceAll("-", "");
    const candles = (await fetchSohuIndexHistory(startDate, endDate, signal)).filter(isCompleted);
    checkHistoryCoverage(candles, shanghaiHistoryCache?.candles);
    signal?.throwIfAborted();
    if (!shanghaiHistoryCache || shanghaiHistoryCache.expiresAt <= cacheNow + shanghaiHistoryCacheTtlMs) {
      shanghaiHistoryCache = { candles, expiresAt: cacheNow + shanghaiHistoryCacheTtlMs };
    }
    return { candles };
  } catch {
    signal?.throwIfAborted();
    return historyFallback("沪深历史", shanghaiHistoryCache?.candles.filter(isCompleted) ?? []);
  }
}

async function fetchSohuIndexHistory(startDate: string, endDate: string, signal?: AbortSignal): Promise<ShanghaiIndexCandle[]> {
  const deadline = createRequestDeadline(signal, 12_000);
  try {
    return await deadline.run(async () => {
      const endpoint = new URL(shanghaiHistoryEndpoint);
      // A single batch avoids separate requests racing Sohu's rate limit.
      endpoint.searchParams.set("code", "zs_000001,zs_399106");
      endpoint.searchParams.set("start", startDate);
      endpoint.searchParams.set("end", endDate);
      endpoint.searchParams.set("stat", "1");
      endpoint.searchParams.set("order", "D");
      endpoint.searchParams.set("period", "d");
      endpoint.searchParams.set("rt", "json");
      const response = await fetch(endpoint, {
        cache: "no-store",
        headers: { Accept: "application/json", Referer: "https://q.stock.sohu.com/", "User-Agent": "Mozilla/5.0 (compatible; TickLens/2.0)" },
        signal: deadline.signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`沪深历史 HTTP ${response.status}`);
      }
      const body = await readProviderText(response, maxShanghaiHistoryBytes, deadline.signal);
      const payload: unknown = JSON.parse(body);
      return mergeShanghaiIndexWithShenzhenTurnover(parseSohuSeries(payload, "zs_000001"), parseSohuSeries(payload, "zs_399106"));
    });
  } finally {
    deadline.dispose();
  }
}

function normalizeCboeDate(value: string | undefined): string {
  const match = String(value ?? "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!match) return "";
  const [, month, day, year] = match;
  const parsed = new Date(`${year}-${month}-${day}T00:00:00.000Z`);
  if (
    Number.isNaN(parsed.getTime())
    || parsed.getUTCFullYear() !== Number(year)
    || parsed.getUTCMonth() + 1 !== Number(month)
    || parsed.getUTCDate() !== Number(day)
  ) return "";
  return `${year}-${month}-${day}`;
}

function fearLevel(value: number): string {
  if (value < 15) return "极度平静";
  if (value < 20) return "平静";
  if (value < 30) return "正常";
  if (value < 40) return "警惕";
  if (value < 60) return "恐慌";
  return "极度恐慌";
}

function aShareFearLevel(value: number): string {
  if (value < 20) return "压力很低";
  if (value < 35) return "压力较低";
  if (value < 50) return "压力中性";
  if (value < 65) return "压力升温";
  if (value < 80) return "压力较高";
  return "压力极高";
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function isCalendarDate(date: string) {
  const day = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === date;
}

function sourceClock(fields: string[], start = 6) {
  const date = fields[start]?.replaceAll("/", "-");
  const time = fields[start + 1];
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time)) return null;
  return date && time && isCalendarDate(date) ? { date, time } : null;
}

// The compact overseas feed may carry its own UTC offset. Preserve it in
// the original time field. Mainland and HSI quote selection stays on UTC+8.
function overseasOffsetClock(index: Pick<GlobalIndexDefinition, "region" | "id">, date: string, time?: string) {
  if (index.region === "A股" || index.id === "hsi" || !time) return null;
  const match = time.match(/^(.+?)(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/);
  if (!match || match[2] === "-00:00") return null;
  const clock = sourceClock([date, match[1]], 0);
  if (!clock) return null;
  return { date: clock.date, time, epoch: Date.parse(`${clock.date}T${time}`) };
}

/** Only an unambiguous source time can support a displayed quote age. */
export function knownIndexSourceTime(quote: GlobalIndexQuote) {
  if (quote.timestampKind !== "quote") return undefined;
  if (quote.region === "A股" || quote.id === "hsi") return Date.parse(`${quote.date}T${quote.time}+08:00`);
  return overseasOffsetClock(quote, quote.date, quote.time)?.epoch;
}

// Sina's compact index rows omit time. Prefer a complete, timestamped row
// in the same request, never attach one row's clock to the other row's price.
function detailedSymbol(definition: GlobalIndexDefinition) {
  if (definition.region === "A股") return definition.symbol.slice(2);
  return definition.id === "hsi" ? "rt_hkHSI" : "";
}

function plausibleMove(price: number, change: number, changePct: number) {
  // The provider rounds points and percentages independently. A zero in
  // either field is plausible only for a move below its display precision.
  if (price <= change || changePct <= -100 || change * changePct < 0) return false;
  if (!changePct) return Math.abs(change / (price - change) * 100) < 0.01;
  if (!change) return Math.abs(price * changePct / (100 + changePct)) < 0.01;
  return true;
}

function detailedIndexQuote(definition: GlobalIndexDefinition, payloads: Map<string, string>) {
  const symbol = detailedSymbol(definition);
  const fields = payloads.get(symbol)?.split(",").map((field) => field.trim());
  if (!fields) return null;
  const hongKong = symbol === "rt_hkHSI";
  if (hongKong && fields[0] !== "HSI") return null;
  const clock = sourceClock(fields, hongKong ? 17 : 30);
  const raw = fields[hongKong ? 6 : 3];
  const price = finiteNumber(raw);
  if (!clock || !price || price <= 0) return null;
  const priceDigits = raw.split(".")[1]?.length ?? 0;
  if (hongKong) {
    const change = finiteNumber(fields[7]);
    const changePct = finiteNumber(fields[8]);
    return change == null || changePct == null || !plausibleMove(price, change, changePct)
      ? null : { symbol, price, priceDigits, change, changePct, clock };
  }
  const previous = finiteNumber(fields[2]);
  if (!previous || previous <= 0) return null;
  const digits = Math.max(priceDigits, fields[2].split(".")[1]?.length ?? 0);
  const change = Number((price - previous).toFixed(digits));
  const changePct = Number((change / previous * 100).toFixed(2));
  return Number.isFinite(changePct) ? { symbol, price, priceDigits, change, changePct, clock } : null;
}

function compactIndexQuote(definition: GlobalIndexDefinition, payloads: Map<string, string>) {
  const fields = payloads.get(definition.symbol)?.split(",").map((field) => field.trim());
  if (!fields) return null;
  const price = finiteNumber(fields[1]);
  const change = finiteNumber(fields[2]);
  const changePct = finiteNumber(fields[3]);
  if (price == null || price <= 0 || change == null || changePct == null || !plausibleMove(price, change, changePct)) return null;
  const priceDigits = fields[1].split(".")[1]?.length ?? 0;
  const clock = sourceClock(fields) ?? overseasOffsetClock(definition, fields[6], fields[7]);
  return { symbol: definition.symbol, price, priceDigits, change, changePct, clock };
}

function inOpenSession(definition: GlobalIndexDefinition, quote: Pick<GlobalIndexQuote, "date" | "time">, collected: Date | null) {
  if (!collected) return true;
  const date = zonedDate(collected, definition.timezone);
  const time = zonedTime(collected, definition.timezone);
  const session = indexSession(definition, date);
  if (typeof session === "string") return false;
  const start = session.breakEnd && time >= session.breakEnd ? session.breakEnd : session.open;
  // Unzoned global quotes can carry the venue's clock or Beijing's. Either
  // reading must land in the current continuous session, before collection.
  if (quote.date === date && quote.time >= start && quote.time <= time) return true;
  const instant = new Date(`${quote.date}T${quote.time}+08:00`);
  return Number.isFinite(instant.getTime()) && instant <= collected
    && zonedDate(instant, definition.timezone) === date && zonedTime(instant, definition.timezone) >= start;
}

export function parseGlobalIndexResponse(body: string, now = new Date()): GlobalIndexQuote[] {
  const payloads = parseIndexPayloads(body);

  return GLOBAL_INDEXES.flatMap((definition) => {
    const detailed = detailedIndexQuote(definition, payloads);
    const summary = compactIndexQuote(definition, payloads);
    const marketStatus = resolveMarketStatus(definition, now);
    // Both detailed feeds (mainland and Hong Kong) use UTC+8. A newer
    // complete summary can supersede a retained detailed row, even after close.
    const stamp = (clock: { date: string; time: string }) => Date.parse(`${clock.date}T${clock.time}+08:00`);
    const useSummary = detailed && summary?.clock && stamp(summary.clock) <= now.getTime()
      && (stamp(detailed.clock) > now.getTime() || stamp(summary.clock) > stamp(detailed.clock));
    const reading = useSummary ? summary : detailed ?? summary;
    if (!reading) return [];
    const { symbol, price, priceDigits, change, changePct, clock } = reading;
    return [{
      priceDigits,
      timestampKind: clock ? "quote" as const : "collection" as const,
      id: definition.id,
      symbol,
      code: definition.code,
      name: definition.name,
      city: definition.city,
      country: definition.country,
      region: definition.region,
      timezone: definition.timezone,
      price,
      change,
      changePct,
      date: clock?.date ?? zonedDate(now, definition.timezone),
      time: clock?.time ?? zonedTime(now, definition.timezone),
      marketStatus,
      map: definition.map,
    }];
  });
}

function resolveMarketStatus(definition: GlobalIndexDefinition, now: Date): string {
  const session = indexSession(definition, zonedDate(now, definition.timezone));
  if (typeof session === "string") return session;
  const clock = zonedTime(now, definition.timezone).slice(0, 5);
  if (clock < session.open) return "等待开盘";
  if (clock >= session.close) return "已收盘";
  if (session.breakStart && session.breakEnd && clock >= session.breakStart && clock < session.breakEnd) return "午间休市";
  return "交易中";
}

async function fetchQuoteText(endpoint: string, signal?: AbortSignal): Promise<string> {
  const deadline = createRequestDeadline(signal, 10_000);
  try {
    return await deadline.run(async () => {
      let response: Response;
      try {
        response = await fetch(endpoint, {
          cache: "no-store",
          headers: { Accept: "*/*", "Cache-Control": "no-cache", Referer: "https://finance.sina.com.cn/", "User-Agent": "Mozilla/5.0 (compatible; TickLens/2.0)" },
          signal: deadline.signal,
        });
      } catch (reason) {
        throw new Error(`全球行情网络请求失败：${reason instanceof Error ? reason.message : "连接异常"}`);
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`全球行情服务请求失败：HTTP ${response.status}`);
      }
      return readProviderText(response, maxResponseBytes, deadline.signal, "gbk");
    });
  } finally {
    deadline.dispose();
  }
}

// Only catalog timezones enter these maps. Format each actual instant so
// daylight saving changes and the local midnight remain visible.
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const timeFormats = new Map<string, Intl.DateTimeFormat>();
function zonedDate(value: Date, timezone: string): string {
  let format = dateFormats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    dateFormats.set(timezone, format);
  }
  return format.format(value);
}

function zonedTime(value: Date, timezone: string): string {
  let format = timeFormats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    timeFormats.set(timezone, format);
  }
  return format.format(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || value.length > 100 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()))) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function percentChange(value: number, baseline: number): number {
  return baseline > 0 ? ((value / baseline) - 1) * 100 : 0;
}
