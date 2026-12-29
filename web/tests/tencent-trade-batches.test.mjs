import assert from "node:assert/strict";
import test from "node:test";

import { fetchTencentTradeBatches } from "../app/lib/tencentTradeBatches.ts";

const request = { code: "000001", date: "2026-12-29", name: "样本", previousClose: 10 };
const run = (signal = new AbortController().signal) => fetchTencentTradeBatches(request, signal);
const time = (second) => new Date(Date.UTC(2026, 11, 29, 9, 30, second)).toISOString().slice(11, 19);
const tick = (id, second = id, volume = 5) => `${id}/${time(second)}/10.00/0.00/${volume}/${volume * 1000}/B`;
const book = (size) => Array.from({ length: size }, (_, i) => tick(i));
const reply = (rows, extra = {}) => Response.json({ code: 0, data: { date: "20261229", data: [...rows].reverse(), ...extra } });

function mockBatches(t, getPage) {
  const cursors = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, "https://web.ifzq.gtimg.cn/appstock/app/dealinfo/getMingxiV2");
    assert.equal(url.searchParams.get("code"), "sz000001");
    assert.equal(url.searchParams.get("direction"), "1");
    assert.equal(url.searchParams.get("limit"), "100");
    assert.equal(init.redirect, "manual");
    const cursor = url.searchParams.has("id") ? Number(url.searchParams.get("id")) : Infinity;
    cursors.push(cursor);
    const result = getPage(cursors.length, cursor, init.signal);
    if (!Array.isArray(result)) return result;
    return reply(result.filter(row => Number(row.split("/")[0]) <= cursor).slice(-100));
  });
  return cursors;
}

test("getMingxiV2 keeps upstream amounts, lots and blank trade counts, including auction slices", async t => {
  mockBatches(t, () => ["0/09:25:00/10.120/-0.03/56/56922/M", "1/15:00:02/10.1/-0.02/1/1010/S"]);
  const data = await run();
  assert.equal(data.recordKind, "aggregate");
  assert.match(data.source, /腾讯.*getMingxiV2/);
  assert.equal(data.amountBasis, "上游成交额");
  assert.deepEqual(data.trades[0], { time: "09:25:00", price: 10.12, priceChange: -0.03, volumeLots: 56, amount: 56922, sideCode: "M", tradeCount: null });
  assert.equal(data.trades[1].time, "15:00:02");
});

test("multiple pages join once even after a replica renumbers the overlap by splitting a trade", async t => {
  const rows = book(281);
  const replica = [tick(0, 0, 2), tick(1, 0, 3), ...rows.slice(1).map((_, i) => tick(i + 2, i + 1))];
  const cursors = mockBatches(t, n => n === 1 ? rows : replica);
  const { trades } = await run();
  assert.ok(cursors.length >= 4);
  assert.deepEqual(trades.map(trade => trade.time), [time(0), ...rows.map((_, i) => time(i))]);
  assert.equal(trades.reduce((sum, trade) => sum + trade.amount, 0), rows.length * 5000);
});

test("a partial oldest second is replaced as a unit, up to and including sequence zero", async t => {
  const rows = book(101);
  rows[0] = tick(0, 1, 3);
  rows[1] = tick(1, 1, 2);
  mockBatches(t, () => rows);
  const { trades } = await run();
  assert.equal(trades.length, 101);
  assert.deepEqual(trades.slice(0, 2).map(trade => trade.volumeLots), [3, 2]);
});

test("a mismatch in any of six fields forces a new join and never gets silently deduplicated", async t => {
  const rows = book(110);
  let field = 0;
  mockBatches(t, n => {
    if (n % 4 === 1) return rows;
    const fields = rows[13].split("/");
    fields[field] = ["", time(12), "9.99", "-0.01", "4", "4000", "S"][field];
    return rows.with(13, fields.join("/"));
  });
  for (field = 1; field <= 6; field++) await assert.rejects(run(), /整秒交叠/);
});

