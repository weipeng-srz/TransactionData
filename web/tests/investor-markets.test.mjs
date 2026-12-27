import assert from "node:assert/strict";
import test from "node:test";
import { formatPrice, shanghaiHistorySource, shanghaiSource } from "../app/features/global-markets/format.ts";
import { GLOBAL_INDEXES, parseGlobalIndexResponse, parseShanghaiIndexHistory, summarizeIndexBreadth } from "../app/lib/globalIndexes.ts";
import { parseUSMarketResponse, usIndexEvidence, US_INDEXES } from "../app/lib/usMarketIndexes.ts";
import { candidateCondition, filterImpact, riskScenario } from "../app/lib/screenerAssessment.ts";
import { buildStrategyEvidence, fetchScreenerFeed } from "../app/lib/screenerData.ts";

const premarket = new Date("2026-12-14T12:00:00Z");
const quote = (symbol, fields) => `var hq_str_${symbol}="${fields.join(",")}";`;
const cash = Array(27).fill("");
Object.assign(cash, { 1: "12345.67", 2: "1.09", 25: "Dec 11 04:00PM EST", 26: "12212.56" });

function priceFeed(percent, time = "Dec 14 07:00AM EST") {
  const proxy = Array(25).fill("");
  Object.assign(proxy, { 21: "120.00", 22: percent, 24: time });
  const spy = [...proxy];
  spy[22] = "0.50";
  return [
    ...GLOBAL_INDEXES.map(({ symbol }) => quote(symbol, ["spot", "3632.5880", "0", "0"])),
    ...US_INDEXES.map(({ cashSymbol }) => quote(cashSymbol, cash)),
    quote("gb_oneq", proxy), quote("gb_spy", spy),
  ].join("\n");
}

test("02 cash and proxy retain distinct names, timestamps and missing or stale quote guards", () => {
  for (const [pct, at, reason] of [["8.64", undefined, /异常/], ["", undefined, /缺失/], ["0.12", "Dec 14 06:20AM EST", /超时/], ["0.12", "Dec 14 09:00AM EST", /待核验/]]) {
    const data = parseUSMarketResponse(priceFeed(pct, at), premarket).find((item) => item.id === "nasdaq");
    const display = usIndexEvidence(data, "纳综");
    assert.match(display.cash, /纳综 最近现货收盘 \+1.09%/);
    assert.match(display.detail, reason);
    assert.equal(display.input, null);
  }
  const current = parseUSMarketResponse(priceFeed("-0.23"), premarket).find((item) => item.id === "nasdaq");
  const display = usIndexEvidence(current, "纳综");
  assert.match(display.detail, /Dec 11.*ONEQ 盘前代理 -0.23%.*Dec 14.*新浪财经/);
  assert.equal(display.input, -.23);
});

test("02 a suspect ONEQ observation removes the entire index component of screener mood", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: premarket.getTime() });
  let pct = "8.64";
  const stock = { symbol: "AAPL", name: "Apple", market: "NASDAQ", category: "Technology", price: 100, chg: 4, preclose: 96, open: 97, high: 101, low: 96, volume: 10_000_000, mktcap: 100_000_000_000 };
  const rows = Array.from({ length: 30 }, (_, i) => ({ d: new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10), o: 98, h: 101, l: 97, c: 100, v: 1e6 }));
  context.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.hostname === "hq.sinajs.cn") return new Response(priceFeed(pct));
    if (url.pathname.includes("US_CategoryService.getList")) return new Response(`var x=(${JSON.stringify({ count: 280, data: [stock] })})`);
    if (url.pathname.includes("US_MinKService.getDailyK")) return new Response(`var x=(${JSON.stringify(rows)})`);
    return new Response("", { status: 404 });
  });
  const degraded = await fetchScreenerFeed("US", undefined, true);
  assert.match(degraded.snapshot.secondary, /纳综 最近现货收盘 \+1.09%/);
  assert.match(degraded.snapshot.indexEvidence[1], /ONEQ 盘前代理 \+8.64%.*异常/);
  assert.match(degraded.snapshot.moodInputs, /仅用候选计数/);
  const base = 50 + degraded.opportunities.filter((item) => item.score >= 75).length * 1.2;
  assert.equal(degraded.snapshot.moodScore, Math.round(base));
  pct = "1.50";
  const valid = await fetchScreenerFeed("US", undefined, true);
  assert.match(valid.snapshot.moodInputs, /SPY 盘前代理、ONEQ 盘前代理/);
  assert.equal(valid.snapshot.moodScore, Math.round(base + 13));
});

