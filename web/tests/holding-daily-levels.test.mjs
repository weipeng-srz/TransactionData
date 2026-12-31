import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { createElement } from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { equitySessionClose, previousEquitySessions } from "../app/lib/equitySessions.ts";
import { buildHoldingDailyLevels, getHoldingDailySession, isNearHoldingLevel,
  readHoldingDailyHistory, verifyHoldingDailyClose } from "../app/lib/holdingDailyLevels.ts";
import { formatNumber, parseMarketCsv } from "../app/lib/market.ts";
import { writeCachedText } from "../app/lib/browserCache.ts";
import { readCachedPortfolioDailyHistory } from "../app/features/portfolio/cachedDailyHistory.ts";
import { formatUnitPrice, signedPercent } from "../app/features/portfolio/formatting.ts";
import { describePortfolioFeeds } from "../app/features/portfolio/portfolioFeedStatus.ts";

const target = "2026-12-07";
const code = "603629";
const referenceDates = previousEquitySessions("CN", target, 20);
const regularBar = { open: 67, high: 75, low: 66, close: 70 };
const targetBar = { open: 67, high: 74, low: 59, close: 62.89 };
const rawCsvHeader = "交易日期,成交时间,数据序号,股票代码,原始成交价格(元),前复权成交价格(元),成交量(股),数据级别";

function cnCsv(options = {}) {
  const { sampledAt = `${target}T07:01:00Z`, priceBasis = "前复权", excludedDate, targetBarIncluded = true } = options;
  const allDates = (targetBarIncluded ? [target, ...referenceDates] : referenceDates).filter((date) => date !== excludedDate);
  const metadata = [`#META,价格口径=${priceBasis},成交数据级别=HTTPS日K聚合行情,采集时间=${sampledAt}`];
  const contexts = allDates.map((date) => `#DAY,交易日期=${date},前复权因子=1.1`);
  const rows = allDates.flatMap((date) => {
    const bar = date === target ? targetBar
      : date === referenceDates[0] ? { ...regularBar, low: 65.15 }
      : date === referenceDates[5] ? { ...regularBar, low: 55.56 }
      : date === referenceDates[18] ? { ...regularBar, high: 81.35 }
      : regularBar;
    const prices = [bar.open, bar.high, bar.low, bar.close];
    return ["09:30:00", "10:30:00", "14:00:00", "15:00:00"].map((time, index) => [
      date, time, index + 1, code, prices[index], (prices[index] / 1.1).toFixed(4), 1000, "HTTPS日K聚合行情",
    ].join(","));
  });
  return ["\ufeff" + metadata[0], ...contexts, rawCsvHeader, ...rows].join("\n");
}

function fromCsv(options) {
  const csv = cnCsv(options);
  return readHoldingDailyHistory(parseMarketCsv(csv), code, "CN", "测试日 K", `${target}T07:20:00Z`, csv);
}

const closingQuote = {
  date: target, time: "15:00:00", price: targetBar.close, previousClose: 70,
  open: targetBar.open, high: targetBar.high, low: targetBar.low, volume: 10_000,
  fetchedAt: `${target}T07:00:03Z`, source: "测试报价",
};
const atClose = new Date(`${target}T07:20:00Z`);

test("separates the previous day's low from the prior 10-day low, on raw prices", () => {
  const history = fromCsv();
  assert.equal(history.priceBasis, "不复权");
  assert.equal(history.observedAt, `${target} 15:01:00`);
  const levels = buildHoldingDailyLevels(history, closingQuote, "CN", atClose);
  assert.equal(levels.session.date, target);
  assert.equal(levels.previousLow.price, 65.15);
  assert.equal(levels.previousLow.position, "低于");
  assert.equal(levels.previousLow.crossing, "confirmed");
  assert.equal(levels.low10.price, 55.56);
  assert.equal(levels.low10.position, "未跌破");
  assert.equal(levels.low10.crossing, null);
  assert.equal(levels.low10.date, referenceDates[5]);
  assert.ok(Math.abs(levels.low10.distancePct - (62.89 / 55.56 - 1) * 100) < 1e-9);
  assert.equal(levels.high20.price, 81.35);
  assert.equal(levels.high20.date, referenceDates[18]);
});

