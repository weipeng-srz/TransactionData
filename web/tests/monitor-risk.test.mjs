import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { holdingsStorageKey, maxHoldings } from "../app/lib/holdings.ts";
import { evaluateHolding, parseMonitorDaily } from "../app/lib/monitorMarket.ts";
import { readMonitorRisk } from "../app/lib/monitorRisk.ts";
import { stockStorageKey } from "../app/lib/security.ts";
import { fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";

const day = "2026-12-28";
const now = new Date(day + "T22:00:00.000Z");
const signal = new AbortController().signal;
const position = (code, market = "CN") => ({
  code, market, shares: 100, cost: 42, updatedAt: "2026-12-11T01:00:00.000Z",
});

function capture(stock, scale = 1) {
  const { market, code } = stock;
  const us = market === "US";
  const sessions = [...previousEquitySessions(market, day, 150).reverse(), day];
  const prices = Array(sessions.length).fill(100);
  for (let i = prices.length - 2; i >= 0; --i) prices[i] = prices[i + 1] / (1 + scale * (i % 2 ? 0.01 : -0.01));
  const candles = sessions.map((date, i) => ({
    date, open: prices[i], high: prices[i], low: prices[i], close: prices[i], volume: 500, factor: 1,
  }));
  const fetchedAt = day + (us ? "T21:00:30Z" : "T07:00:30Z");
  const history = {
    code, market, dataAt: day, bars: new Map(candles.map(bar => [bar.date, bar])),
    priceBasis: "不复权", source: "日线", covered: true, updatedAt: fetchedAt,
    observedAt: day + (us ? " 16:00:20" : " 15:00:20"),
  };
  const quote = {
    ...candles.at(-1), code, time: us ? "16:00:00" : "15:00:00", source: "独立报价", price: 100,
    previousClose: prices.at(-2), fetchedAt, minuteStatus: "empty", minuteCandles: [],
  };
  return evaluateHolding(stock, quote, { history, candles, guides: [] }, now).snapshot;
}

function fixture(t, holdings) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(`CREATE TABLE account_data(user_key,key,value,revision);
    CREATE TABLE monitor_snapshots(user_key,key,revision,captured_at,payload,PRIMARY KEY(user_key,key))`);
  const add = sql.prepare("INSERT INTO account_data VALUES (?,?,?,4)");
  for (const user of ["alice", "bob"]) add.run(user, holdingsStorageKey, JSON.stringify(holdings));
  const save = sql.prepare("INSERT OR REPLACE INTO monitor_snapshots VALUES (?,?,?,?,?)");
  const db = {
    prepare(statement) {
      assert.match(statement, /^SELECT /);
      return { bind: (...args) => () => ({ results: sql.prepare(statement).all(...args) }) };
    },
    async batch(statements) { return statements.map(run => run()); },
  };
  return {
    write(stock, value, { user = "alice", revision = 4, captureTime = now.toISOString() } = {}) {
      save.run(user, stockStorageKey(stock), revision, captureTime, JSON.stringify(value));
    },
    read: (user = "alice", at = now, abort = signal) => readMonitorRisk(db, user, at, abort),
  };
}

test("read-only capture roundtrip matches signed risk weights and separates markets and clocks", async t => {
  const a = position("000001"), b = position("000002"), c = position("QQQ", "US");
  const { write, read } = fixture(t, [a, b, c]);
  const sample = capture(a);
  assert.equal(sample.risk.history.bars.length, 122);
  write(a, sample);
  write(b, capture(b, -0.5));
  write(c, capture(c));
  const report = await read();
  assert.equal(report.holdingsRevision, 4);
  assert.equal(report.asOf, now.toISOString());
  assert.equal(report.holdings, 3);
  assert.deepEqual(report.windows.map(w => w.days), [60, 120]);
  for (const { days, groups: [cn, us] } of report.windows) {
    assert.deepEqual(cn.excluded, []);
    assert.deepEqual([cn.days, cn.included, cn.scope, cn.coverage, cn.currency], [days, 2, "full", 1, "CNY"]);
    assert.ok(Math.abs(cn.rows[0].varianceShare - 2) < 1e-9);
    assert.ok(Math.abs(cn.rows[1].varianceShare + 1) < 1e-9);
    assert.equal(cn.rows[1].weight, 0.5);
    assert.equal(cn.rows[0].historyObservedAt, day + " 15:00:20");
    assert.deepEqual(us.excluded, []);
    assert.equal(us.currency, "USD");
    assert.equal(us.rows[0].key, "US:QQQ");
    assert.equal(us.rows[0].quoteAt, day + " 16:00:00");
    assert.equal(us.rows[0].capturedAt, now.toISOString());
  }
  assert.doesNotMatch(JSON.stringify(report), /"shares"|"cost"|"deviations"|"bars"|"trades"|"profit"/);
  const other = await read("bob");
  assert.ok(other.windows.flatMap(w => w.groups).every(g => g.priced === 0 && g.scope === "none"));
});

