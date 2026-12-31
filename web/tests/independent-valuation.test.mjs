import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { holdingsStorageKey } from "../app/lib/holdings.ts";
import { monitorBrief } from "../app/lib/monitorBrief.ts";
import { evaluateHolding } from "../app/lib/monitorMarket.ts";
import { readMonitorRisk } from "../app/lib/monitorRisk.ts";
import { capturePosition } from "../app/lib/monitorStore.ts";
import { applyPortfolioSnapshot } from "../app/features/portfolio/quoteSnapshot.ts";
import { portfolioReturnViews, reviewPortfolioPrices } from "../app/features/portfolio/reviewPrices.ts";
import { buildQuoteCoverage, buildSessionProfits } from "../app/lib/quoteEvidence.ts";
import { earningsStorageKey, recordPortfolioEarnings } from "../app/lib/portfolioEarnings.ts";
import { readEarningsHistory, serializeEarningsHistory } from "../app/lib/earningsStorage.ts";
import { closeDate, evidenceDate, newUSCorrection } from "../app/lib/monitorEarnings.ts";

const code = "LNOK", key = "US:LNOK", date = "2026-12-30";
const now = new Date("2026-12-31T06:05:00Z");
const holding = { code, market: "US", currency: "USD", shares: 7, cost: 4, updatedAt: "2026-12-18T17:00:00Z" };

function valuationFixture(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const dir = new URL("../drizzle/", import.meta.url);
  for (const name of readdirSync(dir).filter(name => name.endsWith(".sql")).sort())
    sql.exec(readFileSync(new URL(name, dir), "utf8"));
  const stamp = now.toISOString();
  sql.prepare("INSERT INTO users(id,email,display_name,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)")
    .run("test", "user@example.test", "test", "-", stamp, stamp);
  sql.prepare("INSERT INTO account_data(user_key,key,value,mutation_id,updated_at) VALUES (?,?,?,?,?)")
    .run("test", holdingsStorageKey, JSON.stringify([holding]), "initial", stamp);
  return {
    prepare(statement) {
      return { bind(...args) {
        const query = sql.prepare(statement);
        const params = statement.includes("?1") ? [Object.fromEntries(args.map((v, i) => ["?" + (i + 1), v]))] : args;
        return { first: () => query.get(...params) ?? null, all: () => ({ results: query.all(...params) }) };
      } };
    },
    async batch(statements) { return statements.map(statement => statement.all()); },
  };
}

// Only the two adjacent session prices and the disputed prints use the public
// observations. The preceding 59 bars, account and collection times are synthetic.
function lateQuote() {
  const fetchedAt = "2026-12-31T06:04:59.000Z";
  const prior = previousEquitySessions("US", date, 60).reverse();
  const bars = new Map(prior.map(day => [day, { date: day, open: 5, high: 5, low: 5, close: 5, volume: 100, factor: 1 }]));
  bars.set(prior.at(-1), { date: prior.at(-1), open: 5.22, high: 5.26, low: 5.16, close: 5.20, volume: 37954, factor: 1 });
  const bar = { date, open: 5.28, high: 5.31, low: 5.18, close: 5.25, volume: 13687, factor: 1,
    rawPriceDigits: { open: 2, high: 2, low: 2, close: 2 } };
  bars.set(date, bar);
  const history = { code, market: "US", priceBasis: "不复权", source: "日线", covered: true, dataAt: date, bars,
    observedAt: "2026-12-31 01:04:58", updatedAt: fetchedAt,
    supplementaryClose: { code, date, open: bar.open, high: bar.high, low: bar.low, price: bar.close, volume: 13720,
      provider: "腾讯不复权日K与收盘报价", updatedAt: date + " 16:00:01", observedAt: "2026-12-31 01:04:59", fetchedAt } };
  const source = "新浪美股常规时段延时报价（美东时间）";
  const primary = { code, date, time: "14:55:00", price: 5.1813, provider: source, fetchedAt: date + "T20:03:26Z" };
  const secondary = { ...primary, time: "14:55:58", price: 5.18, provider: "腾讯美股常规报价" };
  const crossCheck = { status: "conflict", primary, secondary, detail: "新浪与腾讯美股常规价冲突，暂停估值与信号" };
  const quote = { code, date, time: primary.time, price: 5.2513, previousClose: 5.20, fetchedAt, source,
    quoteKind: "delayed", open: 5.275, high: 5.31, low: 5.1813, volume: bar.volume, marketStatus: "已收盘",
    minuteStatus: "empty", minuteCandles: [], crossCheck };
  return { quote, daily: { history, candles: [...bars.values()], guides: [] } };
}