test("requires a separate same-day daily bar collected after close to confirm a breach", () => {
  const barFromBeforeClose = fromCsv({ sampledAt: `${target}T06:59:00Z` });
  assert.equal(verifyHoldingDailyClose(barFromBeforeClose, closingQuote, "CN", atClose), false);
  const pending = buildHoldingDailyLevels(barFromBeforeClose, closingQuote, "CN", atClose);
  assert.equal(pending.previousLow.crossing, "intraday");
  assert.equal(verifyHoldingDailyClose(fromCsv({ targetBarIncluded: false }), closingQuote, "CN", atClose), false);
  assert.equal(verifyHoldingDailyClose(fromCsv(), { ...closingQuote, high: 76 }, "CN", atClose), false);
  assert.equal(verifyHoldingDailyClose(fromCsv(), { ...closingQuote, volume: 0 }, "CN", atClose), false);
  assert.equal(verifyHoldingDailyClose(fromCsv(), { ...closingQuote, quoteKind: "daily-close" }, "CN", atClose), false);
  assert.equal(verifyHoldingDailyClose(fromCsv(), closingQuote, "CN", atClose), true);
});

test("tracks intraday crossings and recoveries without using the target bar", () => {
  const history = fromCsv({ sampledAt: `${target}T05:20:00Z` });
  const now = new Date(`${target}T05:20:00Z`);
  const quote = { ...closingQuote, time: "13:20:00", fetchedAt: now.toISOString(), price: 54, low: 53 };
  const crossed = buildHoldingDailyLevels(history, quote, "CN", now);
  assert.equal(crossed.low10.crossing, "intraday");
  const recovered = buildHoldingDailyLevels(history, { ...quote, price: 57 }, "CN", now);
  assert.equal(recovered.low10.crossing, "recovered");
  const edited = { ...history, bars: new Map(history.bars).set(target, { ...targetBar, high: 1000, low: 1 }) };
  assert.equal(buildHoldingDailyLevels(edited, quote, "CN", now).low10.price, 55.56);
  assert.equal(buildHoldingDailyLevels(edited, quote, "CN", now).high20.price, 81.35);
});

test("does not replace missing valid sessions, unknown-basis prices, or stale quotes", () => {
  const oldQuote = { ...closingQuote, date: referenceDates[0], fetchedAt: `${referenceDates[0]}T07:00:03Z` };
  const historyWithGap = fromCsv({ excludedDate: referenceDates[4] });
  const missing = buildHoldingDailyLevels(historyWithGap, closingQuote, "CN", atClose);
  assert.equal(missing.low10, null);
  assert.equal(missing.high20, null);
  assert.equal(missing.previousLow.price, 65.15);
  assert.equal(buildHoldingDailyLevels(fromCsv({ priceBasis: "后复权" }), closingQuote, "CN", atClose).previousLow, null);
  const old = buildHoldingDailyLevels(fromCsv(), oldQuote, "CN", atClose);
  assert.equal(old.previousLow.distancePct, null);
  assert.equal(old.previousLow.crossing, null);
  const noTrade = buildHoldingDailyLevels(fromCsv(), { ...closingQuote, volume: 0 }, "CN", atClose);
  assert.equal(noTrade.previousLow.distancePct, null);
});

