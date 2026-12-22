import assert from "node:assert/strict";
import test from "node:test";
import { buildHoldingRowEvidence, filterHoldingLevels } from "../app/features/portfolio/holdingRowEvidence.ts";
import { capturePortfolioReturn, portfolioReturnTop } from "../app/lib/workspaceNavigation.ts";

const date = "2026-12-22";
const prior = "2026-12-21";
const now = new Date(date + "T07:05:00Z");
const stocks = ["000001", "000002", "000003", "000004", "000005"].map((code) => ({ market: "CN", code }));

function evidence(price, overrides = {}) {
  const bar = { date, open: 101, high: 103, low: 98, close: price, factor: 1, volume: 100 };
  const dailyHistory = {
    bars: new Map([[date, bar], [prior, { ...bar, date: prior, low: 100, close: 101 }]]),
    priceBasis: "不复权", dataAt: date, observedAt: date + " 15:03:00",
  };
  return buildHoldingRowEvidence({
    ...bar, status: "ready", time: "15:00:00", source: "样本", price, previousClose: 101,
    fetchedAt: now.toISOString(), dailyHistory, dailyFetch: "ready", realtimeFetch: "ready", ...overrides,
  }, "CN", undefined, now);
}

test("the level filter preserves sort order and separates rounded misses from missing or stale prices", () => {
  const raw = [evidence(102), evidence(102.001), evidence(98), evidence(100, { time: "14:40:00" }),
    evidence(100, { realtimeFetch: "error", quoteRefreshFailed: true, dailyHistory: undefined })];
  const byKey = Object.fromEntries(stocks.map((stock, index) => [stock.code, raw[index]]));
  const result = filterHoldingLevels([...stocks].reverse(), byKey, "previousLow");
  assert.equal(result.evaluated, 3);
  assert.deepEqual(result.visible.map(({ code }) => code), ["000003", "000001"]);
  assert.deepEqual(result.outside.map(({ stock }) => stock.code), ["000002"]);
  assert.deepEqual([...result.reasons], [["报价待核验", 2]]);
  assert.match(result.undecided[0].reason, /报价拉取失败/);
  assert.match(result.undecided[1].reason, /报价延迟/);
  assert.equal(result.evaluated + result.undecided.length, stocks.length);

  const missing = filterHoldingLevels(stocks, byKey, "high20");
  assert.equal(missing.evaluated, 0);
  assert.equal(missing.outside.length, 0);
  assert.deepEqual([...missing.reasons], [["日 K 不足", 3], ["报价待核验", 2]]);
});

test("market-qualified identities, calendar gaps and price-basis gaps remain distinct", () => {
  const cn = { code: "000001" };
  const us = { market: "US", code: "AAPL" };
  const usRow = evidence(100);
  const result = filterHoldingLevels([cn, us], {
    "000001": evidence(100, { previousClose: 95 }),
    "US:AAPL": { ...usRow, levels: { ...usRow.levels, previousLow: null, session: null } },
  }, "previousLow");
  assert.deepEqual([...result.reasons], [["价格口径待核验", 1], ["交易日待核验", 1]]);
  assert.match(result.undecided[0].reason, /昨收/);
  assert.equal(result.undecided[1].stock.code, "AAPL");
});

test("portfolio returns follow the selected security or timeline entry through a reorder without crossing accounts", (t) => {
  const href = "https://example.test/?view=holdings#holding-signals";
  const row = (key, top) => ({ dataset: { portfolioKey: key },
    getBoundingClientRect: () => ({ top, bottom: top + 80, height: 80 }) });
  const initial = [row("US:AAPL", 260), row("US:AAPL:1m:14:51", 410)];
  let rows = initial;
  const root = { querySelectorAll: () => rows, contains: (node) => rows.includes(node) };
  globalThis.window = { location: { href }, scrollY: 900, innerHeight: 920 };
  globalThis.document = { activeElement: null };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const order = ["000001", "US:AAPL"];
  const stock = capturePortfolioReturn(root, "a", "US:AAPL", order);
  document.activeElement = { closest: () => initial[1] };
  const timeline = capturePortfolioReturn(root, "a", "US:AAPL", order);
  assert.equal(timeline.href, href);
  assert.deepEqual(timeline.order, order);
  window.scrollY = 1200;
  rows = [row("US:AAPL:1m:14:51", 510), row("US:AAPL", 310)];
  assert.equal(portfolioReturnTop(root, stock, "a"), 1250);
  assert.equal(portfolioReturnTop(root, timeline, "a"), 1300);
  rows = [];
  assert.equal(portfolioReturnTop(root, timeline, "a"), 900);
  assert.equal(portfolioReturnTop(root, timeline, "b"), null);
  window.location.href = "https://example.test/?view=watchlist";
  assert.equal(portfolioReturnTop(root, timeline, "a"), null);
});
