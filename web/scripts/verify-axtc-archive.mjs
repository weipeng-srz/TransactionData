// Offline verification only. Input names refer to captured public responses,
// not normalized candles or application snapshots. --print emits a candidate
// for review on stdout and never writes the checked-in archive or account data.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";

const [directory, mode, ...extra] = process.argv.slice(2);
assert(directory && (!mode || mode === "--print") && !extra.length,
  "Usage: node --experimental-strip-types scripts/verify-axtc-archive.mjs <public-response-directory> [--print]");
const source = name => readFileSync(join(directory, name), "utf8");
const json = name => JSON.parse(source(name + ".json"));
const end = "2026-12-30";
const dates = [...previousEquitySessions("US", end, 123).reverse(), end];
assert.equal(dates[0], "2026-07-07");
assert.equal(dates[3], "2026-07-10");

function indexed(rows, key, expected = dates) {
  const result = new Map(rows.map(row => [key(row), row]));
  assert.equal(rows.length, result.size, "Duplicate dates");
  assert.deepEqual([...result.keys()], expected, "Unexpected sessions or order");
  return result;
}

// Start from an exact number of 1/10000 USD ticks. Round half up to the
// published OHLC precision, never using a tolerance on close prices.
function sourcePrecision(value, digits = 4) {
  assert(typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)));
  const ticks = Math.round(Number(value) * 10000);
  assert(Number.isSafeInteger(ticks) && ticks > 0 && ticks / 10000 === Number(value));
  return Math.round(ticks / 10 ** (4 - digits)) / 10 ** digits;
}
const ohlc = row => [row.o, row.h, row.l, row.c].map(v => sourcePrecision(v));
const valid = ([o, h, l, c]) => h >= Math.max(o, c) && l <= Math.min(o, c);
const positiveShares = value => {
  assert.equal(typeof value, "string");
  assert(/^\d+(?:\.0+)?$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0);
  return Number(value);
};

