import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { POST } from "../app/api/local-stock-trades/route.ts";
import { fetchDailyTradesCsv } from "../app/lib/dailyTrades.ts";
import { parseTradeReference } from "../app/lib/tradeIntegrity.ts";
import { analyzeLevelOneCsv } from "../app/lib/levelOneFlow.ts";
import { parseMarketCsv } from "../app/lib/market.ts";

const req = { code: "000001", date: "2026-08-17", name: "平安银行", previousClose: 10 };
const trades = ["0/09:30:00/10.00/0/10/10000/B", "1/09:30:03/10.00/0/20/20000/S", "2/09:30:06/10.00/0/5/5000/B"];
const late = "3/15:30:00/10/0/5/5000/S";
function quote({ stamp = "20260817153105", amount = 35000, after = "0.0000", lots = 35 } = {}) {
  const fields = new Array(60).fill("");
  fields[2] = req.code;
  fields[30] = stamp;
  fields[33] = fields[34] = "10.00";
  fields[35] = amount == null ? "" : `10.00/${lots}/${amount}`;
  fields[37] = "4";
  fields[58] = after;
  return 'v_sz000001="' + fields.join("~") + '";';
}

function providers(t, opts = {}) {
  const calls = [];
  let i = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(init.redirect, "manual"); // Workers rejects the error mode.
    const url = new URL(input);
    const action = url.searchParams.get("action");
    calls.push(action ?? url.hostname);
    const failure = () => new Response("", { status: 503 });
    if (action === "timeline") return opts.noTimeline ? failure() :
      new Response(`v_detail_time_sz000001=[20260817,"09:30:00~09:30:03|09:30:06~${opts.stop ?? "09:30:06"}"]`);
    if (url.hostname === "qt.gtimg.cn") {
      const q = opts.quotes ? opts.quotes[i++] : opts.snapshot;
      return q === null ? failure() : new Response(quote(q));
    }
    if (url.hostname === "push2.eastmoney.com") return opts.east
      ? Response.json({ rc: 0, data: { code: req.code, prePrice: 10, details: ["09:30:06,10,35,3,2"], ...opts.east } }) : failure();
    if (action === "data") {
      const page = Number(url.searchParams.get("p"));
      const rows = (opts.pages ?? [trades.slice(0, 2), trades.slice(2)])[page];
      return rows ? new Response(`v_detail_data_sz000001=[${page},"${rows.join("|")}"]`) : failure();
    }
    if (url.hostname === "web.ifzq.gtimg.cn" && opts.batches) {
      return Response.json({ code: 0, data: { date: "20260817", data: [...opts.batches].reverse() } });
    }
    return failure();
  });
  return calls;
}

