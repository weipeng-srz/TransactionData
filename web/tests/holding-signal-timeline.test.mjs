import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { createHoldingSignalHandlers } from "../app/api/holding-signals/route.ts";
import { buildSignalObservation, groupRepeatedSignals, selectTimelineCategory } from "../app/lib/holdingSignalTimeline.ts";
import { confirmationDelivery, summarizeMinuteLatency } from "../app/lib/holdingSignalLatency.ts";
import { minuteSignalSamples } from "../app/lib/minuteSignalPerformance.ts";
import { replayEvents } from "../app/lib/minuteReplay.ts";
import { exportHoldingSignalCsv } from "../app/features/portfolio/holdingSignalCsv.ts";
import { readSignalPages } from "../app/features/portfolio/useHoldingSignalTimeline.ts";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { createSignalOutbox } from "../app/lib/signalOutbox.ts";
import { usMinuteSources } from "../app/lib/usMinuteSession.ts";

const date = "2026-12-07";
const utc = (hour) => `${date}T${hour}:00.000Z`;
const stockKey = "002080";
const signal = (side, score, state = "confirmed", price = 42) => ({
  side, score, state, price, reasons: ["测试规则依据"], atClose: false,
});
const snapshot = (observedAt, bars, period = "1m", key = stockKey) => ({
  stockKey: key, period, observedAt, source: "测试行情源",
  bars: bars.map(([time, evidence, provisional = false, tradeDate = date]) => ({ date: tradeDate, time, provisional, signal: evidence })),
});

function service({ legacy = false } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../drizzle/", import.meta.url);
  for (const name of readdirSync(migrations).filter((name) => name.endsWith(".sql") && (!legacy || name < "0006")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  for (const user of ["alice", "bob"]) {
    sqlite.prepare("INSERT INTO users (id,email,display_name,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run(user, user + "@example.test", user, "fixture", utc("05:00"), utc("05:00"));
  }
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          const statement = sqlite.prepare(sql);
          // Node's SQLite wrapper binds numbered parameters by name. D1's bind uses positional values.
          const parameters = sql.includes("?1") ? [Object.fromEntries(args.map((value, index) => ["?" + (index + 1), value]))] : args;
          return {
            run: () => statement.run(...parameters),
            first: () => statement.get(...parameters) ?? null,
            all: () => ({ results: statement.all(...parameters) }),
          };
        },
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const output = statements.map((statement) => statement.all());
        sqlite.exec("COMMIT");
        return output;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  let now = utc("05:00");
  let user = "alice";
  const { POST, GET } = createHoldingSignalHandlers({ getDatabase: async () => db, identifyUser: async () => user, now: () => now });
  const endpoint = "https://trendsight.example/api/holding-signals";
  async function post(payload, { account = user, origin = "https://trendsight.example" } = {}) {
    return POST(new Request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ userId: account, ...payload }),
    }));
  }
  async function query(params = {}) {
    return GET(new Request(endpoint + "?" + new URLSearchParams({ userId: user, ...params })));
  }
  async function read(params) {
    const response = await query(params);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body);
  }
  async function write(observations) {
    const response = await post({ observations });
    assert.equal(response.status, 200, await response.text());
  }
  return { sqlite, post, read, query, write, at: (value) => { now = value; }, identify: (value) => { user = value; } };
}

test("12-08 通富微电 B7 → S2 → S4 keeps the 14:09 reversal ahead of the continuation after replay", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  const day = "2026-12-08";
  const stock = "002156";
  const observed = day + "T06:38:30.000Z";
  api.at(day + "T06:50:00.000Z");
  const first = ["13:34", signal("B", 7, "confirmed", 41.23), false, day];
  const reverse = ["14:09", signal("S", 2, "confirmed", null), false, day];
  const repeat = ["14:37", signal("S", 4, "confirmed", 39.91), false, day];
  const batch = snapshot(observed, [first, reverse, repeat], "1m", stock);
  await api.write([batch]);
  const appeared = await api.read({ scope: "today", stockKey: stock });
  assert.equal(appeared.startedAt, utc("05:00"));
  assert.equal(appeared.unread, 3);
  assert.deepEqual(appeared.records.map(({ record }) => [record.time, record.side, record.score, record.price]), [
    ["14:37", "S", 4, 39.91], ["14:09", "S", 2, null], ["13:34", "B", 7, 41.23],
  ]);
  assert.deepEqual(appeared.records.filter((row) => row.reversal).map(({ record, reversal }) => [record.time, reversal]), [["14:09", "B→S"]]);
  assert.equal(appeared.records[0].sameDirection, true);
  assert.equal(appeared.records[1].record.confirmedAt, observed);
  const groups = groupRepeatedSignals(appeared.records);
  assert.deepEqual(groups.map(({ first: item, repeats }) => [item.record.time, repeats.map(({ record }) => record.time)]), [
    ["14:09", ["14:37"]], ["13:34", []],
  ]);
  const important = await api.read({ scope: "today", stockKey: stock, side: "S", view: "important", state: "confirmed" });
  assert.deepEqual(important.records.map((row) => row.record.time), ["14:09"]);
  const { highlights } = await api.read({ overview: "1" });
  assert.equal(highlights[stock].latest.record.score, 4);
  assert.equal(highlights[stock].reversal.record.score, 2);
  await api.write([batch]);
  const reviewed = day + "T06:49:00.000Z";
  await api.write([{ ...batch, observedAt: reviewed }]);
  const unchanged = await api.read();
  assert.deepEqual(unchanged.records.map(({ record, ...entry }) => ({ ...entry, record: { ...record, lastReviewedAt: observed } })), appeared.records);
  assert.ok(unchanged.records.every(({ record }) => record.firstConfirmedAt === observed && record.lastReviewedAt === reviewed));
  assert.equal(unchanged.unread, 3);
  assert.equal((await api.post({ readThrough: appeared.revision })).status, 200);
  assert.equal((await api.read()).unread, 0);
});

