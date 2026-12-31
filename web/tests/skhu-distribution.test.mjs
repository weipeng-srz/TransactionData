import test from "node:test";
import assert from "node:assert/strict";
import { readCorporateAction, reviewPrice } from "../app/lib/corporateActions.ts";
import { adjustUSDailyRows } from "../app/lib/usCorporateActions.ts";
import { fetchUSMarketCsv } from "../app/lib/usStockMarket.ts";
import { parseMonitorDaily } from "../app/lib/monitorMarket.ts";

const september = { date: "2026-09-23", cash: 0.045061, ratio: 1, source: "ProShares", scheduledPayDate: "2026-09-29" };
const december = { date: "2026-12-23", cash: 0.114311, ratio: 1, source: "ProShares", scheduledPayDate: "2026-12-30" };
const prior = "2026-12-22";
const bar = (date, close) => ({ date, open: close, high: close, low: close, close, volume: 10000 });

test("SKHU applies both six-decimal distributions once, including when a provider subsequently backfills them", () => {
  const bars = [bar("2026-09-22", 24.995), bar(september.date, 23.43), bar(prior, 7.88), bar(december.date, 8.02)];
  const events = [september, december].map(({ date, cash }) => ({ date, cash, ratio: 1, source: "新浪美股复权" }));
  for (const feed of [events.slice(0, 1), events]) {
    const context = adjustUSDailyRows(bars, "SKHU", feed);
    assert.deepEqual(context.get(september.date).action, september);
    assert.deepEqual(context.get(december.date).action, december);
    assert.equal(context.get(december.date).factor, 1);
    assert.ok(Math.abs(context.get(prior).factor - 7.88 / 7.765689) < 1e-10);
    assert.ok(Math.abs(context.get("2026-09-22").factor - (7.88 / 7.765689) * (24.995 / 24.949939)) < 1e-10);
  }
  assert.equal(adjustUSDailyRows(bars.slice(0, -1), "SKHU", events).get(prior).factor, 1);
  assert.equal(adjustUSDailyRows(bars, "SKHY", []).get(prior).factor, 1);
});

test("ProShares CSV notices require the exact symbol, date, issuer, cash and ratio", () => {
  const cells = new Map([["权益来源", "ProShares"], ["旧股派现", "0.114311"], ["新旧股比", "1"]]);
  assert.deepEqual(readCorporateAction(december.date, cells, "SKHU"), december);
  assert.equal(readCorporateAction(december.date, cells, "SPCF"), undefined);
  assert.equal(readCorporateAction(december.scheduledPayDate, cells, "SKHU"), undefined);
  assert.equal(readCorporateAction(september.date, cells, "SKHU"), undefined);
  for (const [key, value] of [["权益来源", "Direxion"], ["旧股派现", "0.11431"], ["新旧股比", "2"]]) {
    assert.equal(readCorporateAction(december.date, new Map(cells).set(key, value), "SKHU"), undefined);
  }
});

test("SKHU rechecks cached factors, preserves raw prices and never credits the issuer payment date again", async t => {
  const now = new Date("2026-12-30T21:05:00Z");
  const stock = { code: "SKHU", market: "US", currency: "USD", shares: 1, cost: 9, updatedAt: "2026-12-17T18:00:00Z" };
  const rows = [[prior, 7.88], [december.date, 8.02], ["2026-12-24", 7.60], ["2026-12-28", 7.255],
    ["2026-12-29", 6.745], [december.scheduledPayDate, 6.58]].map(([d, c]) => ({ d, c, o: c, h: c, l: c, v: 10000 }));
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("getDailyK")) return new Response(JSON.stringify(rows));
    if (String(url).endsWith("SKHU_qfq.js")) return new Response("var SKHU_qfq= " + JSON.stringify({ total: 2,
      data: [{ d: september.date, f: 1, c: 0 }, { d: "1970-01-01", f: 1, c: -0.045061 }] }));
    return new Response("unavailable", { status: 503 });
  });
  const csv = await fetchUSMarketCsv({ code: stock.code, days: 20 });
  const { candles, history } = parseMonitorDaily(csv, stock, now);
  assert.deepEqual(history.actions, [december]);
  assert.equal(history.bars.get(prior).close, 7.88);
  assert.equal(candles[0].close, 7.765689);
  const ex = reviewPrice(stock.code, "US", { date: december.date, price: 8.02, previousClose: 7.88 }, history, stock);
  assert.ok(Math.abs(ex.result.change - 0.254311) < 1e-10);
  const payDay = { date: december.scheduledPayDate, price: 6.58, previousClose: 6.745 };
  assert.equal(reviewPrice(stock.code, "US", payDay, history, stock), undefined);
  assert.match(reviewPrice(stock.code, "US", { ...payDay, previousClose: 6.75 }, history, stock).issue, /前收/);
  for (const staleCsv of [csv.replace("旧股派现=0.114311", "旧股派现=0.114"),
    csv.replace(/前复权因子=1\.\d+/, "前复权因子=1"), csv.replaceAll("7.76568900", "7.88000000")]) {
    const stale = parseMonitorDaily(staleCsv, stock, now);
    assert.deepEqual(stale.history.unverifiedDates, [december.date]);
  }
});