test("a separate account mark survives a single-source retry, but a regressed capture loses valuation and risk", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const db = valuationFixture(t), signal = new AbortController().signal;
  const { quote, daily } = lateQuote();
  const single = { ...quote, crossCheck: undefined, fetchedAt: "2026-12-31T06:04:59.500Z" };
  const regressed = { ...single, fetchedAt: "2026-12-31T06:04:59.100Z" };
  for (const input of [quote, single, regressed]) {
    const receipt = await capturePosition(db, "test", key, signal, async (stock, _, watermark) =>
      evaluateHolding(stock, input, daily, now, watermark));
    const brief = await monitorBrief(db, "test", now, null);
    const risk = await readMonitorRisk(db, "test", now, signal);
    const item = brief.holdings[0].snapshot;
    const blocked = input === regressed;
    assert.equal(receipt.stored, true);
    assert.equal(receipt.valuationBlocked, blocked);
    assert.equal(brief.counts.valuations, blocked ? 0 : 1);
    assert.equal(item.price, blocked ? null : 5.2513);
    assert.equal(item.rawPrice, 5.2513);
    assert.equal(item.time, "14:55:00");
    assert.equal(item.fetchedAt, input.fetchedAt);
    assert.deepEqual(item.watermark.crossCheck, quote.crossCheck);
    assert.deepEqual(item.evidence.crossCheck, quote.crossCheck);
    assert.equal(item.evidence.close.verified, false);
    assert.equal(item.quality.dayProfit, blocked ? "unavailable" : "verified");
    assert.equal(item.profit?.toFixed(4), blocked ? undefined : "0.3591");
    assert.equal(item.evidence.dayProfit?.price, blocked ? undefined : 5.2513);
    assert.equal(item.estimatedProfit, null);
    assert.equal(item.quality.minuteSignal, false);
    assert.equal(item.quality.dailySignal, false);
    assert.equal(brief.counts.pending, 0);
    assert.equal(brief.counts.dayProfits, blocked ? 0 : 1);
    assert.equal(risk.windows[0].groups[0].included, blocked ? 0 : 1);
    if (blocked) {
      assert.ok(item.quality.issues.includes("报价时点倒退"));
      assert.equal(item.evidence.valuation, undefined);
    } else {
      const proof = item.evidence.valuation;
      assert.equal(proof.kind, "regular-close");
      assert.equal(proof.date, date);
      assert.equal(proof.price, 5.2513);
      assert.equal(proof.marketTime, "16:00:00");
      assert.match(proof.source, /Robinhood.*Stock Analysis/);
      assert.ok(Date.parse(proof.observedAt) <= Date.parse(item.fetchedAt));
    }
  }
});

function intradayHistory(position, quote) {
  const at = new Date(date + "T20:03:26Z");
  const pending = { ...quote, price: 5.1813, fetchedAt: at.toISOString(), status: "ready" };
  return recordPortfolioEarnings({ version: 1, days: [] }, { [key]: position }, { [key]: pending }, at, 1);
}

test("an independent regular print dates even a single-stock portfolio and repairs only its observed day", () => {
  for (const retained of [true, false]) {
    const { quote, daily } = lateQuote();
    const prior = intradayHistory(holding, quote);
    if (!retained) delete quote.crossCheck;
    const raw = { ...applyPortfolioSnapshot({}, quote, "US"), dailyFetch: "ready", dailyHistory: daily.history, candles: daily.candles };
    const book = { [key]: holding }, feeds = { [key]: raw };
    const reviewed = reviewPortfolioPrices(feeds, book, now);
    const { earnings, datedFeeds } = portfolioReturnViews(reviewed, feeds);
    const dates = buildQuoteCoverage([holding], datedFeeds, now).dates;
    const session = buildSessionProfits(book, earnings, dates).US;
    assert.equal(dates.US, date);
    assert.equal(session.priced, 1);
    assert.equal(session.profit.toFixed(4), "0.3591");
    assert.equal(session.provisional, undefined);
    assert.equal(reviewed[key].time, "14:55:00");
    assert.equal(reviewed[key].verifiedCloseDate, undefined);
    assert.equal(reviewed[key].crossCheck?.status, retained ? "conflict" : undefined);
    assert.equal(earnings[key].time, "16:00:00");
    assert.equal(earnings[key].verifiedCloseDate, date);
    const history = recordPortfolioEarnings(prior, book, earnings, now, 1);
    assert.equal(history.days.length, 1);
    assert.equal(history.days[0].date, date);
    assert.equal(history.days[0].profit, session.profit);
    assert.equal(history.days[0].closeVerified, true);
    assert.match(history.days[0].quoteSources[0].name, /独立收盘/);
    assert.deepEqual(recordPortfolioEarnings({ version: 1, days: [] }, book, earnings, now, 1).days, []);
    const changed = { [key]: { ...holding, shares: 8 } };
    assert.equal(recordPortfolioEarnings(prior, changed, earnings, now, 2), prior);
  }
});

