import assert from "node:assert/strict";
import test from "node:test";
import { cnObservation } from "../app/lib/cnQuoteCrossCheck.ts";
import { captureMinuteBook, fetchDistributionDay, parseDistributionDay } from "../app/lib/minuteBookEvidence.ts";
import { accountReplayBooks } from "../app/lib/minuteReplay.ts";
import { parseTencentQuoteResponse } from "../app/lib/realtimeMarket.ts";

const date = "2026-12-21", code = "600000";
const at = Date.parse(date + "T01:34:10Z");
const now = new Date(at + 3300);
const limits = { upper: 11, lower: 9 };
const quote = { code, date, time: "09:34:10", fetchedAt: new Date(at + 2100).toISOString(), price: 10, previousClose: 10,
  high: 10.2, low: 9.9, crossCheck: { status: "matched", secondary: { provider: "腾讯", date, code, time: "09:34:11",
    fetchedAt: new Date(at + 2800).toISOString(), previousClose: 10, limits } } };
const book = { stockKey: code, date, time: quote.time, status: "trading", source: "沪深", at, receivedAt: at + 2100,
  bid: 9.99, ask: 10.01, bidSize: 1200, askSize: 5200 };
const history = { priceBasis: "不复权", code, market: "CN", covered: true, factorStart: "2026-10-10", observedAt: date + " 09:34:08",
  updatedAt: new Date(at + 3100).toISOString(), bars: new Map([["2026-12-18", { close: 10, factor: 1 }], [date, { factor: 1 }]]) };
const exDay = { SECURITY_CODE: "301275", ASSIGN_PROGRESS: "实施分配", NOTICE_DATE: "2026-12-11 00:00:00",
  EX_DIVIDEND_DATE: date + " 00:00:00", IMPL_PLAN_PROFILE: "10派3.00元(含税)", PRETAX_BONUS_RMB: 3, BONUS_IT_RATIO: null };
const payload = (rows = [exDay]) => ({ success: true, result: { pages: 1, count: rows.length, data: rows } });
const reports = (rows) => parseDistributionDay(payload(rows), date, at - 6000);
const capture = (day, series = history, q = quote) => captureMinuteBook(book, q, series, day, now);

test("Tencent bounds are optional, scoped to the ticker and never guessed from the previous price", () => {
  const fields = Array(49).fill("");
  Object.assign(fields, { 1:"测试", 2:code, 3:"10.00", 4:"10.00", 5:"9.92", 6:"10", 30:"20261221093410",
    33:"10.20", 34:"9.90", 35:"10/10/10000", 47:"11.01", 48:"8.99" });
  const parse = () => parseTencentQuoteResponse('v_sh600000="' + fields.join("~") + '";', "sh600000");
  const q = { ...parse(), code, fetchedAt: quote.fetchedAt };
  assert.deepEqual(cnObservation(q, "腾讯").limits, { upper: 11.01, lower: 8.99 });
  assert.equal(cnObservation(q, "新浪").limits, undefined);
  for (const high of ["", "0", "10.19", "NaN", "-"]) {
    fields[47] = high;
    assert.equal(parse().limits, undefined);
    assert.equal(parse().price, 10);
  }
  assert.equal(capture(reports(), history, { ...quote, crossCheck: { ...quote.crossCheck,
    secondary: { ...quote.crossCheck.secondary, code: "000001" } } }).upper, undefined);
  assert.equal(capture(reports(), history, { ...quote, crossCheck: { status: "conflict" } }), undefined);
});

