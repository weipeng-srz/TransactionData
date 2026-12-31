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
import * as holdingTrades from "../app/lib/holdingTrades.ts";
import * as security from "../app/lib/security.ts";
import * as prediction from "../app/lib/portfolioPrediction.ts";
import * as quoteEvidence from "../app/lib/quoteEvidence.ts";
import * as usMinuteSession from "../app/lib/usMinuteSession.ts";
import * as presentation from "../app/lib/portfolioPresentation.ts";
import * as formatting from "../app/features/portfolio/formatting.ts";
import * as feedStatus from "../app/features/portfolio/portfolioFeedStatus.ts";
import { reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { buildHoldingRowEvidence } from "../app/features/portfolio/holdingRowEvidence.ts";
import * as dailyLevels from "../app/lib/holdingDailyLevels.ts";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../app/features/portfolio/PortfolioStockList.tsx", import.meta.url), "utf8");
const dependencies = {
  "../../lib/usMinuteSession": usMinuteSession,
  "../../components/PriceReviewNote": { default: () => null, __esModule: true },
  "../../lib/market": market, "../../lib/holdings": holdings, "../../lib/security": security,
  "../../lib/portfolioPrediction": prediction, "../../lib/portfolioPresentation": presentation,
  "./formatting": formatting, "../../lib/quoteEvidence": quoteEvidence, "../../lib/holdingTrades": holdingTrades,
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

test("US holdings show a separate venue trade time without revaluing the regular-session position", t => {
  const fetchedAt = "2026-12-29T09:16:20.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(fetchedAt) });
  const usExtended = { date: "2026-12-29", time: "04:16:00", session: "盘前", price: 103,
    tradedAt: "2026-12-29T09:16:00Z", fetchedAt, volumeVerified: false };
  const values = { ...quote, date: "2026-12-28", fetchedAt, usExtended, quoteKind: "delayed" };
  const show = () => renderToStaticMarkup(React.createElement(PortfolioStockList,
    { ...props, view: "holdings", quotes: { "US:AAPL": values } }));
  const html = show();
  assert.match(html, /常规盘 2026-12-28 16:00:00/);
  assert.match(html, /盘前 \$103\.00.*成交 2026-12-29 04:16:00 美东/);
  assert.match(html, /市值 \$1,100\.00/);
  t.mock.timers.tick(101_000);
  assert.match(show(), /盘前 \$103\.00 · 旧价/);
});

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

test("removing a watchlist row moves lost focus to a safe neighbor or the list only after removal", t => {
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  const row = PortfolioStockList({ ...props, view: "watchlist" }).props.children[1][0];
  const remove = nodes(row.type(row.props)).find(node => node.props.title === "移除自选");
  const focused = [];
  const list = { isConnected: true, querySelector: () => null, focus: () => focused.push("list") };
  const adjacent = {
    isConnected: true,
    querySelector: selector => selector === ".stockIdentity" ? { focus: () => focused.push("stock") } : null,
  };
  const article = { isConnected: true, closest: () => list, nextElementSibling: adjacent };
  const body = {};
  let frame;
  sandbox.document = { body, activeElement: body };
  sandbox.window = { requestAnimationFrame: callback => { frame = callback; } };
  t.after(() => { delete sandbox.document; delete sandbox.window; });
  const click = () => remove.props.onClick({ currentTarget: { closest: () => article } });

  click();
  frame(); // Rejected write, original row still mounted.
  assert.deepEqual(focused, []);
  click();
  article.isConnected = false;
  frame();
  assert.deepEqual(focused, ["stock"]);
  article.nextElementSibling = null;
  click();
  frame();
  assert.deepEqual(focused, ["stock", "list"]);
  click();
  sandbox.document.activeElement = {};
  frame();
  assert.deepEqual(focused, ["stock", "list"]);
});

test("a usable quote with failed daily history exposes a scoped retry and marks provisional earnings", t => {
  // Before the US open, minutes are not yet due and there is nothing to retry.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(quote.date + "T20:10:00Z") });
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

test("the displayed unit price, range, cost and fund-flow date keep their own precision and session", () => {
  const quoted = { ...quote, price: 0.4778, high: 0.4799, low: 0.4751, previousClose: 0.4777, change: 0.0001, changePct: 0.02 };
  const held = { "US:AAPL": { shares: 10, cost: 0.4765 } };
  const html = renderToStaticMarkup(React.createElement(PortfolioStockList, {
    ...props, view: "holdings", quotes: { "US:AAPL": quoted }, holdings: held,
  }));
  assert.match(html, /\$0\.4778/);
  assert.match(html, /成本 \$0\.4765/);
  assert.match(html, /0\.4799 \/ 0\.4751/);
  assert.match(html, /\+0\.0001/);
  assert.match(html, /2026-10-08 · 主动净额/);
  assert.doesNotMatch(html, /今日主动净额|今日量价净额|今日行情/);
  assert.match(html, /行情来源与时间/);
});

test("missing opening balances and quotes before the latest fill cannot show a computed daily gain", () => {
  const render = trade => renderToStaticMarkup(React.createElement(PortfolioStockList, {
    ...props, view: "holdings", holdings: { "US:AAPL": { shares: 10, cost: 100, trades: [trade] } },
  }));
  const trade = { side: "buy", date: quote.date, before: 5, shares: 5, price: 100, priorCost: 100 };
  const uncertain = render({ ...trade, openingUnverified: true });
  assert.match(uncertain, /成交前余额缺少流水，当日盈亏待核对/);
  assert.doesNotMatch(uncertain, /当日新建仓|查看估算明细|隔夜持仓及当日成交/);
  const backdated = render({ ...trade, date: "2026-10-07", openingUnverified: true, priorBalanceDate: "2026-10-09" });
  assert.match(backdated, /成交前余额缺少流水，当日盈亏待核对/);
  assert.doesNotMatch(backdated, /查看估算明细|隔夜持仓及当日成交/);
  assert.match(render({ ...trade, date: "2026-10-09" }), /报价早于最近成交，等待更新/);
  assert.match(render(trade), /隔夜持仓及当日成交/);
});

test("missing high and low are independent and are never replaced by the last quote", () => {
  const render = values => renderToStaticMarkup(React.createElement(PortfolioStockList, {
    ...props, view: "watchlist", quotes: { "US:AAPL": { ...quote, ...values } },
  }));
  assert.match(render({ high: 0, low: 108 }), /— \/ 108\.00/);
  assert.match(render({ high: 112, low: 0 }), /112\.00 \/ —/);
  assert.match(render({ high: null, low: null }), /— \/ —/);
});

test("a flat miniature candle is centered and an incomplete neighbouring OHLC bar leaves a gap", () => {
  const bar = { key: "2026-12-18", open: 10, high: 10, low: 10, close: 10 };
  const render = candles => renderToStaticMarkup(React.createElement(PortfolioStockList, {
    ...props, view: "watchlist", quotes: { "US:AAPL": { ...quote, candles } },
  }));
  const sparse = render([bar, { ...bar, key: "2026-12-21", high: 0 }]);
  assert.match(sparse, /有效 1\/2 日 K 线/);
  assert.equal((sparse.match(/class="candleUp"/g) ?? []).length, 1);
  assert.match(sparse, /<rect x="[^"]+" y="28"/);
  assert.doesNotMatch(sparse, /NaN|Infinity/);
  const unavailable = render([{ ...bar, low: 0 }]);
  assert.match(unavailable, /K 线待更新/);
  assert.doesNotMatch(unavailable, /class="miniKline"/);
});

test("each watchlist row has just one visible position action, outside forecasting and details", () => {
  for (const [holdings, text] of [[{}, "记持仓"], [props.holdings, "编辑持仓"]]) {
    const html = renderToStaticMarkup(React.createElement(PortfolioStockList, { ...props, holdings, view: "watchlist" }));
    assert.equal(html.match(/class="editPosition"/g)?.length, 1);
    assert.match(html, new RegExp('class="rowActions"[^>]*><button class="editPosition"[^>]*>' + text + '</button>'));
    assert.doesNotMatch(html.split('<details class="rowDetails">')[1], /记持仓|编辑持仓|添加持仓/);
    assert.doesNotMatch(html, /调持仓|添加持仓/);
  }
});