test("historical evidence and adjustment gaps affect only relevant windows and remain distinct from unknown marks", async t => {
  const a = position("QQQ", "US"), b = position("SPY", "US"), c = position("ABC", "US");
  const { write, read } = fixture(t, [a, b, c]);
  const revised = capture(a), split = capture(b);
  const [date] = revised.risk.history.bars[5];
  revised.risk.history.officialCloses = [{ code: a.code, date, price: 200 }];
  split.risk.history.bars.at(-10)[6] = undefined;
  write(a, revised);
  write(b, split);
  const { windows: [{ groups: [short] }, { groups: [long] }] } = await read();
  assert.deepEqual([short.total, short.priced, short.included, short.coverage, short.scope], [3, 2, 1, 0.5, "partial"]);
  assert.match(short.excluded[0].reason, /因子/);
  assert.equal(long.included, 0);
  assert.equal(long.coverage, 0);
  assert.match(long.excluded[0].reason, /收盘价冲突/);
  assert.equal(long.dailyVolatility, null);
  assert.deepEqual(long.rows, []);
});

test("six of thirteen at 35.18% is a sample only, and missing SOXL is ranked by priced exposure", async t => {
  const stocks = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH", "III", "JJJ", "KKK", "LLL", "SOXL"]
    .map((code, index) => ({ ...position(code, "US"), shares: index === 12 ? 3482 : index === 0 ? 1018 : 500 }));
  const { write, read } = fixture(t, stocks);
  for (const [index, stock] of stocks.entries()) {
    const sample = capture(stock);
    if (index >= 6) sample.risk.history.bars.at(-20)[6] = null;
    write(stock, sample);
  }
  for (const { groups: [us] } of (await read()).windows) {
    assert.deepEqual([us.included, us.priced, us.total, us.scope, us.coverage], [6, 13, 13, "partial", 0.3518]);
    assert.equal(us.dailyVolatility, null);
    assert.ok(us.sampleDailyVolatility > 0);
    assert.equal(us.excluded[0].code, "SOXL");
    assert.equal(us.excluded[0].pricedWeight, 0.3482);
    assert.match(us.excluded[0].reason, /因子/);
    assert.match(us.warning, /不能代表全仓.*SOXL.*34.82%/);
  }
  // Rechecking a repaired name must restore its weight to the actual sample.
  write(stocks.at(-1), capture(stocks.at(-1)));
  for (const { groups: [us] } of (await read()).windows) {
    assert.equal(us.included, 7);
    assert.equal(us.coverage, 0.7);
    assert.equal(us.rows.find(row => row.code === "SOXL").weight, 3482 / 7000);
    assert.equal(us.dailyVolatility, null);
  }
});

test("100% of priced value with a missing quote is never a full report", async t => {
  const a = position("QQQ", "US"), b = position("SOXL", "US");
  const { write, read } = fixture(t, [a, b]);
  write(a, capture(a));
  const [partial] = (await read()).windows[0].groups;
  assert.deepEqual([partial.scope, partial.coverage, partial.unpriced], ["partial", 1, 1]);
  assert.equal(partial.dailyVolatility, null);
  assert.equal(partial.excluded[0].pricedWeight, null);
  assert.match(partial.warning, /1 只市值未知/);
  write(b, capture(b));
  const [full] = (await read()).windows[0].groups;
  assert.deepEqual([full.scope, full.unpriced, full.warning], ["full", 0, null]);
  assert.equal(full.dailyVolatility, full.sampleDailyVolatility);
  assert.ok(full.dailyVolatility > 0);
});

