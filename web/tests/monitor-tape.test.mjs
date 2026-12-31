import assert from "node:assert/strict";
import test from "node:test";
import { barRevisions, cnTape, sessionEvidence, usTape } from "../app/lib/monitorTape.ts";
import { parseRobinhoodSessions } from "../app/lib/usSessionRobinhood.ts";
import { parseRegularTrade } from "../app/lib/usSessionTrade.ts";
import { compareHoldingTurnover } from "../app/lib/holdingTurnover.ts";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";

// Public Robinhood day rows re-read Dec 31, 04:42 ET. The 04:05 SOXL
// observation in the earlier brief only supplied close and shares.
const day = "2026-12-31";
const now = new Date(day + "T09:10:01Z");
const samples = {
  SOXL: [[34.2,34.4311,34.07,34.33,83912], [34.32,34.38,34.2605,34.38,78138]],
  MUU: [[10.81,10.86,10.7616,10.83,45058], [10.83,10.84,10.81,10.83,7875]],
  NBIL: [[2.25,2.25,2.25,2.25,400]],
};
function read(code, clock = now) {
  const historicals = samples[code].map(([o,h,l,c,volume], i) => ({
    begins_at: day + "T09:0" + i*5 + ":00Z", interpolated: false, session: "pre",
    open_price: String(o), high_price: String(h), low_price: String(l), close_price: String(c), volume,
  }));
  const bars = parseRobinhoodSessions({ symbol: code, interval: "5minute", span: "day", bounds: "24_5", historicals }, code, clock);
  return { code, asOf: clock.toISOString(), bars, issues: [] };
}
test("04:00/04:05 ET replay preserves both SOXL observations, MUU and the missing NBIL interval", () => {
  for (const code of Object.keys(samples)) {
    const tape = usTape(sessionEvidence(code, now, read(code), []), now);
    assert.equal(tape.session, "pre");
    assert.deepEqual(tape.bars.map(b => [b.open,b.high,b.low,b.close,b.volume]), samples[code]);
    assert.equal(tape.bars[0].endAt, day + "T09:05:00.000Z");
    assert.equal(tape.vwap, null);
    assert.equal(tape.volumeRatio, null);
    assert.equal(tape.volume, code === "NBIL" ? null : code === "MUU" ? 52933 : 162050);
    assert.equal(tape.complete, code !== "NBIL");
    if (code === "NBIL") assert.match(tape.reasons.join(), /空档/);
    if (code === "SOXL") {
      const earlier = tape.bars.map(({ time, source, at }) => ({ source, at, ...(time === "04:00"
        ? { close: 34.33, volume: 83912 } : { close: 34.32, volume: 77838 }) }));
      assert.deepEqual(barRevisions(earlier, tape.bars), [{ at: day+"T09:05:00.000Z", source: "Robinhood",
        priorClose: 34.32, priorVolume: 77838, close: 34.38, volume: 78138 }]);
    }
  }
});
test("no in-progress, cross-session, calendar rollover or unknown-volume stitching", () => {
  const code = "MUU", data = read(code);
  data.bars.unshift({ ...data.bars[0], at: day+"T08:55:00.000Z", time:"03:55", session:"overnight" });
  const early = new Date(day + "T09:09:59Z");
  const result = sessionEvidence(code, early, { ...data, asOf: early.toISOString() }, []);
  assert.deepEqual(result.bars.map(b => b.time), ["04:00"]);
  assert.equal(usTape(result, new Date(day + "T09:10:01Z")).volume, null);
  for (const stamp of ["2026-12-31T14:30:01Z","2026-12-31T21:00:01Z","2027-01-01T09:10:01Z"])
    assert.deepEqual(usTape(result, new Date(stamp)).bars, []);
  data.bars.at(-1).volume = null;
  assert.equal(sessionEvidence(code, now, data, []).volume, null);
  data.issues.push("盘前存在重叠或冲突的 K 线");
  assert.deepEqual(sessionEvidence(code, now, data, []).bars, []);
});
test("US volume uses only the prior five whole prefixes, and VWAP only the provider's own weights", () => {
  const data = read("MUU");
  const history = previousEquitySessions("US", day, 5).flatMap((date,i) => data.bars.map(b => ({
    ...b, date, at: b.at.replace(day,date), source: "Robinhood（周窗口）", volume: 100*(i+1),
  })));
  const run = () => sessionEvidence("MUU", now, data, history);
  assert.deepEqual([run().sampleCount, run().volumeMedian, run().volumeRatio], [5,600,52933/600]);
  history.pop();
  assert.deepEqual([run().sampleCount,run().volumeRatio], [4,null]);
  data.bars.forEach((b,i) => Object.assign(b, { source: "Alpaca SIP", vwap: i ? 10.83 : 10.82 }));
  assert.equal(run().sampleCount, 0);
  assert.equal(run().vwap, (10.82*45058+10.83*7875)/52933);
  assert.equal(run().amount, null);
});
test("Shanghai end labels, missing volume, and intraday gaps remain explicit", () => {
  const at = new Date(day + "T01:40:01Z");
  const bars5m = ["09:35","09:40"].map(time => ({ date: day, time, open: 10, low: 9, high: 11, close: 10, volume: 100, amount: 1000 }));
  const get = () => cnTape({ updatedAt: at.toISOString(), source: "fixture", bars5m,
    turnover: compareHoldingTurnover(bars5m,day,"09:40") }, at);
  assert.deepEqual(get().bars.map(b => b.time), ["09:30","09:35"]);
  assert.equal(get().vwap, 10);
  bars5m[1].volume = null;
  assert.deepEqual([get().volume,get().vwap,get().complete,get().bars.length], [null,null,false,1]);
});
test("only a time-stamped, regular venue trade is a regular last sale", () => {
  const row = { symbol: "MUU", state: "active", has_traded: true, trading_halted: false,
    venue_last_trade_time: day+"T14:30:10Z", last_trade_price: "10.85" };
  const check = patch => parseRegularTrade({ results: [{ ...row,...patch }] }, "MUU", new Date(day+"T14:30:16Z"));
  assert.equal(check({}).price,10.85);
  for (const patch of [{ venue_last_trade_time: undefined },{ venue_last_trade_time: day+"T09:30:00Z" },
    { venue_last_trade_time: day+"T14:30:17Z" },{ trading_halted:true },{ symbol:"MU" }]) assert.equal(check(patch),undefined);
});

