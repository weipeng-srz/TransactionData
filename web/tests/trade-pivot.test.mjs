import test from "node:test";
import assert from "node:assert/strict";
import { buildDailyTradesCsv } from "../app/lib/dailyTrades.ts";
import { reviewTradeIntegrity } from "../app/lib/tradeIntegrity.ts";
import { analyzeLevelOneCsv } from "../app/lib/levelOneFlow.ts";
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
  assert.equal(failed[1], other);
  assert.equal(pivotSelection(failed, filters).net, null);
  assert.equal(pivotSelection(mergePivotFiles(failed, [live]), filters).net, -5_000_000);
  const local = file();
  assert.equal(markPivotStale([local], live.code)[0], local);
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
