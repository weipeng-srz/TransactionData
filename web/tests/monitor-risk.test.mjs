import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { holdingsStorageKey, maxHoldings } from "../app/lib/holdings.ts";
import { evaluateHolding } from "../app/lib/monitorMarket.ts";
import { readMonitorRisk } from "../app/lib/monitorRisk.ts";
import { stockStorageKey } from "../app/lib/security.ts";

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