test("formation, close confirmation and withdrawal are durable; reads acknowledge only the displayed revision", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("07:05"));
  const forming = snapshot(utc("06:59"), [["15:00", signal("S", 4, "forming", 42), true]]);
  const confirmed = snapshot(utc("07:01"), [["15:00", { ...signal("S", 3, "confirmed", 41), atClose: true }]]);
  const withdrawn = snapshot(utc("07:02"), [["15:00", null]]);
  for (const row of [forming, confirmed]) await api.write([row]);
  const shown = await api.read();
  assert.equal(shown.records[0].atClose, true);
  // An incomplete refresh cannot revoke a completed observation.
  await api.write([snapshot(`${date}T07:01:10.000Z`, [["15:00", null, true]])]);
  assert.equal((await api.read()).records[0].record.state, "confirmed");
  await api.write([withdrawn]);
  await api.write([confirmed]);
  await api.write([withdrawn]);
  assert.equal((await api.post({ readThrough: shown.revision })).status, 200);
  const after = await api.read();
  assert.equal(after.unread, 1);
  assert.equal(after.records[0].record.state, "withdrawn");
  assert.equal(after.records[0].record.firstConfirmedAt, utc("07:01"));
  assert.equal(after.records[0].record.lastReviewedAt, utc("07:02"));
  assert.equal(after.records[0].atClose, false);
  assert.deepEqual(after.records[0].record.changes.map(({ from, to, price }) => [from, to, price]), [
    ["", "S4 形成中", 42],
    ["S4 形成中", "S3 已确认", 41],
    ["S3 已确认", "S3 已撤销", 41],
  ]);
});

test("coverage excludes old candles, preserves cross-session entries and isolates accounts", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("06:40"));
  await api.write([snapshot(utc("06:39"), [
    ["14:30", signal("B", 5), false, "2026-12-04"],
    ["10:10", signal("B", 5)],
    ["14:39", signal("S", 6)],
  ])]);
  const tomorrow = "2026-12-08";
  const nextTime = tomorrow + "T02:31:00.000Z";
  api.at(nextTime);
  await api.write([snapshot(nextTime, [["10:30", signal("B", 4), false, tomorrow]])]);
  assert.deepEqual((await api.read()).records.map(({ record, reversal }) => [record.date, record.time, reversal]), [[tomorrow, "10:30", ""], [date, "14:39", ""]]);
  assert.equal((await api.post({ readThrough: 99 }, { origin: "https://other.example" })).status, 403);
  api.identify("bob");
  assert.equal((await api.post({ readThrough: 99 }, { account: "alice" })).status, 401);
  await api.write([]);
  assert.deepEqual((await api.read()).records, []);
});

test("an evaluated no-signal bar is sent as evidence while an omitted bar cannot revoke a saved record", () => {
  const evidence = buildSignalObservation(stockKey, "1m", {
    records: [], date, count: 1, lastTime: "14:55", closed: false, source: "测试",
    observedAt: utc("06:56"), evaluatedBars: [{ date, time: "14:55", provisional: false }],
  });
  assert.deepEqual(evidence.bars, [{ date, time: "14:55", provisional: false, signal: null }]);
  assert.equal(buildSignalObservation(stockKey, "1m", { evaluatedBars: [] }), undefined);
});

test("daily close confirmation survives historical reload after a rollover", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("07:01"));
  await api.write([snapshot(utc("07:01"), [["", { ...signal("B", 4), atClose: true }]], "1d")]);
  const before = await api.read();
  assert.equal(before.records[0].atClose, true);
  const newDate = "2026-12-08";
  const newTime = newDate + "T03:00:00.000Z";
  api.at(newTime);
  await api.write([snapshot(newTime, [["", signal("B", 4), false, date]], "1d")]);
  const after = await api.read();
  assert.deepEqual(after.records, [{ ...before.records[0], record: { ...before.records[0].record, lastReviewedAt: newTime } }]);
});

test("only the first opposite valid signal reverses; reconnect keeps time, deduplication, and unread state", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("07:45"));
  const confirmedAt = `${date}T05:22:12.000Z`;
  const reviewedAt = `${date}T05:52:57.000Z`;
  await api.write([snapshot(confirmedAt, [["13:10", signal("S", 3, "confirmed", null)]])]);
  await api.write([snapshot(reviewedAt, [["13:10", signal("S", 3, "confirmed", null)]])]);
  const afterReview = await api.read();
  assert.equal(afterReview.records[0].record.firstConfirmedAt, confirmedAt);
  assert.equal(afterReview.records[0].record.lastReviewedAt, reviewedAt);
  assert.equal(afterReview.records[0].record.price, null);
  const otherKey = "002156";
  const observations = snapshot(utc("07:01"), [
    ["13:32", signal("S", 2, "forming"), true],
    ["13:34", signal("B", 7)], ["13:58", signal("S", 2)], ["14:09", signal("S", 2)], ["14:37", signal("S", 4)],
  ], "1m", otherKey);
  await api.write([observations]);
  await api.write([observations]);
  const page = await api.read();
  assert.equal(page.records.length, 6);
  assert.deepEqual(page.records.filter(({ reversal }) => reversal).map(({ record }) => record.time), ["13:58"]);
  await api.post({ readThrough: page.revision });
  await api.write([{ ...observations, observedAt: utc("07:02") }]);
  assert.equal((await api.read()).unread, 0);
});

test("a fresh page traversal reads all 226 saved same-day records across the cursor", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  api.at(utc("01:00"));
  await api.write([]);
  api.at(utc("07:05"));
  const minuteLabel = (minute) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
  const bars = Array.from({ length: 226 }, (_, index) => [
    minuteLabel(index < 121 ? 570 + index : 780 + index - 121), signal(index < 120 ? "B" : "S", 3),
  ]);
  await api.write([snapshot(utc("07:01"), bars)]);
  for (let reload = 0; reload < 2; reload++) {
    const first = await api.read();
    const next = await api.read({ before: first.next, version: first.version });
    assert.deepEqual([first.records.length, next.records.length, next.next], [150, 76, null]);
    assert.equal(new Set([...first.records, ...next.records].map(({ timelineKey }) => timelineKey)).size, 226);
    assert.equal(first.startedAt, utc("01:00"));
  }
});

