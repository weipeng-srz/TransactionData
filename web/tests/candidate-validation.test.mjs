import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import * as validation from "../app/lib/candidateValidation.ts";
import * as evidence from "../app/lib/candidateEvidence.ts";
import * as account from "../app/lib/accountStorage.ts";
import * as quote from "../app/lib/quoteEvidence.ts";
import * as assessment from "../app/lib/screenerAssessment.ts";
import { isAccountDataKey } from "../app/lib/accountData.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";

const { rankCandidates, catalystEvidence, freezeCandidates, readBatches, outcomeSummary, trackingKey } = validation;
const { candidateResult, fetchCandidateEvidence, verifyCandidateBatch } = evidence;
const tradeDate = "2026-12-18"; // Friday
const dates = [...previousEquitySessions("CN", tradeDate, 20).reverse(), tradeDate];
const fetchedAt = tradeDate + "T06:52:00Z";
const now = new Date(tradeDate + "T06:55:00Z");
const stock = {
  market: "CN", symbol: "000001", name: "甲", sector: "示例行业", themes: [], benchmarkReturn20: 2,
  audit: { benchmarkWindow: { from: dates[0], to: tradeDate }, lastBarDate: tradeDate },
  chart: { dates, prices: [...Array(20).fill(100), 110], volumes: Array(21).fill(3000) },
  scoreContributions: ["强度", "趋势", "动量", "事件背景", "量价"].map((label) => ({ label, points: 10 })),
  riskEvidence: { penalty: 3 },
};
const other = { ...stock, symbol: "000002", name: "乙", riskEvidence: { penalty: 0 } };
const feed = { market: "CN", tradeDate, fetchedAt, opportunities: [stock, other], diagnostics: { incomplete: false } };
const event = { title: "重大合同获批", disclosureDate: tradeDate, publishedAt: tradeDate + "T05:00:00Z", stage: "approved" };
const announcements = { state: "ready", from: "2026-12-17", to: tradeDate, items: [event] };
const turnover = {
  industryName: "示例行业",
  turnover: { date: tradeDate, time: "14:50", sampleCount: 20, ratio: 2, delayed: false },
  industry: { changePct: 2 },
  peers: [{ changePct: 1 }, { changePct: 0 }, { changePct: -1 }],
};
const context = (report) => new Map([[stock.symbol, { turnover: report, announcements }]]);
const ranked = rankCandidates(feed, [stock, other], context(turnover));
const [batch] = freezeCandidates(feed, false, "今日精选", ranked, [], now);

test("quote freshness gates validation and retention even while a version can still be scored", () => {
  const round = { snapshotKind: "versioned", startedAt: fetchedAt, freshUntil: now.toISOString(), expiresAt: tradeDate + "T08:00:00Z" };
  const version = { ...feed, diagnostics: { ...feed.diagnostics, round } };
  assert.deepEqual(validation.roundStatus(round, +now - 1), { stale: false, closed: false });
  assert.deepEqual(validation.roundStatus(round, +now), { stale: true, closed: false });
  assert.deepEqual(validation.roundStatus(round, Date.parse(round.expiresAt)), { stale: true, closed: true });
  assert.throws(() => freezeCandidates(version, false, "本轮精选", ranked, [], now), /当日/);
  const afterClose = tradeDate + "T07:01:00Z";
  const fixed = { ...feed, fetchedAt: afterClose, diagnostics: { ...feed.diagnostics,
    round: { ...round, startedAt: afterClose, freshUntil: undefined, snapshotKind: "post-close" } } };
  assert.equal(freezeCandidates(fixed, false, "本轮精选", ranked, [], new Date(tradeDate + "T07:10:00Z")).length, 1);
  assert.throws(() => freezeCandidates({ ...feed, diagnostics: { resumedFrom: fetchedAt } }, false, "本轮精选", ranked, [], now), /当日/);
  assert.throws(() => freezeCandidates({ ...feed, diagnostics: { roundUnavailable: true } }, false, "本轮精选", ranked, [], now), /当日/);
});

test("ranking excludes original volume and counts risk once, showing additive evidence and source gaps", () => {
  assert.equal(rankCandidates(feed, [stock, other])[0].stock.symbol, other.symbol);
  assert.equal(ranked[0].stock.symbol, stock.symbol);
  assert.deepEqual(ranked[0].factors, { relative: 4, sector: 2, breadth: 0, amount: 3, catalyst: 3 });
  assert.equal(ranked[0].score, 40 + 4 + 2 + 3 + 3 - 3);
  assert.equal(ranked[0].coverage, 5);
  assert.equal(ranked[1].factors.breadth, null, "single available peer is not broad participation");
  assert.equal(ranked[1].factors.amount, null);
  assert.equal(rankCandidates(feed, [{ ...stock, audit: { lastBarDate: tradeDate } }])[0].relative, null);
  assert.equal(rankCandidates(feed, [{ ...stock, audit: { lastBarDate: dates.at(-2) } }])[0].score, null);
  assert.equal(rankCandidates(feed, [{ ...stock, sector: "沪深A股" }])[0].count, 0);
  const opposite = { ...other, symbol: "600003", chart: { ...stock.chart, prices: [...Array(20).fill(100), 90] } };
  const [peerView] = rankCandidates({ ...feed, opportunities: [...feed.opportunities, opposite] }, [stock]);
  assert.equal(peerView.count, 2);
  assert.equal(peerView.up, 1);
  assert.equal(peerView.down, 1);
  assert.equal(peerView.factors.sector, 0);
  assert.equal(peerView.factors.breadth, 0);
});