function render(name, props) {
  const source = readFileSync(new URL("../app/components/" + name + ".tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: n => n === "react" ? React : n === "react/jsx-runtime" ? jsxRuntime : { default: {} } });
  return renderToStaticMarkup(jsxRuntime.jsx(exports.default, props));
}
const analyze = async () => analyzeLevelOneCsv(await fetchDailyTradesCsv(req), req);
const states = metadata => metadata.audit.parts.map(p => p.status);

test("L1 HTTP export brackets paged data and rechecks the actual download in both consumers", async t => {
  const calls = providers(t);
  const response = await POST(new Request("http://localhost/api/local-stock-trades", { method: "POST", body: JSON.stringify(req) }));
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ["timeline", "qt.gtimg.cn", "data", "data", "qt.gtimg.cn"]);
  const csv = await response.text();
  const metadata = analyzeLevelOneCsv(csv, req);
  assert.deepEqual(states(metadata), ["相符", "相符"]);
  assert.equal(metadata.flow.totals[0].net, -5000);
  assert.match(render("LevelOneFlow", { metadata }), /常规段金额在容差内/);
  assert.doesNotThrow(() => parseMarketCsv(csv));
  for (const changed of [csv.replace(",20000.00,", ",20000.01,"), csv.replace("容差(元)=4", "容差(元)=400"),
    csv.replace("取数前日额(元)=35000", "取数前日额(元)=35010"), csv.replace(",2,000001,", ",5,000001,"),
    csv.replace("上游成交额", "成交价×成交量估算"), csv.replace("取数前快照时间=2026-08-17", "取数前快照时间=2026-08-14")]) {
    assert.throws(() => analyzeLevelOneCsv(changed, req), /L1/);
    assert.throws(() => parseMarketCsv(changed), /L1/);
  }
});

for (const renumbered of [false, true]) {
  test(`missing sale with ${renumbered ? "renumbered" : "skipped"} ID cannot invert net even at 100% direction coverage`, async t => {
    const pages = [[trades[0]], [renumbered ? trades[2].replace(/^2/, "1") : trades[2]]];
    providers(t, { pages });
    const csv = await fetchDailyTradesCsv(req);
    const metadata = analyzeLevelOneCsv(csv, req);
    assert.equal(metadata.count, 2);
    assert.equal(metadata.audit.parts[0].diff, "-20000");
    assert.equal(metadata.audit.mode, "暂停");
    assert.match(metadata.audit.reason, renumbered ? /成交额超出容差/ : /序号不连续/);
    const { totals, trend, windows } = metadata.flow;
    assert.equal(totals[0].coverage, 1);
    assert.equal(totals[0].buy, 15000);
    for (const bucket of [...totals, ...trend.flatMap(w => w.buckets), ...windows.flatMap(w => w.latest.concat(w.previous))]) {
      assert.equal(bucket.net, null);
    }
    assert.match(render("LevelOneFlow", { metadata }), /净差暂停/);
    assert.throws(() => parseMarketCsv(csv), /待核验/);
  });
}

test("sequence discontinuity trumps a matching total, validated whole-second retry repairs instead of appending", async t => {
  const opts = { pages: [trades.slice(0, 2), [trades[2].replace(/^2/, "3")]] };
  providers(t, opts);
  assert.equal((await analyze()).audit.mode, "暂停");
  opts.batches = trades;
  const fixed = await analyze();
  assert.deepEqual(states(fixed), ["相符", "相符"]);
  assert.equal(fixed.count, 3);
  assert.equal(fixed.flow.totals[0].net, -5000);
  assert.match(fixed.source, /getMingxiV2/);
  opts.stop = "09:30:09";
  assert.equal((await analyze()).audit.mode, "暂停");
});

test("no old timeline requires dated batches and matching quote, never an undated Eastmoney response", async t => {
  const opts = { noTimeline: true, batches: trades, east: {} };
  const calls = providers(t, opts);
  assert.equal((await analyze()).flow.totals[0].net, -5000);
  opts.snapshot = null;
  await assert.rejects(fetchDailyTradesCsv(req));
  assert.ok(!calls.includes("push2.eastmoney.com"));
});

test("a trading-day change on the final recovery snapshot aborts even with a usable old file", async t => {
  providers(t, { pages: [[trades[0]], [trades[2]]], batches: trades, quotes: [{}, {}, { stamp: "20260818093006" }] });
  await assert.rejects(fetchDailyTradesCsv(req), /交易日期不符/);
});

test("regular amount tolerance includes the exact boundary and rejects one cent more", async t => {
  const opts = { snapshot: { amount: 35004 } };
  providers(t, opts);
  assert.equal((await analyze()).audit.parts[0].status, "相符");
  opts.snapshot.amount = 35004.01;
  assert.equal((await analyze()).audit.mode, "暂停");
});

test("delayed closing prints and post-close trades reconcile separately and never gain a direction", async t => {
  const opts = { snapshot: { after: "0.5000" }, stop: "15:30:00",
    pages: [trades.slice(0, 2), [trades[2].replace("09:30:06", "15:00:02"), late]] };
  providers(t, opts);
  const metadata = await analyze();
  assert.deepEqual(states(metadata), ["相符", "相符"]);
  assert.equal(metadata.flow.totals[0].unknown, 10000);
  assert.equal(metadata.flow.totals[0].net, -10000);
  assert.equal(metadata.flow.uncertainCount, 1);
  opts.pages[1][1] = late.replace(/^3/, "4");
  const skipped = await analyze();
  assert.deepEqual(states(skipped), ["相符", "冲突"]);
  assert.equal(skipped.audit.mode, "暂停");
  opts.pages[1][1] = late;
  opts.snapshot.after = "";
  const csv = await fetchDailyTradesCsv(req);
  assert.deepEqual(states(analyzeLevelOneCsv(csv, req)), ["相符", "待核验"]);
  assert.throws(() => parseMarketCsv(csv), /待核验/);
  opts.snapshot.after = "0.7000";
  assert.deepEqual(states(await analyze()), ["相符", "冲突"]);
  assert.equal((await analyze()).audit.mode, "暂停");
  opts.snapshot.after = "0.5000";
  opts.snapshot.stamp = "20260817153059";
  assert.deepEqual(states(await analyze()), ["相符", "待核验"]);
});

test("missing snapshots, rounded ten-thousand amounts, backtracking and changing closing amounts cannot pass", async t => {
  for (const quotes of [[null], [{}, null], [{ amount: null }, { amount: null }], [{}, { amount: 35001 }],
    [{}, { stamp: "20260817153005" }], [{}, { amount: 34999 }]]) {
    providers(t, { quotes });
    assert.equal((await analyze()).audit.mode, "暂停");
    globalThis.fetch.mock.restore();
  }
  assert.equal(parseTradeReference(quote({ amount: null }), req).amount, null);
  assert.throws(() => parseTradeReference(quote().replace("v_sz", "v_sh"), req), /证券/);
});

test("intraday estimates, lagging detail and stale Eastmoney days stay distinct from a confirmed close", async t => {
  const opts = { snapshot: { stamp: "20260817093006" }, east: {} };
  providers(t, opts);
  const estimate = await analyze();
  assert.equal(estimate.audit.mode, "仅观察");
  assert.equal(estimate.audit.parts[0].status, "估算");
  assert.equal(estimate.audit.parts[0].tolerance, "");
  opts.east.tradeDate = "20260814";
  assert.equal((await analyze()).audit.parts[0].status, "盘中观察");
  opts.snapshot = { stamp: "20260817093009", amount: 41000 };
  const lag = await analyze();
  assert.equal(lag.audit.mode, "暂停");
  assert.match(lag.audit.reason, /时点对齐/);
  opts.snapshot = {};
  opts.pages = [];
  opts.east = {};
  const fallback = await analyze();
  assert.equal(fallback.audit.mode, "暂停");
  assert.equal(fallback.audit.parts[0].status, "估算");
});

test("quote details expose both evidence clocks, currency, missing sources and daily-only timestamps", () => {
  const q = { code: "AAPL", provider: "新浪", date: "2026-08-17", time: "16:00:00", fetchedAt: "2026-08-17T20:20:00Z",
    price: 101, previousClose: 100, open: 100, high: 103, low: 99, volume: 1000, amount: null };
  for (const [status, label] of Object.entries({ matched: "两源相符", conflict: "多源报价冲突", incomparable: "暂不可比", unavailable: "对照源未取得" })) {
    const secondary = status === "unavailable" ? undefined : { ...q, price: 103, provider: "腾讯", time: "" };
    const html = render("QuoteCrossCheckDetails", { market: "US", check: { primary: q, secondary, status, detail: "校验证据" } });
    assert.ok(html.includes(label));
    assert.match(html, /16:00:00 · 美东 · 美元/);
    assert.equal(html.includes("日 K · 美东"), Boolean(secondary));
    assert.match(html, /采集于/);
  }
});

test("a retreating snapshot cannot be fixed by a fresh file under the same time bracket", async t => {
  const calls = providers(t, { quotes: [{}, { stamp: "20260817153102" }], batches: trades });
  const metadata = await analyze();
  assert.equal(metadata.audit.mode, "暂停");
  assert.match(metadata.audit.reason, /倒退/);
  assert.ok(!calls.includes("web.ifzq.gtimg.cn"));
});

test("a slow overlapping retry leaves the original disputed rows available for inspection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-08-17T08:00:00Z") });
  const started = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "qt.gtimg.cn") return new Response(quote());
    if (url.searchParams.get("action") === "timeline") {
      t.mock.timers.tick(7000);
      return new Response('v_detail_time_sz000001=[20260817,"09:30:00~09:30:06"]');
    }
    if (url.searchParams.get("action") === "data") {
      t.mock.timers.tick(7000);
      return new Response('v_detail_data_sz000001=[0,"' + [trades[0], trades[2]].join("|") + '"]');
    }
    started.resolve();
    return new Promise(() => {});
  });
  const job = analyze();
  await started.promise;
  t.mock.timers.tick(12000);
  const metadata = await job;
  assert.equal(metadata.count, 2);
  assert.equal(metadata.audit.mode, "暂停");
  assert.match(metadata.audit.reason, /重试未取得/);
});

