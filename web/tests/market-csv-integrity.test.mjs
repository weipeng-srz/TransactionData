import assert from "node:assert/strict";
import test from "node:test";
import { aggregateCandles, parseMarketCsv } from "../app/lib/market.ts";

const header = "交易日期,成交时间,股票代码,成交价格(元),成交量(股),成交金额(元)";

test("market CSV rejects impossible dates, invalid times and absent volumes, retaining explicit zero", () => {
  const result = parseMarketCsv([
    "#DAY,交易日期=2026-02-29,前复权因子=1",
    header,
    "2026-02-29,10:00,000001,12,50,600",
    "2026-12-21,14:72:00,000001,12,50,600",
    "2026-12-21,14:00:60,000001,12,50,600",
    "2026-12-21,24:00,000001,12,50,600",
    "2026-12-21,09::01,000001,12,50,600",
    "2026-12-21,09:30:00:00,000001,12,50,600",
    "2026-12-21,09:30:00,000001,12, ,0",
    "2024-02-29,9:30,000001,10,0,0",
    "2026-12-21,09:31:01.025,000001,11,50,550",
  ].join("\n"));
  assert.equal(result.skipped, 7);
  assert.deepEqual(result.dailyContexts, {});
  assert.equal(result.quality.zeroVolumeRows, 1);
  assert.deepEqual(result.rows.map(row => [row.time, row.volume]), [["09:30:00", 0], ["09:31:01", 50]]);
  assert.equal(aggregateCandles(result.rows, "000001", "1d").at(-1).open, 11);
});

test("missing amounts derive from raw price and are disclosed, duplicate counts stay within a security", () => {
  const data = parseMarketCsv([
    "#META,成交金额口径=上游成交额",
    "#DAY,交易日期=2026-12-21,前复权因子=2",
    header,
    "2026-12-21,9:30:00,000001,10,100,",
    "2026-12-21,9:30:00,600410,10,100,1950",
    "2026-12-21,9:30:00,600410,10,100,1950",
    "2026-12-21,9:31:00,600410,10,0,0",
  ].join("\n"));
  assert.deepEqual(data.rows.map(row => row.amount), [2000, 1950, 1950, 0]);
  assert.equal(data.quality.ambiguousDuplicates, 1);
  assert.match(data.amountBasis, /1.*估算.*代理/);
  assert.match(data.quality.warnings.join(" "), /成交额.*估算/);
});

test("new US day amounts imply adjusted VWAP and retain per-day estimates while older proxies are unchanged", () => {
  const csv = [
    "#META,市场=US,成交数据级别=日K聚合,成交金额口径=上游日成交额按合成量拆分，缺失按原始收盘价×成交量估算",
    "#DAY,交易日期=2026-12-23,前复权因子=2,成交金额估算=1",
    "#DAY,交易日期=2026-12-24,前复权因子=1",
    "交易日期,成交时间,股票代码,前复权成交价格(元),成交量(股),成交金额(元),原始成交价格(元)",
    "2026-12-23,09:30,AAPL,50,20,2200,100",
    "2026-12-23,16:00,AAPL,55,80,8800,110",
    "2026-12-24,13:00,AAPL,56,10,547.25,56",
  ].join("\n");
  const data = parseMarketCsv(csv);
  assert.equal(data.dailyContexts["2026-12-23"].amountEstimated, true);
  assert.equal(data.dailyContexts["2026-12-24"].amountEstimated, undefined);
  const [day, early] = aggregateCandles(data.rows, "AAPL", "1d");
  assert.deepEqual([day.amount, day.adjustedAmount, day.vwap], [11000, 5500, 55]);
  assert.equal(early.vwap, 54.725);
  const legacy = parseMarketCsv(csv.replace("上游日成交额按合成量拆分", "典型价格×成交量代理"));
  assert.equal(aggregateCandles(legacy.rows, "AAPL", "1d")[0].vwap, 54);
});