test("only complete, matching 5-minute comparisons count at the scan cutoff, including lunch", () => {
  for (const override of [{ delayed: true }, { date: "2026-12-17" }, { time: "14:55" }, { time: "14:45" }, { sampleCount: 19 }]) {
    const [row] = rankCandidates(feed, [stock], context({ ...turnover, turnover: { ...turnover.turnover, ...override } }));
    assert.equal(row.ratio, null);
  }
  const lunch = { ...turnover, turnover: { ...turnover.turnover, time: "11:30" } };
  assert.equal(rankCandidates({ ...feed, fetchedAt: tradeDate + "T04:29:00Z" }, [stock], context(lunch))[0].ratio, 2);
});

test("a later update cannot borrow an earlier disclosure time and risk evidence takes priority", () => {
  const earlier = { ...event, stage: "proposal", title: "合同预案" };
  const later = { ...event, publishedAt: tradeDate + "T06:59:00Z" };
  const grouped = { ...event, disclosures: [earlier, later] };
  assert.equal(catalystEvidence({ ...announcements, items: [grouped] }, now).points, 0);
  assert.equal(catalystEvidence({ ...announcements, items: [later] }, now).points, null);
  assert.equal(catalystEvidence({ ...announcements, items: [{ ...event, publishedAt: null }] }, now).points, null);
  assert.equal(catalystEvidence({ ...announcements, items: [] }, now).points, 0);
  assert.equal(catalystEvidence({ ...announcements, truncated: true }, now).points, null);
  const risk = { ...event, title: "合同终止" };
  assert.equal(catalystEvidence({ ...announcements, items: [event, risk] }, now).points, -3);
});

test("freeze preserves the first ranking and uses the next market-local session, with no hindsight refill", () => {
  assert.equal(batch.target, "2026-12-21");
  assert.equal(batch.rows[0].symbol, "000001");
  assert.equal(outcomeSummary(batch).mean, null);
  assert.throws(() => freezeCandidates(feed, false, "今日精选", ranked, [batch], now), /已有记录/);
  assert.throws(() => freezeCandidates(feed, true, "今日精选", ranked, [], now), /当日/);
  assert.throws(() => freezeCandidates(feed, false, "今日精选", ranked, [], new Date("2026-12-19T00:00Z")), /当日/);
  const [partial] = freezeCandidates({ ...feed, diagnostics: { incomplete: true } }, false, "今日精选", ranked, [], now);
  assert.equal(partial.incomplete, true);
  const usFeed = { ...feed, market: "US", tradeDate: "2026-12-24", fetchedAt: "2026-12-24T18:10:00Z" };
  const us = freezeCandidates(usFeed, false, "今日精选", [{ ...ranked[0], stock: { ...stock, market: "US", symbol: "TEST" } }], [], new Date("2026-12-25T02:00Z"));
  assert.equal(us[0].target, "2026-12-28");
  assert.equal(readBatches(JSON.stringify(us), "CN"), null);
  assert.deepEqual(readBatches(JSON.stringify(us), "US"), us);
  assert.equal(readBatches(JSON.stringify([{ ...batch, target: "2026-12-22" }]), "CN"), null);
  assert.equal(readBatches("invalid", "CN"), null);
  assert.deepEqual(readBatches(null, "CN"), []);
  assert.ok(isAccountDataKey(trackingKey("CN")) && isAccountDataKey(trackingKey("US")));
  assert.equal(isAccountDataKey(trackingKey("XX")), false);
});

function cnCsv({ date = batch.target, code = stock.symbol, volume = 1000, sampledAt = "2026-12-21T07:01:00Z" } = {}) {
  return [
    "#META,价格口径=前复权,成交数据级别=HTTPS日K聚合行情,采集时间=" + sampledAt,
    "交易日期,成交时间,数据序号,股票代码,原始成交价格(元),前复权成交价格(元),成交量(股),数据级别",
    ...["09:30:00", "10:30:00", "14:00:00", "15:00:00"].map((time, index) => {
      const value = [10, 12, 9, 11][index];
      return [date, time, index + 1, code, value, value / 2, volume, "HTTPS日K聚合行情"].join(",");
    }),
  ].join("\n");
}