test("market-wide implemented distributions are bounded, reusable and fail closed on partial replies", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: at });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async input => {
    const params = new URL(input).searchParams;
    assert.equal(params.get("filter"), "(EX_DIVIDEND_DATE='" + date + "')");
    calls++;
    return calls === 1 ? Response.json(payload()) : new Response("", { status: 503 });
  });
  const signal = new AbortController().signal;
  const day = await fetchDistributionDay(signal);
  assert.deepEqual(day.terms.get("301275"), { cash: .3, split: 1 });
  assert.equal(await fetchDistributionDay(signal), day);
  t.mock.timers.tick(601000);
  assert.equal(await fetchDistributionDay(signal), undefined);
  assert.equal(calls, 2);
  const invalid = [payload([]), { ...payload(), success:false }, { ...payload(), result: { ...payload().result, pages:2 } },
    { ...payload(), result: { ...payload().result, count:2 } }, payload([{ ...exDay, EX_DIVIDEND_DATE: "2026-12-18 00:00:00" }])];
  for (const body of invalid) assert.equal(parseDistributionDay(body,date,at), undefined);
});

test("clean terms require a complete notice list, consecutive verified factors and the raw previous close", () => {
  const clean = capture(reports());
  assert.equal(clean.split, 1);
  assert.equal(clean.cash, 0);
  assert.equal(clean.knownAt, now.valueOf());
  for (const partial of [capture(undefined), capture(reports(), { ...history, adjustmentGap: true }),
    capture(reports(), { ...history, factorStart: undefined }), capture(reports(), { ...history, factorStart: date }),
    capture(reports(), { ...history, bars: new Map([["2026-12-18", { close: 10, factor: 1 }]]) }),
    capture(reports(), { ...history, bars: new Map([["2026-12-18", { close: 10.5, factor: 1 }], [date, { factor: 1 }]]) }),
    capture(reports(), { ...history, bars: new Map([["2026-12-18", { close: 10, factor: 1.01 }], [date, { factor: 1 }]]) }),
    capture({ ...reports(), date: "2026-12-18" })]) {
    assert.equal(partial.cash, undefined);
    assert.equal(partial.upper, 11);
    assert.equal(accountReplayBooks([partial]).verified.length, 0);
  }
});

test("per-ten distributions require the implementation plan and factor/reference agreement", () => {
  const announced = { ...exDay, SECURITY_CODE: code };
  const adjusted = { ...history, bars: new Map([["2026-12-18", { close: 10.30, factor: 1.03 }], [date, { factor: 1 }]]) };
  const cash = capture(reports([announced]), adjusted);
  assert.equal(cash.cash, .3);
  assert.equal(cash.split, 1);
  const both = { ...announced, IMPL_PLAN_PROFILE: "10送2股转增3股派3元(含税)", BONUS_IT_RATIO: 5 };
  const expanded = { ...history, bars: new Map([["2026-12-18", { close: 15.30, factor: 1.53 }], [date, { factor: 1 }]]) };
  assert.equal(capture(reports([both]),expanded).split, 1.5);
  for (const rows of [[announced,announced], [{ ...announced, ASSIGN_PROGRESS:"预案" }], [{ ...announced, PRETAX_BONUS_RMB:null }],
    [{ ...announced, IMPL_PLAN_PROFILE:"未披露" }], [{ ...announced, NOTICE_DATE:"2026-12-23 00:00:00" }], [both]]) {
    assert.equal(capture(reports(rows), adjusted).cash, undefined);
  }
});

test("execution requires same-book terms known in ten seconds and rejects conflicting daily terms", () => {
  const complete = capture(reports());
  const ready = accountReplayBooks([book, complete, complete]);
  assert.equal(ready.books.length, 1);
  assert.equal(ready.verified[0].receivedAt, now.valueOf());
  assert.equal(accountReplayBooks([{ ...complete, knownAt: at + 10001 }]).verified.length, 0);
  assert.equal(accountReplayBooks([{ ...complete, knownAt: at + 3000 }]).verified.length, 0);
  assert.equal(accountReplayBooks([{ ...complete, limitAt: at + 3400 }]).verified.length, 0);
  assert.equal(accountReplayBooks([{ ...complete, ask: 11.01 }]).verified.length, 0);
  assert.equal(accountReplayBooks([complete, { ...complete, receivedAt: at + 2200, upper: 11.1 }]).verified.length, 0);
});