test("a fifth overlap record with an incomplete second forces a retry before committing any rows", async t => {
  const rows = book(110);
  rows[16] = tick(16, 15);
  const cursors = mockBatches(t, n => n === 2 ? rows.slice(0, 16) : rows);
  const { trades } = await run();
  assert.equal(cursors.length, 3);
  assert.equal(trades.length, 110);
  assert.equal(trades.filter(trade => trade.time === time(15)).length, 2);
});

test("rejects regular and after-hours gaps, time reversal, repeats, malformed fields and oversized responses", async t => {
  const cases = [
    [reply([tick(0), tick(2)]), /缺号/],
    [reply([tick(0), "2/15:10:00/10/0/1/1000/M"]), /缺号/],
    [reply([tick(0, 2), tick(1, 1)]), /时间倒退/],
    [reply([tick(0), tick(0)]), /重复/],
    [reply([tick(0).replace("/5/", "/-1/")]), /量价/],
    [reply([tick(0).replace("/5000/", "//")]), /量价/],
    [reply([tick(0).replace("/B", "/X")]), /方向/],
    [reply([tick(0).replace("09:30:00", "09:61:00")]), /时刻/],
    [reply([tick(0)], { symbol: "sh000001" }), /证券代码/],
    [reply([tick(0)], { code: "sz000002" }), /证券代码/],
    [reply([tick(0)], { date: "20261228" }), /交易日期/],
    [reply(book(101)), /批次异常/],
    [reply([]), /为空/],
    [Response.json({ code: false, data: { data: book(1), date: "20261229" } }), /批次异常/],
    [new Response("invalid"), /解析/],
    [new Response("failed", { status: 503 }), /HTTP 503/],
    [new Response("x".repeat(65537)), /过大/],
    [reply([tick(1), tick(2)]), /缺少可核对/],
    [reply(Array.from({ length: 100 }, (_, i) => tick(i + 1, 1))), /缺少可核对/],
  ];
  mockBatches(t, n => cases[n - 1][0]);
  for (const [, error] of cases) await assert.rejects(run(), error);
});

test("an earlier page with a new date or an ignored cursor is rejected", async t => {
  const rows = book(110);
  mockBatches(t, n => n === 2 ? reply(rows.slice(0, 25), { date: "20261230" }) : reply(rows.slice(-100)));
  await assert.rejects(run(), /交易日期/);
  await assert.rejects(run(), /请求序号/);
});

test("no progress exhausts bounded retries, never returning the partial tail", async t => {
  const cursors = mockBatches(t, () => book(110).slice(10));
  await assert.rejects(run(), /无法核对整秒/);
  assert.equal(cursors.length, 4);
});

test("aborting a pending provider settles immediately even if fetch ignores the signal", async t => {
  const controller = new AbortController();
  const calls = mockBatches(t, n => {
    if (n === 1) return book(110);
    controller.abort();
    return new Promise(() => {});
  });
  await assert.rejects(run(controller.signal), { name: "AbortError" });
  await assert.rejects(run(controller.signal), { name: "AbortError" });
  assert.equal(calls.length, 2);
});

test("invalid request identities and closed dates fail before provider I/O", async t => {
  const calls = mockBatches(t, () => book(1));
  for (const code of ["", "sh000001", "920001", "AAPL"]) {
    await assert.rejects(fetchTencentTradeBatches({ ...request, code }, new AbortController().signal), /代码无效/);
  }
  await assert.rejects(fetchTencentTradeBatches({ ...request, date: "2026-12-27" }, new AbortController().signal), /交易日无效/);
  assert.equal(calls.length, 0);
});

test("the page timeout includes reading a stalled response body", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  mockBatches(t, () => new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  const result = assert.rejects(run(), { name: "TimeoutError" });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(4_000);
  await result;
  assert.equal(cancelled, true);
});

test("fast pages cannot consume an unbounded number of requests before the deadline", async t => {
  const calls = mockBatches(t, (_, cursor) => {
    const last = Number.isFinite(cursor) ? cursor : 12_000;
    return Array.from({ length: 100 }, (_, i) => tick(last - 99 + i));
  });
  await assert.rejects(run(), /请求超限/);
  assert.equal(calls.length, 128);
});
