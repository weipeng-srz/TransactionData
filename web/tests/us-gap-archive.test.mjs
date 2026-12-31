import assert from "node:assert/strict";
import test from "node:test";
import { adjustUSDailyRows } from "../app/lib/usCorporateActions.ts";
import { confirmsUSGap, largeUSGap, supplementUSHistory } from "../app/lib/usDailySupplement.ts";
import { archivedUSGapEvidence } from "../app/lib/usGapArchive.ts";
import { fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";

const at = new Date("2026-12-29T05:21:50.000Z");
const id = "107.SOXL";
const before = "2026-11-20", after = "2026-11-23";

test("paired gap evidence is dated, symbol-specific and cannot manufacture an adjustment", () => {
  for (const wrong of ["105.SOXL", "107.MUU", "SOXL", "107.SOXL.AM"]) {
    assert.equal(archivedUSGapEvidence(wrong, at), undefined);
  }
  assert.equal(archivedUSGapEvidence(id, new Date(+at - 1)), undefined);
  assert.equal(archivedUSGapEvidence(id, new Date(NaN)), undefined);
  const evidence = archivedUSGapEvidence(id, at);
  const left = evidence.raw.get(before), right = evidence.raw.get(after);
  assert.equal(evidence.archivedAt, at.toISOString());
  assert.deepEqual([...evidence.raw.keys()], [before, after]);
  assert.ok(confirmsUSGap(evidence, left, right, 1));
  assert.equal(confirmsUSGap(evidence, left, right, 1.02), false);
  assert.equal(confirmsUSGap(evidence, { ...left, volume: 0 }, right, 1), false);
  assert.equal(confirmsUSGap(evidence, left, { ...right, high: 44.88 }, 1), false);
  assert.equal(adjustUSDailyRows([left, right], "SOXL", null, evidence).get(after).uncertain, true);
  const muu = archivedUSGapEvidence("105.MUU", at);
  assert.deepEqual([...muu.raw.keys()], ["2026-06-24", "2026-06-25", before, after]);
  assert.equal(confirmsUSGap(muu, muu.raw.get(before), muu.raw.get(after), 1), false);
  assert.equal(confirmsUSGap(muu, muu.raw.get("2026-06-24"), muu.raw.get("2026-06-25"), 1), false);
  const exDate = "2026-12-10";
  const days = [muu.raw.get(before), muu.raw.get(after), { ...right, date: "2026-12-09", close: 13.64 },
    { ...right, date: exDate, close: 12.07 }];
  assert.equal(adjustUSDailyRows(days, "MUU", [], muu).get(after).gapVerified, true);
});

test("NBIL and MRNX retain only their observed adjacent gap pairs, each subject to independent checks", () => {
  for (const [identity, dates] of [
    ["105.NBIL", ["2026-07-30", "2026-08-12", "2026-11-12", "2026-11-23"]],
    ["107.MRNX", ["2026-08-19", "2026-12-17"]],
  ]) {
    const evidence = archivedUSGapEvidence(identity, at);
    assert.equal(evidence.raw.size, 2 * dates.length);
    assert.equal(evidence.adjusted.size, 2 * dates.length);
    const rows = [...evidence.raw.values()];
    for (const [index, date] of dates.entries()) {
      const left = rows[index * 2], right = rows[index * 2 + 1];
      assert.equal(right.date, date);
      assert.equal(largeUSGap(left, right), true);
      assert.equal(confirmsUSGap(evidence, left, right, 1), true);
      assert.equal(confirmsUSGap(evidence, left, { ...right, close: right.close - 0.1 }, 1), false);
      assert.equal(confirmsUSGap(evidence, left, right, 1.01), false);
    }
  }
});

test("a contradictory Tencent repair response vetoes the affected archived pair", async t => {
  const listing = Object.assign(Array(38).fill(""), { 0: "200", 2: "SOXL.AM", 35: "USD" });
  const rows = [...archivedUSGapEvidence(id, at).raw.values()];
  const later = { ...rows[1], date: "2026-11-25" };
  const day = [...rows, { ...later, date: "2026-11-24" }, later]
    .map(bar => [bar.date, ...[bar.open, bar.close, bar.high, bar.low, bar.volume].map(n => n.toFixed(3))]);
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "qt.gtimg.cn") return new Response('v_usSOXL="' + listing.join("~") + '";');
    if (url.hostname === "web.ifzq.gtimg.cn") {
      return Response.json({ code: 0, data: { "usSOXL.AM": { day, qt: { "usSOXL.AM": listing } } } });
    }
    return new Response("", { status: 503 });
  });
  const check = async () => {
    const data = await supplementUSHistory("SOXL", 20, [...rows, later], [], new Set(), undefined, [], at);
    assert.ok(data.supplements.has("2026-11-24"));
    return adjustUSDailyRows(data.rows, "SOXL", [], data.evidence).get(after);
  };
  assert.equal((await check()).gapVerified, true);
  day[0][2] = "30.890";
  assert.equal((await check()).uncertain, true);
  day[0][2] = "30.880";
  day[1][5] = "0.000";
  assert.equal((await check()).uncertain, true);
});

