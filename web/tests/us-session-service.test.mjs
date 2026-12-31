import assert from "node:assert/strict";
import test from "node:test";
import { classifySession } from "../app/lib/usSessionClock.ts";
import { createUSSessionLoader } from "../app/lib/usSessionService.ts";

const now = new Date("2026-12-31T06:40:00Z"); // 01:40 ET
const signal = new AbortController().signal;
const reserve = async () => [];
const latest = ["2026-12-30T12:00", "2026-12-30T14:30", "2026-12-30T21:00", "2026-12-31T01:00", "2026-12-31T06:35"];

function candle(utc, price = 10, minutes = 5) {
  const start = new Date(utc + ":00Z");
  const local = classifySession(start, minutes, new Date("2027-02-01T00:00:00Z"));
  assert.ok(local);
  return { ...local, at: start.toISOString(), minutes, source: "Test Feed", volume: 30,
    open: price, high: price + 1, low: price - 1, close: price };
}

test("the four most recent sessions are distinct, sorted, and keep the overnight civil dates", async () => {
  let calls = 0;
  const set = latest.map(at => candle(at));
  const load = createUSSessionLoader(async () => [
    ...set.toReversed(), set[0], candle("2026-12-30T06:35"), candle("2026-12-29T19:30"),
    candle("2026-12-31T06:40"), { ...set[0], volume: 0 }, { ...set[0], interpolated: true },
  ], async () => { calls++; return []; });
  const data = await load("AAPL", signal, now);
  assert.deepEqual(data.bars, set);
  assert.deepEqual(data.bars.map(bar => bar.session), ["pre", "regular", "post", "overnight", "overnight"]);
  assert.deepEqual(data.bars.slice(-2).map(bar => bar.date), ["2026-12-30", "2026-12-31"]);
  assert.match(data.issues.join(" "), /空档/);
  assert.doesNotMatch(data.issues.join(" "), /暂无|近 20 分钟/);
  assert.equal(calls, 1, "sparse pre/post sessions need a backup despite a regular print");
});

test("a half-day afternoon, a holiday and the next Sunday night respect separate trading dates", async () => {
  const halfDay = ["2026-12-24T13:00", "2026-12-24T17:55", "2026-12-24T18:00", "2026-12-24T21:55"].map(at => candle(at));
  const priorNight = candle("2026-12-24T01:00");
  const sunday = candle("2026-12-28T01:00");
  const load = createUSSessionLoader(async () => [priorNight, ...halfDay, sunday], reserve);
  const holiday = await load("TSLA", signal, new Date("2026-12-25T20:00:00Z"));
  assert.deepEqual(holiday.bars, [priorNight, ...halfDay]);
  const night = await load("TSLA", signal, new Date("2026-12-28T01:45:00Z"));
  assert.deepEqual(night.bars, [...halfDay, sunday]);
  assert.match(night.issues.join(" "), /夜盘近 20 分钟/);
});

test("stale or cancelled prices never substitute for missing sessions", async () => {
  const load = createUSSessionLoader(async () => [candle("2026-12-21T02:00"), candle("2026-12-21T11:00"),
    candle("2026-12-18T19:00"), candle("2026-12-21T14:30")], reserve);
  const data = await load("LNOK", signal, new Date("2026-12-21T18:00:00Z"));
  assert.deepEqual(data.bars.map(bar => bar.session), ["regular"]);
  assert.match(data.issues.join(" "), /夜盘、盘前、盘后暂无/);
  assert.match(data.issues.join(" "), /盘中近 20 分钟/);
});

test("a reserve provider can fill empty periods but cannot splice a second tape into an existing one", async () => {
  const pre = candle(latest[0]), regular = candle(latest[1]);
  const load = createUSSessionLoader(async () => [pre], async () => [
    { ...pre, source: "Other", volume: 500 }, candle("2026-12-30T12:05"), regular,
  ]);
  const data = await load("NVDA", signal, now);
  assert.deepEqual(data.bars, [pre, regular]);
});

