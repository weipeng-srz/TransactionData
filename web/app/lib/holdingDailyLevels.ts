import { clockMinuteOfDay } from "./cnTradingSession.ts";
import { parseCsvRecords } from "./csv.ts";
import type { CorporateAction } from "./corporateActions.ts";
import { equitySessionClose, getHoldingDailySession, isObservedRegularClose, previousEquitySessions } from "./equitySessions.ts";
import { aggregateCandles, type Candle, type DailyContext, type ParsedDataset } from "./market.ts";
import { exchangeClock, wasQuoteObserved, type QuoteEvidence } from "./quoteEvidence.ts";
import type { StockMarket } from "./security.ts";
import { disputedUSClose, matchesUSDailyPrice, officialUSCloses, publicUSClose, reviewUSCloseEvidence } from "./usCloseEvidence.ts";

export { getHoldingDailySession };

type DailyBar = Pick<Candle, "date" | "open" | "high" | "low" | "close">
  & { volume?: number; factor?: number; rawPriceDigits?: DailyContext["rawPriceDigits"] };
type EquitySession = NonNullable<ReturnType<typeof getHoldingDailySession>>;
type PriceBasis = "不复权" | "待核验";

export type HoldingDailyHistory = {
  code?: string;
  officialCloses?: ReturnType<typeof officialUSCloses>;
  publicClose?: ReturnType<typeof publicUSClose>;
  liveContext?: { date: string; factor: number; listedAShares: number };
  actions?: CorporateAction[];
  unverifiedDates?: string[];
  bars: ReadonlyMap<string, DailyBar>;
  priceBasis: PriceBasis;
  source: string;
  dataAt: string;
  updatedAt: string;
  observedAt: string;
  covered?: boolean;
};

export type HoldingLevelQuote = QuoteEvidence & { open: number | null; high: number | null; low: number | null; volume: number | null };

type Level = {
  date: string;
  price: number;
  distancePct: number | null;
  position: string;
  crossing: "intraday" | "recovered" | "confirmed" | null;
};

function isValidBar(bar: DailyBar): boolean {
  return [bar.open, bar.high, bar.low, bar.close].every((price) => Number.isFinite(price) && price > 0)
    && bar.low <= Math.min(bar.open, bar.close)
    && bar.high >= Math.max(bar.open, bar.close);
}

export function csvObservedAt(csv: string, market: StockMarket): string {
  const [metadata] = parseCsvRecords(csv.split(/\r?\n/, 1)[0] ?? "");
  const stamp = metadata?.find((cell) => cell.startsWith("采集时间="))?.slice("采集时间=".length) ?? "";
  if (market === "US") {
    // This provider writes its acquisition time in America/New_York wall time.
    return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp) ? stamp : "";
  }
  const date = new Date(stamp);
  if (!Number.isFinite(date.valueOf())) return "";
  const clock = exchangeClock(market, date);
  return `${clock.date} ${clock.time}`;
}

export function readHoldingDailyHistory(
  dataset: ParsedDataset,
  code: string,
  market: StockMarket,
  source: string,
  updatedAt: string,
  csv: string,
): HoldingDailyHistory {
  const dailyAggregate = dataset.dataLevel.includes("日K聚合");
  const cnRawColumn = market === "CN" && dataset.priceBasis === "前复权"
    && csv.includes("原始成交价格(元)");
  const usRawColumn = market === "US" && dataset.priceBasis?.startsWith("新浪美股日K") && csv.includes("原始成交价格(元)");
  const usRawSeries = usRawColumn || (market === "US" && dataset.priceBasis === "新浪美股日K");
  const explicitRaw = /^(不复权|未复权|原始价)$/.test(dataset.priceBasis ?? "");
  const priceBasis = dailyAggregate && (cnRawColumn || usRawSeries || explicitRaw) ? "不复权" : "待核验";
  const rawRows = cnRawColumn || usRawColumn ? dataset.rows.map((row) => ({ ...row, price: row.rawPrice })) : dataset.rows;
  const candles = dailyAggregate ? aggregateCandles(rawRows, code, "1d") : [];
  const times = new Map<string, string[]>();
  for (const row of rawRows) {
    if (row.code !== code) continue;
    const day = times.get(row.date) ?? [];
    day.push(row.time);
    times.set(row.date, day);
  }
  const bars = new Map(candles.filter((bar) => {
    const day = times.get(bar.date);
    return isValidBar(bar) && day?.length === 4 && new Set(day).size === 4;
  }).map((candle) => [candle.date, {
    date: candle.date, open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume,
    ...(usRawColumn ? { rawPriceDigits: dataset.dailyContexts[candle.date]?.rawPriceDigits } : {}),
    factor: cnRawColumn || usRawColumn ? dataset.dailyContexts[candle.date]?.adjustmentFactor : undefined,
  }]));
  const contexts = Object.values(dataset.dailyContexts);
  const extra = cnRawColumn && contexts.find(item => item.date > (candles.at(-1)?.date ?? "") && item.adjustmentFactor && item.listedAShares);
  const liveContext = extra && extra.adjustmentFactor && extra.listedAShares
    ? { date: extra.date, factor: extra.adjustmentFactor, listedAShares: extra.listedAShares } : undefined;
  const actions = usRawColumn ? contexts.flatMap(item => item.action ? [item.action] : []) : [];
  const unverifiedDates = contexts.filter(item => item.actionUnverified).map(item => item.date);
  const observedAt = csvObservedAt(csv, market);
  const metadata = market === "US" ? parseCsvRecords(csv.split(/\r?\n/, 1)[0])[0] : undefined;
  const record = (key: string) => metadata?.find(cell => cell.startsWith(key))?.slice(key.length);
  return { bars, priceBasis, source, dataAt: candles.at(-1)?.date ?? "", updatedAt, observedAt,
    ...(market === "US" ? { code, officialCloses: officialUSCloses(record("官方收盘记录="), code, observedAt),
      publicClose: publicUSClose(record("公开收盘记录="), code, observedAt) } : {}),
    covered: dailyAggregate, actions, unverifiedDates, liveContext };
}

