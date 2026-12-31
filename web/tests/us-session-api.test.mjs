import assert from "node:assert/strict";
import test from "node:test";
import { createUSSessionHandler, GET } from "../app/api/us-sessions/route.ts";
import { requiresAccount } from "../app/lib/accessPolicy.ts";

const path = "/api/us-sessions";
const request = (query, init) => new Request("https://example.test" + path + "?" + query, init);
const asOf = "2026-12-30T21:30:00.000Z";
const bars = [
  ["overnight", "02:00", "2026-12-29", "21:00"],
  ["pre", "12:45", "2026-12-30", "07:45"],
  ["regular", "15:00", "2026-12-30", "10:00"],
  ["post", "21:10", "2026-12-30", "16:10"],
].map(([session, utc, date, time]) => ({
  at: `2026-12-30T${utc}:00.000Z`, date, time, session, minutes: 5, source: "fixture",
  open: 10, high: 11, low: 9, close: 10.0051, volume: 100,
}));

async function responseBody(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-trendsight-market"), "US");
  assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/i);
  const payload = await response.json();
  if (status !== 200) {
    assert.equal(typeof payload.error, "string");
    assert.ok(payload.error.trim());
    assert.equal(payload.bars, undefined);
  }
  return payload;
}

test("the standalone US session viewer is available to guests", () => {
  assert.equal(requiresAccount(path), false);
  assert.equal(requiresAccount(path + "/"), false);
});

test("US session GET rejects ambiguous or malformed symbols before calling providers", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected provider request"); });
  for (const query of [
    "", "code=", "code=600000", "code=aapl", "code=US%3AAAPL", "code=%20AAPL",
    "code=AAPL%0A", "code=AAPL%2FQQQ", "code=ABCDEFGHIJK", "code=AAPL&code=AAPL",
    "code=AAPL&code=QQQ", "code=AAPL&market=CN",
  ]) await responseBody(await GET(request(query)), 400);
  const denied = await GET(request("code=AAPL", { method: "POST" }));
  await responseBody(denied, 405);
  assert.equal(denied.headers.get("allow"), "GET");
  assert.equal(network.mock.callCount(), 0);
});

test("simultaneous US requests keep dates, precision, missing-session notices and symbols separate", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(asOf) });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const full = { code: "BRK.B", asOf, bars, issues: [] };
  const empty = { code: "AAPL", asOf, bars: [], issues: ["本轮未取得可核验的分时成交"] };
  const read = createUSSessionHandler(async (code, signal, now) => {
    assert.equal(now.toISOString(), asOf);
    assert.equal(signal.aborted, false);
    if (code === full.code) {
      started.resolve();
      await release.promise;
      return full;
    }
    assert.equal(code, empty.code);
    return empty;
  });
  const first = read(request("code=BRK.B"));
  await started.promise;
  try {
    assert.deepEqual(await responseBody(await read(request("code=AAPL")), 200), empty);
  } finally { release.resolve(); }
  assert.deepEqual(await responseBody(await first, 200), full);
});

test("the public GET reads four sessions and rejects a wrong symbol when the backup is offline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(asOf) });
  const historicals = bars.map(bar => ({
    begins_at: bar.at.replace(".000Z", "Z"), session: bar.session === "regular" ? "reg" : bar.session,
    open_price: String(bar.open), high_price: String(bar.high), low_price: String(bar.low),
    close_price: String(bar.close), volume: bar.volume, interpolated: false,
  }));
  t.mock.method(globalThis, "fetch", async url => {
    if (new URL(url).hostname !== "api.robinhood.com") return new Response(null, { status: 503 });
    return Response.json({ symbol: "AAPL", interval: "5minute", span: "day", bounds: "24_5", historicals });
  });
  const apple = await responseBody(await GET(request("code=AAPL")), 200);
  assert.equal(apple.code, "AAPL");
  assert.deepEqual(apple.bars, bars.map(bar => ({ ...bar, source: "Robinhood" })));
  assert.ok(apple.issues.length > 0, "sparse observations must disclose coverage gaps");
  const other = await responseBody(await GET(request("code=MSFT")), 502);
  assert.doesNotMatch(JSON.stringify(other), /AAPL/);
});

test("a correct symbol with zero volume gives an empty session result even when the backup is offline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(asOf) });
  t.mock.method(globalThis, "fetch", async url => {
    if (new URL(url).hostname !== "api.robinhood.com") return new Response(null, { status: 503 });
    return Response.json({ symbol: "QQQ", interval: "5minute", span: "day", bounds: "24_5", historicals: [{
      begins_at: "2026-12-30T15:00:00Z", session: "reg", interpolated: false, volume: 0,
      open_price: "10", high_price: "10", low_price: "10", close_price: "10",
    }] });
  });
  const result = await responseBody(await GET(request("code=QQQ")), 200);
  assert.equal(result.code, "QQQ");
  assert.deepEqual(result.bars, []);
  assert.ok(result.issues.length > 0);
});

test("a failed load or invalid US session envelope never echoes provider details or another stock", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(asOf) });
  const valid = { code: "AAPL", asOf, bars, issues: [] };
  for (const invalid of [
    null, { code: "QQQ" }, { asOf: "yesterday" }, { asOf: new Date(Date.now() + 1).toISOString() },
    { bars: {} }, { issues: "bad" }, { issues: [3] },
  ]) {
    const read = createUSSessionHandler(async () => invalid && { ...valid, ...invalid });
    await responseBody(await read(request("code=AAPL")), 502);
  }
  const failed = createUSSessionHandler(async () => { throw new Error("upstream-internal-detail"); });
  const body = await responseBody(await failed(request("code=AAPL")), 502);
  assert.doesNotMatch(JSON.stringify(body), /upstream-internal-detail/);
});

test("an already cancelled US session request never starts collection", async () => {
  let calls = 0;
  const read = createUSSessionHandler(async () => { calls++; });
  await responseBody(await read(request("code=MSFT", { signal: AbortSignal.abort() })), 499);
  assert.equal(calls, 0);
});

test("cancellation and timeout both abort the provider and settle even if it ignores the signal", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const status of [499, 504]) {
    const client = new AbortController(), started = Promise.withResolvers();
    const read = createUSSessionHandler(async (_, signal) => {
      started.resolve(signal);
      return new Promise(() => {});
    }, 100);
    const pending = read(request("code=MSFT", { signal: client.signal }));
    const provider = await started.promise;
    assert.equal(provider.aborted, false);
    if (status === 499) client.abort();
    else t.mock.timers.tick(100);
    await responseBody(await pending, status);
    assert.equal(provider.aborted, true);
    assert.equal(client.signal.aborted, status === 499);
  }
});
