import assert from "node:assert/strict";
import test from "node:test";
import { priorSignalVolume, withSinaDailyInputs } from "../app/lib/dailySignalInputs.ts";
import { aggregateCandles, calculateIndicators, parseMarketCsv } from "../app/lib/market.ts";

// Five pre-split sessions, a 4:1 split, then a cash dividend.
const dates = ["03", "04", "05", "06", "07", "10", "11"].map(day => "2025-02-" + day);
const raw = dates.map((date, i) => {
  const price = i < 5 ? 40 : i === 5 ? 10 : 9;
  const volume = i < 5 ? 100 : 400;
  return { date, open: price, low: price, high: price, close: price, amount: price * volume, volume };
});
const events = [{ date: dates[5], ratio: 4, cash: 0 }, { date: dates[6], ratio: 1, cash: 1 }];

function dailyCsv() {
  return [
    "#META,股票代码=XYZ,市场=US,成交数据级别=日K聚合,价格口径=新浪美股日K · 前复权,复权源=新浪美股复权,权益核对=有明细,成交金额口径=上游日成交额按合成量拆分",
    ...raw.map(({ date, close }) => {
      const action = events.find(e => e.date === date);
      return `#DAY,交易日期=${date},前复权因子=${close / 9}`
        + (action ? `,权益来源=新浪美股复权,旧股派现=${action.cash},新旧股比=${action.ratio}` : "");
    }),
    "交易日期,成交时间,前复权成交价格(元),原始成交价格(元),成交量(股),成交金额(元)",
    ...raw.flatMap(row => ["09:30", "11:00", "14:00", "16:00"].map(time =>
      [row.date, time, 9, row.close, row.volume / 4, row.amount / 4].join(","))),
  ].join("\n");
}

test("Sina daily CSV and frozen rows agree on ex-date share units without revising amounts, VWAP or old bars", () => {
  const data = parseMarketCsv(dailyCsv());
  assert.equal(data.adjustmentEvidence, "有明细");
  const daily = aggregateCandles(data.rows, "XYZ", "1d");
  const frozen = raw.map(({ date, volume, amount }) => ({ date, volume, amount }));
  const replay = withSinaDailyInputs(frozen, events, raw);
  assert.deepEqual(daily.map(({ date, volume, amount, rawClose, splitRatio }) =>
    ({ date, volume, amount, rawClose, ...(splitRatio && { splitRatio }) })), replay);
  assert.equal(frozen[5].splitRatio, undefined);
  assert.equal(daily[5].splitRatio, 4);
  assert.equal(daily[6].splitRatio, undefined);
  assert.deepEqual(daily.map(bar => bar.volume), [100, 100, 100, 100, 100, 400, 400]);
  assert.ok(daily.every(bar => bar.vwap === 9 && bar.adjustedAmount === 9 * bar.volume));
  assert.equal(priorSignalVolume(daily, 4), null);
  assert.equal(priorSignalVolume(daily, 5), 400);
  assert.equal(priorSignalVolume(daily, 6), 400);
  assert.deepEqual(calculateIndicators(daily).volumeMa5, [null, null, null, null, 100, 400, 400]);
  assert.ok(aggregateCandles(data.rows, "XYZ", "5m").every(bar => !bar.splitRatio && !bar.rawClose));
});

test("a changed price factor, unverified event, estimated turnover or already adjusted volume cannot prove old shares", () => {
  for (const text of [
    dailyCsv().replace(",权益来源=新浪美股复权,旧股派现=0,新旧股比=4", ""),
    dailyCsv().replace("新旧股比=4", "新旧股比=4,权益待核验=1"),
    dailyCsv().replace("交易日期=" + dates[1], "交易日期=" + dates[1] + ",成交金额估算=1"),
    dailyCsv().replaceAll("9,40,25,1000", "9,40,100,1000"),
    dailyCsv().replace("上游日成交额按合成量拆分", "典型价格×成交量代理"),
  ]) {
    const bars = aggregateCandles(parseMarketCsv(text).rows, "XYZ", "1d");
    assert.equal(bars[5].splitRatio, undefined);
  }
  const cached = parseMarketCsv(dailyCsv().replace("复权源=新浪美股复权", "复权源=未取得"));
  assert.match(cached.priceBasis, /权益待核验/);
  assert.equal(cached.dailyContexts[dates[0]].actionUnverified, undefined);
  assert.throws(() => withSinaDailyInputs(raw, events, raw.slice(1)), /日期或股数/);
});

