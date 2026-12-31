import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const appleStyles = read("../app/apple-refinement.css");
const appleBaseStyles = read("../app/apple.css");
const portfolioStyles = read("../app/components/PortfolioHome.module.css");
const homePage = read("../app/page.tsx");
const globalStyles = read("../app/global-markets/global-markets.css");
const screenerStyles = read("../app/screener/screener.module.css");
const financialDashboard = read("../app/components/FinancialDashboard.tsx");
const nextDayCard = read("../app/components/NextDayPredictionCard.tsx");
const marketChart = read("../app/components/MarketChart.tsx");

test("keeps scrolling surfaces continuously painted", () => {
  for (const styles of [appleStyles, appleBaseStyles, portfolioStyles, globalStyles, screenerStyles]) {
    assert.doesNotMatch(styles, /content-visibility:\s*auto/);
    assert.doesNotMatch(styles, /contain-intrinsic-size:/);
    assert.doesNotMatch(styles, /background-attachment:\s*fixed/);
  }
});

test("keeps large scrolling cards off the live backdrop compositor", () => {
  assert.match(appleStyles, /@media \(min-width: 1181px\)[\s\S]*?\.research-page \.chart-card,[\s\S]*?\.research-page \.news-card \{[\s\S]*?backdrop-filter: none;/);
  assert.match(portfolioStyles, /@media \(min-width: 821px\)[\s\S]*?\.watchlistCard,[\s\S]*?\.globalMarketCard \{[\s\S]*?backdrop-filter: none;/);
  assert.match(globalStyles, /@media \(min-width: 821px\)[\s\S]*?\.global-summary,[\s\S]*?\.global-region-card \{[\s\S]*?backdrop-filter: none;/);
  assert.match(screenerStyles, /@media \(min-width: 821px\)[\s\S]*?\.featuredSection,[\s\S]*?\.comparePanel \{[\s\S]*?backdrop-filter: none;/);
});

test("loads stock-only panels outside the portfolio home bundle", () => {
  assert.match(homePage, /const MarketChart = dynamic\(loadMarketChart\);/);
  assert.match(homePage, /const RealtimeTradingPanel = dynamic\(loadRealtimeTradingPanel\);/);
  assert.match(homePage, /const FinancialDashboard = dynamic\(loadFinancialDashboard\);/);
  assert.match(homePage, /const NextDayPredictionCard = dynamic\(loadNextDayPredictionCard\);/);
  assert.match(homePage, /void preloadStockPanels\(\)\.catch\(/);
});

test("mounts dense financial and prediction evidence only when requested", () => {
  assert.match(financialDashboard, /detailExpanded \? \([\s\S]*?id="finance-detail-content"/);
  assert.match(financialDashboard, /export default memo\(FinancialDashboard\);/);
  assert.match(nextDayCard, /evidenceExpanded \? <section[\s\S]*?id="next-day-evidence"/);
  assert.match(nextDayCard, /\{evidenceExpanded \? <>[\s\S]*?next-day-similar-table/);
  assert.match(marketChart, /export default memo\(MarketChart, marketChartPropsEqual\);/);
});

test("the timeline loads replay only on demand and ignores failed or abandoned imports", async () => {
  const timeline = read("../app/features/portfolio/HoldingSignals.tsx");
  assert.doesNotMatch(timeline, /from "\.\/MinuteReplay"/);
  assert.match(timeline, /timelineOpen && userId \? <TimelineReplay key=\{userId\}/);
  const compiled = ts.transpileModule(read("../app/features/portfolio/TimelineReplay.tsx"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  let effect, state = null, requests = 0;
  const exports = {};
  const replay = () => {};
  vm.runInNewContext(compiled, { exports, require(name) {
    if (name === "react") return {
      useState: () => [state, update => { state = typeof update === "function" ? update() : update; }],
      useEffect: callback => { effect = callback; },
    };
    if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    assert.equal(name, "./MinuteReplay");
    if (++requests === 1) throw new Error("offline");
    return { default: replay };
  } });
  const render = () => exports.default({ userId: "current" });
  const done = () => new Promise(resolve => setImmediate(resolve));
  assert.equal(render().props.role, "status");
  assert.equal(requests, 0);
  effect();
  await done();
  const retry = render().props.children.find(node => node?.type === "button");
  retry.props.onClick();
  render();
  const unmount = effect();
  unmount();
  await done();
  assert.equal(state, null);
  render();
  effect();
  await done();
  assert.equal(render().type, replay);
  assert.equal(render().props.userId, "current");
  assert.equal(requests, 3);
});
