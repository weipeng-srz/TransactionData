import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as pivot from "../app/lib/tradePivot.ts";
import { buildDailyTradesCsv } from "../app/lib/dailyTrades.ts";
import { reviewTradeIntegrity } from "../app/lib/tradeIntegrity.ts";
import { analyzeLevelOneCsv, staleLevelOneFile } from "../app/lib/levelOneFlow.ts";
import { parseMarketCsv } from "../app/lib/market.ts";
import { pivotSample } from "../app/features/trade-pivot/pivotSample.ts";
import { markPivotStale, mergePivotFiles, parsePivotFile, pivotSelection, sumPivot } from "../app/lib/tradePivot.ts";

const filters = { id: "", session: "", band: "" };
const day = "2026-12-22";
function fixture({ code = "000001", target = 8_501_000, observed = "15:31:11", audit = true, cap = "2026-12-22T07:32:00.000Z" } = {}) {
  const req = { code, date: day, name: "测试,证券", previousClose: 10 };
  const trades = [
    ["09:25:00", "B", 1000], ["09:30:00", "S", 500000],
    ["09:30:00", "2", 3_000_000], ["09:45:00", "1", 5_000_000],
  ].map(([time, sideCode, amount]) => ({ time, sideCode, amount, price: 10, volumeLots: amount / 1000, tradeCount: null }));
  const parsed = { ...req, trades, recordKind: "aggregate", granularity: "测试", source: "测试源",
    tradeCountBasis: "未提供", amountBasis: "上游成交额" };
  const ref = { date: day, time: observed, amount: target, shares: null, after: 0, fetchedAt: cap };
  const check = reviewTradeIntegrity(parsed, ref, ref);
  return buildDailyTradesCsv(req, parsed, audit ? check : undefined).replace(/,采集时间=[^\r\n]+/, ",采集时间=" + cap);
}
const file = opts => parsePivotFile(fixture(opts), "本地文件");

test("provider labels and price precision survive classification, missing counts stay distinct", () => {
  const csv = fixture();
  const auction = file().rows[0];
  assert.equal(auction["成交价(元)"], "10.000");
  assert.equal(auction.原始性质, "买盘（B）");
  assert.equal(auction.方向, "方向未知");
  assert.equal(auction.成交笔数, "未提供");
  assert.equal(parsePivotFile(csv.replace("1,100,,1000.00", "1,100,2,1000.00"), "本地文件").rows[0].成交笔数, "2");
  assert.throws(() => parsePivotFile(csv.replace("成交价格(元)", "成交价格(分)"), "本地文件"), /CSV/);
});

test("failed refresh suspends only that online symbol until a verified replacement arrives", () => {
  const live = parsePivotFile(fixture(), "个股快照");
  const other = parsePivotFile(fixture({ code: "600519" }), "在线获取");
  const failed = markPivotStale([live, other], live.code);
  assert.equal(failed[0].rows[0].核验状态, "过期快照");
  assert.equal(failed[0].audit.mode, "暂停");
  assert.equal(failed[1], other);
  assert.equal(pivotSelection(failed, filters).net, null);
  for (const same of [live, file(), parsePivotFile(fixture().replace(",采集时间=" + live.captured, ",采集时间=2026-12-22T07:33:00Z"), "本地文件")]) {
    assert.equal(pivotSelection(mergePivotFiles(failed, [same]), filters).net, null);
  }
  const newer = parsePivotFile(fixture({ cap: "2026-12-22T07:33:00Z" }), "在线获取");
  assert.equal(pivotSelection(mergePivotFiles(failed, [newer]), filters).net, -5_000_000);
  const local = file();
  assert.equal(markPivotStale([local], live.code)[0], local);
});

