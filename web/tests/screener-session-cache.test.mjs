import assert from "node:assert/strict";
import test from "node:test";
import { GET } from "../app/api/screener/route.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
const json = market => GET(new Request("https://scan.test/api/screener?market=" + market));
const offline = () => new Response("offline", { status: 404 });
const dates = market => previousEquitySessions(market, "2026-12-28", 30).reverse();

test("CN 09:29:50 → 09:30:02 reopens both the Worker and HTTP screener caches", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T09:29:50+08:00") });
  let pages = 0;
  const bars = dates("CN").map(day => ({day, open:12, high:12.5, low:11, close:12.1, volume:1e7}));
  t.mock.method(globalThis, "fetch", async input => {
    const path = new URL(input).pathname;
    if (path.endsWith("getHQNodeStockCount")) return new Response("1");
    if (path.endsWith("getHQNodeData")) {
      const open = ++pages > 1;
      return Response.json([{code:"600000", symbol:"sh600000", trade:12, settlement:11.9, changepercent:0.84,
        open:11.9, high:12.2, low:11.7, amount:1.2e8, volume:1e7, turnoverratio:1,
        ticktime:open ? "09:30:01" : "15:00:00", day:open ? "2026-12-28" : "2026-12-25"}]);
    }
    if (path.endsWith("getKLineData")) return Response.json(bars);
    return offline();
  });
  const first = await json("CN");
  assert.equal((await first.json()).tradeDate, "2026-12-25");
  t.mock.timers.tick(12_000);
  const second = await json("CN");
  const next = await second.json();
  assert.deepEqual([first.headers.get("cache-control"), pages, second.status, next.tradeDate, next.session],
    ["no-store", 2, 200, "2026-12-28", "连续竞价"]);
});

test("US 15:59:59 → 16:00:01 refuses a pre-close fallback after the score date advances", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T15:59:59-05:00") });
  let failed = false;
  const bars = [...dates("US"), "2026-12-28"].map(d => ({d, o:12, h:12.5, l:11, c:12.1, v:1e7}));
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (failed) return offline();
    if (url.pathname.includes("US_CategoryService.getList")) {
      const data = url.searchParams.get("page") === "1"
        ? [{symbol:"SMPL", market:"NASDAQ", price:12, volume:1e7, chg:2, mktcap:2e9}] : [];
      return new Response("var x=(" + JSON.stringify({count:1, data}) + ")");
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) return new Response("var x=(" + JSON.stringify(bars) + ")");
    return offline();
  });
  const first = await json("US");
  const before = await first.json();
  assert.deepEqual([first.status, before.tradeDate, before.diagnostics.incomplete], [200, "2026-12-24", false]);
  failed = true;
  t.mock.timers.tick(2000);
  const second = await json("US");
  const after = await second.json();
  assert.deepEqual([second.status, after.code, after.delivery, after.tradeDate], [502, "UPSTREAM_UNAVAILABLE", undefined, undefined]);
});
