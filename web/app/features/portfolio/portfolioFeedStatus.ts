import { clockMinuteOfDay, cnMinuteBarWindow, cnTradingMinuteOffset } from "../../lib/cnTradingSession.ts";
import { equitySessionClose, equitySessionLabel, isObservedRegularClose, previousEquitySessions } from "../../lib/equitySessions.ts";
import { dailyReviewSession } from "../../lib/holdingDailyLevels.ts";
import { reviewDailyClose } from "../../lib/dailyCloseReview.ts";
import { buildQuoteCoverage, describeQuote, exchangeClock, hasQuotePrice } from "../../lib/quoteEvidence.ts";
import { marketOf, type StockMarket } from "../../lib/security.ts";
import type { WatchlistStock } from "../../lib/watchlist.ts";
import type { PortfolioQuote } from "./types.ts";
import { portfolioCloseView } from "./portfolioClose.ts";
import { usMinuteDisplaySource, usMinuteSources } from "../../lib/usMinuteSession.ts";
import { minuteIssueText } from "../../lib/minuteQuality.ts";

type FeedState = "loading" | "failed" | "not-covered" | "delayed" | "empty" | "ready" | "pending" | "close" | "unavailable" | "insufficient";

type FeedStatus = {
  state: FeedState;
  label: string;
  dataTime: string;
  updatedAt: string;
  source: string;
  tradeDate: string;
  session: string;
  finality: string;
};