test("overlapping bars or conflicting duplicates discard the affected source session", async () => {
  const pre = candle(latest[0]), regular = candle(latest[1]);
  for (const other of [candle(latest[1], 20), candle("2026-12-30T14:34")]) {
    const load = createUSSessionLoader(async () => [pre, regular, other], reserve);
    const data = await load("SOXL", signal, now);
    assert.deepEqual(data.bars, [pre]);
    assert.match(data.issues.join(" "), /盘中.*冲突/);
  }
});

test("a complete day of 288 settled bars has no synthetic gaps or stale flags", async () => {
  const rows = Array.from({ length: 288 }, (_, index) => {
    const start = Date.parse("2026-12-31T01:00:00Z") + index * 300_000;
    return candle(new Date(start).toISOString().slice(0, 16));
  });
  const load = createUSSessionLoader(async () => rows, reserve);
  const data = await load("NVDA", signal, new Date("2027-01-01T01:00:00Z"));
  assert.deepEqual(data.bars, rows);
  assert.deepEqual(data.issues, []);
});

test("completed results are copied and age out by symbol, minute and capture time", async () => {
  let calls = 0;
  const load = createUSSessionLoader(async () => [candle(latest[1], 10 + ++calls)], reserve);
  const read = (code, delta) => load(code, signal, new Date(now.valueOf() + delta));
  const first = await read("NVDA", 0);
  first.bars[0].open = 0;
  first.issues.push("edited");
  const cached = await read("NVDA", 9999);
  assert.equal(cached.bars[0].open, 11);
  assert.equal(cached.asOf, first.asOf);
  assert.ok(!cached.issues.includes("edited"));
  await read("SOXL", 1000);
  await read("NVDA", 10_000);
  await read("NVDA", 9_999);
  await read("NVDA", 59_000);
  await read("NVDA", 60_000);
  assert.equal(calls, 6);
});

test("in-flight results do not share cancellation or overwrite newer snapshots", async () => {
  const gate = Promise.withResolvers();
  let requests = 0;
  const load = createUSSessionLoader(async () => ++requests === 1 ? gate.promise : [candle(latest[1], 20)], reserve);
  const before = load("AAPL", signal, now);
  const after = await load("AAPL", signal, new Date(now.valueOf() + 1000));
  gate.resolve([candle(latest[1], 10)]);
  await before;
  assert.deepEqual(await load("AAPL", signal, new Date(now.valueOf() + 2000)), after);
  assert.equal(requests, 2);
});

test("aborted callers reject, hard deadlines preserve partial data and missing feeds retry", async () => {
  const stuck = () => new Promise(() => {});
  const pre = candle(latest[0]);
  let calls = 0;
  const load = createUSSessionLoader(async () => { calls++; return [pre]; }, stuck, 20);
  const cancel = new AbortController();
  const pending = load("TSLA", cancel.signal, now);
  await Promise.resolve();
  cancel.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const partial = await load("TSLA", signal, now);
  assert.deepEqual(partial.bars, [pre]);
  assert.match(partial.issues.join(), /超时/);
  await load("TSLA", signal, now);
  assert.equal(calls, 3);
  const failed = createUSSessionLoader(async () => { throw Error("private diagnostic"); }, reserve);
  const empty = await failed("TSLA", signal, now);
  assert.deepEqual(empty.bars, []);
  assert.match(empty.issues.join(), /暂不可用/);
  assert.doesNotMatch(empty.issues.join(), /private/);
});

test("invalid tickers and unknown calendar years never hit the providers", async () => {
  let calls = 0;
  const load = createUSSessionLoader(async () => { calls++; return []; }, reserve);
  for (const code of ["", "us:SOXL", "aapl", " TSLA ", ["NVDA"]]) await assert.rejects(load(code, signal, now));
  assert.deepEqual((await load("AAPL", signal, new Date("2033-12-30T20:00:00Z"))).bars, []);
  assert.equal(calls, 0);
});