test("SOXL enters both risk windows only after corroborated history reaches a new capture", async t => {
  const at = new Date("2026-12-29T10:15:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: +at });
  const stock = position("SOXL", "US");
  const { write, read } = fixture(t, [stock]);
  // The leading flat series is synthetic. The two recent sessions use the
  // settlement case's raw fields to test factors, verification and snapshots together.
  const bars = previousEquitySessions("US", day, 120).reverse().slice(0, -1)
    .map(d => ({ d, o: "39.00", h: "39.00", l: "39.00", c: "39.00", v: 100 }));
  bars.push({ d: "2026-12-24", o: "39.45", h: "40.60", l: "37.94", c: "38.84", v: 108280231 },
    { d: day, o: "36.90", h: "40.20", l: "36.41", c: "39.64", v: 168371292 });
  const quote = { date: day, code: stock.code, time: "16:00:00", open: 36.9, high: 40.205, low: 36.4104, price: 39.64,
    previousClose: 38.77, volume: 168371292, source: "常规报价", quoteKind: "delayed",
    fetchedAt: at.toISOString(), minuteStatus: "empty", minuteCandles: [] };
  const listing = Object.assign(Array(36).fill(""), { 0: "200", 2: "SOXL.AM", 35: "USD" });
  let corroborate = false;
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("getDailyK")) return Response.json(bars);
    if (url.pathname.endsWith("_qfq.js")) return new Response('var SOXL_qfq= {"total":1,"data":[{"d":"1900-01-01","f":"1","c":"0"}]}');
    if (url.hostname === "qt.gtimg.cn") return new Response('v_usSOXL="' + listing.join("~") + '";');
    if (corroborate && url.hostname === "push2his.eastmoney.com" && url.searchParams.get("fqt") === "0") {
      return Response.json({ rc: 0, data: { code: stock.code, market: 107, decimal: 3, klines: [
        "2026-12-24,39.450,38.770,40.600,37.940,114507153,4530806784.000",
        "2026-12-28,36.900,39.640,40.205,36.410,168371308,6334251264.000",
      ] } });
    }
    return new Response("", { status: 503 });
  });
  for (const expected of ["none", "full"]) {
    corroborate = expected === "full";
    const daily = parseMonitorDaily(await fetchUSMarketCsv({ code: stock.code }), stock, at);
    const { snapshot } = evaluateHolding(stock, quote, daily, at);
    write(stock, snapshot, { captureTime: at.toISOString() });
    for (const { groups: [us] } of (await read("alice", at)).windows) {
      assert.equal(us.scope, expected, JSON.stringify(us.excluded));
      if (corroborate) {
        assert.equal(us.rows[0].key, "US:SOXL");
        assert.ok(us.dailyVolatility > 0);
      } else {
        assert.equal(us.dailyVolatility, null);
        assert.match(us.excluded[0].reason, /前收|收盘/);
      }
    }
  }
  // A valid settlement proof must not resolve an unrelated historical jump.
  // The November pair below lacks the independent adjusted series.
  Object.assign(bars.find(bar => bar.d === "2026-11-20"), { o: "29.00", h: "29.00", l: "29.00", c: "29.00" });
  const daily = parseMonitorDaily(await fetchUSMarketCsv({ code: stock.code }), stock, at);
  const { snapshot } = evaluateHolding(stock, quote, daily, at);
  assert.equal(snapshot.risk.verifiedCloseDate, day);
  write(stock, snapshot, { captureTime: at.toISOString() });
  for (const { groups: [us] } of (await read("alice", at)).windows) {
    assert.equal(us.scope, "none");
    assert.match(us.excluded[0].reason, /2026-11-23 权益或复权因子待核验/);
  }
});

test("revision changes, incomplete upgrades, disputes, stale or impossible timestamps never revive risk", async t => {
  const a = position("600000");
  const { write, read } = fixture(t, [a]);
  const good = capture(a);
  for (const [snapshot, options, issue] of [
    [good, { revision: 3 }, /持仓版本/],
    [good, { captureTime: new Date(+now - 1_800_001).toISOString() }, /过期/],
    [good, { captureTime: new Date(+now + 1).toISOString() }, /采集时点/],
    [{ ...good, fetchedAt: new Date(+now + 1).toISOString() }, {}, /采集时点/],
    [{ ...good, quality: { valuation: "unavailable" } }, {}, /估值待核验/],
    [{ ...good, evidence: { crossCheck: { status: "conflict" } } }, {}, /冲突/],
    [{ ...good, risk: undefined }, {}, /等待后台/],
    [{ ...good, risk: { ...good.risk, history: { bars: true } } }, {}, /无法读取/],
  ]) {
    write(a, snapshot, options);
    const [result] = (await read()).windows[0].groups;
    assert.equal(result.priced, 0);
    assert.equal(result.included, 0);
    assert.equal(result.coverage, null);
    assert.match(result.excluded[0].reason, issue);
  }
  await assert.rejects(read("alice", now, AbortSignal.abort()), { name: "AbortError" });
});

test("all active positions fit without dropping the tail or exposing stored sample arrays", async t => {
  const stocks = Array.from({ length: maxHoldings }, (_, i) => position(String(600000 + i)));
  const { write, read } = fixture(t, stocks);
  const snapshot = capture(stocks[0]);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 32_768);
  for (const stock of stocks) {
    snapshot.risk.code = snapshot.risk.history.code = stock.code;
    write(stock, snapshot);
  }
  const result = await read();
  assert.ok(result.windows.every(w => w.groups[0].rows.length === maxHoldings));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 256_000);
});

test("risk coverage reports the actual denominator, known exclusions and the unknown whole book", async t => {
  const stocks = Array.from({length:13},(_,i)=>({...position("TEST"+String.fromCharCode(65+i),"US"),
    shares:i<10?70:i===10?82:109}));
  const {write,read}=fixture(t,stocks);
  for(const [i,stock] of stocks.entries()){
    const s = capture(stock);
    if(i>=11) s.risk.dailyFetch="error";
    write(stock,s);
  }
  const group = async () => (await read()).windows[0].groups[0];
  const all = await group();
  assert.deepEqual([all.total,all.priced,all.included,all.unpriced,all.coverage],[13,13,11,0,.782]);
  assert.deepEqual([all.exposure.denominator,all.exposure.includedValue,all.exposure.excludedValue],[100000,78200,21800]);
  assert.equal(all.dailyVolatility,null);
  write(stocks[12],capture(stocks[12]),{revision:3});
  const partial=await group();
  assert.equal(partial.unpriced,1);
  assert.equal(partial.exposure.fullCoverage,null);
  assert.equal(partial.exposure.excludedValue,null);
  assert.equal(partial.exposure.knownExcludedValue,10900);
  assert.equal(partial.excluded[0].excludedValue,10900);
  assert.equal(partial.excluded[1].excludedValue,null);
});
