import assert from "node:assert/strict";
import test from "node:test";
import { readCachedPortfolioDailyHistory } from "../app/features/portfolio/cachedDailyHistory.ts";
import { writeCachedText } from "../app/lib/browserCache.ts";

const code = "600001";
const receivedAt = "2026-12-07T07:02:00.000Z";
const header = "交易日期,成交时间,股票代码,原始成交价格(元),前复权成交价格(元),成交量(股)";

function dailyRows(symbol, date) {
  const times = symbol === "AAPL" ? ["09:30", "11:00", "14:00", "16:00"] : ["09:30", "10:30", "14:00", "15:00"];
  return times.map((time, i) => [date, time, symbol, [10, 12, 9, 11][i], 10, 100].join(",")).join("\n");
}

const cn = [
  "\ufeff#META,股票代码=600001,价格口径=前复权,成交数据级别=HTTPS日K聚合行情,采集时间=2026-12-07T07:01:00Z",
  header, dailyRows(code, "2026-12-07"),
].join("\n");

function installCache(t, now = receivedAt) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(now) });
  const entries = new Map();
  const caches = { open: async () => ({
    match: key => entries.get(key.url)?.clone(),
    put: (key, value) => entries.set(key.url, value),
  }) };
  for (const [key, value] of Object.entries({ caches, window: { caches }, location: { origin: "https://workbench.test" } })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  return (days, text, symbol = code) => writeCachedText("/api/local-stock-data", { code: symbol, days, kind: "stock" }, text);
}

test("a malformed detail or portfolio entry cannot hide the other cached daily series", async t => {
  const write = installCache(t);
  for (const [good, bad] of [[180, 1250], [1250, 180]]) {
    await write(good, cn);
    await write(bad, "truncated");
    const history = await readCachedPortfolioDailyHistory(code, "CN");
    assert.equal(history.bars.get("2026-12-07").close, 11);
    assert.equal(history.observedAt, "2026-12-07 15:01:00");
    assert.equal(history.updatedAt, receivedAt);
  }
  await write(1250, "truncated");
  assert.equal(await readCachedPortfolioDailyHistory(code, "CN"), undefined);
});

test("cached daily rows and their declared identity must belong to the requested security", async t => {
  const write = installCache(t);
  for (const bad of [
    cn + "\n" + dailyRows("600002", "2026-12-07"),
    cn.replaceAll("600001", "600002"),
    cn.replace("股票代码=600001", "股票代码=600002"),
    cn.replace("#META,", "#META,市场=US,"),
  ]) {
    await write(1250, bad);
    assert.equal(await readCachedPortfolioDailyHistory(code, "CN"), undefined);
  }
});

test("older CN cache entries cannot bypass the stock endpoint's market scope", async t => {
  const write = installCache(t);
  for (const symbol of ["920001", "830001", "399001", "510300", "159915"]) {
    await write(180, cn.replaceAll(code, symbol), symbol);
    const history = await readCachedPortfolioDailyHistory(symbol, "CN");
    assert.equal(history?.code, ["510300", "159915"].includes(symbol) ? symbol : undefined);
  }
});

test("cached daily series reject impossible timestamps, future bars, closed sessions and truncated days", async t => {
  const write = installCache(t);
  for (const bad of [
    cn.replace("07:01:00Z", "07:02:00.001Z"),
    cn.replace("07:01:00Z", "07:05:00Z"),
    cn.replace("2026-12-07T", "2026-02-30T"),
    cn.replaceAll("2026-12-07,", "2026-12-08,"),
    cn.replaceAll("2026-12-07,", "2026-02-30,"),
    cn.replaceAll("2026-12-07,", "2026-12-06,"),
    cn.replaceAll("2026-12-07,", "2026-10-01,"),
    cn.replace(header, "#DAY,交易日期=2026-12-08,前复权因子=2,流通A股本(股)=10000\n" + header),
    cn + "\n" + dailyRows(code, "2026-12-04").split("\n").slice(0, 3).join("\n"),
  ]) {
    await write(1250, bad);
    t.mock.timers.tick(60_000);
    assert.equal(await readCachedPortfolioDailyHistory(code, "CN"), undefined);
  }
});

test("an unresponsive detail cache body cannot hold a ready portfolio entry indefinitely", async t => {
  const write = installCache(t);
  await write(180, cn);
  await write(1250, cn);
  const cache = await caches.open("ticklens-research-v2");
  const match = cache.match;
  const pending = Promise.withResolvers();
  let calls = 0;
  t.mock.method(caches, "open", async () => ({
    match(key) {
      const response = match(key);
      if (++calls === 1) response.text = () => pending.promise;
      return response;
    },
  }));
  const reading = readCachedPortfolioDailyHistory(code, "CN");
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2_000);
  const history = await reading;
  assert.equal(calls, 2);
  assert.equal(history.updatedAt, receivedAt);
  pending.resolve("late");
});

test("a valid intraday snapshot preserves its acquisition time and expires from the original cache write", async t => {
  const write = installCache(t);
  await write(180, cn.replace("07:01:00Z", "06:00:00Z") + "\n" + dailyRows(code, "2024-12-06"));
  t.mock.timers.tick(7 * 24 * 60 * 60 * 1000);
  const history = await readCachedPortfolioDailyHistory(code, "CN");
  assert.equal(history.bars.size, 2);
  assert.equal(history.observedAt, "2026-12-07 14:00:00");
  assert.equal(history.updatedAt, receivedAt);
  t.mock.timers.tick(1);
  assert.equal(await readCachedPortfolioDailyHistory(code, "CN"), undefined);
});

test("equal-length histories prefer the later trading date, without inventing bars from today's factor", async t => {
  const write = installCache(t);
  const lagging = cn.replaceAll("2026-12-07,", "2026-12-04,")
    .replace(header, "#DAY,交易日期=2026-12-07,前复权因子=2,流通A股本(股)=10000\n" + header);
  await write(1250, lagging);
  const previous = await readCachedPortfolioDailyHistory(code, "CN");
  assert.equal(previous.dataAt, "2026-12-04");
  assert.equal(previous.liveContext.date, "2026-12-07");
  assert.equal(previous.bars.has("2026-12-07"), false);
  await write(180, cn.replace("07:01:00Z", "07:00:00Z"));
  assert.equal((await readCachedPortfolioDailyHistory(code, "CN")).dataAt, "2026-12-07");
});

test("US acquisition times are bounded by New York wall time at receipt across UTC midnight", async t => {
  installCache(t, "2026-12-08T01:00:00Z");
  const text = [
    "#META,股票代码=AAPL,市场=US,价格口径=新浪美股日K,成交数据级别=日K聚合,采集时间=2026-12-07 20:00:00",
    header, dailyRows("AAPL", "2026-12-07"),
  ].join("\n");
  const write = body => writeCachedText("/api/us-stock-data", { code: "AAPL", days: 1250 }, body);
  await write(text);
  assert.equal((await readCachedPortfolioDailyHistory("AAPL", "US")).observedAt, "2026-12-07 20:00:00");
  await write(text.replace("20:00:00", "20:00:01"));
  t.mock.timers.tick(2_000);
  assert.equal(await readCachedPortfolioDailyHistory("AAPL", "US"), undefined);
  await write(text.replace("#META,", "#META,采集时间=2026-12-07 19:00:00,"));
  assert.equal(await readCachedPortfolioDailyHistory("AAPL", "US"), undefined);
});
