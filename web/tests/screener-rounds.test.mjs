import assert from "node:assert/strict";
import test from "node:test";
import { GET } from "../app/api/screener/route.ts";
import { readScanStream } from "../app/lib/screenerScan.ts";
import { mergeRound, scoreQueue } from "../app/lib/scanRanking.ts";
import { roundStatus } from "../app/lib/candidateValidation.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";

const session = "2026-12-25";
const history = [...previousEquitySessions("CN", session, 34).reverse(), session].map(day => ({
  day,
  open: 12, high: 12.5, low: 11, close: 12.1, volume: 1e7,
}));
const daily = history.slice(0, -1).map(r => ({ d: r.day, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume }));
const offline = () => new Response("offline", { status: 404 });

async function read(market, round = "new", symbols, { resume, owner = "test" } = {}) {
  const request = new Request("https://scan.test/api/screener?market=" + market, { headers: {
    Accept: "application/x-ndjson", Cookie: "ts_session=" + owner, "X-TrendSight-Round": round,
    ...(symbols && { "X-TrendSight-Sample": symbols.join(",") }), ...(resume && { "X-TrendSight-Resume": resume }),
  } });
  return readScanStream(await GET(request), request.signal, () => {});
}

function cnFixture(t, hour, size = 110) {
  const state = { now: Date.parse(session + "T" + hour + ":00+08:00"), tick: "15:00:01", pages: [], daily: history };
  t.mock.method(Date, "now", () => state.now);
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("getHQNodeStockCount")) return new Response(String(size));
    if (url.pathname.endsWith("getHQNodeData")) {
      const page = Number(url.searchParams.get("page"));
      state.pages.push(page);
      if (page === state.missing) return offline();
      const offset = (page - 1) * 100;
      return Response.json(Array.from({ length: Math.min(size - offset, 100) }, (_, i) => {
        const code = String(600000 + (state.duplicate ? 0 : offset) + i);
        return { symbol: "sh" + code, code, name: state.name ?? "测试", trade: 12, settlement: 11.9, changepercent: 1,
          open: 11.9, high: 12.2, low: 11.7, amount: 1.2e8, volume: 1e7, turnoverratio: 1,
          ticktime: state.tick, day: state.date };
      }));
    }
    if (url.pathname.endsWith("getKLineData")) return Response.json(state.daily);
    return offline();
  });
  return state;
}

test("CN resume anchors a complete post-close round at its original start and can finish after 504s", async t => {
  const state = cnFixture(t, "17:04");
  state.missing = 1;
  const initial = await read("CN");
  const point = initial.diagnostics.round;
  assert.equal(point.snapshotKind, undefined);
  assert.equal(Date.parse(point.expiresAt) - state.now, 300_000);
  state.now += 45_000;
  state.missing = undefined;
  let current = await read("CN", "new", null, { resume: point.token });
  const frozen = current.diagnostics.round;
  assert.equal(frozen.snapshotKind, "post-close");
  assert.equal(frozen.startedAt, point.startedAt);
  assert.notEqual(frozen.token, point.token);
  assert.equal(Date.parse(frozen.expiresAt) - Date.parse(point.startedAt), 7_200_000);
  assert.equal(current.opportunities[0].quoteEvidence.tradeDate, "");
  state.now += 504_000;
  await assert.rejects(read("CN", "new", null, { resume: frozen.token }), /过期/);
  while (scoreQueue(current, true).length) {
    const result = await read("CN", frozen.token, scoreQueue(current, true).slice(0, 36));
    current = mergeRound(current, result);
  }
  assert.equal(current.diagnostics.analyzedCount, 110);
  assert.deepEqual(state.pages, [1, 2, 1]);
  state.now = Date.parse(frozen.expiresAt);
  await assert.rejects(read("CN", frozen.token, ["600001"]), /过期/);
});