test("historical CSV turnover is rechecked against raw OHLC, retaining audited and estimated dollars separately", () => {
  const csv = dailyCsv().replace("交易日期=" + dates[1], "交易日期=" + dates[1] + ",成交金额越界=1")
    .replace("交易日期=" + dates[2], "交易日期=" + dates[2] + ",成交金额估算=1")
    .replace("9,40,25,1000", "9,40,25,1200");
  const data = parseMarketCsv(csv);
  const [historical, flagged, estimated] = aggregateCandles(data.rows, "XYZ", "1d");
  assert.equal(historical.amount, 4200);
  assert.equal(historical.rawClose, 40);
  assert.equal(historical.amountOutOfRange, true);
  assert.equal(data.dailyContexts[dates[1]].amountOutOfRange, true);
  assert.equal(flagged.amountOutOfRange, true);
  assert.equal(estimated.amountEstimated, true);
  assert.equal(estimated.amountOutOfRange, undefined);
});

test("successive forward and reverse splits change only windows crossing those events", () => {
  const bars = Array.from({ length: 17 }, (_, i) => ({
    volume: i < 5 ? 100 : i < 7 ? 400 : 200,
    ...(i === 5 ? { splitRatio: 4 } : i === 7 ? { splitRatio: 0.5 } : {}),
  }));
  assert.equal(priorSignalVolume(bars, 7), 200);
  assert.equal(priorSignalVolume(bars, 8), 200);
  assert.equal(priorSignalVolume(bars, 12), 200);
  assert.equal(priorSignalVolume(bars, 16, 10), 200);
  // AVGO 2024-07-10 through 07-17, split effective 07-15.
  const avgo = [4107245, 5108121, 3044704, 22999181, 22244868, 43343327].map(volume => ({ volume }));
  assert.equal((avgo[5].volume / priorSignalVolume(avgo, 5)).toFixed(2), "3.77");
  avgo[3].splitRatio = 10;
  assert.equal((avgo[5].volume / priorSignalVolume(avgo, 5)).toFixed(2), "1.29");
});

test("stable, V2 and V3 signal tests use comparable volumes without moving the historical cutoff", () => {
  const bars = Array.from({ length: 50 }, (_, i) => {
    const close = 100 + 8 * Math.sin(i / 4) + i / 10;
    return { date: String(i), open: close - 0.2, high: close + 0.5, low: close - 0.8, close, volume: 100 + i };
  });
  for (const version of ["stable", "v2"]) {
    const before = calculateIndicators(bars, { version });
    const after = calculateIndicators(bars.map((bar, i) => i === 46 ? { ...bar, splitRatio: 4 } : bar), { version });
    assert.deepEqual(before.guidePoints.slice(0, 46), after.guidePoints.slice(0, 46));
    assert.equal(before.guidePoints[46].confidence, "confirmed");
    assert.equal(after.guidePoints[46].confidence, "standard");
  }
  const down = bars.slice(0, 21).map((bar, i) => ({
    ...bar, close: i === 20 ? 90 : 100, high: 101, low: i === 20 ? 89 : 99, volume: i === 20 ? 400 : 100,
  }));
  const setup = () => calculateIndicators(down, { version: "v3" }).guidePoints[20]?.setup;
  assert.equal(setup(), "放量破位");
  down[20].splitRatio = 4;
  assert.notEqual(setup(), "放量破位");
});