test("an invalid raw price or missing volume cannot silently change a synthetic OHLC close", () => {
  const csv = [
    "#META,成交数据级别=HTTPS日K聚合行情,价格口径=前复权,股票代码=000001",
    "#DAY,交易日期=2026-12-21,前复权因子=2",
    "交易日期,成交时间,前复权成交价格(元),原始成交价格(元),成交量(股)",
    "2026-12-21,09:30,10,20,100",
    "2026-12-21,10:30,12,24,100",
    "2026-12-21,14:00,9,18,100",
    "2026-12-21,15:00,11,22,100",
  ].join("\n");
  assert.throws(() => parseMarketCsv(csv.replace("11,22,100", "11,,100")), /日K/);
  assert.throws(() => parseMarketCsv(csv.replace("11,22,100", "11,22,")), /日K/);
  assert.equal(aggregateCandles(parseMarketCsv(csv).rows, "000001", "1d")[0].close, 11);
});

test("synthetic daily bars reject conflicting identity and currency before applying metadata", () => {
  const cn = [
    "#META,股票代码=000001,市场=CN,币种=CNY,成交数据级别=HTTPS日K聚合行情",
    "#DAY,交易日期=2026-12-21,前复权因子=2,流通A股本(股)=1000",
    header,
    "2026-12-21,15:00,000001,10,100,2000",
  ].join("\n");
  assert.equal(parseMarketCsv(cn).rows[0].listedAShares, 1000);
  const us = cn.replaceAll("000001", "BRK.B").replace("市场=CN,币种=CNY", "市场=US,币种=USD");
  assert.equal(parseMarketCsv(us).codes[0], "BRK.B");
  for (const csv of [
    cn.replace("股票代码=000001", "股票代码=600000"),
    cn.replace("股票代码=000001", "股票代码=600000,股票代码=000001"),
    cn.replace("市场=CN,币种=CNY", "市场=US,币种=USD"),
    cn.replace("币种=CNY", "币种=USD"),
    us.replace("市场=US", "市场=CN"),
    us.replace("币种=USD", "币种=CNY"),
  ]) assert.throws(() => parseMarketCsv(csv), /证券|股票代码|市场|币种/);
});

test("provider OHLC days require four distinct observations, ordinary files keep their own granularity", () => {
  const rows = ["09:30", "10:30", "14:00", "15:00"].map(time => `2026-12-21,${time},000001,10,100,1000`);
  for (const tag of ["数据序号口径=每个交易日的OHLC合成点", "成交时间精度=日线拆分展示"]) {
    const read = points => parseMarketCsv(["#META,成交数据级别=日K聚合," + tag, header, ...points].join("\n"));
    assert.equal(read(rows).rows.length, 4);
    assert.throws(() => read(rows.slice(0, -1)), /日K/);
    assert.throws(() => read([...rows.slice(0, -1), rows[0]]), /重复/);
  }
  assert.equal(parseMarketCsv([header, rows[0]].join("\n")).rows.length, 1);
});

test("duplicate market columns and competing factor records cannot silently decide a price", () => {
  const data = "2026-12-21,10:00,000001,10,100,1000";
  const context = "#DAY,交易日期=2026-12-21,前复权因子=1";
  const read = (...meta) => parseMarketCsv([...meta, header, data].join("\n"));
  assert.throws(() => parseMarketCsv(header + ",成交价格(元)\n" + data + ",20"), /重复/);
  assert.throws(() => read(context, context.replace("因子=1", "因子=2")), /重复/);
  assert.throws(() => read(context + ",前复权因子=2"), /冲突/);
  assert.throws(() => parseMarketCsv(header + "\n" + data.replace(",100,", ",1.2,")), /有效/);
  const parsed = read(context.replace("因子=1", "因子=0x20") + ",流通A股本(股)=0x100");
  assert.equal(parsed.rows[0].adjustmentFactor, undefined);
  assert.equal(parsed.rows[0].listedAShares, undefined);
});