function estimatedCsv(price = 10) {
  const req = { code: "000001", date: day, name: "合成", previousClose: 10 };
  const cap = day + "T01:30:12.000Z";
  const trades = [["09:30:00", "2", 10], ["09:30:03", "1", 20], ["09:30:06", "2", 5]]
    .map(([time, sideCode, volumeLots]) => ({ time, sideCode, price, volumeLots, tradeCount: null, amount: null }));
  const parsed = { ...req, trades, recordKind: "aggregate", granularity: "切片", source: "模拟上游",
    tradeCountBasis: "未提供", amountBasis: "成交价×成交量估算" };
  const ref = { date: day, time: "09:30:10", fetchedAt: cap, amount: 35000, shares: null, after: 0 };
  return buildDailyTradesCsv(req, parsed, reviewTradeIntegrity(parsed, ref, ref))
    .replace(/,采集时间=[^\r\n]+/, ",采集时间=" + cap);
}

function assertStopped(csv) {
  const f = parsePivotFile(csv, "本地文件");
  assert.equal(pivotSelection([f], filters).net, null);
  const { flow } = analyzeLevelOneCsv(csv, f);
  const groups = [flow.totals, ...flow.windows.flatMap(w => [w.latest, w.previous]), ...flow.trend.map(t => t.buckets)];
  assert.ok(groups.flat().every(bucket => bucket.net === null));
  assert.throws(() => parseMarketCsv(csv), /L1/);
  return f;
}

test("a mismatched estimated sell stops all nets without rewriting the original amount or inferring aggregate turnover", () => {
  const csv = estimatedCsv();
  assert.equal(pivotSelection([parsePivotFile(csv, "本地文件")], filters).net, -5000);
  assert.equal(pivotSelection([parsePivotFile(estimatedCsv(9.999), "本地文件")], filters).net, -4999.5);
  const f = assertStopped(csv.replace(",20,2000,,20000.00,", ",2,200,,20000.00,"));
  assert.equal(f.audit.issue.row, 2);
  assert.match(f.audit.reason, /第 2 条卖盘.*量价/);
  assert.equal(f.totals.coverage, 1);
  assert.equal(f.rows[1].股数, 200);
  assert.equal(f.rows[1]["成交额(元)"], 20000);
  assert.equal(f.rows[1].核验状态, "量价冲突");
  assertStopped(csv.replace("成交价×成交量估算", "上游成交额"));
  const real = fixture().replace("500,50000,,500000.00", "499,49900,,500000.00");
  assert.notEqual(real, fixture());
  assert.equal(pivotSelection([parsePivotFile(real, "本地文件")], filters).net, -2_500_000);
});

test("UTC captures must follow the corresponding Beijing prints and snapshots, with no timestamp regressions", () => {
  const csv = estimatedCsv();
  for (const changed of [
    csv.replace(/,采集时间=[^\r\n]+/, ",采集时间=2026-12-22T01:29:00.000Z"),
    csv.replace(/,采集时间=[^\r\n]+/, ",采集时间=2026-12-22T09:30:12"),
    csv.replace(/,采集时间=[^\r\n]+/, ",采集时间=2099-01-01T00:00:00Z"),
    csv.replace(/,采集时间=[^\r\n]+/, ""),
    csv.replace("取数前快照时间=2026-12-22 09:30:10", "取数前快照时间=2026-12-22 09:30:11"),
    csv.replace("取数后快照时间=2026-12-22 09:30:10", "取数后快照时间=2026-12-22 09:30:13"),
    csv.replace(/取数后采集时间=[^,]+/, "取数后采集时间=2026-12-22T01:30:11Z"),
    csv.replace(/取数后采集时间=[^,]+/, "取数后采集时间=2026-12-22T01:30:13Z"),
    csv.replaceAll("09:30:10", "09:30:03").replaceAll("01:30:12.000Z", "01:30:05Z")
      .replace(",采集时间=2026-12-22T01:30:05Z", ",采集时间=2026-12-22T01:30:12Z"),
  ]) assert.match(assertStopped(changed).audit.reason, /时间|时刻/);
});

