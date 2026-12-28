import assert from "node:assert/strict";
import test from "node:test";
import { createAccountDataHandlers } from "../app/api/account-data/route.ts";
import { createAuthHandlers } from "../app/lib/authServer.ts";
import { createHoldingSignalHandlers } from "../app/api/holding-signals/route.ts";
import { createResearchStateHandlers } from "../app/api/research-state/route.ts";
import { GET as disclosures } from "../app/api/stock-disclosures/route.ts";
import { GET as turnover } from "../app/api/holding-turnover/route.ts";
import { GET as screener } from "../app/api/screener/route.ts";
import { GET as announcements } from "../app/api/holding-announcements/route.ts";
import { POST as telemetry } from "../app/api/telemetry/route.ts";

const stocks = {};
for (const name of ["local-stock-lookup", "local-stock-financials", "local-stock-news", "local-stock-data",
  "local-stock-trades", "realtime-market", "us-stock-lookup", "us-stock-financials", "us-stock-news",
  "us-stock-data", "us-stock-realtime"]) {
  stocks[name] = (await import("../app/api/" + name + "/route.ts")).POST;
}
const origin = "http://localhost";
const url = origin + "/api/";
const headers = { Origin: origin, "Content-Type": "application/json" };
const post = (input) => new Request(url, { method: "POST", headers, body: JSON.stringify(input) });
const deps = { identifyUser: async () => "a", getDatabase: async () => { throw Error("unexpected database access"); } };
const signals = createHoldingSignalHandlers(deps);
const account = createAccountDataHandlers(deps);
const research = createResearchStateHandlers(deps);
const auth = createAuthHandlers({ getDatabase: async () => ({}) });

test("all JSON routes stop on the first oversized chunk, even if the sender never closes", async () => {
  for (const [name, handler, limit, status, method = "POST"] of [
    ...Object.entries(stocks).map(([name, handler]) => [name, handler, ["realtime-market", "local-stock-trades"].includes(name) ? 2048 : 4096, 400]),
    ["telemetry", telemetry, 2048, 204], ["login", auth.login, 8192, 413], ["register", auth.register, 8192, 413],
    ["logout", auth.logout, 8192, 413], ["holding-signals", signals.POST, 512 * 1024, 413],
    ["research-state", research.PUT, 96 * 1024, 413, "PUT"], ["account-data", account.PUT, 6 * 2 * 1024 * 1024 + 4096, 413, "PUT"],
  ]) {
    let cancelled = false;
    let stream;
    const body = new ReadableStream({
      start(controller) { stream = controller; controller.enqueue(new Uint8Array(limit + 1)); },
      cancel() { cancelled = true; return new Promise(() => {}); },
    });
    const request = new Request(url + name, { method, headers, body, duplex: "half" });
    const pending = handler(request);
    try {
      const result = await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]);
      assert.equal(result?.status, status, name);
      assert.equal(cancelled, true, name);
      assert.equal(body.locked, false, name);
    } finally {
      if (!cancelled) stream.close();
      await pending;
    }
  }
});

test("malformed bytes and disconnected request bodies cannot reach the database or echo content", async () => {
  const secret = "private-fragment";
  const encoder = new TextEncoder();
  for (const [handler, method] of [[account.PUT, "PUT"], [research.PUT, "PUT"], [signals.POST, "POST"],
    [auth.login, "POST"], [stocks["realtime-market"], "POST"]]) {
    const invalid = new Uint8Array([...encoder.encode('{"userId":"a","code":"600519","value":"' + secret), 255, 34, 125]);
    const response = await handler(new Request(url, { method, headers, body: invalid }));
    assert.equal(response.status, 400);
    assert.ok(!(await response.text()).includes(secret));
    const body = new ReadableStream({ start(controller) { controller.error(new Error(secret)); } });
    const failed = await handler(new Request(url, { method, headers, body, duplex: "half" }));
    assert.ok([400, 503].includes(failed.status));
    assert.ok(!(await failed.text()).includes(secret));
  }
});

test("public quote requests reject ambiguous identities, sizes and booleans before any fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  for (const [name, handler] of Object.entries(stocks)) {
    const key = name.includes("lookup") ? "query" : "code";
    const value = name.startsWith("us-") ? "AAPL" : "600519";
    for (const input of [{ [key]: [value], date: "2026-12-25" }, { [key]: value, date: "2026-12-25",
      market: name.startsWith("us-") ? "CN" : "US" }]) {
      assert.equal((await handler(post(input))).status, 400, name);
    }
  }
  for (const [name, input] of [
    ["local-stock-data", { code: "000001", kind: "indices" }], ["us-stock-data", { code: "AAPL", days: [60] }],
    ["local-stock-news", { code: "000001", limit: true }], ["us-stock-lookup", { query: "AAPL", multiple: "false" }],
    ["realtime-market", { code: "600519", includeMinuteFallback: "true" }],
    ["us-stock-realtime", { code: "AAPL", currency: "CNY" }],
  ]) assert.equal((await stocks[name](post(input))).status, 400, name);
  assert.equal(fetch.mock.callCount(), 0);
});