for (const resolved of [true, false]) {
  test(`an older intraday final snapshot gets one quote-only retry, realigned = ${resolved}`, async t => {
    const first = { stamp: "20260817100006" }, delayed = { stamp: "20260817100003", amount: 30000 };
    const calls = providers(t, { east: { details: ["10:00:06,10,35,3,2"] }, quotes: [first, delayed, resolved ? first : delayed] });
    const metadata = await analyze();
    assert.equal(metadata.audit.mode, resolved ? "仅观察" : "暂停");
    assert.match(metadata.audit.reason, resolved ? /10:00:03 倒退，已重新读取/ : /倒退/);
    assert.deepEqual(calls, ["timeline", "qt.gtimg.cn", "push2.eastmoney.com", "qt.gtimg.cn", "qt.gtimg.cn"]);
  });
}

test("a newer Eastmoney cut with more volume waits for alignment, then uses a matching Tencent batch", async t => {
  const opts = { snapshot: { stamp: "20260817093003" }, east: { details: ["09:30:06,10,100,3,2"] } };
  providers(t, opts);
  const pending = await analyze();
  assert.equal(pending.audit.parts[0].status, "待核验");
  assert.equal(pending.audit.mode, "暂停");
  assert.match(pending.audit.reason, /时点和累计股数未对齐/);
  opts.batches = trades;
  const repaired = await analyze();
  assert.match(repaired.source, /getMingxiV2/);
  assert.equal(repaired.audit.mode, "仅观察");
  assert.equal(repaired.flow.totals[0].net, -5000);
  opts.snapshot = { stamp: "20260817093006" };
  delete opts.batches;
  assert.equal((await analyze()).audit.parts[0].status, "冲突");
});