test("stale downloads preserve body bytes and clocks, propagate the failure reason and cannot restore a verified total", () => {
  const csv = fixture(), req = file(), reason = '读取失败, "稍后重试"';
  const stale = staleLevelOneFile(csv, req, reason);
  assert.equal(stale.csv.slice(stale.csv.indexOf("\n交易日期")), csv.slice(csv.indexOf("\n交易日期")));
  assert.equal(stale.metadata.stale, true);
  assert.equal(stale.metadata.captured, req.captured);
  assert.ok(stale.metadata.audit.reason.includes(reason));
  assert.equal(stale.metadata.flow.totals[0].net, null);
  const expired = assertStopped(stale.csv);
  assert.equal(expired.status, "过期快照");
  assert.equal(mergePivotFiles([expired], [req])[0], expired);
  assert.equal(mergePivotFiles([req], [expired])[0], expired);
  const legacy = assertStopped(staleLevelOneFile(fixture({ audit: false }), req, reason).csv);
  assert.equal(legacy.status, "过期快照");
  assert.equal(legacy.audit, null);
  const multiline = csv.replaceAll("测试,证券", "测试\n交易日期,成交时间,证券");
  const reloaded = assertStopped(staleLevelOneFile(multiline, req, reason).csv);
  assert.equal(reloaded.name, "测试\n交易日期,成交时间,证券");
});

test("an audited stock retains same-second slices, leading zeros and exchange-aligned right edges", () => {
  const f = file();
  assert.equal(f.status, "常规段金额相符");
  assert.equal(f.name, "测试,证券");
  assert.deepEqual(f.rows.map(r => r["15 分钟段末"]), ["开盘集合竞价", "09:45", "09:45", "09:45"]);
  assert.deepEqual(f.rows.map(r => r.方向), ["方向未知", "主动卖出", "主动买入", "主动卖出"]);
  assert.deepEqual(f.rows.map(r => r.金额区间), ["不足 50 万", "50 至不足 100 万", "300 至不足 500 万", "500 万及以上"]);
  assert.equal(f.rows[1].证券, "000001");
  const a = analyzeLevelOneCsv(fixture(), f).flow.totals[0];
  const { totals: t, net } = pivotSelection([f], filters);
  assert.deepEqual([t.buy,t.sell,t.unknown,t.count,t.coverage,net], [a.buy,a.sell,a.unknown,a.count,a.coverage,a.net]);
  assert.equal(net,-2_500_000);
  assert.equal(t.shares,850100);
  assert.equal(pivotSelection([f], { ...filters, session:"开盘集合竞价" }).net, null);
  assert.equal(pivotSelection([f], { ...filters, band:"500 万及以上" }).net, -5_000_000);
  assert.equal(pivotSelection([f], { ...filters, band:"100 至不足 300 万" }).net, null);
});

test("cross-stock comparison preserves audit stops and isolates the selected stock", () => {
  const ok = file();
  const gap = file({ code: "600519", target: 20_000_000 });
  const legacy = file({ code: "600410", audit:false });
  const stale = parsePivotFile(fixture(), "个股快照", {code:ok.code}, true);
  assert.equal(gap.status, "暂停");
  assert.equal(legacy.status, "缺少核验");
  assert.equal(stale.status, "过期快照");
  for (const f of [legacy, gap, stale]) assert.equal(pivotSelection([f], filters).net, null);
  const both = [ok,gap];
  assert.equal(pivotSelection(both, filters).net, null);
  assert.equal(pivotSelection(both, { ...filters, id:ok.id }).net, -2_500_000);
  assert.equal(pivotSelection(both, filters).totals.count, 8);
});

test("replaying a file replaces the snapshot, aggregate remains stable, regression fails atomically", () => {
  const files = mergePivotFiles([file()], [file(),file({code:"600410"})]);
  assert.equal(files.length, 2);
  assert.equal(pivotSelection(files, filters).totals.amount, 17_002_000);
  assert.throws(() => mergePivotFiles(files, [file({code:"600519"}),file({cap:"2026-12-22T07:31:58.000Z"})]), /倒退/);
  assert.equal(files.length, 2);
  assert.throws(() => mergePivotFiles(files, [{ ...files[0], last:"09:30:00" }]), /倒退/);
  assert.throws(() => mergePivotFiles([], Array.from({length:13},(_,i)=>({...files[0],id:String(i)}))), /12 份/);
});