test("migration restores a recorded confirmation and leaves a missing audit trail unknown", async (t) => {
  const api = service({ legacy: true }); t.after(() => api.sqlite.close());
  await api.write([]);
  const insert = api.sqlite.prepare(`INSERT INTO holding_signal_records
    (user_key,stock_key,period,trade_date,bar_time,timeline_key,payload,changes,updated_at,revision)
    VALUES ('alice',?,'1m',?,?,?,?,?,?,1)`);
  for (const [time, changes] of [["13:10", [{ at: utc("05:22"), from: "S3 形成中", to: "S3 已确认" }]], ["13:11", []]]) {
    insert.run(stockKey, date, time, `${date}|0|${time}|1m|${stockKey}`,
      JSON.stringify({ ...signal("S", 3), label: "S3 已确认", source: "测试行情源" }), JSON.stringify(changes), utc("05:23"));
  }
  api.sqlite.exec(readFileSync(new URL("../drizzle/0006_holding_signal_review_times.sql", import.meta.url), "utf8"));
  api.sqlite.exec(readFileSync(new URL("../drizzle/0007_market_evidence.sql", import.meta.url), "utf8"));
  api.sqlite.exec(readFileSync(new URL("../drizzle/0008_monitor.sql", import.meta.url), "utf8"));
  api.at(utc("05:55"));
  await api.write([snapshot(utc("05:54"), [["13:10", signal("S", 3)], ["13:11", signal("S", 3)]])]);
  const { records } = await api.read();
  assert.deepEqual(records.map(({ record }) => [record.firstConfirmedAt, record.lastReviewedAt]), [
    [null, utc("05:54")], [utc("05:22"), utc("05:54")],
  ]);
});

const caseDay = "2026-12-08";
const morning = Array.from({ length: 120 }, (_, index) => {
  const minute = 9 * 60 + 31 + index;
  return [Math.floor(minute / 60), minute % 60].map((value) => String(value).padStart(2, "0")).join(":");
});
const audit = (key, bars, observedAt) => ({ ...snapshot(observedAt, bars.map(([time, event, provisional]) =>
  [time, event, provisional ?? false, caseDay]), "1m", key), audit: true });
const todayFilters = { scope: "today", market: "CN", stockKey: "", side: "", state: "", period: "1m", view: "all" };

test("online event retries the same local observation without resetting its availability", { timeout: 10_000 }, async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  const source = readFileSync(new URL("../app/features/portfolio/useHoldingSignalTimeline.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  const window = Object.assign(new EventTarget(), { setInterval() {}, clearInterval() {} });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  let now = utc("06:26");
  let flush;
  let attempts = 0;
  const retryResponse = Promise.withResolvers();
  const hooks = {
    useState: (value) => [value, () => {}], useRef: (current) => ({ current }),
    useEffect(effect) { const cleanup = effect(); if (cleanup) t.after(cleanup); },
  };
  vm.runInNewContext(code, {
    exports, require: name => name === "react" ? hooks : { createRequestDeadline, createSignalOutbox }, AbortController, TextEncoder, window, document,
    Date: class extends Date { constructor() { super(now); } },
    setTimeout(fn) { flush = fn; return 1; }, clearTimeout() {},
    async fetch(url, options) {
      if (options.method !== "POST") return api.query({ overview: "1" });
      if (++attempts === 1) throw new Error("offline");
      const reply = await api.post(JSON.parse(options.body));
      retryResponse.resolve(reply.status);
      return reply;
    },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  exports.useHoldingSignalTimeline("alice", [snapshot(utc("06:25"), [["14:24", signal("B", 4)]])]);
  await settle();
  flush();
  await settle();
  assert.equal(attempts, 1);
  now = utc("06:51");
  api.at(now);
  window.dispatchEvent(new Event("online"));
  // Web Crypto verifies the delivery digest asynchronously. A single event
  // loop tick does not guarantee that the receipt transaction has committed.
  assert.equal(await retryResponse.promise, 200);
  const { records } = await api.read(todayFilters);
  assert.equal(attempts, 2);
  const { availableAt, receivedAt, retried } = records[0].record.changes[0];
  assert.deepEqual([availableAt, receivedAt, retried], [utc("06:26"), now, true]);
  assert.equal(selectTimelineCategory(records, "").historical.length, 1);
});

test("verified opening history and a recovered gap stay separate from prompt new arrivals", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  api.at(caseDay + "T01:31:20.000Z");
  await api.write([audit(stockKey, [["09:31", signal("B", 3)]], caseDay + "T01:31:10.000Z")]);
  api.at(caseDay + "T01:33:10.000Z");
  await api.write([audit(stockKey, [["09:33", null]], caseDay + "T01:33:05.000Z")]);
  api.at(caseDay + "T01:33:40.000Z");
  await api.write([audit(stockKey, [
    ["09:31", signal("B", 3)], ["09:32", signal("S", 4)], ["09:33", signal("B", 5)],
  ], caseDay + "T01:33:30.000Z")]);
  const { records } = await api.read(todayFilters);
  assert.deepEqual(records.map(({ record }) => record.changes[0].backfill), [null, "gap", "initial"]);
  const { counts, historical } = selectTimelineCategory(records, "");
  assert.equal(counts.new, 1);
  assert.deepEqual(historical.map(({ record }) => record.time), ["09:32", "09:31"]);
  const summary = summarizeMinuteLatency(records);
  assert.equal(summary.initial, 1);
  assert.equal(summary.events[0].change.backfill, "gap");
});

test("14:51 batch confirmation keeps trigger, local availability, upload and later withdrawals distinct", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("06:25"));
  await api.write([snapshot(utc("06:24"), [["14:24", signal("B", 3, "forming"), true]])]);
  const observedAt = utc("06:51");
  const availableAt = date + "T06:51:00.420Z";
  const batch = {
    ...snapshot(observedAt, [["14:24", signal("B", 4)], ["14:32", signal("S", 2)]]),
    availableAt, receivedAt: utc("06:24"), retried: true,
  };
  api.at(utc("06:52"));
  await api.write([batch]);
  api.at(utc("06:53"));
  await api.write([batch]);
  await api.write([snapshot(utc("06:53"), [["14:24", null]])]);
  api.at(utc("06:54"));
  await api.write([snapshot(utc("06:54"), [["14:24", signal("B", 5)]])]);
  const page = await api.read(todayFilters);
  assert.deepEqual(page.records.map(({ record }) => record.firstConfirmedAt), [observedAt, observedAt]);
  const late = page.records.find(item => item.record.time === "14:32").record;
  assert.equal(late.firstAvailableAt, availableAt);
  assert.equal(late.firstReceivedAt, utc("06:52"));
  assert.equal(page.records.find(item => item.record.time === "14:24").record.withdrawnAt, utc("06:53"));
  const { events: replay } = replayEvents(page.records);
  assert.deepEqual(replay.slice(0, 2).map(({ at, estimated }) => [at, estimated]), [
    [Date.parse(utc("06:52")), false], [Date.parse(utc("06:52")), false],
  ]);
  assert.equal(replay[2].kind, "withdraw");
  assert.equal(replay[2].at, Date.parse(utc("06:53")));
  const { historical, counts } = selectTimelineCategory(page.records, "");
  assert.equal(historical.length, 2);
  assert.equal(counts.new, 0);
  assert.equal(counts.withdrawn, 0); // Current state differs from historical events.
  const buy = page.records[1];
  assert.equal(buy.record.changes.length, 4);
  const delivery = confirmationDelivery(buy);
  assert.equal(delivery.availableAt, availableAt);
  assert.equal(delivery.receivedAt, utc("06:52")); // The caller's timestamp was ignored.
  assert.equal(delivery.snapshotMs, 27 * 60_000);
  assert.equal(delivery.arrivalMs, 28 * 60_000);
  const { events, rows, audit } = summarizeMinuteLatency(page.records);
  assert.deepEqual(audit, { mixed: 2, missingConfirmation: 0, missingRule: 2, withdrawn: 1 });
  assert.equal(summarizeMinuteLatency([buy, { ...page.records[0], stockKey: "600001-else" }]).audit.mixed, 0);
  assert.equal(events.filter(({ change }) => change.retried).length, 2);
  assert.deepEqual(events.filter(({ change }) => change.to.endsWith("已撤销")).map(({ change }) => change.at), [utc("06:53")]);
  assert.deepEqual(rows.map(({ count, p50, p95 }) => [count, p50, p95]), [
    [2, 19 * 60_000, 27 * 60_000], [2, 420, 420], [2, 59_580, 59_580], [2, 20 * 60_000, 28 * 60_000],
  ]);
  const csv = exportHoldingSignalCsv(page, todayFilters);
  assert.match(csv, /首次确认本机可用/);
  assert.match(csv, /"2026-12-07T06:51:00.420Z","2026-12-07T06:52:00.000Z","1620000","420","59580","1680000"/);
});