test("a retreat on the batch path preserves both raw reference times and the single retry, including on CSV re-read", async t => {
  const calls = providers(t, { noTimeline: true, batches: trades,
    quotes: [{}, { stamp: "20260817153102" }, { stamp: "20260817153108" }] });
  const csv = await fetchDailyTradesCsv(req);
  const record = analyzeLevelOneCsv(csv, req);
  const audit = record.audit;
  assert.equal(audit.mode, "常规段金额相符");
  assert.equal(audit.before, "2026-08-17 15:31:05");
  assert.equal(audit.end, "2026-08-17 15:31:08");
  assert.equal(audit.clockRetry.original.time, "2026-08-17 15:31:02");
  assert.equal(audit.clockRetry.retry.time, audit.end);
  assert.equal(audit.clockRetry.recovered, true);
  assert.ok(audit.beforeCheckedAt <= audit.clockRetry.original.capturedAt);
  assert.ok(audit.clockRetry.original.capturedAt <= audit.clockRetry.retry.capturedAt);
  assert.equal(audit.clockRetry.retry.capturedAt, audit.checkedAt);
  assert.equal(calls.filter(c => c === "qt.gtimg.cn").length, 3);
  assert.equal(calls.filter(c => c === "web.ifzq.gtimg.cn").length, 1);
  assert.match(render("LevelOneFlow", { metadata: record }), /取数后首次快照 2026-08-17 15:31:02/);
  for (const altered of [csv.replace("首次倒退快照时间=2026-08-17", "首次倒退快照时间=2026-08-16"),
    csv.replace("倒退重试日额(元)=35000", "倒退重试日额(元)=35001"),
    csv.replace("倒退重试采集时间=", "倒退重试采集时间=bad")]) {
    const changed = analyzeLevelOneCsv(altered, req);
    assert.equal(changed.audit.mode, "暂停");
    assert.ok(changed.flow.exclusiveTotals.every(b => b.net === null));
    assert.throws(() => parseMarketCsv(altered), /待核验/);
  }
});

test("a second retreat, missing retry or cumulative contradiction cannot restore net, and a wrong-day retry fails closed", async t => {
  for (const retry of [null, { stamp: "20260817153102" }, { stamp: "20260817153108", amount: 34999 },
    { stamp: "20260818153108" }]) {
    const calls = providers(t, { quotes: [{}, { stamp: "20260817153102" }, retry] });
    if (retry?.stamp === "20260818153108") await assert.rejects(analyze(), /日期不符/);
    else {
      const record = await analyze();
      assert.equal(record.audit.mode, "暂停");
      assert.equal(record.audit.clockRetry.recovered, false);
      assert.equal(record.audit.clockRetry.original.time, "2026-08-17 15:31:02");
      assert.equal(record.audit.clockRetry.retry === null, retry === null);
      assert.ok(record.flow.totals.concat(record.flow.exclusiveTotals).every(item => item.net === null));
    }
    assert.equal(calls.filter(c => c === "qt.gtimg.cn").length, 3);
    assert.ok(!calls.includes("web.ifzq.gtimg.cn"));
    globalThis.fetch.mock.restore();
  }
});