test("changes the reference session across market-local dates, holidays, and U.S. early close", () => {
  const beforeOpen = buildHoldingDailyLevels(fromCsv(), closingQuote, "CN", new Date("2026-12-08T00:35:00Z"));
  assert.equal(beforeOpen.session.date, "2026-12-08");
  assert.equal(beforeOpen.previousLow.price, 59);
  assert.equal(beforeOpen.previousLow.distancePct, null);
  assert.equal(getHoldingDailySession("CN", new Date("2026-10-05T03:00:00Z")).date, "2026-09-30");
  assert.equal(getHoldingDailySession("CN", new Date("2026-10-10T03:00:00Z")).date, "2026-10-09");
  assert.equal(getHoldingDailySession("US", new Date("2026-11-27T04:30:00Z")).date, "2026-11-25");
  assert.equal(equitySessionClose("US", "2026-11-27"), "13:00:00");
  const session = getHoldingDailySession("US", new Date("2026-11-27T18:01:00Z"));
  assert.equal(session.localTime, "13:01:00");
  const data = { bars: new Map([[session.date, targetBar]]), priceBasis: "不复权", observedAt: `${session.date} 13:00:30` };
  const quote = { ...closingQuote, date: session.date, time: "13:00:00", fetchedAt: "2026-11-27T18:00:05Z" };
  assert.equal(verifyHoldingDailyClose(data, quote, "US", new Date("2026-11-27T18:01:00Z")), true);
});

test("holding page renders the verified detail-cache levels during a cold load and after an upstream failure", async (t) => {
  const memory = new Map();
  const globals = {
    window: { caches: {} }, location: { origin: "https://workbench.test" },
    caches: { open: async () => ({ put: (key, value) => memory.set(key.url, value), match: (key) => memory.get(key.url) }) },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key]; });
  }
  const sample = cnCsv({ sampledAt: `${target}T06:00:00Z`, targetBarIncluded: false });
  await writeCachedText("/api/local-stock-data", { code, days: 1250, kind: "stock" }, sample);
  const history = await readCachedPortfolioDailyHistory(code, "CN");
  assert.equal(history.bars.size, 20);
  assert.equal(await readCachedPortfolioDailyHistory("000001", "CN"), undefined);
  const date = new Date(`${target}T06:00:00Z`);
  const quote = { ...closingQuote, time: "14:00:00", fetchedAt: date.toISOString() };
  const source = readFileSync(new URL("../app/features/portfolio/HoldingDailyLevels.tsx", import.meta.url), "utf8");
  const transpiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  vm.runInNewContext(transpiled, { exports, require(name) {
    if (name === "react/jsx-runtime") return jsxRuntime;
    if (name.endsWith("/market")) return { formatNumber };
    if (name.endsWith("formatting")) return { formatUnitPrice, signedPercent };
    return { default: {} };
  } });
  const render = (status) => {
    const row = { ...quote, dailyHistory: history, dailyFetch: status, quoteRefreshFailed: status === "error" };
    return renderToStaticMarkup(createElement(exports.default, {
      history, levels: buildHoldingDailyLevels(history, row, "CN", date),
      daily: describePortfolioFeeds(row, "CN", date).daily, market: "CN", retained: true,
    }));
  };
  const cold = render("loading");
  assert.match(cold, /前 10 日低点.*55\.56.*形成于/);
  assert.match(cold, /前 20 日高点.*81\.35.*形成于/);
  assert.match(cold, /前复权折算至报价单位/);
  assert.doesNotMatch(cold, /样本不足|等待日 K|收盘确认/);
  const failed = render("error");
  assert.match(failed, /前 10 日低点.*55\.56.*现价待核验/);
  assert.match(failed, /采集 2026-12-07 14:00:00.*拉取失败，保留历史/);
});

test("level filters preserve signed distances and include both 2% boundaries", () => {
  const history = fromCsv();
  const at = new Date(`${target}T06:00:00Z`);
  const price = (value) => ({ ...closingQuote, time: "14:00:00", fetchedAt: at.toISOString(), price: value });
  for (const sign of [-1, 1]) {
    const quote = price(65.15 * (1 + sign * .02));
    const levels = buildHoldingDailyLevels(history, quote, "CN", at);
    assert.equal(Math.sign(levels.previousLow.distancePct), sign);
    assert.equal(isNearHoldingLevel(levels.previousLow.distancePct), true);
    assert.equal(isNearHoldingLevel(levels.low10.distancePct), false);
    assert.equal(isNearHoldingLevel(buildHoldingDailyLevels(history, price(65.15 * (1 + sign * .0201)), "CN", at).previousLow.distancePct), false);
  }
  assert.equal(isNearHoldingLevel(buildHoldingDailyLevels(undefined, price(65), "CN", at).previousLow?.distancePct), false);
  assert.equal(isNearHoldingLevel(buildHoldingDailyLevels(history, { ...price(65), quoteRefreshFailed: true }, "CN", at).previousLow.distancePct), false);
});

