import assert from "node:assert/strict";
import test from "node:test";
import { applyPortfolioSnapshot, currentMinuteSignals } from "../app/features/portfolio/quoteSnapshot.ts";
import { explainCNGap } from "../app/lib/cnMinuteEvidence.ts";
import { minuteCoverage } from "../app/lib/minuteCoverage.ts";
import { createRealtimeFeed } from "../app/lib/realtimeFeed.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";

const stocks = [{ market: "CN", code: "600000" }, { market: "US", code: "AAPL" }];
const date = "2026-12-22";
function snapshot(stock, minute, overrides = {}) {
  const stamp = date + (stock.market === "US" ? "T14:" : "T01:") + minute + ":06Z";
  const minuteCandles = Array.from({ length: minute - 30 }, (_, index) => ({
    time: "09:" + (31 + index), open: 10, high: 11, low: 10, close: 11, volume: 10, amount: 110,
  }));
  return {
    ...stock, date, time: "09:" + minute + ":05", fetchedAt: stamp, price: 11, previousClose: 10,
    open: 10, high: 11, low: 10, change: 1, changePct: 10, volume: 100, amount: 1100, bids: [], asks: [],
    source: "测试报价", minuteSource: stock.market === "US" ? usMinuteSources.sina : "新浪分钟 K",
    minuteCandles, minuteStatus: "ready", minuteFetchedAt: stamp, ...overrides,
  };
}

function session(stock) {
  let response, view;
  const feed = createRealtimeFeed(async () => Response.json(response));
  feed.subscribe(stock, next => { view = next; });
  return {
    read(value) {
      response = value;
      return feed.request(stock, new AbortController().signal);
    },
    get view() { return view; },
  };
}

for (const stock of stocks) {
  test(stock.market + " a damaged minute response cannot advance the portfolio clock and block recovery", async () => {
    const feed = session(stock);
    const first = await feed.read(snapshot(stock, 31));
    let holding = applyPortfolioSnapshot({}, first, stock.market);
    const damaged = await feed.read(snapshot(stock, 32, {
      minuteCandles: null, minuteFetchedAt: first.fetchedAt.replace("2026", "2027"),
    }));
    holding = applyPortfolioSnapshot(holding, damaged, stock.market);
    assert.equal(holding.minuteFetch.updatedAt, damaged.fetchedAt);
    assert.equal(holding.minuteFetch.status, "error");
    assert.equal(feed.view.minutes.minuteFetchedAt, first.minuteFetchedAt);
    const healthy = await feed.read(snapshot(stock, 33));
    holding = applyPortfolioSnapshot(holding, healthy, stock.market);
    assert.equal(holding.minuteFetch.status, "ready");
    assert.equal(currentMinuteSignals(holding).lastTime, "09:33");
  });

  test(stock.market + " keeps valid quotes during damaged minute responses and resumes only on a clean series", async () => {
    const feed = session(stock);
    const first = await feed.read(snapshot(stock, 31));
    let holding = applyPortfolioSnapshot({}, first, stock.market);
    assert.ok(currentMinuteSignals(holding));
    let minute = 32;
    for (const invalid of [
      { minuteCandles: null }, { minuteCandles: {} }, { minuteFetchedAt: "" }, { minuteFetchedAt: [first.fetchedAt] },
      { minuteFetchedAt: "2026-12-22T09:39:00" }, { minuteStatus: "unknown" }, { minuteSource: {} },
      ...(stock.market === "US" ? [
        { noTradeMinutes: { length: 1 } }, { noTradeMinutes: [null] }, { noTradeMinutes: ["10:30"] },
        { minuteSupplement: {}, minuteSource: usMinuteSources.supplemented },
      ] : []),
    ]) {
      const next = snapshot(stock, minute++, invalid);
      const result = await feed.read(next);
      holding = applyPortfolioSnapshot(holding, result, stock.market);
      assert.equal(feed.view.quoteStale, false);
      assert.equal(holding.fetchedAt, next.fetchedAt);
      assert.equal(feed.view.minuteIssue, "error");
      assert.equal(feed.view.minutes, first);
      assert.equal(holding.minuteFetch.status, "error");
      assert.equal(currentMinuteSignals(holding), undefined);
    }
    const healthy = await feed.read(snapshot(stock, minute));
    holding = applyPortfolioSnapshot(holding, healthy, stock.market);
    assert.equal(feed.view.minutes, healthy);
    assert.equal(feed.view.minutesStale, false);
    assert.equal(currentMinuteSignals(holding).lastTime, "09:" + minute);

    const tomorrow = "2026-12-23";
    await feed.read(snapshot(stock, 31, {
      date: tomorrow, fetchedAt: first.fetchedAt.replace(date, tomorrow), minuteFetchedAt: null,
    }));
    assert.equal(feed.view.quote.date, tomorrow);
    assert.equal(feed.view.minutes, null);
    await assert.rejects(feed.read(healthy), /倒退/);
    assert.equal(feed.view.quote.date, tomorrow);
  });

  test(stock.market + " compares capture instants with explicit zones and rejects misleading timestamps", async () => {
    const feed = session(stock);
    const first = await feed.read(snapshot(stock, 31));
    for (const fetchedAt of [first.fetchedAt.slice(0, -1), "2027-02-30T21:00:00Z", [first.fetchedAt]]) {
      await assert.rejects(feed.read(snapshot(stock, 32, { fetchedAt })), /字段/);
      assert.equal(feed.view.quote, first);
    }
    const zoned = "2026-12-22T09:32:10" + (stock.market === "US" ? "-05:00" : "+08:00");
    await feed.read(snapshot(stock, 32, { fetchedAt: zoned, minuteFetchedAt: zoned }));
    assert.equal(feed.view.quote.fetchedAt, zoned);
    assert.equal(feed.view.minutesStale, false);
  });
}