test("missing or skewed clocks are excluded per stage; US time uses the bar's trading date", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("06:52"));
  const signalRow = snapshot(utc("06:51"), [["14:50", signal("B", 4)]]);
  assert.equal((await api.post({ observations: [{ ...signalRow, availableAt: "yesterday" }] })).status, 400);
  await api.write([{ ...signalRow, availableAt: utc("06:53") }]);
  const { records } = await api.read(todayFilters);
  assert.equal(records[0].record.changes[0].availableAt, null);
  const { rows } = summarizeMinuteLatency(records);
  assert.deepEqual(rows.map(({ count, missing, p95 }) => [count, missing, p95]), [
    [1, 0, 60_000], [0, 1, null], [0, 1, null], [1, 0, 120_000],
  ]);
  assert.equal(selectTimelineCategory(records, "").counts.new, 1);
  const legacy = (date, hour) => ({
    stockKey: "US:AAPL",
    record: { period: "1m", time: "09:31", date, changes: [], firstConfirmedAt: date + "T" + hour + ":32:01.030Z" },
  });
  const summary = summarizeMinuteLatency([legacy("2026-06-08", "13"), legacy("2026-12-07", "14"), { record: { period: "1d" } }]);
  assert.equal(summary.confirmed, 2);
  assert.equal(summary.rows[0].p50, 61_030);
  assert.equal(summary.rows[0].max, 61_030);
  assert.equal(summary.rows[3].missing, 2);
  assert.equal(summary.rows[3].p50, null);
});