test("all attempted providers failing rejects, unlike successful responses without trades", async () => {
  const fail = async () => { throw new Error("private diagnostic"); };
  const down = createUSSessionLoader(fail, fail);
  await assert.rejects(down("AAPL", signal, now), /^Error: 美股时段行情源暂不可用$/);
  // A completed premarket is recoverable even before the first regular bar.
  const pre = candle(latest[0]);
  const beforeFirstClose = createUSSessionLoader(fail, async () => [pre, candle(latest[1])]);
  const opening = await beforeFirstClose("AAPL", signal, new Date("2026-12-30T14:31:00Z"));
  assert.deepEqual(opening.bars, [pre]);
  assert.match(opening.issues.join(), /盘中首根/);
  const timeout = createUSSessionLoader(() => new Promise(() => {}), reserve, 20);
  await assert.rejects(timeout("AAPL", signal, now), /行情源暂不可用/);
  const empty = await createUSSessionLoader(reserve, fail)("AAPL", signal, now);
  assert.deepEqual(empty.bars, []);
  assert.match(empty.issues.join(" "), /暂无/);
});

test("whole-session replacement gains covered timestamps without mixing volumes, retaining the primary on price conflict", async () => {
  const regular = candle(latest[1]);
  const primary = async () => [regular, candle(latest[0])];
  const extra = { ...candle("2026-12-30T14:35"), source: "other", volume: 25 };
  const shared = { ...regular, source: "other", volume: 200 };
  const read = rows => createUSSessionLoader(primary, reserve, 500, { sina: async () => rows })("TSLA", signal, now);
  const full = await read([extra, shared, shared]);
  assert.deepEqual(full.bars, [candle(latest[0]), shared, extra]);
  assert.match(full.issues.join(), /盘中.*1 根成交量不同.*30 \/ 200 股/);
  const conflict = await read([{ ...candle(latest[1], 20), source: "other" }, extra]);
  assert.match(conflict.issues.join(), /价格区间/);
  assert.deepEqual(conflict.bars, await primary().then(rows => rows.reverse()));
  assert.deepEqual((await read([extra])).bars, [candle(latest[0]), regular]);
  assert.deepEqual((await read([shared])).bars, [candle(latest[0]), regular]);
});

test("an outage is distinct from a valid response without trades for each session", async () => {
  const fail = async () => { throw Error("offline"); };
  const read = (main, alt) => createUSSessionLoader(main, alt, 1000, {
    sina: async () => [candle(latest[1])],
  })("NVDA", signal, now);
  assert.deepEqual((await read(fail, fail)).unavailable, ["overnight", "pre", "post"]);
  assert.deepEqual((await read(fail, reserve)).unavailable, ["overnight"]);
  assert.equal((await read(reserve, fail)).unavailable, undefined);
});

test("a reserve covers missing pre and post periods independently of the regular session", async () => {
  const read = createUSSessionLoader(async () => [candle(latest[1])],
    async () => [candle(latest[0]), candle(latest[2]), candle("2026-12-29T21:00")]);
  assert.deepEqual((await read("SPY", signal, now)).bars, latest.slice(0, 3).map(at => candle(at)));
});

test("slow optional sources cannot starve a successful primary or leak cancelled requests", async () => {
  const aborts = [];
  const hanging = (_code, abort) => new Promise(() => {
    abort.addEventListener("abort", () => aborts.push(true));
  });
  const read = createUSSessionLoader(async () => [candle(latest[1])], reserve, 30, { sina: hanging });
  const partial = await read("SPY", signal, now);
  assert.deepEqual(partial.bars, [candle(latest[1])]);
  assert.match(partial.issues.join(), /新浪.*超时/);
  assert.deepEqual(aborts, [true]);
});