function quoteClock(quote: HoldingLevelQuote): string {
  return /^\d{2}:\d{2}(?::\d{2})?$/.test(quote.time) && clockMinuteOfDay(quote.time) != null
    ? quote.time.padEnd(8, ":00")
    : "";
}

function quoteWasObserved(quote: HoldingLevelQuote, market: StockMarket, time: string): boolean {
  // Some quote payloads substitute today's open or the prior close for an
  // absent last trade. A zero-volume snapshot cannot drive this comparison.
  return Boolean(time && quote.volume != null && Number.isFinite(quote.volume) && quote.volume > 0 && wasQuoteObserved(quote, market));
}

function closeFromIndependentBars(history: HoldingDailyHistory | undefined, quote: HoldingLevelQuote | null, session: EquitySession, market: StockMarket): boolean {
  if (!history || history.priceBasis !== "不复权" || !quote || quote.quoteRefreshFailed || quote.date !== session.date) return false;
  if (history.dataAt && history.dataAt !== session.date) return false;
  const time = quoteClock(quote);
  const close = `${session.date} ${session.closeTime}`;
  const asOf = `${session.localDate} ${session.localTime}`;
  if (!history.observedAt || history.observedAt < close || history.observedAt > asOf
      || !quoteWasObserved(quote, market, time)) return false;
  const fetched = exchangeClock(market, new Date(quote.fetchedAt!));
  if (`${fetched.date} ${fetched.time}` > asOf) return false;
  const bar = history.bars.get(session.date);
  if (!bar) return false;
  const evidence = market === "US" ? reviewUSCloseEvidence(history, quote, session.date, session.closeTime, asOf) : undefined;
  if (market === "US" && ((quote.code && history.code && quote.code !== history.code) || evidence?.conflict)) return false;
  if (!evidence?.independentClose && !isObservedRegularClose(quote, market, { date: session.localDate, time: session.localTime })) return false;
  return (["open", "high", "low", "close"] as const).every((field) => {
    const value = field === "close" ? quote.price : quote[field];
    return value != null && (market === "US" ? matchesUSDailyPrice(value, bar[field], bar.rawPriceDigits?.[field], field)
      : Math.abs(value - bar[field]) < 0.00011);
  });
}

// Before the opening bell the quote and day feed still describe the last
// regular session. Keep today's risk-level evaluation date independent.
export function dailyReviewSession(market: StockMarket, now = new Date()) {
  const session = getHoldingDailySession(market, now);
  if (!session || session.localDate !== session.date || session.localTime >= "09:30:00") return session;
  const [date] = previousEquitySessions(market, session.date, 1);
  const closeTime = date && equitySessionClose(market, date);
  return closeTime ? { ...session, date, closeTime } : null;
}

export function verifyHoldingDailyClose(
  history: HoldingDailyHistory | undefined,
  quote: HoldingLevelQuote | null,
  market: StockMarket,
  now = new Date(),
): boolean {
  const session = dailyReviewSession(market, now);
  return !!session && closeFromIndependentBars(history, quote, session, market);
}