test("CN incomplete evidence never extends a post-close round and a pinned round cannot cross midnight", async t => {
  const state = cnFixture(t, "23:50", 40);
  state.daily = history.slice(0, -1);
  const missingDate = await read("CN");
  assert.equal(missingDate.diagnostics.round.snapshotKind, undefined);
  state.date = "2026-12-24";
  state.daily = history;
  assert.equal((await read("CN")).diagnostics.round.snapshotKind, undefined);
  state.date = session;
  state.tick = "14:59:59";
  assert.equal((await read("CN")).diagnostics.round.snapshotKind, undefined);
  state.tick = "15:00:00";
  const verified = (await read("CN")).diagnostics.round;
  assert.equal(verified.snapshotKind, "post-close");
  assert.equal(verified.expiresAt, session + "T16:00:00.000Z");
  state.now += 600_000;
  await assert.rejects(read("CN", verified.token, ["600001"]), /过期/);
});

test("CN intraday batches retain original quotes, ignore subsequent same-day bars and become history after five minutes", async t => {
  const state = cnFixture(t, "14:55", 40);
  state.tick = "14:54:59";
  const feed = await read("CN");
  const version = feed.diagnostics.round;
  assert.equal(version.snapshotKind, "versioned");
  assert.equal(Date.parse(version.freshUntil) - state.now, 300_000);
  state.now += 504_000;
  assert.deepEqual(roundStatus(version, state.now), { stale: true, closed: false });
  state.daily = [...history.slice(0, -1), { ...history.at(-1), close: 99, high: 101 }];
  const batch = await read("CN", version.token, scoreQueue(feed, true));
  assert.equal(batch.opportunities[0].audit.lastBarDate, "2026-12-24");
  assert.equal(batch.opportunities[0].audit.benchmarkWindow.to, "2026-12-24");
  assert.equal(batch.opportunities[0].price, 12);
  assert.equal(mergeRound(feed, batch).opportunities.length, 40);
  const refresh = await read("CN");
  assert.throws(() => mergeRound(refresh, batch), /不一致/);
});

test("CN complete pages still report missing unique quotes, and incomplete saved pages cannot become a scoring round", async t => {
  const state = cnFixture(t, "17:04");
  state.duplicate = true;
  const partial = await read("CN");
  assert.equal(partial.diagnostics.round.completedPages, 2);
  assert.equal(partial.diagnostics.scannedCount, 100);
  assert.equal(partial.diagnostics.incomplete, true);
  assert.match(partial.diagnostics.warnings.join(), /100\/110/);
  const more = await read("CN", partial.diagnostics.round.token, scoreQueue(partial, true).slice(0, 36));
  assert.match(mergeRound(partial, more).diagnostics.warnings.join(), /100\/110/);
  state.duplicate = false;
  state.name = "X".repeat(500);
  const unsaved = await read("CN");
  assert.equal(unsaved.diagnostics.round, undefined);
  assert.equal(unsaved.diagnostics.roundUnavailable, true);
  assert.equal(unsaved.diagnostics.incomplete, true);
  assert.match(unsaved.diagnostics.warnings.join(), /仅供回看/);
  assert.equal(unsaved.diagnostics.scannedCount, 110);
});