test("CN flat counters explain a gap through the shared feed without filling a candle or enabling signals", async () => {
  const feed = session(stocks[0]);
  const quote = snapshot(stocks[0], 33);
  quote.minuteCandles.splice(1, 1);
  const data = { date: "20261222", data: ["0931 11 50 55000", "0932 11 50 55000", "0933 11 51 56100"] };
  const explained = explainCNGap(quote, ["09:32"], JSON.stringify({ data: { sh600000: { data } } }));
  const result = await feed.read(explained);
  assert.deepEqual(result.noTradeMinutes, ["09:32"]);
  assert.deepEqual(feed.view.minutes.minuteCandles, quote.minuteCandles);
  assert.match(result.minuteBackupNote, /腾讯同日分时 09:32/);
  assert.equal(feed.view.minuteIssue, "gap");
  assert.equal(minuteCoverage("CN", result).noTrade, 1);
  const holding = applyPortfolioSnapshot({}, result, "CN");
  assert.equal(holding.minuteFetch.status, "gap");
  assert.equal(holding.minuteFetch.coverage, result.minuteBackupNote);
  assert.equal(currentMinuteSignals(holding), undefined);
  for (const time of ["09:30", "09:32:00", "09:34", "12:00", "13:00", null]) {
    const minuteFetchedAt = time === "09:34" ? explained.minuteFetchedAt : date + "T05:30:00Z";
    const invalid = await feed.read({ ...explained, minuteFetchedAt, noTradeMinutes: [time] });
    assert.equal(invalid.minuteStatus, "error");
    assert.equal(feed.view.quoteStale, false);
  }
  await feed.read(snapshot(stocks[0], 34));
  assert.equal(feed.view.minutesStale, false);
});

test("US zero slots and supplements remain display-only and must match their minute evidence", async () => {
  const feed = session(stocks[1]);
  const quote = snapshot(stocks[1], 33, { noTradeMinutes: ["09:32"] });
  quote.minuteCandles.splice(1, 1);
  await feed.read(quote);
  assert.equal(feed.view.minuteIssue, "no-trade");
  const extra = {
    source: usMinuteSources.eastmoney, primaryFetchedAt: quote.fetchedAt, fetchedAt: quote.minuteFetchedAt,
    traded: ["09:33"], noTrade: ["09:32"],
  };
  const supplemented = { ...quote, minuteSource: usMinuteSources.supplemented, minuteSupplement: extra };
  const incoming = await feed.read(supplemented);
  assert.equal(feed.view.minuteIssue, "supplemented");
  assert.deepEqual(incoming.minuteSupplement, extra);
  assert.equal(currentMinuteSignals(applyPortfolioSnapshot({}, incoming, "US")), undefined);
  for (const invalid of [
    { traded: ["09:32"] }, { noTrade: ["09:33"] }, { traded: [null] }, { noTrade: ["09:34"] },
    { traded: ["09:33", "09:33"] }, { primaryFetchedAt: date + "T14:34:00Z" }, { fetchedAt: "" },
  ]) {
    const result = await feed.read({ ...supplemented, minuteSupplement: { ...extra, ...invalid } });
    assert.equal(result.minuteStatus, "error");
    assert.equal(feed.view.quoteStale, false);
  }
});

test("a damaged CN minute-only fallback cannot erase or refresh the previous observation", async () => {
  const feed = session(stocks[0]);
  const first = await feed.read(snapshot(stocks[0], 31));
  await assert.rejects(feed.read({ code: first.code, date, fetchedAt: first.fetchedAt, quoteUnavailable: true,
    minuteSource: first.minuteSource, minuteStatus: "ready", minuteCandles: null }));
  assert.equal(feed.view.quote, first);
  assert.equal(feed.view.minutes, first);
  assert.equal(feed.view.quoteStale, true);
  assert.equal(feed.view.minutesStale, true);
});

test("large mixed portfolios keep active quotes and their regression checks while stale entries remain bounded", async () => {
  const focus = stocks[1];
  let minute = 32;
  const feed = createRealtimeFeed(async (_, options) => {
    const { code } = JSON.parse(options.body);
    return Response.json(snapshot(code === focus.code ? focus : { code, market: "CN" }, minute));
  });
  const read = stock => feed.request(stock, new AbortController().signal);
  const stop = feed.subscribe(focus, () => {});
  const first = await read(focus);
  const pool = Array.from({ length: 256 }, (_, index) => ({ code: String(600000 + index), market: "CN" }));
  for (const stock of pool.slice(0, 250)) await read(stock);
  assert.equal(feed.read(pool[0]).quote.code, pool[0].code);
  for (const stock of pool.slice(250)) await read(stock);
  assert.equal(feed.read(pool[0]), undefined);
  assert.equal(feed.read(focus).quote, first);
  minute = 31;
  await assert.rejects(read(focus), /倒退/);
  assert.equal(feed.read(focus).minutes, first);
  stop();
});