test("12-08 14:41 serves all saved minute events and distinguishes coverage gaps and verified empty slots", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  api.at(caseDay + "T06:41:00.000Z");
  const lookedBack = caseDay + "T06:40:10.000Z";
  const early = audit("002156", morning.map((time) => [time, time === "09:32" ? null : signal("B", 7)]), lookedBack);
  const late = audit("002080", morning.slice(morning.indexOf("10:25")).map((time) => [time, signal("S", 2)]), lookedBack);
  await api.write([early, late]);
  // Late-only sample had no reliable opening prefix, but legacy events actually
  // observed after registration still enter the ledger for a different security.
  const otherStock = audit("002747", morning.map((time) => [time, signal("B", 5)]), caseDay + "T06:41:01.000Z");
  await api.write([otherStock]);
  const old = audit("002192", morning.slice(0, 12).map((time) => [time, null]), lookedBack);
  const incomplete = audit("002192", [["10:25", null], ["10:26", null, true]], caseDay + "T06:41:01.000Z");
  // Reconnect delivers a delayed observation after a newer session probe.
  await api.write([incomplete]);
  await api.write([old]);

  const head = await api.read(todayFilters);
  assert.equal(head.total, 239);
  assert.equal(head.records.length, 150);
  assert.ok(head.next);
  const tail = await api.read({ ...todayFilters, before: head.next, version: head.version });
  const all = [...head.records, ...tail.records];
  assert.equal(all.length, head.total);
  assert.equal(new Set(all.map((entry) => entry.timelineKey)).size, all.length);
  assert.equal(tail.next, null);
  assert.ok(tail.records.some(({ record }) => record.time === "09:31"));
  assert.deepEqual(all.filter(({ record }) => record.time === "09:31").map(({ stockKey }) => stockKey).sort(), ["002156", "002747"]);
  const fullCoverage = head.coverage.find((row) => row.stockKey === "002156");
  assert.equal(fullCoverage.from, "09:31");
  assert.ok(fullCoverage.spans.some((span) => span.from === "09:32" && span.state === "no-signal"));
  const dayWithGap = head.coverage.find((row) => row.stockKey === "002080");
  assert.equal(dayWithGap.from, "10:25");
  assert.deepEqual(dayWithGap.spans[0], { from: "09:31", through: "10:24", state: "missing" });
  assert.ok(dayWithGap.spans.some((span) => span.from === "10:25" && span.state === "unknown"));
  assert.ok(dayWithGap.spans.every((span) => span.through <= "11:30" || span.from >= "13:01"));
  assert.equal(head.coverage.find((row) => row.stockKey === "002192").spans[0].state, "no-signal");
  assert.equal((await api.read({ scope: "today", stockKey: "600410" })).coverage.length, 0);

  let injected = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    const params = Object.fromEntries(new URL(url, "https://trendsight.example").searchParams);
    if (params.before && !injected) {
      injected = true;
      const stamped = caseDay + "T06:41:30.000Z";
      await api.write([audit("002156", morning.map((time) => [time, signal("B", time === "09:32" ? 3 : 7)]), stamped)]);
    }
    return api.query(params);
  });
  const exported = await readSignalPages("alice", todayFilters, new AbortController().signal, Infinity);
  assert.equal(exported.page.records.length, 240);
  assert.equal(new Set(exported.page.records.map((entry) => entry.timelineKey)).size, 240);
  assert.ok(exported.page.records.some(({ stockKey, record }) => stockKey === "002156" && record.time === "09:32"));
  const csv = exportHoldingSignalCsv(exported.page, todayFilters);
  assert.match(csv, /"002156","2026-12-08","1m","09:31","B"/);
  assert.match(csv, /仅导出本账户实际保存的匹配记录/);
  assert.match(csv, /该时段未采集/);
  assert.equal((await api.read()).unread, 240);
  assert.equal((await api.query({ ...todayFilters, before: head.next, version: head.version })).status, 409);
});

test("confirmed adjacency ignores b, forming, withdrawn, other periods, and the prior market session", async (t) => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("07:02"));
  await api.write([snapshot(utc("07:01"), [
    ["13:12", signal("S", 3)], ["13:20", signal("b", 4, "confirmed")],
    ["13:30", signal("B", 2, "forming"), true], ["13:40", signal("B", 4)], ["14:01", signal("S", 5)],
  ]), snapshot(utc("07:01"), [["", signal("B", 4)]], "1d")]);
  await api.write([snapshot(utc("07:02"), [["13:40", null]])]);
  const current = await api.read({ scope: "today", period: "1m" });
  assert.ok(current.records.every((entry) => !entry.reversal));
  assert.equal(current.records.find((entry) => entry.record.time === "14:01").sameDirection, true);
  const withdrawn = await api.read({ scope: "today", state: "withdrawn" });
  assert.deepEqual(withdrawn.records.map((entry) => entry.record.time), ["13:40"]);
  assert.equal(withdrawn.records[0].record.changes.length, 2);

  api.at(date + "T21:02:00.000Z");
  await api.write([snapshot(date + "T21:01:00.000Z", [["", { ...signal("S", 1), atClose: true }]], "1d", "US:AAPL")]);
  api.at(caseDay + "T01:10:00.000Z"); // 09:10 Shanghai / 20:10 New York (prior date).
  const acrossMarkets = await api.read({ scope: "today" });
  assert.deepEqual(acrossMarkets.tradeDates, { CN: caseDay, US: date });
  assert.deepEqual(acrossMarkets.records.map(({ stockKey }) => stockKey), ["US:AAPL"]);
  assert.equal(acrossMarkets.records[0].atClose, true);
  api.at(caseDay + "T07:05:00.000Z");
  const newDay = caseDay + "T07:04:00.000Z";
  await api.write([snapshot(newDay, [["15:00", signal("B", 5), false, caseDay]], "1m"),
    snapshot(newDay, [["", { ...signal("S", 4), atClose: true }, false, caseDay]], "1d")]);
  const sameMinute = await api.read({ scope: "today", market: "CN" });
  assert.deepEqual(sameMinute.records.map((entry) => [entry.record.period, entry.reversal, entry.atClose]),
    [["1m", "", false], ["1d", "", true]]);
});

test("US minute ingestion archives the full 390-bar regular session and half-day close, without a midday gap", async (t) => {
  const api = service();
  t.after(() => api.sqlite.close());
  await api.write([]);
  for (const [day, count, close] of [["2026-12-21", 390, "16:00"], ["2026-12-24", 210, "13:00"]]) {
    const observed = day + "T21:01:02.000Z";
    api.at(observed);
    const bars = Array.from({ length: count }, (_, index) => {
      const minute = 571 + index;
      const time = String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");
      return [time, time === close ? { ...signal("S", 4), atClose: true } : null, false, day];
    });
    await api.write([{ ...snapshot(observed, bars, "1m", "US:AAPL"), audit: true, source: usMinuteSources.sina }]);
    const page = await api.read({ scope: "today", market: "US", period: "1m", view: "important" });
    assert.deepEqual(page.records.map((row) => [row.stockKey, row.record.time, row.atClose]), [["US:AAPL", close, true]]);
    assert.equal(page.coverage[0].spans[0].from, "09:31");
    assert.equal(page.coverage[0].spans.at(-1).through, close);
    assert.equal(page.coverage[0].spans.length, 2);
  }
});

