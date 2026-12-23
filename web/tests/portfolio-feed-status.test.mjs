import assert from "node:assert/strict";
import test from "node:test";
import { describePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";

import { equitySessionLabel } from "../app/lib/equitySessions.ts";
import { applyPortfolioSnapshot } from "../app/features/portfolio/quoteSnapshot.ts";
import { buildHoldingRowEvidence, matchesHoldingFilter } from "../app/features/portfolio/holdingRowEvidence.ts";

const closeAt = new Date("2026-12-07T07:02:00.000Z");
const closeQuote = {
  status: "ready", realtimeFetch: "ready", dailyFetch: "ready",
  date: "2026-12-07", time: "15:00:00", price: 62.89, open: 65, high: 66, low: 62, volume: 12000,
  fetchedAt: "2026-12-07T07:01:00.000Z", source: "报价源",
  dailyHistory: { priceBasis: "不复权", dataAt: "2026-12-04", observedAt: "2026-12-07 14:45:00",
    updatedAt: "2026-12-07T06:50:00.000Z", source: "日 K 源", bars: new Map() },
};

test("separates initial A-share loading, uncovered US minutes, and pending daily finality", () => {
  const initial = describePortfolioFeeds(undefined, "CN", closeAt);
  assert.equal(initial.quote.label, "报价加载中");
  assert.equal(initial.minute.state, "loading");
  assert.equal(initial.daily.state, "loading");
  assert.equal(describePortfolioFeeds(undefined, "US", closeAt).minute.label, "分钟信号未覆盖");

  const { quote, minute, daily } = describePortfolioFeeds({
    ...closeQuote, minuteFetch: { status: "error", source: "分钟源", updatedAt: closeQuote.fetchedAt },
  }, "CN", closeAt);
  assert.equal(quote.label, "收盘报价已到");
  assert.equal(minute.label, "分钟 K 拉取失败");
  assert.equal(daily.label, "当日 K 线未定稿");
  assert.notEqual(quote.updatedAt, daily.updatedAt);
  assert.equal(daily.source, "日 K 源");
});

test("the 14:57 minute and an instantaneous quote at 14:57:00 belong to different CN sessions", () => {
  const now = new Date("2026-12-07T06:57:00Z");
  const feeds = describePortfolioFeeds({
    ...closeQuote, time: "14:57:00", fetchedAt: now.toISOString(),
    minuteSignals: { count: 1, date: closeQuote.date, lastTime: "14:57", closed: false },
  }, "CN", now);
  assert.equal(feeds.quote.session, "收盘集合竞价");
  assert.equal(feeds.minute.session, "14:56–14:57 连续竞价");
  assert.equal(feeds.minute.finality, "尾根未定稿");
});

test("requires post-close observation and matching daily OHLC before showing a finalized day", () => {
  const bars = new Map([[closeQuote.date, { open: 65, high: 66, low: 62, close: 62.89 }]]);
  const dailyHistory = { ...closeQuote.dailyHistory, dataAt: closeQuote.date, bars, observedAt: "2026-12-07 15:01:00" };
  const final = describePortfolioFeeds({ ...closeQuote, dailyHistory }, "CN", closeAt);
  assert.equal(final.daily.label, "日 K 已定稿");
  const oldCopy = describePortfolioFeeds({ ...closeQuote, dailyHistory: { ...dailyHistory, observedAt: "2026-12-07 14:59:30" } }, "CN", closeAt);
  assert.equal(oldCopy.daily.state, "pending");
});

test("reports distinct daily coverage states and retains the original data time on failure", () => {
  const uncovered = { ...closeQuote, dailyHistory: { ...closeQuote.dailyHistory, covered: false } };
  assert.equal(describePortfolioFeeds(uncovered, "CN", closeAt).daily.label, "日 K 未覆盖");
  const empty = { ...closeQuote, dailyHistory: { ...closeQuote.dailyHistory, covered: true, dataAt: "" } };
  assert.equal(describePortfolioFeeds(empty, "CN", closeAt).daily.label, "日 K 样本不足");
  const failed = describePortfolioFeeds({ ...closeQuote, realtimeFetch: "error", dailyFetch: "error" }, "CN", closeAt);
  assert.match(failed.quote.label, /保留旧值/);
  assert.match(failed.quote.dataTime, /2026-12-07 15:00:00/);
  assert.equal(failed.daily.dataTime, "2026-12-04");
  assert.match(failed.daily.label, /保留旧值/);
  const partial = describePortfolioFeeds({ ...closeQuote, dailyFetch: "loading", dailyHistoryRetained: true }, "CN", closeAt);
  assert.equal(partial.daily.label, "当日 K 线未定稿");
});
test("A-share lunch and U.S. after-hours/overnight retain exchange-local times without claiming a close", () => {
  const lunch = new Date("2026-12-07T04:15:00Z");
  const paused = describePortfolioFeeds({ ...closeQuote, time: "11:30:00", fetchedAt: lunch.toISOString() }, "CN", lunch);
  assert.equal(equitySessionLabel("CN", "2026-12-07", "12:15:00"), "午休");
  assert.equal(paused.quote.session, "连续竞价");
  assert.equal(paused.quote.state, "ready");
  const overnight = new Date("2026-12-08T06:00:01Z");
  const us = describePortfolioFeeds({ ...closeQuote, date: "2026-12-08", time: "01:00:00", fetchedAt: overnight.toISOString(), quoteKind: "delayed" }, "US", overnight);
  assert.equal(us.quote.session, "夜盘时段");
  assert.notEqual(us.quote.state, "close");
  assert.equal(equitySessionLabel("US", "2026-12-06", "21:00:00"), "夜盘时段");
  assert.equal(equitySessionLabel("US", "2026-12-07", "17:00:00"), "盘后");
  assert.equal(us.minute.state, "not-covered");
});

test("12-08 15:15 retains separately timestamped values for 中材科技、埃斯顿、融捷股份 and unfinalized bars", () => {
  const date = "2026-12-08";
  const now = new Date(date + "T07:15:00Z");
  const prior = {
    ...closeQuote, date, time: "14:40:00", fetchedAt: date + "T06:40:05Z",
    dailyHistory: { ...closeQuote.dailyHistory, dataAt: "2026-12-07", observedAt: "2026-12-07 15:01:00" },
    minuteSignals: {
      count: 2, date, lastTime: "14:41", closed: false, observedAt: date + "T06:41:10Z",
      source: "上次有效的分钟来源", records: [],
    },
  };
  const snapshot = {
    ...closeQuote, date, fetchedAt: date + "T07:10:00Z", source: "本次收盘报价源",
    minuteStatus: "error", minuteSource: "分钟查询失败的源", minuteCandles: [],
  };
  for (const code of ["002080", "002747"]) {
    const updated = applyPortfolioSnapshot(prior, { ...snapshot, code }, "CN");
    const feeds = describePortfolioFeeds(updated, "CN", now);
    assert.equal(feeds.quote.label, "收盘报价已到");
    assert.equal(feeds.quote.source, "本次收盘报价源");
    assert.equal(feeds.minute.label, "分钟 K 拉取失败 · 保留旧值");
    assert.equal(feeds.minute.updatedAt, prior.minuteSignals.observedAt);
    assert.equal(feeds.minute.source, "上次有效的分钟来源");
    assert.match(feeds.minute.dataTime, /14:41/);
    assert.equal(feeds.daily.label, "当日 K 线未定稿");
  }
  const updatedMinute = {
    ...snapshot, code: "002192", minuteStatus: "ready", minuteSource: "本次有效分钟 K",
    minuteCandles: ["14:59", "15:00"].map((time) => ({ time, close: closeQuote.price, open: 64, high: 66, low: 62, volume: 11, amount: 700 })),
  };
  const afterDailyError = applyPortfolioSnapshot({ ...prior, dailyFetch: "error" }, updatedMinute, "CN");
  const feeds = describePortfolioFeeds(afterDailyError, "CN", now);
  assert.equal(feeds.daily.label, "日 K 拉取失败 · 保留旧值");
  assert.equal(feeds.daily.dataTime, "2026-12-07");
  assert.equal(feeds.quote.label, "收盘报价已到");
  assert.equal(feeds.minute.label, "分钟 K 已确认至收盘");
  const minuteWithoutNewQuote = applyPortfolioSnapshot(prior, { ...updatedMinute, price: 0 }, "CN");
  assert.equal(minuteWithoutNewQuote.fetchedAt, prior.fetchedAt);
  assert.equal(minuteWithoutNewQuote.minuteSignals.lastTime, "15:00");
  const { code, minuteCandles, minuteSource, fetchedAt } = updatedMinute;
  const minuteOnly = applyPortfolioSnapshot(prior, { code, date, minuteCandles, minuteSource, fetchedAt,
    minuteStatus: "ready", quoteUnavailable: true }, "CN");
  assert.equal(minuteOnly.fetchedAt, prior.fetchedAt);
  assert.equal(minuteOnly.minuteSignals.lastTime, "15:00");
  assert.equal(minuteOnly.minuteSignals.closed, false);
  assert.equal(describePortfolioFeeds(minuteOnly, "CN", now).quote.label, "报价拉取失败 · 保留旧值");
  assert.equal(describePortfolioFeeds(afterDailyError, "US", now).minute.label, "分钟信号未覆盖");
  assert.equal(matchesHoldingFilter(buildHoldingRowEvidence(afterDailyError, "CN", undefined, now), "data"), true);
  assert.equal(matchesHoldingFilter(buildHoldingRowEvidence(afterDailyError, "CN", undefined, now), "recent"), false);
});
