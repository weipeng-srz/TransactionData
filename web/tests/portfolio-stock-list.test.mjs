import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as market from "../app/lib/market.ts";
import * as holdings from "../app/lib/holdings.ts";
import * as security from "../app/lib/security.ts";
import * as prediction from "../app/lib/portfolioPrediction.ts";
import * as quoteEvidence from "../app/lib/quoteEvidence.ts";
import * as presentation from "../app/lib/portfolioPresentation.ts";
import * as formatting from "../app/features/portfolio/formatting.ts";
import * as feedStatus from "../app/features/portfolio/portfolioFeedStatus.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { buildHoldingRowEvidence } from "../app/features/portfolio/holdingRowEvidence.ts";
import * as dailyLevels from "../app/lib/holdingDailyLevels.ts";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../app/features/portfolio/PortfolioStockList.tsx", import.meta.url), "utf8");
const dependencies = {
  "../../components/PriceReviewNote": { default: () => null, __esModule: true },
  "../../lib/market": market, "../../lib/holdings": holdings, "../../lib/security": security,
  "../../lib/portfolioPrediction": prediction, "../../lib/portfolioPresentation": presentation,
  "./formatting": formatting, "../../lib/quoteEvidence": quoteEvidence,
  "./portfolioFeedStatus": feedStatus, "../../lib/holdingDailyLevels": dailyLevels, "./HoldingDailyLevels": { default: () => null, __esModule: true },
  "./HoldingTurnoverComparison": { default: () => React.createElement("h4", {}, "同刻量能与同行"), __esModule: true },
  "./HoldingTurnoverMetric": { default: () => null, __esModule: true },
  "./PortfolioStockList.module.css": { __esModule: true, default: new Proxy({}, { get: (_, key) => key }) },
};
const sandbox = { exports: {}, require: (name) => dependencies[name] ?? require(name) };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText, sandbox);
const PortfolioStockList = sandbox.exports.default;
const stock = { code: "AAPL", name: "Apple", market: "US", currency: "USD", addedAt: "2026-10-08" };
const quote = {
  status: "ready", price: 110, previousClose: 112, time: "16:00:00", change: -2, changePct: -1.79, marketStatus: "已收盘", date: "2026-10-08", source: "test",
  error: "", candles: [{ key: "2026-10-08", open: 109, high: 112, low: 108, close: 110 }],
  high: 112, low: 108, volume: 1500, turnoverPct: 0.25,
  prediction: null, predictionStatus: "error", score: null,
  intent: { activeNetAmount: -20_000, basis: "level1", confidence: 72, label: "test", date: "2026-10-08" },
};
const props = {
  stocks: [stock], quotes: { "US:AAPL": quote }, holdings: { "US:AAPL": { shares: 10, cost: 100 } }, emptyQuote: quote,
  onOpen() {}, onOpenPrediction() {}, onEdit() {}, onRemove() {}, onRetry() {},
};

test("watchlist prioritizes predictions and capital while retaining position and quote details", () => {
  const html = renderToStaticMarkup(React.createElement(PortfolioStockList, { ...props, view: "watchlist" }));
  const [primary, detail] = html.split('<details class="rowDetails">');
  assert.match(primary, /资金净流（本币）/);
  assert.match(primary, /2026-10-08 16:00:00 · 美东时间 · test/);
  assert.match(primary, /流出 \$2\.00万/);
  assert.match(primary, /完整预测/);
  assert.match(primary, /aria-label="移除 Apple"/);
  assert.doesNotMatch(primary, /市值 \$1,100\.00/);
  assert.match(detail, /市值 \$1,100\.00/);
  assert.match(detail, /\+\$100\.00/);
  assert.match(detail, /2026-10-08 浮动盈亏 −\$20\.00/);
  assert.match(detail, /112\.00 \/ 108\.00/);
  assert.match(detail, /0\.25%/);
});