export function describePortfolioFeeds(quote: PortfolioQuote | undefined, market: StockMarket, now = new Date()) {
  const session = dailyReviewSession(market, now);
  const zone = market === "CN" ? "北京时间" : "美东时间";
  const clock = exchangeClock(market, now);
  const evidence = describeQuote(quote, market, session?.date ?? "", now);
  const regulationClose = quote && isObservedRegularClose(quote, market, clock);
  const quoteLoading = !quote || quote.realtimeFetch === "loading" || quote.status === "idle"
    || (quote.status === "loading" && !quote.fetchedAt);
  const quoteFailed = quote?.realtimeFetch === "error" || quote?.quoteRefreshFailed;
  const quoteMinute = market === "US" ? clockMinuteOfDay(quote?.time || "") : null;
  const lateUsQuote = session?.date === clock.date && quoteMinute != null && !regulationClose
    && (clockMinuteOfDay(clock.time) ?? 0) - quoteMinute > 20 && clock.time >= "09:30:00";
  let quoteStatus: FeedStatus = {
    state: "ready", label: evidence.label, dataTime: quote?.date ? evidence.stamp : "", updatedAt: quote?.lastQuoteSuccess ?? quote?.fetchedAt ?? "", source: evidence.source,
    tradeDate: quote?.date || "", session: quote?.time ? equitySessionLabel(market, quote.date, quote.time) : "时段待核验",
    finality: regulationClose ? "已观测收盘报价" : "收盘报价未核验",
  };
  if (quoteFailed) quoteStatus = { ...quoteStatus, state: "failed", label: quoteStatus.dataTime ? "报价拉取失败 · 保留旧值" : "报价拉取失败" };
  else if (quoteLoading) quoteStatus = { ...quoteStatus, state: "loading", label: "报价加载中" };
  else if (regulationClose && quote?.date === session?.date && evidence.kind !== "stale") quoteStatus = { ...quoteStatus, state: "close", label: "收盘报价已到" };
  else if (quote?.quoteKind === "daily-close" || quote?.quoteKind === "daily-bar") quoteStatus = { ...quoteStatus, state: "delayed", label: "日 K 回退报价" };
  else if (evidence.kind === "stale" || lateUsQuote) quoteStatus = { ...quoteStatus, state: "delayed", label: "报价延迟" };
  else if (evidence.kind === "delayed") quoteStatus = { ...quoteStatus, state: "delayed", label: "延时报价" };
  else if (evidence.kind === "missing" || evidence.kind === "unverified") quoteStatus = { ...quoteStatus, state: "unavailable" };

  const minute = quote?.minuteSignals;
  const minuteFetch = quote?.minuteFetch;
  const cnWindow = market === "CN" && minute?.count && equitySessionClose(market, minute.date)
    ? cnMinuteBarWindow(minute.lastTime) : null;
  let minuteStatus: FeedStatus = {
    state: "loading", label: "分钟 K 加载中",
    dataTime: minute?.count ? `${minute.date} ${minute.lastTime} · ${zone}` : "",
    updatedAt: quote?.lastMinuteSuccess || (minute?.minuteIssue ? "" : minute?.minuteFetchedAt || minute?.observedAt || ""), source: minute?.source || minuteFetch?.source || "",
    tradeDate: minute?.date || "",
    session: cnWindow ? `${cnWindow.interval} ${cnWindow.auction ? "收盘集合竞价" : "连续竞价"}`
      : minute?.count ? equitySessionLabel(market, minute.date, minute.lastTime) : "时段待核验",
    finality: minute?.closed ? "尾根已确认" : minute?.count ? "尾根未定稿" : "无可定稿数据",
  };
  const cnOffset = cnTradingMinuteOffset(clock.time) ?? (clock.time > "11:30:00" && clock.time < "13:00:00" ? 120 : null);
  const minuteOffset = market === "US" ? clockMinuteOfDay(minute?.lastTime ?? "") : cnTradingMinuteOffset(minute?.lastTime ?? "");
  const currentOffset = market === "US" ? clockMinuteOfDay(clock.time) : cnOffset;
  const knownUS = usMinuteDisplaySource(minute?.source) || usMinuteDisplaySource(minuteFetch?.source) || minuteFetch?.source === usMinuteSources.unavailable;
  const outsideToday = clock.time < "09:30:00" && Boolean(equitySessionClose(market, clock.date));
  const previousIssue = minuteFetch && minuteFetch.status !== "ready" && minute?.date === session?.date;
  if ((market === "US" && !knownUS && !quoteFailed && minuteFetch?.status !== "error") || (outsideToday && !previousIssue)) minuteStatus = { ...minuteStatus, state: "not-covered", label: market === "US" && !knownUS ? "分钟信号未覆盖" : "当前时段未覆盖分钟信号" };
  else if (minuteFetch?.status === "error" || (!minuteFetch && quoteFailed)) minuteStatus = { ...minuteStatus, state: "failed", label: minuteStatus.dataTime ? "分钟 K 拉取失败 · 保留旧值" : "分钟 K 拉取失败" };
  else if (minuteFetch?.status === "empty") minuteStatus = { ...minuteStatus, state: minute?.count ? "delayed" : "unavailable",
    label: minute?.count ? "分钟 K 延迟，保留旧值" : "本次未取得分钟 K" };
  else if (minuteFetch && minuteFetch.status !== "ready") {
    minuteStatus = { ...minuteStatus, state: ["gap", "no-trade", "supplemented"].includes(minuteFetch.status) ? "insufficient" : "delayed",
      label: [minuteIssueText(minuteFetch.status, market), minuteFetch.coverage, minute?.count && !minute.minuteIssue ? "保留旧值" : ""].filter(Boolean).join(" · ") };
  } else if (minute?.count && session && (minute.date < session.date
    || (clock.date === session.date && !minute.closed && currentOffset != null && (minuteOffset == null || currentOffset - minuteOffset > 2))
    || (clock.date === session.date && session.localTime > session.closeTime && !minute.closed))) {
    minuteStatus = { ...minuteStatus, state: "delayed", label: "分钟 K 延迟或待核验" };
  } else if (minute?.count) minuteStatus = { ...minuteStatus, state: minute.closed ? "close" : "ready", label: minute.closed ? "分钟 K 已确认至收盘" : "分钟 K 已更新" };
  if ((minuteFetch && minuteFetch.status !== "ready") || minuteStatus.state === "failed") {
    const reason = minuteFetch?.source === usMinuteSources.supplemented ? "双源补缺仅供查看"
      : minute?.minuteIssue === "no-trade" ? "有量分钟不连续" : minute?.count ? "快照已过期" : "无可定稿数据";
    minuteStatus.finality = reason + " · 暂停分钟 B/S 判断";
  }

  const view = quote && portfolioCloseView(quote, market, now);
  const history = view?.dailyHistory;
  const review = reviewDailyClose(history, view ?? null, market, now);
  const retained = view?.retainedClose && (review.verified || review.evidence?.valuationOnly) ? view.retainedClose : undefined;
  if (review.verified && review.evidence?.minuteDiffers && minuteFetch?.status === "ready") {
    minuteStatus = { ...minuteStatus, state: "pending", label: "末分钟与常规收盘价不同", finality: "仅分钟末根待核验" };
  }
  let dailyStatus: FeedStatus = {
    state: "loading", label: "日 K 加载中", dataTime: history?.dataAt || "",
    updatedAt: quote?.lastDailySuccess || history?.updatedAt || "", source: history?.source || "",
    tradeDate: history?.dataAt || "", session: history?.dataAt ? "常规会话（日 K）" : "时段待核验",
    finality: "当日 K 定稿待核验",
  };
  if (quote?.dailyFetch === "error") dailyStatus = { ...dailyStatus, state: "failed", label: history?.dataAt ? "日 K 拉取失败 · 保留旧值" : "日 K 拉取失败" };
  else if (quote?.dailyFetch === "delayed") dailyStatus = { ...dailyStatus, state: "delayed", label: "日 K 延迟，保留旧值" };
  else if (quote?.dailyFetch === "ready" || history?.dataAt) {
    const expectedPrior = session && previousEquitySessions(market, session.date, 1)[0];
    if (!history || history.covered === false) dailyStatus = { ...dailyStatus, state: "not-covered", label: "日 K 未覆盖" };
    else if (!history.dataAt) dailyStatus = { ...dailyStatus, state: "insufficient", label: "日 K 样本不足" };
    else if (expectedPrior && history.dataAt < expectedPrior) dailyStatus = { ...dailyStatus, state: "delayed", label: "日 K 延迟 · 显示历史" };
    else if (!review.verified) dailyStatus = { ...dailyStatus, state: "pending", label: "当日 K 线未定稿", finality: review.reason };
    else dailyStatus = { ...dailyStatus, state: "close", label: "日 K 已定稿", finality: review.reason };
  }
  if (review.verified && review.evidence?.independentClose) {
    quoteStatus = { ...quoteStatus, state: "close", label: "独立收盘已核对", finality: review.reason };
  }
  if (review.conflict) {
    quoteStatus = review.evidence?.valuationOnly
      ? { ...quoteStatus, state: "close", label: review.evidence.official ? "官方核对 · 仅估值" : "公开核对 · 仅估值", finality: review.reason }
      : { ...quoteStatus, state: "unavailable", label: quote?.crossCheck?.status === "conflict" ? "多源报价冲突" : "收盘价冲突", finality: review.reason };
    dailyStatus = { ...dailyStatus, state: "pending", label: "日 K 未定稿", finality: review.reason };
  }
  if ((quoteFailed || quote?.dailyFetch === "error" || quote?.dailyFetch === "delayed" || quote?.dailyHistoryRetained)
    && minuteFetch?.status === "ready") {
    minuteStatus = { ...minuteStatus, finality: "报价或日 K 待恢复 · 暂停分钟 B/S 判断" };
  }
  if ((review.conflict || review.pendingUSClose) && minuteFetch?.status === "ready" && minuteStatus.state !== "not-covered") {
    minuteStatus = { ...minuteStatus, state: "pending", label: "分钟 B/S 暂停",
      finality: quote?.crossCheck?.status === "conflict" ? "等待多源报价核验" : "等待收盘价核验" };
  }
  if (retained) {
    const at = exchangeClock(market, new Date(retained.at));
    const reason = `${retained.reason} · 沿用 ${at.date} ${at.time} ${zone} 的核验结果`;
    dailyStatus = { ...dailyStatus, ...(review.verified ? { state: "close" as const, label: "日 K 已定稿 · 沿用核验" } : {}),
      finality: reason + " · " + review.reason, updatedAt: history?.updatedAt ?? "" };
    minuteStatus = { ...minuteStatus, finality: "沿用收盘核验，暂停新增分钟判断" };
  }
  const waitingForClose = Boolean(session && !review.postClose && !review.conflict
    && dailyStatus.state === "pending" && !quote?.dailyHistoryRetained && quote?.dailyFetch === "ready");
  return { quote: quoteStatus, minute: minuteStatus, daily: dailyStatus, retained, waitingForClose };
}