test("duplicate scopes, unsupported markets and mixed signal operations fail before I/O", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const database = t.mock.fn(deps.getDatabase);
  const routes = createHoldingSignalHandlers({ ...deps, getDatabase: database });
  for (const [endpoint, query, extra] of [
    [disclosures, "code=399001&date=2026-12-25"], [disclosures, "code=600519&date=2026-12-25&date=2026-12-24"],
    [turnover, "code=399001"], [turnover, "code=600519&scope=value"], [turnover, "code=600519&code=000001"],
    [announcements, "stock=600519&stock=000001&date=2026-12-25"],
    [screener, "market=US&market=CN"], [screener, "market=UK"], [screener, "market=CN&refresh=never"],
    [screener, "market=US", { "X-TrendSight-Sample": "AAPL" }],
    ...["before=123", "version=1", "market=CN&stockKey=US:AAPL", "market=US&market=CN",
       "overview=1&side=B", "replay=0", "archive=1&overview=1"].map(q => [routes.GET, "userId=a&" + q]),
  ]) {
    const response = await endpoint(new Request(url + "?" + query, { headers: extra }));
    assert.equal(response.status, 400, query);
    assert.match(response.headers.get("Cache-Control"), /no-store/);
  }
  assert.equal((await routes.POST(post({ userId: "a", observations: [], readThrough: 1 }))).status, 400);
  assert.equal(database.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("client cancellation reaches every live CN daily and turnover provider, even when fetch ignores abort", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-28T02:02:00Z") });
  const active = [];
  t.mock.method(globalThis, "fetch", (url, { signal }) => new Promise(resolve => {
    active.push({ host: new URL(url).hostname, signal, release: () => resolve(new Response(null, { status: 503 })) });
  }));
  for (const [handler, request, count] of [
    [stocks["local-stock-data"], post({ code: "600517", days: 60 }), 4],
    [turnover, new Request(url + "holding-turnover?code=600517"), 3],
    [turnover, new Request(url + "holding-turnover?code=600518&scope=amount"), 2],
  ]) {
    active.length = 0;
    const controller = new AbortController();
    const pending = handler(new Request(request, { signal: controller.signal }));
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(active.length, count);
      controller.abort();
      const response = await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]);
      assert.ok(active.every(item => item.signal.aborted), active.filter(item => !item.signal.aborted).map(item => item.host).join(", "));
      assert.ok(response && !response.ok);
      assert.match(response.headers.get("Cache-Control"), /no-store/);
    } finally {
      active.forEach(item => item.release());
      await pending;
    }
  }
});

test("a five-minute bar naming another security is not evidence for the requested holding", async t => {
  const { fetchHoldingTurnover } = await import("../app/lib/holdingTurnoverSource.ts");
  t.mock.method(globalThis, "fetch", async input => new URL(input).hostname === "quotes.sina.cn"
    ? Response.json([{ symbol: "sz000001", day: "2026-12-28 09:35:00", close: "10", volume: "100", amount: "1000" }])
    : new Response(null, { status: 503 }));
  const reading = await fetchHoldingTurnover("600516", new Date("2026-12-28T01:35:40Z"));
  assert.equal(reading.turnoverFailed, true);
  assert.equal(reading.turnover.amount, null);
});

test("public response limits stop reading without waiting for EOF, including split multibyte text", async () => {
  const { readProviderText, providerOk } = await import("../app/lib/boundedText.ts");
  const signal = new AbortController().signal;
  const chunks = [...new TextEncoder().encode("中A")].map(n => Uint8Array.of(n));
  let cancelled = 0;
  const body = (close = false) => new ReadableStream({
    start(controller) {
      chunks.forEach(chunk => controller.enqueue(chunk));
      if (close) controller.close();
    },
    cancel() { cancelled++; },
  });
  assert.equal(await readProviderText(new Response(body(true)), 4, signal), "中A");
  await assert.rejects(readProviderText(new Response(body()), 3, signal), /安全上限/);
  await assert.rejects(readProviderText(new Response(body(), { headers: { "Content-Length": "20" } }), 7, signal), /安全上限/);
  assert.equal(providerOk(new Response(body(), { status: 429 })), false);
  assert.equal(cancelled, 3);
});

test("a stalled request releases its body on timeout and on parent cancellation", async () => {
  const { readRequestBody } = await import("../app/lib/requestBody.ts");
  for (const timedOut of [false, true]) {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const request = new Request(url, { method: "POST", body, duplex: "half", signal: controller.signal });
    const result = readRequestBody(request, 512, timedOut ? 10 : 1000);
    if (!timedOut) { await new Promise(resolve => setImmediate(resolve)); controller.abort(); }
    await assert.rejects(result, { name: timedOut ? "TimeoutError" : "AbortError" });
    assert.ok(cancelled);
  }
});

test("daily feeds reject array identifiers even if string coercion would match the requested ticker", async () => {
  const { parseCNDailyResponse } = await import("../app/lib/screenerData.ts");
  const { parseUSDailyResponse } = await import("../app/lib/usStockMarket.ts");
  const row = { day: "2026-12-25", open: 12, high: 12.5, low: 11.5, close: 12, volume: 1e7 };
  for (const patch of [{ symbol: ["sh600000"] }, { code: { value: "600000" } }, { day: row.day + " 24:00:00" }, { volume: 1.5 }]) {
    assert.throws(() => parseCNDailyResponse(JSON.stringify([{ ...row, ...patch }]), "sh600000"));
  }
  assert.throws(() => parseUSDailyResponse('[{"symbol":["AAPL"]}]', "AAPL"), /证券/);
});

test("declared request overflows discard a bounded wire body for keep-alive without admitting it", async () => {
  const { readRequestBody } = await import("../app/lib/requestBody.ts");
  for (const [length, stall] of [[5000, false], [5000, true], [1024 * 1024 + 1, false]]) {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        if (stall) return;
        pulled += 1000;
        controller.enqueue(new Uint8Array(1000));
        if (pulled === length) controller.close();
      },
      cancel() { cancelled = true; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    const req = new Request(url, { method: "POST", headers: { "Content-Length": String(length) }, body, duplex: "half" });
    assert.equal(await readRequestBody(req, 4096, 1000), null);
    assert.equal(body.locked, false);
    assert.equal(cancelled, stall || length > 1024 * 1024);
    assert.equal(pulled, cancelled ? 0 : length);
  }
});