function verifyAxtcArchive() {
  const instrument = json("ref"), regular = json("robinhood"), quote = json("quote");
  const id = "a659ffc3-ec64-42dd-9374-bf3a49bbef8a";
  assert(instrument.id === id && instrument.country === "US" && instrument.symbol === "AXTC"
    && instrument.list_date === dates[0] && instrument.market === "https://api.robinhood.com/markets/BATS/");
  assert(regular.symbol === "AXTC" && regular.InstrumentID === id && regular.bounds === "regular"
    && regular.interval === "day" && regular.instrument === instrument.url);
  assert(quote.symbol === "AXTC" && quote.instrument_id === id && quote.trading_halted === false
    && quote.has_traded === true && quote.last_trade_price_source === "consolidated"
    && quote.venue_last_trade_time === "2026-12-30T20:59:46Z" && quote.previous_close_date === "2026-12-29");
  assert.deepEqual(json("splits"), { previous: null, next: null, results: [] });
  const actions = source("sina-action.txt").match(/^var AXTC_qfq=\s*(\{[^\n]+\})/);
  const factor = JSON.parse(actions[1]);
  assert.equal(factor.total, 2);
  assert.deepEqual(factor.data, [{ d: "2026-12-29", f: "1", c: "0" }, { d: "1970-01-01", f: "1", c: "0" }]);
  const notice = source("cboe-div.html").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert(notice.includes("AXTC Corgi AXTI 2x Daily ETF 2026-12-29 2026-12-29 2026-12-30 $0.000000 Annually Cash Dividend"));

  const page = source("stock-page.html"), stock = json("stock");
  assert(stock.status === 200 && ["BATS: AXTC", "Corgi AXTI 2x Daily ETF", "USD", "Adj. Close"].every(t => page.includes(t)));
  const sa = indexed(stock.data.reverse(), r => r.t);
  const rh = indexed(regular.historicals.filter(r => r.begins_at >= dates[0]), r => r.begins_at.slice(0, 10));
  const payload = json("qqkh"), symbol = "usAXTC.AM";
  assert.deepEqual(Object.keys(payload.data), [symbol]);
  const provider = payload.data[symbol], qt = provider.qt[symbol];
  assert(payload.code === 0 && qt[2] === "AXTC.AM" && qt[35] === "USD" && qt[30] === end + " 16:00:01");
  const raw = indexed(provider.day, r => r[0]);
  const realtime = source("sina.txt").split('"')[1].split(",");
  assert(realtime[0] === "AXTC" && realtime[25] === "Dec 30 03:59PM EST");
  // These two feeds have no ticker field. Bind the exact captures to the
  // AXTC requests before admitting any repaired or mismatched daily bar.
  const daily = source("sina-daily.txt");
  assert.equal(createHash("sha256").update(daily).digest("hex"), "94aae27311432d83b6c003ba064b6bf6ba709b72ef2b7fbc6855588543c4d2a6");
  assert.equal(createHash("sha256").update(source("stock.json")).digest("hex"), "548b519505895e3a3dc69a104b98b7c0df802fafeb5e4e6f3a297be1587436c0");
  const primary = indexed(JSON.parse(daily.slice(daily.indexOf("["), daily.lastIndexOf("]") + 1)), r => r.d,
    dates.filter(d => !["2026-07-08", "2026-07-09", "2026-09-18"].includes(d)));

  return dates.slice(3).map(date => {
    const a = sa.get(date), r = rh.get(date), t = raw.get(date), s = primary.get(date);
    const adjusted = sourcePrecision(a.a), splitPrices = ohlc(a);
    const day = [t[1], t[3], t[4], t[2]].map(v => sourcePrecision(v));
    const volume = positiveShares(t[5]);
    // Six Stock Analysis rows serialize integer shares with a float residue.
    assert(typeof a.v === "number" && Math.abs(a.v - volume) < 1e-9 && valid(day) && valid(splitPrices), date);
    assert.equal(r.begins_at, date + "T00:00:00Z");
    assert.equal(r.session, "reg");
    let close;
    if (date === "2026-09-18") {
      // Zero-volume historical excluded. Use only the common cent precision.
      assert(r.volume === 0 && r.interpolated === false && volume === 204 && adjusted === 17.4407);
      assert.deepEqual(day, Array(4).fill(sourcePrecision(adjusted, 2)));
      assert.deepEqual(splitPrices, Array(4).fill(sourcePrecision(adjusted, 3)));
      close = day[3];
    } else {
      let prices;
      if (date === end) {
        // Ignore the interpolated final daily point. Verify the real, regular
        // consolidated print and two closing feeds at this session instead.
        assert(r.interpolated === true && r.volume === 0 && volume === 5794);
        prices = [5, 6, 7, 1].map(i => sourcePrecision(realtime[i]));
        assert([quote.last_trade_price, qt[3], adjusted].every(v => sourcePrecision(v) === 2.03));
        assert([quote.previous_close, quote.adjusted_previous_close, realtime[26], sa.get("2026-12-29").a]
          .every(v => sourcePrecision(v) === 2.097));
        assert(positiveShares(qt[6]) === volume && positiveShares(realtime[10]) === volume);
      } else {
        assert(r.interpolated === false && r.volume === volume, date);
        prices = [r.open_price, r.high_price, r.low_price, r.close_price].map(v => sourcePrecision(v));
      }
      assert(valid(prices), date);
      assert.deepEqual(prices.map(p => sourcePrecision(p, 2)), day, date);
      assert.deepEqual(prices.map(p => sourcePrecision(p, 3)), splitPrices, date);
      assert.equal(prices[3], adjusted, date);
      close = prices[3];
    }
    // Match the application's existing unadjusted bar, even for 07/30
    // (disputed volume) and 10/21 (disputed close). Never rewrite that bar.
    const original = s && ohlc(s);
    return original && valid(original)
      ? [date, ...original, positiveShares(s.v), 2, close, volume]
      : [date, ...day, volume, 3, close, volume];
  });
}

function riskVolatility(rows, days) {
  const prices = rows.slice(-days - 1).map(row => row[7]);
  const returns = prices.slice(1).map((price, i) => price / prices[i] - 1);
  const mean = returns.reduce((sum, r) => sum + r, 0) / days;
  return Math.sqrt(returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (days - 1));
}

const rows = verifyAxtcArchive();
assert.equal(rows.length, 121);
if (mode === "--print") {
  console.log("// US:AXTC · USD · risk only. First observed by 2026-12-31T06:38:18Z.");
  console.log("// New York date, original OHLCV and price digits, independently verified close and volume.");
  console.log("// Reproduce from public response files with scripts/verify-axtc-archive.mjs.");
  console.log("export const axtcArchive = [");
  for (const row of rows) console.log("  " + JSON.stringify(row).replaceAll(",", ", ") + ",");
  console.log("] as const;");
} else {
  const { axtcArchive } = await import("../app/features/portfolio/axtcArchive.ts");
  assert.deepEqual(rows, axtcArchive);
  console.log("AXTC", rows.length, "sessions", rows[0][0], "to", end);
  for (const days of [20, 60, 120]) console.log(days, "daily sample volatility", riskVolatility(rows, days));
}