function usableQuote(quote: HoldingLevelQuote, session: EquitySession, market: StockMarket): boolean {
  if (quote.date !== session.date || quote.quoteRefreshFailed || !quote.price || !Number.isFinite(quote.price) || quote.price <= 0) return false;
  const time = quoteClock(quote);
  if (time < "09:30:00" || !quoteWasObserved(quote, market, time) || `${quote.date} ${time}` > `${session.localDate} ${session.localTime}`) return false;
  if (time >= session.closeTime) return isObservedRegularClose(quote, market, { date: session.localDate, time: session.localTime });
  if (session.date !== session.localDate || session.localTime < "09:30:00" || session.localTime >= session.closeTime) return false;
  const currentMinute = clockMinuteOfDay(session.localTime)!;
  const quoteMinute = clockMinuteOfDay(time)!;
  if (market === "US") return currentMinute - quoteMinute <= 20;
  return session.localTime > "11:30:00" && session.localTime < "13:00:00"
    ? time >= "11:28:00"
    : currentMinute - quoteMinute <= 2 || (session.localTime < "13:03:00" && session.localTime >= "13:00:00" && time >= "11:28:00");
}

function evaluateLevel(bar: DailyBar | undefined, side: "low" | "high", quote: HoldingLevelQuote | null, closed: boolean): Level | null {
  if (!bar) return null;
  const price = bar[side];
  const distancePct = quote?.price != null ? (quote.price / price - 1) * 100 : null;
  const crossed = (value: number) => side === "low" ? value < price : value > price;
  const position = quote?.price == null
    ? "现价数据不足"
    : quote.price === price
      ? "触及"
      : side === "low"
        ? crossed(quote.price) ? "低于" : "未跌破"
        : crossed(quote.price) ? "高于" : "未突破";
  const intradayExtreme = quote?.[side] ?? null;
  const crossing = quote?.price == null ? null : crossed(quote.price)
    ? closed ? "confirmed" : "intraday"
    : intradayExtreme != null && intradayExtreme > 0 && crossed(intradayExtreme) ? "recovered" : null;
  return { date: bar.date, price, distancePct, position, crossing };
}

function selectExtreme(bars: readonly (DailyBar | undefined)[], count: number, side: "low" | "high"): DailyBar | undefined {
  const window = bars.slice(0, count).filter((bar): bar is DailyBar => bar !== undefined);
  if (window.length !== count) return undefined;
  return window.reduce((selected, bar) =>
    (side === "low" ? bar.low < selected.low : bar.high > selected.high) ? bar : selected);
}

