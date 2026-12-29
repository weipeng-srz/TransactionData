import { equitySessionClose, isObservedRegularClose } from "./equitySessions.ts";
import { dailyReviewSession, readHoldingDailyHistory, retainUSHistoryEvidence, verifyHoldingDailyClose,
  type HoldingDailyHistory, type HoldingLevelQuote } from "./holdingDailyLevels.ts";
import { parseMarketCsv, type Candle } from "./market.ts";
import { exchangeClock } from "./quoteEvidence.ts";
import { createRequestDeadline } from "./requestDeadline.ts";
import type { StockMarket } from "./security.ts";
import { disputedUSClose, reviewUSCloseEvidence } from "./usCloseEvidence.ts";

// A later failed poll cannot certify a close or erase an observed disagreement.
// Compare the original regular print with the raw bar on that print's own date,
// even after the next trading session opens.
function conflictingCnClose(
  history: HoldingDailyHistory | undefined, quote: HoldingLevelQuote | null, now: Date,
) {
  if (!quote?.date || !history || history.priceBasis !== "不复权" || history.covered === false
    || (history.code && quote.code && history.code !== quote.code) || history.dataAt < quote.date) return;
  const close = equitySessionClose("CN", quote.date);
  const bar = history.bars.get(quote.date);
  const price = quote.price ?? quote.priceReview?.price;
  if (!close || !bar || bar.date !== quote.date || !price || !Number.isFinite(bar.close) || bar.close <= 0
    || !Number.isFinite(bar.volume) || (bar.volume ?? 0) <= 0 || !Number.isFinite(quote.volume) || (quote.volume ?? 0) <= 0
    || Math.abs(price - bar.close) < 0.00011 || !(Date.parse(quote.fetchedAt ?? "") <= now.getTime())
    || (quote.time > close && Date.parse(quote.minuteFetchedAt ?? "") > now.getTime())) return;
  const clock = exchangeClock("CN", now);
  if (!history.observedAt || history.observedAt < quote.date + " " + close
    || history.observedAt > clock.date + " " + clock.time
    || !isObservedRegularClose({ ...quote, price, quoteRefreshFailed: false }, "CN", clock)) return;
  return { date: quote.date, price, close: bar.close };
}

export function reviewDailyClose(
  history: HoldingDailyHistory | undefined, quote: HoldingLevelQuote | null, market: StockMarket, now = new Date(),
) {
  const session = dailyReviewSession(market, now);
  const target = session ? `${session.date} ${session.closeTime}` : "";
  const postClose = Boolean(session && `${session.localDate} ${session.localTime}` >= target);
  // A direct disagreement between two comparable quotes is stronger than a
  // daily bar that happens to agree with one of them, even for valuation.
  if (quote?.crossCheck?.status === "conflict") {
    return { date: session?.date ?? "", postClose, verified: false, conflict: true, conflictDate: quote.date,
      pendingUSClose: market === "US" && postClose, evidence: undefined,
      reason: quote.crossCheck.detail || "多源报价冲突，暂停估值与信号" };
  }
  const verified = postClose && verifyHoldingDailyClose(history, quote, market, now);
  const asOf = session ? session.localDate + " " + session.localTime : "";
  const previous = quote?.date || history?.dataAt;
  const previousClose = market === "US" && session && previous && previous < session.date && equitySessionClose("US", previous);
  // Opening another session must not unblock a retained, disputed quote.
  const prior = previous && previousClose ? reviewUSCloseEvidence(history, quote, previous, previousClose, asOf) : undefined;
  const evidence = prior?.conflict ? prior : market === "US" && session
    ? reviewUSCloseEvidence(history, quote, session.date, session.closeTime, asOf) : undefined;
  const cnPriceConflict = market === "CN" && !verified ? conflictingCnClose(history, quote, now) : undefined;
  const reason = !session ? "交易日历待补充"
    : cnPriceConflict ? `${cnPriceConflict.date} 收盘价冲突 · ${quote?.source} 报价 ${cnPriceConflict.price} 元 · ${history?.source} 原始日 K 收盘 ${cnPriceConflict.close} 元`
    : evidence?.valuationOnly ? "日 K 收盘价冲突，暂停收益定稿和破位与突破判断"
    : evidence?.conflict ? "收盘价冲突，暂停破位与突破判断"
    : !postClose ? `常规时段尚未收盘（${session.closeTime.slice(0, 5)}）`
    : verified && evidence?.independentClose ? "收盘后独立记录已核对开高低收，常规末笔早于收盘"
    : verified && evidence?.rounded ? "开高低收在日 K 来源精度内相符，估值采用常规收盘报价"
    : verified && evidence ? (evidence.official ? "官方收盘价与报价、原始日 K 一致" : "常规报价与原始日 K 开高低收一致")
    : verified ? market === "CN" && quote && quote.time > "15:00:00"
      ? "15:00 分钟收价与后续报价一致，独立原始日 K 开高低收已核对"
      : "收盘报价与独立日 K 开高低收一致"
    : !history?.bars.has(session.date) ? "缺少当日完整日 K"
    : history.priceBasis !== "不复权" ? "缺少可比的原始日 K"
    : !history.observedAt || history.observedAt < target ? "等待收盘后采集的日 K"
    : !quote || quote.quoteRefreshFailed || quote.date !== session.date || !isObservedRegularClose(quote, market, exchangeClock(market, now))
      ? `等待独立的 ${session.closeTime.slice(0, 5)} 常规收盘报价`
    : !(quote.volume && quote.volume > 0) ? "收盘报价缺有效成交量"
    : "开高低收或采集时点未通过核验";
  const conflictDate = cnPriceConflict?.date ?? (evidence?.conflict ? evidence.date : undefined);
  const conflict = Boolean(conflictDate);
  const pendingUSClose = market === "US" && postClose && !verified
    && (quote?.date === session?.date || history?.dataAt === session?.date);
  // A pair of equal regular closes can price a holding. The Tencent scale
  // evidence never attests to the separate raw daily bar, returns or signals.
  const check = quote?.crossCheck;
  const rounding = market === "US" && postClose && !conflict && quote?.date === session?.date
    && !quote?.quoteRefreshFailed && check?.status === "matched" && check.settlement?.ohlc === "rounding-candidate";
  const precision = rounding ? "新浪与腾讯收盘价一致，开高低存在舍入候选"
    + (verified ? "，另经原始日 K 核验" : "，仅供估值") + " · " : "";
  return { date: session?.date ?? "", postClose, verified, conflict, conflictDate, pendingUSClose, evidence,
    reason: precision + (evidence ? reason + " · " + evidence.detail : reason) };
}