test("holdings prioritizes owned shares and independent PnL but retains the research controls", () => {
  const html = renderToStaticMarkup(React.createElement(PortfolioStockList, { ...props, view: "holdings" }));
  const [primary, detail] = html.split('<details class="rowDetails">');
  assert.match(primary, /市值 \$1,100\.00/);
  assert.match(primary, /\+\$100\.00/);
  assert.match(primary, /−\$20\.00/);
  assert.match(primary, /分钟信号未覆盖/);
  assert.doesNotMatch(primary, /完整预测|aria-label="移除/);
  assert.match(detail, /完整预测/);
  assert.match(detail, /主动买卖估算/);
  assert.match(detail, /近 1 日 K 线/);
  assert.match(detail, /报价明细/);
  assert.match(detail, /同刻量能与同行/);
});

test("row actions retain stock identity and route full prediction separately", () => {
  const calls = [];
  const list = PortfolioStockList({ ...props, view: "watchlist", onOpen: value => calls.push(["open", value]), onOpenPrediction: value => calls.push(["prediction", value]), onRemove: value => calls.push(["remove", value]) });
  const row = list.props.children[1][0];
  row.props.onOpen();
  row.props.onOpenPrediction();
  row.props.onRemove();
  assert.deepEqual(calls, [["open", stock], ["prediction", stock], ["remove", stock]]);
  const heldList = PortfolioStockList({ ...props, view: "holdings" });
  assert.equal(heldList.props.children[1][0].props.onRemove, undefined);
});

test("moved financial formatting preserves currency, sign, precision and share boundaries", () => {
  assert.equal(formatting.formatCurrency(1234.567), "¥1,234.57");
  assert.equal(formatting.formatCurrency(1234.567, "USD"), "$1,234.57");
  assert.equal(formatting.formatCurrency(Number.NaN), "—");
  assert.equal(formatting.signedCurrency(-12.3, "USD"), "−$12.30");
  assert.equal(formatting.signedCurrency(0), "+¥0.00");
  assert.equal(formatting.signedCurrency(Infinity), "—");
  assert.equal(formatting.signedPercent(-1.234), "-1.23%");
  assert.equal(formatting.signedPercent(0), "+0.00%");
  assert.equal(formatting.probabilityPercent(0.567), "57%");
  assert.equal(formatting.probabilityPercent(Number.NaN), "—");
  assert.equal(formatting.formatShares(9_999), "9,999 股");
  assert.equal(formatting.formatShares(10_000), "1.00 万股");
  assert.equal(formatting.formatShares(100_000_000), "1.00 亿股");
  assert.equal(formatting.currencyName("CNY"), "人民币");
  assert.equal(formatting.currencyName("USD"), "美元");
});

test("the trailing detail button opens the same security from both list views", () => {
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  for (const view of ["watchlist", "holdings"]) {
    const opened = [];
    const list = PortfolioStockList({ ...props, view, onOpen: value => opened.push(value) });
    const row = list.props.children[1][0];
    const button = nodes(row.type(row.props)).find(element => element.props["aria-label"] === "查看 Apple 的个股详情");
    assert.equal(button?.type, "button");
    button.props.onClick();
    assert.deepEqual(opened, [stock]);
  }
});

test("a usable quote with failed daily history exposes a scoped retry and marks provisional earnings", () => {
  const rowQuote = { ...quote, realtimeFetch: "ready", dailyFetch: "error", dailyError: "HTTP 502",
    profitPending: "日 K 拉取失败", minuteFetch: { status: "error" } };
  const calls = [];
  const listProps = { ...props, view: "holdings", quotes: { "US:AAPL": rowQuote }, onRetry: (...args) => calls.push(args) };
  const html = renderToStaticMarkup(React.createElement(PortfolioStockList, listProps));
  assert.match(html, /暂估 −\$20\.00/);
  assert.match(html, /日 K 拉取失败，未计入正式收益覆盖/);
  assert.match(html, /HTTP 502/);
  assert.match(html, /市值 \$1,100\.00/);
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  const row = PortfolioStockList(listProps).props.children[1][0];
  const controls = nodes(row.type(row.props)).filter(element => element.type === "button");
  controls.find(element => element.props.children === "重试日 K").props.onClick();
  controls.find(element => element.props.children === "重试报价与分钟").props.onClick();
  assert.deepEqual(calls, [[stock, "daily"], [stock, "realtime"]]);
});

test("an unverified share count keeps observed prices, timestamps and feed finality separate from blocked valuations", t => {
  const date = "2026-12-22";
  const now = new Date(date + "T21:05:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const key = "US:AXTC";
  const sample = { ...stock, code: "AXTC", name: "AXTC" };
  const owner = { [key]: { ...sample, shares: 100, cost: 2.8, updatedAt: "2026-12-11T21:15:00Z" } };
  const bar = { date, open: 2.4, high: 2.5, low: 2.2, close: 2.335, volume: 5_000 };
  const prior = { ...bar, date: "2026-12-21", close: 2.5 };
  const feedQuotes = { [key]: {
    ...quote, ...bar, price: bar.close, previousClose: prior.close, time: "16:00:00", fetchedAt: now.toISOString(),
    quoteKind: "delayed", realtimeFetch: "ready", dailyFetch: "ready", candles: [prior, bar],
    dailyHistory: { dataAt: date, covered: true, priceBasis: "不复权", observedAt: date + " 16:03:00",
      bars: new Map([[prior.date, prior], [date, bar]]), unverifiedDates: [date] },
    minuteFetch: { status: "error" },
  } };
  const quotes = reviewPortfolioPrices(feedQuotes, owner, now);
  assert.equal(quotes[key].price, null);
  const coverage = feedStatus.summarizePortfolioFeeds([sample], feedQuotes, now);
  assert.deepEqual([coverage.direct, coverage.verified], [1, 1]);
  for (const view of ["watchlist", "holdings"]) {
    const evidenceByKey = view === "holdings" ? { [key]: buildHoldingRowEvidence(quotes[key], "US", undefined, now) } : {};
    const html = renderToStaticMarkup(React.createElement(PortfolioStockList, {
      ...props, view, stocks: [sample], quotes, feedQuotes, holdings: owner, evidenceByKey, referenceDates: coverage.dates,
    }));
    assert.match(html, /收盘报价已到/);
    assert.match(html, /2026-12-22 16:00:00 · 美东时间/);
    assert.match(html, /2\.335/);
    assert.match(html, /股数待核验/);
    assert.match(html, /市值 —/);
    assert.doesNotMatch(html, /未取得报价|待报价|重试日 K|\$233\.50|\$46\.50/);
    if (view === "holdings") assert.match(html, /日 K 已定稿/);
  }
});