test("invalid market, identity, sequence, volume, value or direction cannot be aggregated", () => {
  const csv = fixture();
  for (const bad of [csv.replace("股票代码=000001","股票代码=600519"),csv.replace("09:30:00,2","09:30:00,3"),
    csv.replace("50000,,500000","50001,,500000"),csv.replace("3000000.00,买盘","3000000.01,买盘"),
    csv.replace("买盘,2","卖盘,2"), csv.replace("开盘集合竞价","连续竞价"), csv.replace("09:45:00 北京时间","09:46:00 北京时间")]) {
    assert.notEqual(bad, csv);
    assert.throws(() => parsePivotFile(bad, "本地文件"));
  }
  assert.throws(() => parsePivotFile(csv, "在线获取", {code:"600519"}), /证券/);
  assert.throws(() => parsePivotFile(csv, "在线获取", {code:"000001",date:"2026-12-23"}), /交易日/);
  assert.throws(() => parsePivotFile("a,b,c", "本地文件"), /CSV/);
  assert.throws(() => sumPivot([{ ...file().rows[0], "主动买入(元)": Number.MAX_SAFE_INTEGER }]), /安全/);
});

test("demo is reproducible, never merged with market files, and covers both exchanges", () => {
  const sample = pivotSample();
  const { totals } = pivotSelection(sample, filters);
  assert.equal(totals.count, 486);
  assert.equal(totals.amount, 799673200);
  assert.equal(totals.buy + totals.sell + totals.unknown, totals.amount);
  assert.equal(totals.shares, 69536800);
  assert.deepEqual(mergePivotFiles(sample, [file()]).map(f=>f.origin), ["本地文件"]);
  assert.throws(() => mergePivotFiles([], [file(),sample[0]]), /混合/);
});