// Only the last opened session can require a live close quote. Never promote a
// cached intraday tail to a final historical bar solely because midnight passed.
export function reviewedDailyBars(
  candles: Candle[], history: HoldingDailyHistory | undefined, market: StockMarket, review: ReturnType<typeof reviewDailyClose>,
) {
  if (review.conflictDate || history) {
    const disputed = (bar: Candle) => bar.date === review.conflictDate
      || equitySessionClose(market, bar.date) === null
      || (history?.covered && bar.date <= history.dataAt && !history.bars.has(bar.date))
      || (market === "US" && !(review.verified && bar.date === review.date) && disputedUSClose(history, bar.date));
    if (candles.some(disputed)) candles = candles.map(bar => disputed(bar) ? { ...bar, provisional: true } : bar);
  }
  const last = candles.at(-1);
  if (!last || last.provisional) return candles;
  const close = equitySessionClose(market, last.date);
  const confirmed = review.date && close && (last.date === review.date
    ? review.verified
    : last.date < review.date && history?.bars.has(last.date) && history.observedAt >= `${last.date} ${close}`);
  return confirmed ? candles : [...candles.slice(0, -1), { ...last, provisional: true }];
}

// Request once as soon as a pre-close snapshot crosses the exchange close,
// then back off if a provider is late. No overnight polling on closed days.
export function dailyRefreshDue(
  market: StockMarket, requestedAt: number, verifiedDate: string, now = new Date(), includeIntraday = false,
) {
  const session = dailyReviewSession(market, now);
  if (!session || !Number.isFinite(requestedAt) || session.date === verifiedDate || requestedAt > now.getTime()) return false;
  const { date, closeTime, localDate, localTime } = session;
  const last = exchangeClock(market, new Date(requestedAt));
  const age = now.getTime() - requestedAt;
  if (date === localDate && localTime < closeTime) return includeIntraday && age >= 15 * 60_000;
  if (`${last.date} ${last.time}` < `${date} ${closeTime}`) return true;
  if (date !== localDate) return false;
  const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
  const elapsed = minutes(localTime) - minutes(closeTime);
  return age >= (elapsed < 10 ? 1 : elapsed < 60 ? 5 : 30) * 60_000;
}

// Revalidate against original OHLC rows. A chart merged with the quote itself
// cannot independently attest to its own close.
export async function refreshStockDailyHistory(
  code: string, market: StockMarket, previous: HoldingDailyHistory, signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  const endpoint = market === "US" ? "/api/us-stock-data" : "/api/local-stock-data";
  const payload = { code, days: 1250, ...(market === "CN" ? { kind: "stock" } : {}) };
  const deadline = createRequestDeadline(signal, 15_000);
  try {
    const csv = await deadline.run(async () => {
      const response = await request(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", "X-TrendSight-Snapshot": "shared" },
        body: JSON.stringify(payload), signal: deadline.signal, cache: "no-store",
      });
      if (!response.ok) throw new Error("日 K 复核请求失败");
      return response.text();
    });
    deadline.signal.throwIfAborted();
    let dataset: ReturnType<typeof parseMarketCsv>;
    try {
      dataset = parseMarketCsv(csv);
    } catch (cause) {
      throw new Error("日 K 复核未取得完整行情", { cause });
    }
    if (dataset.codes.length !== 1 || dataset.codes[0] !== code) throw new Error("日 K 复核证券不匹配");
    const current = readHoldingDailyHistory(dataset, code, market, previous.source, new Date().toISOString(), csv);
    const history = market === "US" ? retainUSHistoryEvidence(previous, current) : current;
    if (history.adjustmentGap) throw new Error("已知权益事件缺少最新复权因子，保留上次可比日 K");
    if (!history.dataAt || !history.bars.has(history.dataAt) || history.bars.size < previous.bars.size || history.priceBasis !== "不复权"
        || history.dataAt < previous.dataAt || !history.observedAt || history.observedAt < previous.observedAt) {
      throw new Error("日 K 复核未取得更新的完整行情");
    }
    return { dataset, history, csv, endpoint, payload };
  } finally {
    deadline.dispose();
  }
}