test("actual next-session move uses the target OHLC, excludes stale/zero-volume bars and waits for independent close", () => {
  const atClose = new Date("2026-12-21T07:03:00Z");
  const later = new Date("2026-12-22T08:00:00Z");
  const close = { code: stock.symbol, date: batch.target, time: "15:00:00", volume: 4000, price: 11,
    open: 10, high: 12, low: 9, fetchedAt: "2026-12-21T07:00:02Z" };
  const result = (csv, quote = null, when = atClose) => candidateResult(batch, stock.symbol, csv, quote, when);
  assert.equal(result(cnCsv()), null);
  assert.equal(result(cnCsv(), { ...close, price: 12 }), null);
  assert.equal(result(cnCsv(), close, now), null);
  assert.deepEqual(result(cnCsv(), close), { open: 10, close: 11, verifiedAt: atClose.toISOString() });
  assert.equal(result(cnCsv({ sampledAt: "2026-12-21T06:59:59Z" }), close, later), null);
  assert.equal(result(cnCsv({ volume: 0 }), null, later), null);
  assert.equal(result(cnCsv({ date: "2026-12-22" }), null, later), null);
  assert.equal(result(cnCsv({ code: other.symbol }), null, later), null);
});

test("US early close uses raw prices and excludes an unresolved adjustment on the target date", () => {
  const target = "2026-12-24";
  const csv = [
    "#META,价格口径=新浪美股日K · 前复权,成交数据级别=日K聚合,采集时间=2026-12-24 13:02:00",
    "#DAY,交易日期=2026-12-24,前复权因子=2",
    "交易日期,成交时间,数据序号,股票代码,原始成交价格(元),前复权成交价格(元),成交量(股),数据级别",
    ...["09:30:00", "11:00:00", "14:00:00", "16:00:00"].map((time, index) => {
      const value = [20, 17, 22, 18][index];
      return [target, time, index + 1, "TEST", value, value / 2, 10, "日K聚合"].join(",");
    }),
  ].join("\n");
  const close = { code: "TEST", date: target, time: "13:00:00", volume: 40,
    price: 18, open: 20, low: 17, high: 22, fetchedAt: "2026-12-24T18:01:00Z" };
  const result = (data, time) => candidateResult({ market: "US", target }, "TEST", data, close, new Date(time));
  assert.equal(result(csv, "2026-12-24T17:59:00Z"), null);
  assert.equal(result(csv, "2026-12-24T18:05:00Z").open, 20);
  assert.equal(result(csv, "2026-12-24T18:05:00Z").close, 18);
  assert.equal(result(csv.replace("因子=2", "因子=2,权益待核验=1"), "2026-12-28T18:05:00Z"), null);
});

test("batch follow-up reads frozen symbols independently of today's screener and retries gaps only", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-22T08:00:00Z") });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "/api/local-stock-data");
    const { code } = JSON.parse(init.body);
    requests.push(code);
    return code === stock.symbol ? new Response(cnCsv()) : new Response(null, { status: 502 });
  });
  const job = { signal: new AbortController().signal, progress() {} };
  const next = await verifyCandidateBatch(batch, job);
  const summary = outcomeSummary(next);
  assert.equal(summary.count, 1);
  assert.equal(summary.total, 2);
  assert.equal(summary.up, 1);
  assert.ok(Math.abs(summary.mean - 10) < 1e-6);
  assert.deepEqual(readBatches(JSON.stringify([next]), "CN"), [next]);
  assert.deepEqual(await verifyCandidateBatch(next, job), next);
  assert.deepEqual(requests, [stock.symbol, other.symbol, other.symbol]);
  assert.equal(batch.rows[0].result, undefined);
});

test("on-demand checks isolate individual missing providers and stop on cancellation", async (t) => {
  const controller = new AbortController();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return url.includes("announcements") ? Response.json(announcements) : new Response(null, { status: 500 });
  });
  const job = { signal: controller.signal, progress() {} };
  const map = await fetchCandidateEvidence([stock.symbol, "ABC", "920000"], tradeDate, job);
  assert.deepEqual(map.get(stock.symbol), { turnover: null, announcements });
  controller.abort();
  await assert.rejects(fetchCandidateEvidence([stock.symbol], tradeDate, job), { name: "AbortError" });
  assert.equal(calls.length, 2);
});

function panelComponent(react = React, storage = account) {
  const source = readFileSync(new URL("../app/features/screener/CandidateValidation.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, Date, AbortController, require(name) {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return jsxRuntime;
    if (name.endsWith("/AppSelect")) return { AppSelect: "app-select", SelectOption: "select-option" };
    return { candidateValidation: validation, candidateEvidence: evidence, accountStorage: storage, quoteEvidence: quote, screenerAssessment: assessment }[name.split("/").at(-1)] ?? { default: {} };
  } });
  return exports.default;
}