test("one minute event survives data recovery, price invalidation and rule withdrawal without another entry", async t => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  const send = async (time, row, recovered = false) => {
    const at = utc(time);
    api.at(at);
    const series = snapshot(at, [["14:12", row], ...(time >= "06:21" ? [["14:15", null], ["14:20", null]] : [])]);
    await api.write([{ ...series, ruleVersion: "minute-bs/2026-12-25.1", availableAt: at, recovered }]);
    return api.read();
  };
  const sell = signal("S", 2);
  const initial = await send("06:13", sell);
  const first = initial.records[0].record;
  assert.equal(initial.unreadByKind.fresh, 1);
  assert.equal(first.ruleVersion, "minute-bs/2026-12-25.1");
  assert.equal(first.changes[0].barEndAt, utc("06:12"));
  const recovered = await send("06:18", { ...sell, price: 42.01 }, true);
  assert.equal(recovered.unreadByKind.recovery, 1);
  assert.equal(selectTimelineCategory(recovered.records, "recovery").selected.length, 1);
  assert.equal(recovered.unreadByKind.fresh, 0);
  assert.equal(recovered.records[0].record.recoveredAt, utc("06:18"));
  assert.equal(recovered.records[0].record.eventId, first.eventId);
  assert.equal(recovered.records[0].record.firstConfirmedAt, utc("06:13"));
  assert.equal(replayEvents(recovered.records).events.length, 1);
  const invalid = await send("06:21", { ...sell, invalidatedTime: "14:20" });
  assert.equal(invalid.unreadByKind.invalid, 1);
  assert.equal(selectTimelineCategory(invalid.records, "invalid").selected.length, 1);
  assert.equal(invalid.records[0].record.state, "confirmed");
  assert.equal(invalid.records[0].record.invalidatedTime, "14:20");
  const later = await send("06:22", sell);
  assert.equal(later.records[0].record.invalidatedTime, "14:20");
  assert.equal(later.records[0].record.changes.length, 3);
  assert.deepEqual(replayEvents(later.records).events.map(e => e.kind), ["confirm", "withdraw"]);
  const withdrawn = await send("06:23", null);
  assert.equal(withdrawn.unreadByKind.withdrawn, 1);
  assert.equal(withdrawn.records[0].record.withdrawnAt, utc("06:23"));
  assert.equal(withdrawn.records[0].record.changes.length, 4);
  const csv = exportHoldingSignalCsv(withdrawn, todayFilters);
  assert.ok(csv.includes(first.eventId) && csv.includes(first.ruleVersion) && csv.includes("14:20"));
  await api.post({ readThrough: withdrawn.revision });
  assert.equal((await api.read()).unreadByKind.withdrawn, 0);
  const late = await send("06:24", signal("B", 4));
  assert.equal(late.unreadByKind.fresh, 0);
  assert.equal(late.unreadByKind.recovery, 1);
});

test("initial history across all pages never inflates fresh alerts", async t => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  const at = utc("06:45");
  api.at(at);
  const batch = snapshot(at, [["14:20", signal("B", 4)], ["14:44", signal("S", 2)]]);
  await api.write([{ ...batch, availableAt: at, ruleVersion: "minute-bs/2026-12-25.1" }]);
  const result = await api.read({ overview: "1" });
  assert.equal(result.unreadByKind.history, 1);
  assert.equal(result.unreadByKind.fresh, 1);
  assert.equal((await api.post({ observations: [{ ...batch, ruleVersion: "invented" }] })).status, 400);
});

test("account, trading dates, filtered pages and overlapping confirmations have distinct denominators", async t => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("06:00"));
  await api.write([snapshot(utc("06:00"), [["13:30", signal("S", 2)]])]);
  const at = caseDay + "T06:45:30.000Z";
  api.at(at);
  // 277 morning bars, plus 38 timely records of which 9 have confirmed.
  await api.write([120, 120, 37].map((length, i) => audit(`60000${i}`,
    morning.slice(0, length).map(time => [time, signal("B", 3)]), at)));
  const earlier = await api.read({ overview: "1" });
  assert.equal(earlier.accountTotal, 278);
  assert.equal(earlier.todayTotal, 277);
  assert.equal(earlier.unreadByKind.history, 278);
  await api.post({ readThrough: earlier.revision });
  await api.write(Array.from({ length: 19 }, (_, i) => audit(String(600010 + i), [
    ["14:44", i < 9 ? signal("B", 3) : signal("b", 1, "watch")],
    ["14:45", signal("b", 1, "watch")],
  ], at)));
  const page = await api.read(todayFilters);
  const overview = await api.read({ overview: "1" });
  for (const result of [page, overview]) {
    assert.deepEqual([result.accountTotal, result.unread, result.todayTotal, result.todayUnread], [316, 38, 315, 38]);
    assert.equal(result.unreadByKind.history, 0);
    assert.equal(Object.values(result.unreadByKind).reduce((a, b) => a + b), result.unread);
  }
  assert.deepEqual([page.total, page.matchingUnread, page.records.length], [315, 38, 150]);
  const { historical, selected } = selectTimelineCategory(page.records, "");
  assert.equal(historical.length, 112);
  assert.equal(historical.filter(row => row.revision > page.readThrough).length, 0);
  assert.equal(summarizeMinuteLatency(selected).confirmed, 121);
  assert.equal(summarizeMinuteLatency(historical).confirmed, 112);
  const next = await api.read({ ...todayFilters, before: page.next, version: page.version });
  assert.deepEqual([next.total, next.matchingUnread, next.records.length], [315, 38, 150]);
  const filtered = await api.read({ ...todayFilters, side: "B" });
  assert.deepEqual([filtered.total, filtered.matchingUnread, filtered.todayTotal], [286, 9, 315]);
  const unread = await api.read({ ...todayFilters, view: "unread", state: "confirmed" });
  assert.deepEqual([unread.total, unread.matchingUnread, unread.unread], [9, 9, 38]);
  api.identify("bob");
  const empty = await api.read(todayFilters);
  assert.deepEqual([empty.accountTotal, empty.todayTotal, empty.total, empty.matchingUnread], [0, 0, 0, 0]);
});