test("US mains, supplements and retries use one deduplicated eligible pool and one ranking", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-25T15:00:00Z"));
  const movers = Array.from({ length: 61 }, (_, i) => ({
    symbol: "TK" + i, market: "NASDAQ", price: i >= 40 ? 3 : 12, volume: 1e7, chg: 2, mktcap: 2e9,
    name: i === 60 ? "Warrants" : "Ticker",
  }));
  let pages = 0, benchmarkReads = 0, unavailable, mismatched;
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      pages++;
      const page = Number(url.searchParams.get("page"));
      const data = movers.slice((page - 1) * 20, page * 20);
      if (page === 4) data.push(movers[0], { ...movers[0], symbol: "UNSUPPORTEDX" });
      return new Response(`var x=(${JSON.stringify({ count: 63, data })})`);
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) {
      const symbol = url.searchParams.get("symbol");
      if (symbol === "SPY") benchmarkReads++;
      if (symbol === unavailable) return offline();
      const rows = symbol === mismatched ? daily.slice(0, -1) : daily;
      return new Response(`var x=(${JSON.stringify(rows)})`);
    }
    return offline();
  });
  const first = await read("US");
  const { round, scannedCount, expandedQualityCount, analyzedCount } = first.diagnostics;
  const queue = scoreQueue(first, false);
  assert.deepEqual([pages, benchmarkReads, scannedCount, expandedQualityCount, analyzedCount, queue.length], [14, 1, 62, 60, 32, 28]);
  assert.equal(queue.includes("TK60"), false);
  assert.equal(queue.includes("UNSUPPORTEDX"), false);
  await assert.rejects(read("US", round.token, queue, { owner: "other" }), /过期/);
  await assert.rejects(read("CN", round.token, ["600000"]), /过期/);
  [unavailable, mismatched] = queue;
  const a = await read("US", round.token, queue.slice(0, 14));
  const b = await read("US", round.token, queue.slice(14));
  const joined = mergeRound(mergeRound(first, a), b);
  assert.deepEqual(mergeRound(mergeRound(first, b), a).opportunities, joined.opportunities);
  assert.equal(joined.opportunities.length, 58);
  const withEvents = (feed, values) => ({ ...feed, strategySamples: { Momentum: values.map((return1, i) => ({
    security: feed.opportunities[i].symbol, date: feed.tradeDate, return1, return3: 1, mfe3: 1, mae3: -1,
  })) } });
  const later = withEvents(b, [-3, 5, 7]);
  const cumulative = mergeRound(withEvents(first, [1]), later);
  const [stats] = cumulative.strategyEvidence;
  assert.deepEqual([stats.securityCount, stats.sampleSize, stats.medianReturn1D], [4, 4, 3]);
  assert.deepEqual(mergeRound(cumulative, later).strategyEvidence, cumulative.strategyEvidence);
  const sample = later.strategySamples.Momentum[0];
  for (const events of [[sample, sample], [{ ...sample, security: unavailable }], [{ ...sample, return1: null }],
    [{ ...sample, date: "2026-02-30" }], [{ ...sample, mae3: Infinity }]]) {
    assert.deepEqual(mergeRound(first, { ...later, strategySamples: { Momentum: events } }).strategyEvidence, []);
  }
  assert.deepEqual(mergeRound(cumulative, { ...later, strategySamples: undefined }).strategyEvidence, []);
  assert.equal(joined.opportunities.filter(row => row.strategies.includes("今日精选")).length, 12);
  assert.deepEqual(scoreQueue(joined, false), []);
  assert.deepEqual(joined.diagnostics.sampling.failedHistory, [unavailable]);
  assert.deepEqual(joined.diagnostics.sampling.basisExcluded, [mismatched]);
  assert.match(joined.diagnostics.warnings.join(), /日 K 历史数据获取或校验失败/);
  assert.doesNotMatch(joined.diagnostics.warnings.join(), /日 K 历史不足/);
  const retry = unavailable;
  unavailable = undefined;
  const recovered = mergeRound(joined, await read("US", round.token, [retry]));
  assert.equal(recovered.diagnostics.analyzedCount, 59);
  assert.equal(recovered.diagnostics.failedHistoryCount, 1);
  assert.equal(recovered.diagnostics.sampling.failedHistory.length, 0);
  assert.doesNotMatch(recovered.diagnostics.warnings.join(), /日 K 历史数据获取或校验失败/);
  assert.match(recovered.diagnostics.warnings.join(), /价格口径待核验/);
  assert.deepEqual(recovered.diagnostics.sampling.excluded.flatMap(g => g.symbols), ["TK60", "UNSUPPORTEDX"]);
  assert.equal(recovered.diagnostics.warnings.length, 2);
  assert.match(recovered.diagnostics.warnings[0], /62\/63/);
  assert.match(recovered.diagnostics.warnings[1], /价格口径/);
  assert.deepEqual([pages, benchmarkReads], [14, 1]);
  assert.throws(() => mergeRound(first, { ...b, tradeDate: "2026-12-23" }), /不一致/);
  assert.throws(() => mergeRound(first, { ...b, market: "CN" }), /不一致/);
  assert.throws(() => mergeRound(first, { ...b, diagnostics: { ...b.diagnostics, modelVersion: "different" } }), /不一致/);
  assert.throws(() => mergeRound(first, { ...b, opportunities: b.opportunities.slice(1) }), /对账/);
  const refreshed = await read("US");
  assert.throws(() => mergeRound(refreshed, b), /不一致/);
});