export function buildHoldingDailyLevels(
  history: HoldingDailyHistory | undefined,
  quote: HoldingLevelQuote,
  market: StockMarket,
  now = new Date(),
  minimumVolumeRatio?: number,
) {
  const session = getHoldingDailySession(market, now);
  const closed = !!session && closeFromIndependentBars(history, quote, session, market);
  const currentQuote = session && (closed || usableQuote(quote, session, market)) ? quote : null;
  const afterUSClose = market === "US" && session
    && (session.localDate > session.date || session.localTime >= session.closeTime);
  const conflict = afterUSClose && !closed && reviewUSCloseEvidence(history, quote, session.date, session.closeTime,
    session.localDate + " " + session.localTime)?.conflict;
  const bars = session && history?.priceBasis === "不复权"
    ? previousEquitySessions(market, session.date, 20).map((date) => {
      const closeTime = equitySessionClose(market, date);
      if (market === "US" && disputedUSClose(history, date)) return undefined;
      return closeTime && history.observedAt >= `${date} ${closeTime}` ? history.bars.get(date) : undefined;
    })
    : [];
  const current = session ? history?.bars.get(session.date) : undefined;
  const previous = bars[0];
  const event = currentQuote?.priceReview?.action ?? history?.actions?.find(item => item.date === session?.date);
  const eventReference = event && previous && event.date === session?.date ? (previous.close - event.cash) / event.ratio : null;
  const eventFactor = eventReference && eventReference > 0 && previous?.factor
    ? previous.factor * eventReference / previous.close : undefined;
  const currentFactor = current?.factor ?? (session && history?.liveContext?.date === session.date ? history.liveContext.factor : undefined)
    ?? (!current ? eventFactor : undefined);
  const factor = currentFactor ?? previous?.factor;
  // Rebase each historical raw OHLC to the evaluation date's forward-adjusted
  // scale, expressed in the same units as the live raw quote.
  const comparableBars = factor ? bars.map((bar) => {
    if (!bar?.factor) return undefined;
    const scale = factor / bar.factor;
    return { ...bar, low: bar.low * scale, high: bar.high * scale };
  }) : bars;
  const exRights = currentFactor != null && previous?.factor != null && currentFactor !== previous.factor;
  const previousCloseMismatch = currentQuote?.previousClose != null && previous
    && Math.abs(currentQuote.previousClose - previous.close) > 0.0101;
  const matchedEvent = eventReference && previous && currentFactor && previous.factor && currentQuote?.previousClose
    && Math.abs(eventReference - previous.close * currentFactor / previous.factor) < 0.0001
    && (!previousCloseMismatch || Math.abs(currentQuote.previousClose - eventReference) <= 0.0101);
  const unresolved = history?.unverifiedDates?.some(date => session && date <= session.date && date >= (bars.at(-1)?.date ?? ""));
  const priceIssue = conflict ? "收盘价冲突，暂停关键位判断"
    : afterUSClose && !closed ? "收盘报价与原始日 K 待核验"
    : !currentQuote ? "报价时点或成交量待核验"
    : unresolved || currentQuote.priceReview?.issue || ((event || exRights || previousCloseMismatch) && !matchedEvent) ? "除权或昨收口径待核实"
    : currentQuote.previousClose == null || (market === "CN" && (!currentFactor || !previous?.factor)) ? "复权口径待核实" : "";
  const comparisonQuote = priceIssue ? null : currentQuote;
  const previousLow = evaluateLevel(comparableBars[0], "low", comparisonQuote, closed);
  const low10 = evaluateLevel(selectExtreme(comparableBars, 10, "low"), "low", comparisonQuote, closed);
  const high20 = evaluateLevel(selectExtreme(comparableBars, 20, "high"), "high", comparisonQuote, closed);
  const volume = compareDailyVolume(bars, current, closed, minimumVolumeRatio);
  const confirmedHigh = high20?.crossing === "confirmed";
  const highConclusion = confirmedHigh
    ? volume.state === "met" ? "放量突破"
      : volume.state === "below" ? "收盘站上，量能不足"
        : volume.state === "unverified" ? "收盘站上，量能未核实"
          : "收盘站上"
    : "";
  return {
    session,
    closed,
    comparisonQuote,
    priceIssue,
    levelBasis: factor ? "前复权折算至报价单位" : history?.priceBasis === "不复权" ? "不复权" : "复权口径待核验",
    historyCount: bars.filter(Boolean).length,
    previousLow,
    low10,
    high20,
    volume,
    highConclusion,
  };
}

export const holdingLevelOptions = [
  { key: "previousLow", label: "前一交易日低点" },
  { key: "low10", label: "前 10 日低点" },
  { key: "high20", label: "前 20 日高点" },
] as const;

export type HoldingLevelKey = (typeof holdingLevelOptions)[number]["key"];

export function isNearHoldingLevel(distance: number | null | undefined) {
  return distance != null && Math.abs(distance) <= 2 + 1e-9;
}


function compareDailyVolume(
  history: readonly (DailyBar | undefined)[], current: DailyBar | undefined, closed: boolean, minimum?: number,
) {
  const samples = history.flatMap((bar) => bar?.volume && Number.isFinite(bar.volume) && bar.volume > 0 ? [bar] : []);
  const sampleCount = samples.length;
  const empty = { state: "unverified" as const, ratio: null, sampleCount };
  if (!closed) return { ...empty, reason: "当日 K 线未定稿" };
  if (!current?.volume || !Number.isFinite(current.volume) || current.volume <= 0) return { ...empty, reason: "当日成交量缺失" };
  if (sampleCount !== 20) return { ...empty, reason: "前 20 个交易日缺有效成交量，可能停牌或缺数" };
  if (current.factor != null && samples.some((bar) => bar.factor == null || bar.factor !== current.factor)) {
    return { ...empty, reason: "复权因子变化或不全，历史股数口径待核实" };
  }
  const average = samples.reduce((sum, bar) => sum + bar.volume!, 0) / 20;
  const ratio = current.volume / average;
  if (!Number.isFinite(ratio)) return { ...empty, reason: "成交量基准无效" };
  if (!current.factor) return { ...empty, ratio, reason: "原始成交量倍数，股数口径待核实" };
  if (minimum == null || !Number.isFinite(minimum) || minimum <= 0) {
    return { state: "no-rule" as const, ratio, sampleCount, reason: "现有持仓规则未定义 20 日均量阈值" };
  }
  const state = ratio >= minimum ? "met" as const : "below" as const;
  return { state, ratio, sampleCount, reason: `规则阈值 ${minimum} 倍` };
}