test("daily volume is an independent full-day comparison and price alone remains an intraday crossing", () => {
  const history = fromCsv();
  const bars = new Map(history.bars);
  bars.set(target, { ...bars.get(target), volume: 8_000 });
  const confirmed = { ...history, bars };
  const finalQuote = { ...closingQuote, volume: 8_000 };
  const daily = buildHoldingDailyLevels(confirmed, finalQuote, "CN", atClose).volume;
  assert.equal(daily.ratio, 2);
  assert.equal(daily.sampleCount, 20);
  const at = new Date(`${target}T06:00:00Z`);
  const crossing = { ...closingQuote, time: "14:00:00", fetchedAt: at.toISOString(), price: 83, high: 84 };
  assert.equal(buildHoldingDailyLevels(confirmed, crossing, "CN", at).high20.crossing, "intraday");
  assert.equal(buildHoldingDailyLevels(confirmed, crossing, "CN", at).volume.ratio, null);
});

const huashengDate = "2026-12-08";
const huashengSessions = previousEquitySessions("CN", huashengDate, 20);
const huashengFinal = { date: huashengDate, open: 28.68, high: 29.98, low: 28.65, close: 29.77, factor: 1.1 };
const huashengQuote = {
  date: huashengDate, time: "15:00:00", price: 29.77, previousClose: 28.6, volume: 50_000,
  open: huashengFinal.open, high: huashengFinal.high, low: huashengFinal.low,
  fetchedAt: huashengDate + "T07:01:00Z", source: "固定报价夹具",
};
const huashengClose = new Date(huashengDate + "T07:15:00Z");

function huashengHistory(volume) {
  const priorBars = huashengSessions.map((date, index) => [date, {
    date, open: 28.5, high: index === 8 ? 28.88 : 28.7, low: 28.01, close: 28.6, volume: 25_000, factor: 1.1,
  }]);
  return {
    bars: new Map([...priorBars, [huashengDate, { ...huashengFinal, volume }]]), priceBasis: "不复权",
    observedAt: huashengDate + " 15:03:00", dataAt: huashengDate, updatedAt: huashengDate + "T07:03:00Z", source: "固定日 K 夹具",
  };
}

test("12-08 华胜天成 requires completed daily K and separate volume evidence above the 28.88 high", () => {
  const noVolume = buildHoldingDailyLevels(huashengHistory(undefined), huashengQuote, "CN", huashengClose);
  assert.equal(noVolume.high20.price, 28.88);
  assert.equal(noVolume.high20.date, huashengSessions[8]);
  assert.ok(Math.abs(noVolume.high20.distancePct - (29.77 / 28.88 - 1) * 100) < 1e-8);
  assert.equal(noVolume.highConclusion, "收盘站上，量能未核实");
  assert.equal(noVolume.volume.ratio, null);
  assert.equal(noVolume.volume.reason, "当日成交量缺失");

  // A test rule exercises the gate. The shipped holdings view supplies no threshold.
  const complete = huashengHistory(50_000);
  const noRule = buildHoldingDailyLevels(complete, huashengQuote, "CN", huashengClose);
  assert.equal(noRule.volume.ratio, 2);
  assert.equal(noRule.volume.state, "no-rule");
  assert.equal(noRule.highConclusion, "收盘站上");
  const withRule = buildHoldingDailyLevels(complete, huashengQuote, "CN", huashengClose, 1.5);
  assert.equal(withRule.highConclusion, "放量突破");
  const below = buildHoldingDailyLevels(huashengHistory(30_000), huashengQuote, "CN", huashengClose, 1.5);
  assert.equal(below.highConclusion, "收盘站上，量能不足");
  const provisional = buildHoldingDailyLevels({ ...complete, observedAt: huashengDate + " 14:50:00" },
    huashengQuote, "CN", huashengClose, 1.5);
  assert.equal(provisional.high20.crossing, "intraday");
  assert.equal(provisional.highConclusion, "");
  assert.equal(provisional.volume.ratio, null);
});