test("post-midnight capture corrects the original account once, then revokes it on a real closing disagreement", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const db = valuationFixture(t), { quote, daily } = lateQuote();
  const prior = intradayHistory(holding, quote);
  db.prepare("INSERT INTO account_data(user_key,key,value,mutation_id,updated_at) VALUES (?,?,?,?,?)")
    .bind("test", earningsStorageKey, serializeEarningsHistory(prior), "prior", prior.days[0].observedAt).all();
  const read = () => db.prepare("SELECT value,revision FROM account_data WHERE user_key=? AND key=?")
    .bind("test", earningsStorageKey).first();
  const capture = source => capturePosition(db, "test", key, new AbortController().signal, async stock =>
    evaluateHolding(stock, source, daily, new Date()));
  await capture(quote);
  const verified = read();
  const day = readEarningsHistory(verified.value).days[0];
  assert.equal(day.date, date);
  assert.equal(day.closeVerified, true);
  assert.equal(day.profit.toFixed(4), "0.3591");
  assert.equal(closeDate("US", now), null);
  assert.equal(evidenceDate("US", now), date);
  assert.equal(evidenceDate("US", new Date("2026-12-31T14:30:00Z")), null);
  assert.equal(evidenceDate("CN", new Date("2026-12-30T16:10:00Z")), null);
  const evidence = evaluateHolding(holding, quote, daily, now).snapshot.earnings;
  assert.equal(newUSCorrection(evidence, { ...evidence, fetchedAt: now.toISOString() }, now), false);
  t.mock.timers.tick(1000);
  await capture({ ...quote, fetchedAt: new Date().toISOString() });
  assert.deepEqual(read(), verified);
  t.mock.timers.tick(1000);
  const late = structuredClone(quote);
  late.fetchedAt = new Date().toISOString();
  late.crossCheck.secondary.fetchedAt = date + "T21:00:01Z";
  late.crossCheck.secondary.time = "16:00:00";
  await capture(late);
  const revoked = readEarningsHistory(read().value).days[0];
  assert.equal(revoked.date, date);
  assert.equal(revoked.priceIssue, true);
  assert.equal(revoked.profit, null);
  assert.equal(revoked.closeVerified, undefined);
  t.mock.timers.tick(1000);
  await capture(quote);
  assert.equal(readEarningsHistory(read().value).days[0].profit, null);
});

test("a missing cross-check, late conflict or the next opening bell prevents the independent account mark", () => {
  for (const variant of ["missing", "late", "open"]) {
    const { quote, daily } = lateQuote();
    if (variant === "missing") delete daily.history.supplementaryClose;
    if (variant === "late") quote.crossCheck.secondary.fetchedAt = date + "T21:00:00Z";
    const at = variant === "open" ? new Date("2026-12-31T14:30:00Z") : now;
    const { snapshot, observations } = evaluateHolding(holding, quote, daily, at);
    assert.equal(snapshot.price, null, variant);
    assert.equal(snapshot.quality.valuation, "unavailable", variant);
    assert.equal(snapshot.evidence.valuation, undefined, variant);
    assert.deepEqual(observations, []);
  }
});

test("a disputed closing print on the secondary feed cannot be erased by a fresh tab's older evidence", () => {
  const { quote, daily } = lateQuote();
  const book = { [key]: holding };
  const prior = intradayHistory(holding, quote);
  const late = structuredClone(quote);
  late.crossCheck.secondary.time = "16:00:00";
  late.crossCheck.secondary.fetchedAt = date + "T21:00:01Z";
  const capture = evaluateHolding(holding, late, daily, now).snapshot;
  assert.equal(capture.time, "14:55:00");
  assert.equal(capture.profit, null);
  const revoked = recordPortfolioEarnings(prior, book, { [key]: capture.earnings }, now, 1);
  const next = { ...quote, crossCheck: undefined, fetchedAt: now.toISOString() };
  const feeds = { [key]: { ...applyPortfolioSnapshot({}, next, "US"), dailyFetch: "ready", dailyHistory: daily.history, candles: daily.candles } };
  const fresh = portfolioReturnViews(reviewPortfolioPrices(feeds, book, now), feeds);
  assert.equal(fresh.earnings[key].verifiedCloseDate, date);
  const retried = recordPortfolioEarnings(revoked, book, fresh.earnings, now, 1);
  assert.equal(retried.days[0].profit, null);
  assert.equal(revoked.days[0].disputedClocks[0], "16:00:00");
});