test("candidate panel renders with explicit boundaries, without a request or account write on read", (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("render must not send requests"));
  t.mock.method(account.accountStorage, "setItem", () => assert.fail("render must not persist"));
  const markup = renderToStaticMarkup(React.createElement(panelComponent(), {
    stocks: [stock, other], feed, strategy: "今日精选", previous: true, onOpen() {},
  }));
  assert.match(markup, /板块与公告交叉验证/);
  assert.match(markup, /次日表现/);
  assert.match(markup, /附加项/);
  assert.match(markup, /disabled=""[^>]*>留存本次排名/);
});

test("an oversized combined list stays visible and asks for filtering before retention", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.valueOf() });
  const stocks = Array.from({ length: 101 }, (_, index) => ({ ...stock, symbol: String(600000 + index), name: "证券" + index }));
  const markup = renderToStaticMarkup(React.createElement(panelComponent(), {
    stocks, feed, strategy: "全部评分", previous: false, onOpen() {},
  }));
  assert.match(markup, /disabled=""[^>]*>留存本次排名/);
  assert.match(markup, /完整排名共 101 只。留存前请筛至 100 只以内。/);
  assert.match(markup, /证券100/);
});

test("a daily slot requires at least one scored row and warns about unscored members", t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.valueOf() });
  const unscored = { ...other, scoreContributions: [] };
  const panel = panelComponent();
  const render = stocks => renderToStaticMarkup(React.createElement(panel, {
    stocks, feed: { ...feed, opportunities: stocks }, strategy: "全部评分", previous: false, onOpen() {},
  }));
  const empty = render([unscored]);
  assert.match(empty, /disabled=""[^>]*>留存本次排名/);
  assert.match(empty, /暂无有效交叉验证分.*不能留存/);
  const mixed = render([stock, unscored]);
  assert.doesNotMatch(mixed, /disabled=""[^>]*>留存本次排名/);
  assert.match(mixed, /1 只待核验.*保留/);
  const beijing = render([{ ...stock, symbol: "920001" }]);
  assert.match(beijing, /disabled=""[^>]*>留存本次排名/);
  assert.match(beijing, /北交所.*次日核验未覆盖/);
});

test("explicit save and follow-up use separate acknowledged account revisions even if the new scan fails", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now.valueOf() });
  const writes = [];
  const client = account.createAccountStorageClient(async (_url, init) => {
    if (init.method !== "PUT") return Response.json({ userId: "alice", entries: [] });
    const entry = JSON.parse(init.body);
    assert.equal(entry.key, trackingKey("CN"));
    assert.equal(entry.revision, writes.length);
    writes.push(entry);
    return Response.json({ userId: "alice", entry: { ...entry, revision: entry.revision + 1 } });
  });
  await client.hydrate("alice");
  const panel = panelComponent({
    useMemo: (compute) => compute(),
    useRef: (current) => ({ current }), useState: (value) => [value, () => {}],
    useSyncExternalStore: (_subscribe, read) => read(), useEffect() {},
  }, {
    accountStorage: client.storage, getAccountStorageStatus: client.getStatus,
    isAccountStorageKeyPending: client.isPending, getConfirmedAccountEntry: client.getConfirmedEntry,
    flushAccountStorageKey: client.flushKey,
  });
  const findButton = (element, text) => {
    if (!element?.props) return null;
    const children = [element.props.children].flat();
    if (element.type === "button" && children.includes(text)) return element.props;
    return children.map((child) => findButton(child, text)).find(Boolean);
  };
  const props = { feed, strategy: "今日精选", stocks: [stock, other], previous: false, onOpen() {} };
  const save = findButton(panel(props), "留存本次排名");
  assert.ok(!save.disabled);
  save.onClick();
  await new Promise(setImmediate);
  assert.equal(client.getConfirmedEntry(trackingKey("CN")).revision, 1);
  assert.ok(findButton(panel(props), "已留存当日首份排名").disabled);
  t.mock.timers.setTime(Date.parse("2026-12-22T08:00:00Z"));
  t.mock.method(globalThis, "fetch", async (_url, init) => new Response(cnCsv(JSON.parse(init.body))));
  const verify = findButton(panel({ market: "CN" }), batch.target);
  assert.ok(!verify.disabled);
  verify.onClick();
  await new Promise(setImmediate);
  const confirmed = client.getConfirmedEntry(trackingKey("CN"));
  assert.equal(confirmed.revision, 2);
  assert.equal(outcomeSummary(readBatches(confirmed.value, "CN")[0]).count, 2);
  assert.equal(client.getConfirmedEntry(trackingKey("US")), null);
});