test("missing or suspended samples and ex-rights cannot be mistaken for an eligible price-and-volume breakout", () => {
  const history = huashengHistory(50_000);
  const noTradeDate = huashengSessions[11];
  const noTrade = new Map(history.bars).set(noTradeDate, { ...history.bars.get(noTradeDate), volume: 0 });
  const volume = buildHoldingDailyLevels({ ...history, bars: noTrade }, huashengQuote, "CN", huashengClose, 1.5).volume;
  assert.equal(volume.sampleCount, 19);
  assert.equal(volume.ratio, null);
  const exRights = new Map(history.bars).set(huashengDate, { ...history.bars.get(huashengDate), factor: 1 });
  const ambiguous = buildHoldingDailyLevels({ ...history, bars: exRights }, huashengQuote, "CN", huashengClose, 1.5);
  assert.equal(ambiguous.priceIssue, "除权或昨收口径待核实");
  assert.equal(ambiguous.high20.crossing, null);
  assert.equal(ambiguous.high20.distancePct, null);
  assert.equal(ambiguous.highConclusion, "");
  assert.equal(ambiguous.volume.ratio, null);
  const previousSplit = huashengSessions[19];
  const adjusted = new Map(history.bars).set(previousSplit, { ...history.bars.get(previousSplit), high: 55, factor: 2.2 });
  const rebased = buildHoldingDailyLevels({ ...history, bars: adjusted }, huashengQuote, "CN", huashengClose);
  assert.equal(rebased.high20.price, 28.88);
  assert.equal(rebased.high20.crossing, "confirmed");
  assert.equal(rebased.highConclusion, "收盘站上，量能未核实");
  assert.equal(buildHoldingDailyLevels(history, { ...huashengQuote, previousClose: 25 }, "CN", huashengClose).high20.crossing, null);
});

test("shared calendar windows isolate callers, date keys and markets, including unknown years and early closes", () => {
  const day = "2026-11-27";
  assert.equal(equitySessionClose("US", day), "13:00:00");
  assert.equal(equitySessionClose("CN", day), "15:00:00");
  for (const invalid of ["2026-02-30", "2026-11-27T00:00:00Z", "9999-01-01", "__proto__", "constructor"]) {
    assert.equal(equitySessionClose("CN", invalid), undefined);
    assert.deepEqual(previousEquitySessions("US", invalid, 20), []);
  }
  const expected = ["2026-11-25", "2026-11-24", "2026-11-23"];
  const window = previousEquitySessions("US", day, 3);
  assert.deepEqual(window, expected);
  window.reverse().pop();
  assert.deepEqual(previousEquitySessions("CN", day, 1), ["2026-11-26"]);
  assert.deepEqual(previousEquitySessions("US", day, 1), expected.slice(0, 1));
  const larger = previousEquitySessions("US", day, 120);
  assert.deepEqual(larger.slice(0, 3), expected);
  larger.reverse().shift();
  previousEquitySessions("US", day, 20).fill("mutated");
  assert.deepEqual(previousEquitySessions("US", day, 3), expected);
  assert.deepEqual(previousEquitySessions("US", day, 0), []);
  assert.deepEqual(previousEquitySessions("US", day, -1), []);
  assert.deepEqual(previousEquitySessions("US", "2025-01-03", 99999), ["2025-01-02"]);
  for (const date of larger) previousEquitySessions("US", date, 20);
  assert.deepEqual(previousEquitySessions("US", day, 3), expected);
});