test("late classification uses the first confirmation, with a strict two-minute boundary, even after score changes", async t => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  api.at(utc("06:10"));
  await api.write([snapshot(utc("06:10"), [["14:10", signal("B", 2, "forming"), true]])]);
  api.at(utc("06:12"));
  await api.write([snapshot(utc("06:12"), [["14:10", signal("B", 3)]])]);
  const late = date + "T06:13:00.001Z";
  api.at(late);
  await api.write([snapshot(late, [["14:11", signal("S", 3)]])]);
  api.at(utc("06:35"));
  await api.write([snapshot(utc("06:35"), [["14:10", signal("B", 4)], ["14:11", signal("S", 4)]])]);
  const page = await api.read(todayFilters);
  assert.equal(page.unreadByKind.history, 1);
  assert.equal(page.unreadByKind.fresh, 0);
  assert.equal(page.unreadByKind.other, 1);
  assert.deepEqual(selectTimelineCategory(page.records, "").historical.map(row => row.record.time), ["14:11"]);
});

test("minute replay freezes the change prefix through new rows, later confirmation, withdrawal and read markers", async t => {
  const api = service();
  t.after(() => api.sqlite.close());
  api.at(utc("01:30"));
  await api.write([]);
  api.at(utc("06:00"));
  const times = Array.from({ length: 152 }, (_, i) => {
    const end = 571 + i + (i >= 120 ? 90 : 0);
    return String(Math.floor(end / 60)).padStart(2, "0") + ":" + String(end % 60).padStart(2, "0");
  });
  const initial = times.map((time, i) => [time, signal("S", 2, i ? "confirmed" : "forming"), !i]);
  await api.write([snapshot(utc("06:00"), initial)]);
  const options = { replay: "1", period: "1m" };
  const head = await api.read(options);
  assert.equal(head.total, 152);
  assert.equal(head.records.length, 150);
  assert.equal(head.next, head.records.at(-1).timelineKey);
  api.at(utc("06:01"));
  await api.write([snapshot(utc("06:01"), [[times[0], signal("S", 3)], [times[1], null]]),
    snapshot(utc("06:01"), [[times[0], signal("B", 4)]], "1m", "600000")]);
  await api.post({ readThrough: 2 });
  const cursor = { ...options, version: head.version, before: head.next };
  const tail = await api.read(cursor);
  assert.equal(tail.total, 152);
  assert.equal(tail.next, null);
  assert.deepEqual(tail.records.map(row => row.record.state), ["confirmed", "forming"]);
  assert.equal(tail.records[1].record.firstConfirmedAt, null);
  assert.equal(tail.records[0].record.changes.length, 1);
  assert.equal(replayEvents(tail.records).events.length, 1);
  const latest = await api.read(options);
  assert.notEqual(latest.version, head.version);
  assert.equal(latest.total, 153);
  const rest = await api.read({ ...options, before: latest.next, version: latest.version });
  assert.ok(rest.records.some(row => row.record.state === "withdrawn"));
  assert.equal((await api.query({ ...options, before: head.next })).status, 400);
  assert.equal((await api.query({ ...cursor, version: "invalid" })).status, 409);
  api.identify("bob");
  assert.equal((await api.query({ ...cursor, userId: "alice" })).status, 401);
  assert.equal((await api.read(options)).total, 0);
});

test("calculation, enqueue, server receipt and viewport are independent and cannot be repaired by a later review", async t => {
  const api = service();
  t.after(() => api.sqlite.close());
  api.at(utc("01:30"));
  await api.write([]);
  api.at(utc("06:53"));
  const evaluatedAt = date + "T06:51:00.120Z";
  const availableAt = date + "T06:51:00.420Z";
  await api.write([{ ...snapshot(utc("06:51"), [["14:50", signal("S", 2)]]), evaluatedAt, availableAt }]);
  await api.write([{ ...snapshot(utc("06:52"), [["14:50", signal("S", 3)], ["14:51", signal("B", 4)]]),
    evaluatedAt: utc("06:53"), availableAt: utc("06:52") }]);
  const page = await api.read(todayFilters);
  const [skewed, first] = page.records;
  assert.equal(confirmationDelivery(skewed).evaluatedAt, null);
  assert.equal(confirmationDelivery(first).evaluatedAt, evaluatedAt);
  assert.equal(confirmationDelivery(first).availableAt, availableAt);
  assert.equal(confirmationDelivery(first).receivedAt, utc("06:53"));
  const visible = new Map([[first.timelineKey + "|" + first.record.firstConfirmedAt, utc("06:54")]]);
  const csv = exportHoldingSignalCsv(page, todayFilters, "", new Date(utc("06:55")), visible);
  assert.match(csv, /分钟首次确认计算完成.*本页时间线首次可见.*通知送达/);
  assert.ok(csv.includes('"' + evaluatedAt + '","' + utc("06:54") + '","未知"'));
  assert.ok(!exportHoldingSignalCsv(page, todayFilters, "", new Date(utc("06:55"))).includes(utc("06:54")));
});

test("a legacy empty change log remains present in an older replay snapshot after a withdrawal", async t => {
  const api = service();
  t.after(() => api.sqlite.close());
  api.at(utc("01:30"));
  await api.write([]);
  api.at(utc("06:00"));
  await api.write([snapshot(utc("06:00"), [["13:15", signal("S", 2)]])]);
  api.sqlite.exec("UPDATE holding_signal_records SET changes='[]', first_confirmed_at=NULL");
  const options = { replay: "1", period: "1m" };
  const first = await api.read(options);
  api.at(utc("06:02"));
  await api.write([{ ...snapshot(utc("06:02"), [["13:15", null]]), ruleVersion: "minute-bs/2026-12-25.1" }]);
  const legacy = await api.read();
  assert.equal(legacy.records[0].record.ruleVersion, undefined);
  assert.equal(legacy.records[0].record.changes[0].ruleVersion, "minute-bs/2026-12-25.1");
  const prior = await api.read({ ...options, version: first.version, before: "~" });
  assert.deepEqual(prior.records, first.records);
  assert.equal(replayEvents(prior.records).unknown, 1);
  assert.equal((await api.read(options)).records[0].record.state, "withdrawn");
});