export type PortfolioRetryTarget = "daily" | "realtime";

// Count the last successful acquisition of each feed separately from close verification.
// A retained cache or a daily fallback price must not mask a failed network request.
export function portfolioFeedAvailability(quote: PortfolioQuote | undefined, feeds: ReturnType<typeof describePortfolioFeeds>) {
  const history = quote?.dailyHistory;
  const direct = quote?.realtimeFetch === "ready" && !quote.quoteRefreshFailed && quote.crossCheck?.status !== "conflict" && hasQuotePrice(quote)
    && quote.quoteKind !== "daily-close" && quote.quoteKind !== "daily-bar";
  const daily = quote?.dailyFetch === "ready" && !quote.dailyHistoryRetained && history?.covered !== false
    && !!history?.dataAt && history.bars.has(history.dataAt) && feeds.daily.state !== "delayed";
  const minute = quote?.minuteFetch?.status === "ready" && !!quote.minuteSignals?.count
    && !quote.minuteSignals.minuteIssue && feeds.minute.state !== "delayed";
  const retryDaily = !!quote?.dailyFetch && quote.dailyFetch !== "idle" && quote.dailyFetch !== "loading"
    && (!daily || (feeds.daily.state === "pending" && !feeds.waitingForClose));
  const retryRealtime = !!quote?.realtimeFetch && quote.realtimeFetch !== "loading"
    && (!direct || (!minute && feeds.minute.state !== "not-covered"));
  return { direct, daily, minute, retryDaily, retryRealtime };
}

export function summarizePortfolioFeeds(stocks: WatchlistStock[], quotes: Record<string, PortfolioQuote>, now = new Date()) {
  const { rows, dates } = buildQuoteCoverage(stocks, quotes, now);
  const items = rows.map(row => {
    const quote = quotes[row.key];
    const feeds = describePortfolioFeeds(quote, marketOf(row.stock), now);
    return { ...row, feeds, ...portfolioFeedAvailability(quote, feeds) };
  });
  return {
    items, dates,
    direct: items.filter(item => item.direct).length,
    daily: items.filter(item => item.daily).length,
    verified: items.filter(item => (item.daily || item.feeds.retained) && item.feeds.daily.state === "close").length,
    retained: items.filter(item => item.feeds.retained && item.feeds.daily.state === "close").length,
    minute: items.filter(item => item.minute).length,
    dailyFailed: items.filter(item => quotes[item.key]?.dailyFetch === "error").length,
    dailyLoading: items.filter(item => !quotes[item.key]?.dailyFetch || quotes[item.key].dailyFetch === "loading").length,
  };
}