test("US page resume keeps the newer duplicate when a mover relocated to an earlier page", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-25T15:00:00Z"));
  let missing = true;
  let pages = 0;
  const stock = { market: "NASDAQ", price: 10, volume: 1e7, chg: 2, mktcap: 2e9 };
  const movers = Array.from({ length: 40 }, (_, index) => ({ ...stock, symbol: "TK" + index }));
  movers[39] = { ...movers[39], name: "Old", chg: -2 };
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      pages++;
      const page = Number(url.searchParams.get("page"));
      if (page === 1 && missing) return offline();
      const data = page === 1 ? [{ ...stock, symbol: "TK39", name: "New", chg: .1 }]
        : movers.slice((page - 2) * 20, (page - 1) * 20);
      return new Response(`var x=(${JSON.stringify({ count: 41, data })})`);
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) return new Response(`var x=(${JSON.stringify(daily)})`);
    return offline();
  });
  const first = await read("US");
  assert.equal(first.diagnostics.expandedQualityCount, 39);
  missing = false;
  const resumed = await read("US", "new", null, { resume: first.diagnostics.checkpoint.token });
  assert.equal(resumed.diagnostics.expandedQualityCount, 40);
  assert.ok(scoreQueue(resumed, false).includes("TK39"));
  const added = await read("US", resumed.diagnostics.round.token, ["TK39"]);
  assert.equal(added.opportunities[0].name, "New");
  assert.throws(() => mergeRound(first, added), /不一致/);
  assert.equal(mergeRound(resumed, added).diagnostics.analyzedCount, 33);
  assert.equal(pages, 15);
});

test("US quote versions exclude forming and future bars, even on supplements after the early close", async t => {
  let now = Date.parse("2026-12-24T17:58:00Z"); // 12:58 ET, two minutes before close
  let historyOffline = true;
  const movers = Array.from({ length: 40 }, (_, i) => ({
    symbol: "SM" + i, market: "NASDAQ", price: 12, volume: 1e7, chg: 2, mktcap: 2e9,
  }));
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      const page = Number(url.searchParams.get("page"));
      const data = movers.slice((page - 1) * 20, page * 20);
      return new Response(`var x=(${JSON.stringify({ count: 40, data })})`);
    }
    if (!historyOffline && url.pathname.includes("US_MinKService.getDailyK")) {
      const changed = now > Date.parse("2026-12-24T18:00:00Z");
      const today = { ...daily.at(-1), h: 14, c: changed ? 13.9 : 12.3 };
      const rows = [...daily.slice(0, -1), today, { ...today, d: "2026-12-25", c: 14 }];
      return new Response(`var x=(${JSON.stringify(rows)})`);
    }
    return offline();
  });
  const failed = await read("US");
  assert.equal(failed.tradeDate, "");
  historyOffline = false;
  const retry = await read("US", failed.diagnostics.round.token, failed.diagnostics.sampling.failedHistory);
  assert.equal(mergeRound(failed, retry).tradeDate, "2026-12-23");
  const first = await read("US");
  assert.equal(first.tradeDate, "2026-12-23");
  now += 240_000;
  const batch = await read("US", first.diagnostics.round.token, scoreQueue(first, false));
  const merged = mergeRound(first, batch);
  assert.equal(merged.opportunities.length, 40);
  assert.ok(merged.opportunities.every(item => item.price === 12.1 && item.audit.lastBarDate === "2026-12-23"
    && item.audit.benchmarkWindow.to === "2026-12-23"));
  const refreshed = await read("US");
  assert.equal(refreshed.tradeDate, "2026-12-24");
  assert.equal(refreshed.opportunities[0].price, 13.9);
  assert.throws(() => mergeRound(refreshed, batch), /不一致/);
});

