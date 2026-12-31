import test from "node:test";
import assert from "node:assert/strict";
import { createUsdCnyHandler } from "../app/api/usd-cny/route.ts";
import { usdCnyFreshness, validUsdCny } from "../app/lib/usdCny.ts";
import { parseUsdCny, loadUsdCny } from "../app/lib/usdCnyProviders.ts";
import { watchUsdCny } from "../app/hooks/useUsdCny.ts";

const now = Date.parse("2026-12-31T07:15:00Z");
const qq = 'v_whUSDCNY="310~美元人民币~USDCNY~6.6665~0~20261231151436~6.662~6.6639~6.674~6.663~6.6665~6.6667~0.0045~0.07~0~0~0~0~0~7~6.5~2026-12-31";';
const sina = 'var hq_str_fx_susdcny="15:14:02,6.6661000000,6.6665000000,6.6620000000,111,6.6639,6.6741,6.6630,6.6663000000,在岸人民币,0.0645,0.0043,0.0111,说明,0,0,,2026-12-31";';
const quote = parseUsdCny("腾讯财经", qq, now);
const url = "https://example.test/api/usd-cny";
const request = () => new Request(url);
const signal = new AbortController().signal;
const flush = () => new Promise(resolve => setImmediate(resolve));

test("USD/CNY separates provider timestamps from collection and reads last price instead of bid or prior close", () => {
  assert.equal(quote.rate, 6.6665);
  assert.equal(quote.quotedAt, "2026-12-31T07:14:36.000Z");
  assert.equal(quote.fetchedAt, new Date(now).toISOString());
  const second = parseUsdCny("新浪财经", sina, now);
  assert.equal(second.rate, 6.6663);
  assert.equal(second.quotedAt, "2026-12-31T07:14:02.000Z");
  for (const patch of [{ rate: 0.15 }, { rate: 0 }, { pair: "USD/CNH" }, { source: "X" }, { fetchedAt: "invalid" }]) {
    assert.equal(validUsdCny({ ...quote, ...patch }, now), false);
  }
  for (const bad of [qq+qq, qq.replace("2026-12-31", "2026-12-29"), qq.replace("~USDCNY", "~USDCNH"),
    qq.replace("6.6665", "6.6e0"), qq.replace("151436", "151501"), qq.replace("151436", "241001")]) {
    assert.throws(() => parseUsdCny("腾讯财经", bad, now));
  }
  assert.throws(() => parseUsdCny("新浪财经", sina.replace("在岸","离岸"), now));
  assert.throws(() => parseUsdCny("新浪财经", sina.replace("12-31","02-30"), now));
});

test("age is tied to the original observation, including weekends and the next weekday", () => {
  const at = "2026-12-25T06:00:00Z";
  const age = time => usdCnyFreshness(at, Date.parse(time));
  assert.equal(age("2026-12-25T06:05:00Z"), "live");
  assert.equal(age("2026-12-25T06:05:01Z"), "delayed");
  assert.equal(age("2026-12-25T06:31:00Z"), "stale");
  assert.equal(age("2026-12-27T16:00:00Z"), "delayed");
  assert.equal(age("2026-12-28T01:30:00Z"), "stale");
  assert.equal(age("2027-01-03T16:00:00Z"), "stale");
});

test("bounded FX sources survive one outage or hang and refuse a conflicting or unusable pair", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  // The network returns GBK. Inject decoded provider text in the test response.
  const gbk = text => {
    const chars = { "美":"c3c0","元":"d4aa","人":"c8cb","民":"c3f1","币":"b1d2","在":"d4da","岸":"b0b6" };
    return new Response(Buffer.concat([...text].map(ch => chars[ch] ? Buffer.from(chars[ch],"hex") : Buffer.from(ch))));
  };
  const provider = (primary, secondary) => async address => address.includes("gtimg") ? primary() : secondary();
  const good = () => gbk(qq);
  assert.equal((await loadUsdCny(signal, provider(good, () => gbk(sina)))).source, "腾讯财经");
  assert.equal((await loadUsdCny(signal, provider(() => new Response(null, {status:503}), () => gbk(sina)))).source, "新浪财经");
  assert.equal((await loadUsdCny(signal, provider(() => new Promise(() => {}), () => gbk(sina)), 30)).rate, 6.6663);
  await assert.rejects(loadUsdCny(signal, provider(good, () => gbk(sina.replace("6.6663000000","6.8663000000")))));
  await assert.rejects(loadUsdCny(signal, provider(() => gbk(qq+" ".repeat(9000)), () => new Response("invalid"))));
});

test("route is fixed to one pair, cancellation is isolated and old evidence cannot displace a newer price", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  let calls = 0;
  const get = createUsdCnyHandler(async () => ++calls === 1 ? quote : parseUsdCny("新浪财经", sina, Date.now()));
  assert.equal((await get(new Request(url+"?symbol=USD/CNH"))).status, 400);
  assert.equal((await get(new Request(url,{method:"POST"}))).status, 405);
  assert.equal((await get(new Request(url,{signal:AbortSignal.abort()}))).status, 499);
  const response = await get(request());
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(await response.json(), quote);
  assert.equal((await get(request())).status, 200);
  assert.equal(calls, 1);
  t.mock.timers.tick(16_000);
  assert.equal((await get(request())).status, 502);
  assert.equal(calls, 2);
});

test("visibility pauses polling, retry preserves the quote clock and manual refresh cannot overlap", async t => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  globalThis.document = doc;
  t.after(() => { delete globalThis.document; });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const updates = [];
  let requests = 0;
  const watcher = watchUsdCny(s => updates.push(s), async () => {
    if (++requests === 1) return quote;
    throw new Error();
  });
  await Promise.all([watcher.refresh(), watcher.refresh(), flush()]);
  assert.equal(requests, 1);
  assert.deepEqual(updates.at(-1).quote, quote);
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(31*60_000);
  await flush();
  assert.equal(requests, 1);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(requests, 2);
  assert.equal(updates.at(-1).quote.freshness, "stale");
  assert.equal(updates.at(-1).quote.fetchedAt, quote.fetchedAt);
  assert.match(updates.at(-1).error, /上次报价/);
  watcher.stop();
  t.mock.timers.tick(65_000);
  await flush();
  assert.equal(requests, 2);
});

test("the Worker uses manual redirect handling and refuses redirected FX replies", async () => {
  const redirects = [];
  await assert.rejects(loadUsdCny(signal, async (_url, init) => {
    redirects.push(init.redirect);
    return Response.redirect("https://example.test/another-pair");
  }));
  assert.deepEqual(redirects, ["manual","manual"]);
});