test("dated OHLCV may confirm the existing raw prices on transport failure, never replace fresh evidence", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: +at });
  const bars = [
    { d: before, o: "42.40", c: "30.88", h: "42.57", l: "29.82", v: 543736186 },
    { d: after, o: "44.82", c: "43.21", h: "44.85", l: "40.68", v: 400320876 },
  ];
  const lines = [
    before + ",42.400,30.880,42.570,29.820,543736192,19369431296.000",
    after + ",44.820,43.210,44.850,40.680,400320880,16808655104.000",
  ];
  const listing = Object.assign(Array(36).fill(""), { 0: "200", 2: "SOXL.AM", 35: "USD" });
  const source = { actions: true, raw: undefined, adjusted: undefined };
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("getDailyK")) return Response.json(bars);
    if (url.pathname.endsWith("_qfq.js") && source.actions) {
      return new Response('var SOXL_qfq= {"total":1,"data":[{"d":"1900-01-01","f":"1","c":"0"}]}');
    }
    if (url.hostname === "qt.gtimg.cn") return new Response('v_usSOXL="' + listing.join("~") + '";');
    if (url.hostname === "push2his.eastmoney.com") {
      const klines = url.searchParams.get("fqt") === "0" ? source.raw : source.adjusted;
      if (klines) return Response.json({ rc: 0, data: { code: "SOXL", market: 107, decimal: 3, klines } });
      throw new TypeError("network unavailable");
    }
    return new Response("", { status: 503 });
  });
  const read = () => fetchUSMarketCsv({ code: "SOXL", days: 20 });
  const dateStamp = /跳空存档时间=2026-12-29T05:21:50.000Z/;
  const pending = /交易日期=2026-11-23,[^\n]*权益待核验=1/;
  const archived = await read();
  assert.match(archived, dateStamp);
  assert.doesNotMatch(archived, /日线来源=|权益待核验=1/);
  source.actions = false;
  assert.match(await read(), pending);
  source.actions = true;
  source.raw = lines;
  assert.match(await read(), dateStamp);
  source.raw = [lines[0].replace("543736192", "543736193"), lines[1]];
  assert.match(await read(), pending);
  source.raw = lines;
  for (const adjusted of [[lines[0], lines[1].replace("44.850", "44.851")], [lines[1]], ["malformed"]]) {
    source.adjusted = adjusted;
    const conflict = await read();
    assert.match(conflict, pending);
    assert.doesNotMatch(conflict, dateStamp);
  }
  source.adjusted = lines;
  const live = await read();
  assert.match(live, /跳空复核=/);
  assert.doesNotMatch(live, dateStamp);
});

test("a subsequent cash distribution rebases chart prices but not archived gap pairs", () => {
  for (const [ticker, identity, previous, cash] of [["SOXL", id, 39.64, 0.15176], ["MUU", "105.MUU", 12.95, 0.13033]]) {
    const evidence = archivedUSGapEvidence(identity, at);
    const prior = evidence.raw.get(before), next = evidence.raw.get(after);
    const bar = (date, close) => ({ ...next, date, open: close, close });
    const rows = [prior, next, ...(ticker === "MUU" ? [bar("2026-12-09", 13.64), bar("2026-12-10", 12.07)] : []),
      bar("2026-12-28", previous), bar("2026-12-29", previous - cash)];
    const checked = adjustUSDailyRows(rows, ticker, [], evidence);
    assert.equal(checked.get(after).gapVerified, true);
    assert.equal(checked.get("2026-12-28").factor, previous / (previous - cash));
    assert.equal(checked.get("2026-12-29").factor, 1);
    assert.equal(adjustUSDailyRows(rows, ticker, null, evidence).get(after).uncertain, true);
    assert.equal(adjustUSDailyRows(rows, ticker, [], { raw: evidence.raw, adjusted: evidence.adjusted }).get(after).uncertain, true);
    const conflict = [{ ...prior, high: prior.high + 1 }, ...rows.slice(1)];
    assert.equal(adjustUSDailyRows(conflict, ticker, [], evidence).get(after).uncertain, true);
    rows.splice(-2, 1);
    assert.equal(adjustUSDailyRows(rows, ticker, [], evidence).get(after).uncertain, true);
  }
});