test("eleven repeated recoveries are reviews, never changes, even after an invalidation", async t => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  const send = async (at, failed = false) => {
    api.at(at);
    const evidence = { ...signal("S", 2), ...(failed && { invalidatedTime: "14:55" }) };
    const series = snapshot(at, [["14:41", evidence], ["14:48", evidence], ["14:55", null]]);
    await api.write([{ ...series, availableAt: at, ruleVersion: "minute-bs/2026-12-25.1", recovered: true }]);
    return api.read();
  };
  const first = await send(utc("07:01"));
  await api.post({ readThrough: first.revision });
  for (let i = 2; i <= 12; i++) {
    const page = await send(utc("07:" + String(i).padStart(2, "0")));
    assert.equal(page.unread, 0);
    for (const entry of page.records) assert.equal(entry.record.changes.length, 1);
  }
  await send(utc("07:13"), true);
  const later = await send(utc("07:14"));
  assert.equal(later.records.length, 2);
  for (const { record } of later.records) {
    assert.equal(record.changes.length, 2);
    assert.equal(record.invalidatedTime, "14:55");
    assert.equal(record.lastReviewedAt, utc("07:14"));
    assert.equal(record.firstConfirmedAt, utc("07:01"));
  }
});

test("账户分钟回放按版本读取实际双边盘口，仅在连续后续路径到齐后成熟", async t => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  const params = { scope: "all", period: "1m", replay: "1" };
  const submit = async (minute, askSize = 500) => {
    const at = utc("06:" + minute);
    api.at(at);
    const book = { stockKey, date, time: "14:" + minute + ":00", at: Date.parse(at), receivedAt: Date.parse(at),
      source: "fixture", status: "trading", bid: 42, ask: 42.01, bidSize: 900, askSize };
    await api.write([{ ...snapshot(at, [["14:12", signal("B", 4)]]), ruleVersion: "minute-bs/2026-12-25.1", availableAt: at, book }]);
  };
  await submit(13);
  const start = await api.read(params);
  assert.equal(start.books?.length, 1);
  const { events } = replayEvents(start.records);
  assert.equal(events[0].exclusion, undefined);
  assert.equal(minuteSignalSamples(events, start.books, 5).samples[0].outcome, null);
  for (let m = 14; m <= 19; m++) await submit(m);
  await submit(20, 0);
  const fresh = await api.read(params);
  assert.equal(fresh.books.length, 7);
  assert.equal(fresh.records[0].record.changes.length, 1);
  assert.ok(minuteSignalSamples(events, fresh.books, 5).samples[0].outcome);
  assert.equal(minuteSignalSamples(events, fresh.books, 15).samples[0].outcome, null);
  assert.deepEqual((await api.read({ ...params, version: start.version, before: "~" })).books, start.books);
  api.identify("bob");
  assert.equal((await api.read(params)).books, undefined);
});

test("分钟回放只附带快照修订内的账户终态，改分不能改写首次确认或倒灌旧页", async t => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  const params = { scope: "all", period: "1m", replay: "1" };
  const submit = async (at, score, price) => {
    api.at(at);
    await api.write([{ ...snapshot(at, [["14:12", signal("B", score, "confirmed", price)]]),
      ruleVersion: "minute-bs/2026-12-25.1", availableAt: at }]);
    const current = await api.read(params);
    const [{ stored, record }] = current.records;
    assert.ok(stored, "当前修订应含独立账户终态");
    assert.equal(stored.revision, record.changes.at(-1).revision);
    assert.equal(stored.observedAt, at);
    assert.deepEqual([stored.state, stored.side, stored.score, stored.price], ["confirmed", "B", score, price]);
    assert.equal(record.firstConfirmedAt, utc("06:13"));
    assert.equal(record.changes[0].to, "B4 已确认");
    assert.equal(record.changes[0].price, 42);
    return current;
  };
  const first = await submit(utc("06:13"), 4, 42);
  const latest = await submit(utc("06:14"), 5, 43);
  assert.ok(latest.records[0].stored.revision > first.records[0].stored.revision);
  const prior = await api.read({ ...params, version: first.version, before: "~" });
  assert.equal(Object.hasOwn(prior.records[0], "stored"), false);
  assert.deepEqual(prior.records[0].record, first.records[0].record);
});

test("分钟回放的入库终态独立于变更链，旧链无修订时不声称可核查", async t => {
  const api = service(); t.after(() => api.sqlite.close());
  await api.write([]);
  const params = { scope: "all", period: "1m", replay: "1" };
  const at = utc("06:13");
  api.at(at);
  await api.write([{ ...snapshot(at, [["14:12", signal("S", 3)]]),
    ruleVersion: "minute-bs/2026-12-25.1", availableAt: at }]);
  const [before] = (await api.read(params)).records;
  api.sqlite.exec(`UPDATE holding_signal_records SET payload = json_set(payload,
    '$.side', 'B', '$.score', 5, '$.price', 44, '$.label', 'B5 已确认', '$.invalidatedTime', '14:15')`);
  const [{ record, stored }] = (await api.read(params)).records;
  assert.deepEqual(record, before.record);
  assert.equal(record.changes.at(-1).to, "S3 已确认");
  assert.ok(stored, "变更链与当前字段不符时仍需返回核验依据");
  assert.deepEqual([stored.side, stored.score, stored.price, stored.invalidatedTime], ["B", 5, 44, "14:15"]);
  api.sqlite.exec("UPDATE holding_signal_records SET changes = json_remove(changes, '$[0].revision')");
  assert.equal(Object.hasOwn((await api.read(params)).records[0], "stored"), false);
});