// Exercise the page's actual controls and local import path without loading the WASM viewer.
const pageCode = ts.transpileModule(readFileSync(new URL("../app/trade-pivot/page.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function pivotPage() {
  const slots = [];
  let index;
  const hooks = {
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
    },
    useRef(initial) { return slots[index++] ??= { current: initial }; },
    useCallback: fn => fn, useMemo: fn => fn(), useEffect() {},
  };
  const modules = {
    react: hooks, "react/jsx-runtime": jsx, "../lib/tradePivot": pivot,
    "../features/trade-pivot/pivotSample": { pivotSample },
    "../components/AppSelect": { AppSelect: "AppSelect", SelectOption: "SelectOption" },
    "../components/AppearanceProvider": { useAppearance: () => ({}) },
  };
  const exports = {};
  vm.runInNewContext(pageCode, { exports, AbortController, Error, require: name => modules[name] ?? { default: name } });
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  const text = node => Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : String(node ?? "");
  const render = () => { index = 0; return nodes(exports.default()); };
  const click = (label, elements = render()) => elements.find(n => n.type === "button" && text(n).startsWith(label)).props.onClick();
  const overview = () => render().find(n => n.props["aria-label"] === "成交概览");
  const selects = () => nodes(overview()).filter(n => n.type === "AppSelect");
  return {
    click,
    comparison: () => text(render().find(n => n.props["aria-label"] === "Perspective 交互透视表")),
    remove: code => render().find(n => n.props["aria-label"]?.startsWith("移除 " + code)).props.onClick(),
    filters: () => selects().map(n => n.props.value),
    select: (i, value) => selects()[i].props.onChange({ target: { value } }),
    stats: () => nodes(overview()).filter(n => n.type === "strong").map(text),
    summary: () => text(overview()),
    error: () => text(render().find(n => n.props.role === "alert")),
    table() {
      const table = render().find(n => n.type?.name === "SliceTable");
      return nodes(table.type(table.props));
    },
    async upload(...files) {
      render().find(n => n.props.type === "file").props.onChange({ target: { files } });
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test("comparison broadens only the source and clearing filters keeps the chosen security", () => {
  const ui = pivotPage();
  ui.click("查看双股模拟样本");
  ui.click("样本甲");
  ui.click("多股对照");
  for (const [session, band, single, both] of [["开盘集合竞价", "", "1", "2"], ["", "500 万及以上", "15", "30"]]) {
    ui.select(0, session);
    ui.select(1, band);
    assert.match(ui.comparison(), /当前仅 1 只 · 600000.*加入样本乙 000001/);
    assert.equal(ui.stats()[3], single);
    ui.click("保留时段和金额，比较全部证券");
    assert.match(ui.comparison(), /当前 2 只 · 600000、000001/);
    assert.deepEqual(ui.filters(), [session, band]);
    assert.equal(ui.stats()[3], both);
    ui.click("返回单股");
    assert.equal(ui.stats()[3], single);
  }
  ui.click("清除时段与金额");
  assert.equal(ui.stats()[3], "243");
  ui.click("全部明细");
  assert.equal(ui.stats()[3], "486");
});

test("clearing, removing and undoing restore the previous files and filters without reviving an old batch", async () => {
  const ui = pivotPage();
  ui.click("查看双股模拟样本");
  ui.remove("000001");
  assert.equal(ui.stats()[3], "243");
  ui.click("清空");
  ui.click("撤销清空");
  assert.equal(ui.stats()[3], "243");
  ui.click("撤销移除");
  assert.equal(ui.stats()[3], "486");
  ui.click("样本乙");
  ui.select(0, "连续竞价");
  ui.select(1, "500 万及以上");
  ui.remove("600000");
  ui.click("清空");
  ui.click("撤销清空");
  ui.click("撤销移除");
  assert.match(ui.summary(), /样本乙.*连续竞价 · 500 万及以上.*13 \/ 243 条/);
  ui.remove("600000");
  await ui.upload(new File([fixture()], "替换.csv"));
  assert.match(ui.summary(), /1 \/ 4 条/);
  assert.doesNotMatch(ui.summary(), /样本乙/);
});

function oneSecond(rows) {
  const request = { code: "600000", date: day, name: "同秒", previousClose: null };
  const trades = rows.map(([sideCode, amount]) => ({
    sideCode, amount, price: 10, volumeLots: 1, time: "09:30:01", tradeCount: null,
  }));
  const csv = buildDailyTradesCsv(request, {
    ...request, trades, recordKind: "aggregate", granularity: "切片", source: "上游测试",
    tradeCountBasis: "未提供", amountBasis: "上游成交额",
  });
  return new File([csv], "同秒.csv");
}

test("rounded parts report the display difference, yuan totals stay exact and missing verification still pauses net", async () => {
  const ui = pivotPage();
  await ui.upload(oneSecond([["B", 1049], ["S", 1049], ["M", 1049]]));
  assert.match(ui.summary(), /尾差 100.00 元/);
  ui.click("元");
  assert.deepEqual(ui.stats(), ["3,147.00", "暂停", "66.7%", "3"]);
  assert.equal(ui.summary().match(/1,049\.00 元/g).length, 3);
  assert.doesNotMatch(ui.summary(), /尾差/);
  ui.click("主动卖出");
  const cells = ui.table().filter(node => node.type === "td");
  assert.equal(cells.length, pivot.pivotDimensions.length);
  assert.equal(cells[3].props.children, "2");
  assert.equal(cells[6].props.children, "1,049.00");
});

test("single amounts on either side of the cutoff keep cents, totals can cross bands and no data differs from zero", async () => {
  const ui = pivotPage();
  await ui.upload(oneSecond([["B", 499999.99], ["S", 500000]]));
  ui.select(1, "不足 50 万");
  assert.match(ui.summary(), /主动买入 499,999\.99 元/);
  assert.equal(ui.stats()[0], "499,999.99");
  ui.select(1, "50 至不足 100 万");
  assert.match(ui.summary(), /主动卖出 500,000\.00 元/);
  assert.equal(ui.stats()[3], "1");
  ui.select(1, "500 万及以上");
  assert.deepEqual(ui.stats(), ["—", "—", "—", "0"]);
  assert.match(ui.summary(), /主动买入 —.*主动卖出 —.*方向未知 —/);
  ui.click("清空");
  await ui.upload(oneSecond([["B", 400000], ["B", 400000], ["M", 0]]));
  ui.select(1, "不足 50 万");
  assert.match(ui.summary(), /主动买入 80\.00 万.*方向未知 0\.00 万/);
  assert.equal(ui.stats()[3], "3");
  ui.click("清空");
  ui.click("查看双股模拟样本");
  ui.select(0, "盘后交易");
  ui.select(1, "500 万及以上");
  assert.deepEqual(ui.stats(), ["—", "—", "—", "0"]);
  ui.click("重置筛选");
  assert.equal(ui.stats()[0], "79,967.32");
  assert.equal(ui.stats()[3], "486");
});

test("single source, another source, all and deselection retain the same session and band, including empty results", () => {
  const page = pivotPage();
  page.click("查看双股模拟样本");
  page.select(0, "连续竞价");
  page.select(1, "500 万及以上");
  assert.equal(page.stats()[3], "26");
  for (const [action, total] of [["样本甲", "13"], ["样本乙", "13"], ["全部明细", "26"], ["样本乙", "13"], ["样本乙", "26"]]) {
    page.click(action);
    assert.deepEqual(page.filters(), ["连续竞价", "500 万及以上"]);
    assert.equal(page.stats()[3], total);
  }
  page.select(0, "开盘集合竞价");
  page.select(1, "不足 50 万");
  page.click("样本甲");
  assert.deepEqual(page.filters(), ["开盘集合竞价", "不足 50 万"]);
  assert.deepEqual(page.stats(), ["—", "—", "—", "0"]);
  assert.match(page.summary(), /没有匹配的切片/);
  page.select(1, "");
  assert.equal(page.stats()[2], "0.0%");
  assert.match(page.summary(), /仅连续竞价的已知方向计入净差/);
  page.click("重置筛选");
  assert.equal(page.stats()[3], "486");
});

test("only a successful demo handoff warns about inherited filters and reset restores the audited file", async () => {
  const page = pivotPage();
  page.click("查看双股模拟样本");
  page.select(0, "连续竞价");
  page.select(1, "500 万及以上");
  page.click("样本乙");
  await page.upload(new File(["bad"], "错误.csv"));
  assert.doesNotMatch(page.summary(), /沿用演示筛选/);
  assert.match(page.summary(), /13 \/ 243 条/);
  // The file shares its security and date with the selected demo.
  await page.upload(new File([fixture()], "实际.csv"));
  assert.match(page.summary(), /沿用演示筛选 · 时段、金额/);
  assert.match(page.summary(), /连续竞价 · 500 万及以上.*1 \/ 4 条/);
  assert.match(page.summary(), /金额核验 · 常规段金额相符/);
  assert.equal(page.stats()[1], "-500.00");
  page.click("重置筛选");
  assert.deepEqual(page.filters(), ["", ""]);
  assert.doesNotMatch(page.summary(), /沿用演示筛选/);
  assert.match(page.summary(), /全部时段 · 全部金额.*4 \/ 4 条/);
  assert.match(page.summary(), /金额核验 · 常规段金额相符/);
  assert.equal(page.stats()[1], "-250.00");
});

test("the denominator follows the selected sources and each changed filter loses its demo label", async () => {
  const page = pivotPage();
  page.click("查看双股模拟样本");
  page.select(0, "连续竞价");
  page.select(1, "500 万及以上");
  const a = new File([fixture()], "甲.csv");
  const b = new File([fixture({ code: "600519" })], "乙.csv");
  await page.upload(a, b);
  assert.match(page.summary(), /2 \/ 8 条/);
  page.click("测试,证券 600519");
  assert.match(page.summary(), /1 \/ 4 条/);
  page.select(0, "开盘集合竞价");
  await page.upload(b);
  assert.match(page.summary(), /沿用演示筛选 · 金额/);
  assert.match(page.summary(), /0 \/ 4 条.*没有匹配的切片/);
  page.select(1, "不足 50 万");
  assert.doesNotMatch(page.summary(), /沿用演示筛选/);
  page.click("全部明细");
  assert.match(page.summary(), /开盘集合竞价 · 不足 50 万.*2 \/ 8 条/);
  page.click("清空");
  page.click("查看双股模拟样本");
  await page.upload(a);
  assert.doesNotMatch(page.summary(), /沿用演示筛选/);
  assert.match(page.summary(), /4 \/ 4 条/);
});

test("raw slices return to the first row on each page change without moving the horizontal scroll position", () => {
  const page = pivotPage();
  page.click("查看双股模拟样本");
  const scroll = { scrollLeft: 120, scrollTop: 0 };
  page.table().find(n => n.props.ref).props.ref.current = scroll;
  for (const [action, first] of [["下一页", "51"], ["下一页", "101"], ["上一页", "51"], ["上一页", "1"]]) {
    scroll.scrollTop = 1149;
    page.click(action, page.table());
    assert.deepEqual(scroll, { scrollLeft: 120, scrollTop: 0 });
    assert.equal(page.table().filter(n => n.type === "td")[3].props.children, first);
  }
});

test("coverage distinguishes rounded endpoints, absent direction, true zero net and paused verification", async () => {
  const page = pivotPage();
  await page.upload(new File([fixture()], "甲.csv"));
  assert.equal(page.stats()[2], "大于 99.9%");
  assert.match(page.summary(), /方向未知 0.10 万/);
  page.select(0, "连续竞价");
  assert.equal(page.stats()[2], "100.0%");
  const reversed = fixture({ code: "600519" }).replace("卖盘,S", "买盘,B")
    .replace("买盘,2", "卖盘,1").replace("5000000.00,卖盘,1", "5000000.00,买盘,2");
  await page.upload(new File([reversed], "乙.csv"));
  assert.equal(page.stats()[1], "0.00");
  assert.match(page.summary(), /主动买入与主动卖出金额相等/);
  await page.upload(new File([fixture({ code: "600000", audit: false })], "无核验.csv"));
  assert.equal(page.stats()[1], "暂停");
  assert.match(page.summary(), /净差暂停/);
  page.click("清空");
  const tinyKnown = fixture().replace("09:25:00", "09:30:00").replace("开盘集合竞价", "连续竞价")
    .replace("卖盘,S", "中性盘,M").replace("买盘,2", "中性盘,M").replace("卖盘,1", "中性盘,M");
  await page.upload(new File([tinyKnown], "少量已知.csv"));
  assert.equal(page.stats()[2], "小于 0.1%");
});

test("a failed local batch identifies the failing file during parsing and merging, then accepts a corrected retry", async () => {
  const page = pivotPage();
  const first = new File([fixture()], "原有.csv");
  const next = new File([fixture({ code: "600519" })], "新增.csv");
  await page.upload(first);
  await page.upload(first, next, new File(["not csv"], "损坏.csv"));
  assert.match(page.error(), /本批未导入.*第 3 份「损坏.csv」.*L1 成交明细 CSV.*上次载入的数据/);
  assert.equal(page.stats()[3], "4");
  await page.upload(next, new File([fixture({ cap: "2026-12-22T07:31:58.000Z" })], "旧版.csv"));
  assert.match(page.error(), /本批未导入.*第 2 份「旧版.csv」.*倒退/);
  assert.equal(page.stats()[3], "4");
  await page.upload(first, next);
  assert.equal(page.error(), "");
  assert.equal(page.stats()[3], "8");
  assert.equal(page.stats()[2], "大于 99.9%");
});