test("watch, provisional, invalidated, backfilled, late and retired B/S rules never become effective", async () => {
  const {signalSummary} = await import("../app/lib/monitorSignals.ts");
  const {signalRules} = await import("../app/lib/signalEvidence.ts");
  const at = "2026-12-31T01:35:05Z", end = "2026-12-31T01:35:00Z";
  const read = (overrides={},change={},clock=at) => signalSummary([{
    stock_key:"600001",period:"1m",trade_date:day,bar_time:"09:35",first_confirmed_at:at,recent:1,valid:1,
    payload:JSON.stringify({state:"confirmed",side:"S",score:3,...overrides}),
    last_change:JSON.stringify({to:"S3 已确认",barEndAt:end,at,availableAt:at,receivedAt:at,ruleVersion:signalRules["1m"],...change}),
  }],"600001",new Date(clock),true,true).minute;
  assert.equal(read().effective.side,"S");
  for(const patch of [{state:"watch"},{state:"forming"},{state:"withdrawn"},{side:"b"},{invalidatedTime:"09:40"}])
    assert.equal(read(patch).effective,null);
  for(const change of [{ruleVersion:"old"},{backfill:"gap"},{barEndAt:"2026-12-31T01:36:00Z"},{receivedAt:null}])
    assert.equal(read({},change).effective,null);
  assert.equal(read({},{},"2026-12-31T01:37:01Z").effective,null);
});

test("a zero-volume halt cannot attest a close or turn partial totals into a confirmation", async () => {
  const { evaluateHolding } = await import("../app/lib/monitorMarket.ts");
  const { settleCapture } = await import("../app/lib/monitorClose.ts");
  const stock = {code:"600001", shares:100, cost:10, updatedAt:"2026-12-20T00:00:00Z"};
  const candle = {date:day,open:10,high:10,low:10,close:10,volume:0,amount:0};
  const stamp = now.toISOString();
  const daily = {history:{code:stock.code,market:"CN",covered:true,priceBasis:"不复权",dataAt:day,
    updatedAt:stamp,observedAt:day+" 15:02:00",bars:new Map([[day,candle]])},candles:[candle],guides:[]};
  const {snapshot,observations}=evaluateHolding(stock,{...candle,code:stock.code,price:10,previousClose:10,
    time:"15:00:00",fetchedAt:stamp,source:"fixture",minuteStatus:"empty",minuteCandles:[],marketStatus:"停牌"},daily,now);
  assert.equal(snapshot.evidence.close.verified,false);
  assert.equal(settleCapture(snapshot,undefined,"CN",now,false),undefined);
  assert.equal(snapshot.profit,null);
  assert.deepEqual(observations,[]);
});

test("a provider rejecting conflicting prints is distinct from an upstream timeout", async () => {
  const {createUSSessionLoader} = await import("../app/lib/usSessionService.ts");
  const load = createUSSessionLoader(async () => { throw new Error("Robinhood 同刻量价冲突"); },
    async () => read("MUU").bars);
  const data = await load("MUU",new AbortController().signal,now);
  const result = sessionEvidence("MUU",now,data,[]);
  assert.equal(result.conflict,true);
  assert.deepEqual(result.bars,[]);
  assert.equal(result.volume,null);
});