test("24 and 26 a dated limit event does not make the quote date or execution known", () => {
  const condition = candidateCondition({
    limitStatus: { state: "sealed", date: "2026-12-14" }, quoteEvidence: { session: "停牌" },
    phaseAnalysis: { mainUptrend: { overheat: true } },
  }, true);
  assert.match(condition, /待条件满足.*历史快照.*已封涨停.*停牌.*事件日已知，价格日期待核实.*阶段过热/);
});

test("25 cash and held shares constrain scenario amounts, absent inputs yield only a ratio", () => {
  const stock = { plan: { watchLow: 99, watchHigh: 101, stopPrice: 95 }, price: 100, risk: 72 };
  const incomplete = riskScenario(stock, .5, null, null, 0);
  assert.equal(incomplete.available, null);
  assert.equal(incomplete.positionPct, 8);
  assert.equal(riskScenario(stock, .5, 100000, 7000, 30).available, 5000);
  assert.equal(riskScenario(stock, .5, 100000, 1000, 30).available, 1000);
  assert.equal(riskScenario(stock, .5, 100000, 7000, 90).available, 0);
  assert.equal(riskScenario(stock, .5, 100000, 7000, null).available, null);
  assert.equal(riskScenario(stock, -1, 100000, 7000, 0), null);
});

test("27 event period and unique names differ from overlapping signal counts", () => {
  const history = Array.from({ length: 45 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10),
    open: 10 + i, close: 11 + i, high: 11 + i, low: 10 + i, volume: 100,
  }));
  const [evidence] = buildStrategyEvidence("CN", [history, history.slice(1)]);
  assert.equal(evidence.securityCount, 2);
  assert.equal(evidence.sampleSize, 43);
  assert.equal(evidence.firstEvent, history[20].date);
  assert.equal(evidence.lastEvent, history.at(-4).date);
});

test("42 removing a single gate never counts candidates which fail another gate", () => {
  const score = { label: "score", accepts: (row) => row.score >= 90 };
  const risk = { label: "risk", accepts: (row) => row.risk <= 40 };
  const stocks = [{ score: 80, risk: 60 }, { score: 85, risk: 35 }, { score: 90, risk: 80 }];
  assert.deepEqual(filterImpact(stocks, [score, risk]), [
    { label: "score", eliminated: 2, restored: 1 },
    { label: "risk", eliminated: 1, restored: 1 },
  ]);
});

test("44 count unique venues and include flat indices, never use missing data as flat", () => {
  const data = (clock = []) => [
    quote("s_sh000001", ["x", 100, 1, 1, ...clock]),
    quote("s_sh000688", ["x", 100, 0, 0, ...clock]),
    quote("s_sh000016", ["x", 100, 0, "", ...clock]),
    quote("s_sz399001", ["x", 100, -1, -1, ...clock]),
  ].join("\n");
  const collected = new Date("2026-12-14T02:00:00Z");
  const undated = summarizeIndexBreadth(parseGlobalIndexResponse(data(), collected), [], collected);
  assert.equal(undated.open.available, 0);
  assert.equal(undated.snapshot.risingPct, 33);
  assert.equal(undated.staleOpenIds.size, 3);
  const quotes = parseGlobalIndexResponse(data(["", "", "2026-12-14", "09:59:00"]), collected);
  const { venues, snapshot, open } = summarizeIndexBreadth(quotes, [], null);
  assert.deepEqual(venues, ["上海", "深圳"]);
  assert.deepEqual(open, { rising: 1, flat: 1, falling: 1, available: 3, missing: 0, risingPct: 33 });
  assert.equal(snapshot.missing, GLOBAL_INDEXES.length + US_INDEXES.length - 3);
  const closed = summarizeIndexBreadth(parseGlobalIndexResponse(data(), new Date("2026-12-13T02:00:00Z")), [], null);
  assert.equal(closed.venues.length, 0);
  assert.equal(closed.open.risingPct, null);
  assert.equal(closed.snapshot.risingPct, 33);
});

test("46 Shanghai raw precision survives formatting, collection time cannot become a quote time", () => {
  const sh = parseGlobalIndexResponse(priceFeed("0.1"), premarket).find((item) => item.id === "shanghai");
  const [day] = parseShanghaiIndexHistory(JSON.stringify([{ hq: [["2026-12-14", "3620", "3632.58", "", "", "3611", "3642", "", "5000"]] }]));
  assert.match(shanghaiSource(sh), /新浪财经.*当地采集.*3632.5880.*源时间未知/);
  assert.match(shanghaiHistorySource(day), /搜狐财经.*2026-12-14.*3632.58/);
  assert.equal(formatPrice(sh.price), "3,632.59");
  assert.equal(formatPrice(day.close), "3,632.58");
});