test("US JSON and new interactive rounds respect the same close across Christmas", async t => {
  let now = Date.parse("2026-12-28T20:59:59Z");
  const symbol = "SMPL";
  const quote = {symbol, market:"NASDAQ", price:12, volume:1e7, chg:2, mktcap:2e9};
  const latest = {...daily.at(-1), d:"2026-12-28", c:12.4};
  const rows = [...daily, latest, {...latest, d:"2026-12-29", c:12.5}];
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.pathname.includes("US_CategoryService.getList")) {
      const data = url.searchParams.get("page") === "1" ? [quote] : [];
      return new Response("var x=(" + JSON.stringify({ count:1, data }) + ")");
    }
    if (url.pathname.includes("US_MinKService.getDailyK")) return new Response("var x=(" + JSON.stringify(rows) + ")");
    return offline();
  });
  const json = async () => GET(new Request("https://scan.test/api/screener?market=US"));
  const before = await json();
  assert.equal(before.headers.get("Cache-Control"), "no-store");
  assert.equal((await before.json()).tradeDate, "2026-12-24");
  assert.equal((await read("US")).tradeDate, "2026-12-24");
  now += 2000;
  // Only two seconds elapsed. Neither server nor browser may retain Thursday's cutoff.
  for (const current of [await (await json()).json(), await read("US")]) {
    assert.equal(current.tradeDate, "2026-12-28");
    assert.equal(current.opportunities[0].audit.lastBarDate, "2026-12-28");
    assert.equal(current.opportunities[0].price, 12.4);
  }
});

test("target and quote denominators remain distinct across a long CN scan and an incomplete US sample", async () => {
  const { scoringCoverage, scoringEstimate } = await import("../app/lib/scanRanking.ts");
  const symbols = Array.from({ length: 3191 }, (_, i) => ["600", "601", "603", "605"][Math.floor(i / 1000)] + String(i % 1000).padStart(3, "0"));
  const start = Date.parse("2026-12-25T05:10:00Z");
  const feed = { market: "CN", opportunities: symbols.slice(0, 71).map(symbol => ({ symbol })),
    diagnostics: { scannedCount: 5582, round: { freshUntil: new Date(start + 300000).toISOString(),
      expiresAt: new Date(start + 7200000).toISOString(), snapshotKind: "versioned" },
      sampling: { failedHistory: symbols.slice(71, 97), shortHistory: [], basisExcluded: [],
        excluded: [{ symbols: symbols.slice(97), eligible: true }] } } };
  const main = scoringCoverage(feed, true);
  assert.deepEqual([main.scored, main.total, main.retries.length, main.coverage, main.global], [71, 3191, 26, "2.2%", "1.3%"]);
  assert.match(scoringEstimate(feed, 3056, 2, start), /1528 秒.*超出报价时效/);
  assert.match(scoringEstimate(feed, 3056, 2, start + 300000), /已过期.*仅供回看/);
  const us = { market: "US", opportunities: Array.from({ length: 16 }, (_, i) => ({ symbol: "T" + i })),
    diagnostics: { scannedCount: 280, expandedQualityCount: 29, sampling: { failedHistory: ["FAIL"], shortHistory: ["SHORT"],
      basisExcluded: [], excluded: [{ eligible: true, symbols: Array.from({ length: 11 }, (_, i) => "Q" + i) }] } } };
  const pool = scoringCoverage(us, false);
  assert.deepEqual([pool.total, pool.coverage, pool.global, pool.balanced], [29, "55.2%", "5.7%", true]);
  us.diagnostics.sampling.failedHistory.push("T0");
  assert.equal(scoringCoverage(us, false).balanced, false);
});
