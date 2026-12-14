import assert from "node:assert/strict";
import test from "node:test";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { compareHoldingTurnover, parseTurnoverBar, sameClockReturn } from "../app/lib/holdingTurnover.ts";
import { fetchHoldingTurnoverReport } from "../app/lib/holdingTurnoverSource.ts";

const date = "2026-10-08";
const historicalDates = previousEquitySessions("CN", date, 20);
const priorDate = historicalDates[0];
const morning = ["09:35", "09:40", "09:45", "09:50", "09:55", "10:00"];
const dailyBars = (date, amount) => [
  ...morning.map((time) => ({ date, time, amount, close: 12 })),
  { date, time: "15:00", amount: 10_000, close: 10 },
];
const history = historicalDates.flatMap((date, index) => dailyBars(date, index + 1));

test("uses 20 exchange sessions at one completed five-minute cutoff and excludes after-cutoff turnover", () => {
  const bars = [...history, ...dailyBars(date, 21)];
  const { sampleCount, time, amount, median, ratio, delayed } = compareHoldingTurnover(bars, date, "10:02");
  assert.equal(priorDate, "2026-09-30");
  assert.equal(sampleCount, 20);
  assert.equal(time, "10:00");
  assert.equal(amount, 126);
  assert.equal(median, 63);
  assert.equal(ratio, 2);
  assert.equal(delayed, false);
});

test("rejects missing, ambiguous and unpriced turnover samples rather than using an older or aggregate stand-in", () => {
  const [earlierDate] = previousEquitySessions("CN", historicalDates.at(-1), 1);
  const earlier = dailyBars(earlierDate, 42);
  const oneMissing = history.filter((bar) => bar.date !== priorDate || bar.time !== "09:50");
  const withDuplicate = [...oneMissing, ...earlier, ...dailyBars(date, 21), { ...oneMissing[7] }];
  const comparison = compareHoldingTurnover(withDuplicate, date, "10:00");
  assert.equal(comparison.sampleCount, 18);
  assert.equal(comparison.ratio, null);
  assert.equal(comparison.median, null);
  const blankAmount = parseTurnoverBar(`${date} 09:40:00`, 11, "");
  assert.equal(blankAmount.amount, null);
  const incompleteToday = [...history, ...dailyBars(date, 21).filter(({ time }) => time !== "09:40"), blankAmount];
  assert.equal(compareHoldingTurnover(incompleteToday, date, "10:00").amount, null);
  assert.equal(compareHoldingTurnover(incompleteToday, date, "10:00").ratio, null);
});

test("marks delayed data and holds the same complete endpoint over the lunch break", () => {
  const bars = [...history, ...dailyBars(date, 21)];
  assert.equal(compareHoldingTurnover(bars, date, "10:05").delayed, true);
  assert.equal(compareHoldingTurnover(bars, date, "12:30").time, "10:00");
  const lunch = [...bars, { date, time: "11:30", amount: 7, close: 12 }];
  assert.equal(compareHoldingTurnover(lunch, date, "12:30").delayed, false);
  assert.equal(compareHoldingTurnover(lunch, date, "12:30").amount, null);
  assert.equal(compareHoldingTurnover(lunch, date, "09:34").time, "");
});

test("peer returns require the same cutoff and the immediately preceding exchange close", () => {
  const bars = [...dailyBars(priorDate, 7), ...dailyBars(date, 11)];
  assert.ok(Math.abs(sameClockReturn(bars, date, "10:00") - 20) < 1e-10);
  assert.equal(sameClockReturn(bars, date, "10:05"), null);
  assert.equal(sameClockReturn(bars.filter(({ date }) => date !== priorDate), date, "10:00"), null);
});

test("zero-trade cutoff is unverified and the full-day total never replaces a missing intraday bar", () => {
  const noTrade = compareHoldingTurnover([...history, ...dailyBars(date, 0)], date, "10:02");
  assert.match(noTrade.reason, /缺失或无成交/);
  assert.equal(noTrade.ratio, null);
  const missing = dailyBars(date, 15).filter(({ time }) => time !== "09:40");
  const partial = compareHoldingTurnover([...history, ...missing], date, "10:02");
  assert.match(partial.reason, /缺失或无成交/);
  assert.equal(partial.ratio, null);
});

test("uses verified peers, uses the exact matched index series and falls back on a failed index host", async (t) => {
  const requests = [];
  const stock = "600001";
  const asSina = (bars) => new Response(`ticklens=(${JSON.stringify(bars.map(({ date, time, close, amount }) => ({
    day: `${date} ${time}:00`, close: String(close), amount: String(amount),
  })))});`);
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url);
    if (url.hostname === "quotes.sina.cn") {
      const symbol = url.searchParams.get("symbol");
      if (symbol === `sh${stock}`) return asSina([...history, ...dailyBars(date, 21)]);
      if (symbol === "sh600003") return asSina([...dailyBars(priorDate, 7), ...dailyBars(date, 11).filter(({ time }) => time !== "10:00")]);
      return asSina([...dailyBars(priorDate, 7), ...dailyBars(date, 11)]);
    }
    if (url.hostname === "datacenter-web.eastmoney.com") {
      const filter = url.searchParams.get("filter");
      const data = filter.startsWith("(SECUCODE")
        ? [{ SECUCODE: `${stock}.SH`, BOARD_CODE_BK_2LEVEL: "BK1037", BOARD_NAME_2LEVEL: "消费电子", BOARD_CODE_BK_3LEVEL: "BK1338" }]
        : [stock, "600002", "600003", "600005", "600006"].map((code) => ({
          SECURITY_CODE: code, SECURITY_NAME_ABBR: `同行${code}`, BOARD_CODE_BK_3LEVEL: code === "600006" ? "BK1111" : "BK1338",
        }));
      return Response.json({ success: true, result: { data } });
    }
    if (url.hostname === "push2his.eastmoney.com") return new Response("", { status: 503 });
    return Response.json({ data: { code: "BK1037", trends: [`${priorDate} 15:00,0,100,100,99,6,100`, `${date} 10:00,0,103,104,103,6,100`] } });
  });
  const report = await fetchHoldingTurnoverReport(stock, new Date(`${date}T02:02:00Z`));
  assert.equal(report.turnover.ratio, 2);
  assert.equal(report.industry.name, "消费电子");
  assert.ok(Math.abs(report.industry.changePct - 3) < 1e-10);
  assert.deepEqual(report.peers.map(({ code }) => code), ["600002", "600005"]);
  assert.equal(report.peerBasis, "BK1338（三级行业）");
  assert.ok(requests.some((url) => url.searchParams.get("symbol") === `sh${stock}` && url.searchParams.get("datalen") === "1023"));
  assert.ok(requests.some((url) => url.hostname === "7.push2his.eastmoney.com" && url.searchParams.get("secid") === "90.BK1037"));
});
