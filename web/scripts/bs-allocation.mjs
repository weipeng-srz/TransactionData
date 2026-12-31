// Offline B-event and pooled-cash audit. Run from the repository root with
// node --experimental-strip-types web/scripts/bs-allocation.mjs --runs ... --out ...
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const rules = { h5: 5, h10: 10, h20: 20, s10: 10 };
const limits = {
  capital: 1_600_000, slots: 20, ticket: 80_000, costPct: 0.25, participation: 0.001,
  single: 0.05, sector: 0.15, day: 0.20, daySector: 0.05,
};
const pct = (value, initial) => 100 * (value / initial - 1);
const sum = (rows, pick) => rows.reduce((acc, row) => acc + pick(row), 0);
const mean = (rows, pick) => rows.length ? sum(rows, pick) / rows.length : null;
const completed = (exit) => exit.status === "done" || exit.status === "delayed";
const priority = (a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol, "en");

function outcome(candles, idx, exit, cost) {
  const entry = candles[idx + 1].open;
  const end = exit?.index ?? candles.length - 1;
  // A sale at the open includes the gap, never that session's subsequent low.
  const intraday = end - idx - Number(exit?.execution === "open");
  const held = candles.slice(idx + 1, idx + 1 + intraday);
  const mark = exit?.price ?? candles[end].close;
  return {
    status: !exit ? "pending" : exit.delayed ? "delayed" : "done",
    date: exit ? candles[end].date : null, execution: exit?.execution, end,
    net: exit ? pct(mark, entry) - cost : null,
    mae: pct(Math.min(mark, entry, ...held.map(x => x.low)), entry),
    intraday, nights: end - idx - 1,
  };
}

// Each row is one formal B. All exits share the same entry decision. The
// counterfactual return through day 20 is for reporting only.
export function pairExits(stock, row, sellPoints, engine) {
  const { candles, symbol, sector, market, name } = stock;
  const { idx, date, score, version } = row;
  const signal = candles[idx], next = candles[idx + 1];
  const options = { market, code: symbol, name };
  assert.equal(signal.date, date);
  const entry = next?.date;
  const blocked = !next ? "no_next"
    : !engine.isGuideEntryTradable(candles, idx + 1, "buy", options) ? "blocked" : null;
  const cost = engine.estimateLiquidityRoundTripCostPct(signal, limits.ticket, limits.costPct);
  const pair = { market, version, symbol, sector, date, idx, entry, score, blocked, cost };
  for (const [rule, horizon] of Object.entries(rules)) {
    if (blocked) {
      pair[rule] = { status: blocked };
      continue;
    }
    const exit = engine.resolveGuideExit(candles, idx, horizon, "buy",
      { ...options, exitRule: rule === "s10" ? "sell-signal" : "fixed" }, sellPoints);
    pair[rule] = outcome(candles, idx, exit, cost);
  }
  if (completed(pair.h20)) {
    for (const rule of Object.keys(rules)) {
      const leg = pair[rule];
      if (completed(leg) && leg.end <= pair.h20.end) {
        leg.missedTo20 = Math.max(0, pair.h20.net - leg.net);
      }
    }
  }
  return pair;
}

export function summarizePairs(pairs) {
  const entered = pairs.filter(p => !p.blocked);
  const common = entered.filter(p => Object.keys(rules).every(k => completed(p[k])));
  return Object.keys(rules).map(rule => {
    const finished = entered.filter(p => completed(p[rule]));
    const pending = entered.filter(p => !completed(p[rule]));
    const rebound = common.filter(p => p[rule].missedTo20 != null);
    return {
      rule, signals: pairs.length, blocked: pairs.filter(p => p.blocked === "blocked").length,
      noNext: pairs.filter(p => p.blocked === "no_next").length, entries: entered.length,
      finished: finished.length, delayed: finished.filter(p => p[rule].status === "delayed").length,
      openExit: finished.filter(p => p[rule].execution === "open").length,
      pending: pending.length, pendingMeanMae: mean(pending, p => p[rule].mae),
      allFinishedNet: mean(finished, p => p[rule].net),
      paired: common.length, pairedNet: mean(common, p => p[rule].net),
      pairedMae: mean(common, p => p[rule].mae), worstMae: common.length ? Math.min(...common.map(p => p[rule].mae)) : null,
      pairedIntraday: mean(common, p => p[rule].intraday), pairedNights: mean(common, p => p[rule].nights),
      deltaVs10: mean(common, p => p[rule].net - p.h10.net),
      reboundN: rebound.length, missedTo20: mean(rebound, p => p[rule].missedTo20),
      missedRate: mean(rebound, p => 100 * Number(p[rule].missedTo20 > 0)),
    };
  });
}

export function compareWeights(pairs) {
  const ordered = pairs.filter(p => !p.blocked).sort((a, b) => a.date.localeCompare(b.date) || priority(a, b));
  const last = new Map(), first = [], disjoint = [];
  for (const p of ordered) {
    if (!last.has(p.symbol)) first.push(p);
    if ((last.get(p.symbol) ?? "") < p.entry) {
      disjoint.push(p);
      // Pending entries also consume the stock's slot.
      last.set(p.symbol, p.h10.date ?? "9999-12-31");
    }
  }
  const measures = [];
  function add(method, picks, bucket) {
    const done = picks.filter(p => completed(p.h10));
    const groups = [...Map.groupBy(done, bucket).values()];
    const matched = [...Map.groupBy(done.filter(p => Number.isFinite(p.excess)), bucket).values()];
    measures.push({
      method, entered: picks.length, finished: done.length, units: groups.length,
      net: mean(groups, g => mean(g, p => p.h10.net)),
      matched: sum(matched, g => g.length), matchedUnits: matched.length,
      excess: mean(matched, g => mean(g, p => p.excess)),
    });
  }
  add("event", ordered, p => p);
  add("firstPerSymbol", first, p => p);
  add("nonOverlap", disjoint, p => p);
  add("symbol", ordered, p => p.symbol);
  add("date", ordered, p => p.date);
  add("sector", ordered, p => p.sector);
  add("dateSector", ordered, p => p.date + p.sector);
  return measures;
}

function planOrders(picks, holdings, nav, cash, stocks, capped) {
  const sectorHeld = new Map();
  for (const h of holdings.values()) {
    sectorHeld.set(h.sector, (sectorHeld.get(h.sector) ?? 0) + h.value);
  }
  const committed = new Map();
  let dayBudget = capped ? nav * limits.day : Infinity;
  let slots = limits.slots - holdings.size;
  return picks.toSorted(priority).map(p => {
    const { symbol, sector } = p;
    const amount = stocks.get(symbol).amounts[p.idx];
    const daySector = committed.get(sector) ?? 0;
    const sectorLeft = capped ? nav * limits.sector - (sectorHeld.get(sector) ?? 0) - daySector : Infinity;
    const daySectorLeft = capped ? nav * limits.daySector - daySector : Infinity;
    const reason = holdings.has(symbol) ? "overlap" : !(amount > 0) ? "noAmount"
      : slots === 0 ? "slots" : cash < 0.01 ? "cash" : dayBudget < 0.01 ? "day"
      : sectorLeft < 0.01 ? "sector" : daySectorLeft < 0.01 ? "daySector" : null;
    if (reason) return { p, budget: 0, reason };
    const budget = Math.min(limits.ticket, nav * limits.single, cash, amount * limits.participation,
      dayBudget, sectorLeft, daySectorLeft);
    slots--;
    dayBudget -= budget;
    cash -= budget;
    committed.set(sector, daySector + budget);
    return { p, budget };
  });
}

// A fixed basket of equal initial investments. Its constituents drift with
// returns. The matched series below varies only the cash/basket split.
export function basketPath(dates, stocks) {
  const basket = [...stocks.values()];
  assert(basket.length > 0);
  for (const { symbol, candles, raw, start } of basket) {
    assert(dates.every((date, i) => {
      const c = candles[start + i], r = raw[start + i];
      return c?.date === date && r?.date === date && c.open > 0 && c.close > 0 && r.open > 0;
    }), symbol + " lacks aligned marks");
  }
  return dates.map((date, i) => ({
    date,
    open: mean(basket, s => s.candles[s.start + i].open / s.candles[s.start].open),
    close: mean(basket, s => s.candles[s.start + i].close / s.candles[s.start].open),
  }));
}

export function runAllocation({ stocks, pairs, basket, rule, capped, engine }) {
  const byDate = Map.groupBy(pairs, p => p.date);
  const holdings = new Map(), daily = [], orders = [];
  let cash = limits.capital, nav = cash, overnight = 0, matched = 1, planned = [];
  for (const [i, bar] of basket.entries()) {
    const { date } = bar;
    let fees = 0, filled = 0, sold = 0;
    function sell(at) {
      for (const [symbol, h] of holdings) {
        if (h.exit.date !== date || h.exit.execution !== at) continue;
        cash += h.units * h.stock.candles[h.stock.start + i][at] - h.fee;
        fees += h.fee;
        sold++;
        holdings.delete(symbol);
      }
    }
    // Budgets were fixed at the last close. No re-use of failed orders or
    // proceeds from this open, even if a lower-ranked name now looks cheaper.
    sell("open");
    for (const { p, budget, reason } of planned) {
      const { symbol, sector, idx } = p;
      const order = { signal: p.date, symbol, sector, date, budget, status: reason || p.blocked || "filled" };
      orders.push(order);
      if (reason || p.blocked) continue;
      const stock = stocks.get(symbol);
      const { candles, raw, start } = stock;
      assert.equal(p.entry, date);
      assert.equal(start + i, idx + 1);
      const lot = p.market === "CN" ? 100 : 1;
      const price = raw[idx + 1].open;
      const feePct = value => engine.estimateLiquidityRoundTripCostPct(candles[idx], value, limits.costPct);
      // Full friction is reserved for sizing. Half is charged at either fill.
      const shares = lot * Math.floor(budget / (1 + feePct(budget) / 100) / price / lot);
      if (shares < (/^sh68[89]/.test(symbol) ? 200 : lot)) {
        order.status = "lot";
        continue;
      }
      const paid = shares * price;
      const fee = paid * feePct(paid) / 200;
      assert(paid + 2 * fee <= budget + 1e-6);
      cash -= paid + fee;
      fees += fee;
      filled++;
      // Raw open sets the lot. Adjusted units then carry corporate actions.
      const exit = p[rule];
      holdings.set(symbol, { stock, sector, exit, units: paid / candles[idx + 1].open, fee });
      Object.assign(order, { shares, price, paid, entryFee: fee, exit: exit.date, execution: exit.execution });
    }
    const atOpen = sum([...holdings.values()], h => h.units * h.stock.candles[h.stock.start + i].open);
    const intraday = atOpen / (cash + atOpen);
    const previous = basket[i - 1]?.close ?? 1;
    matched *= (1 + overnight * (bar.open / previous - 1)) * (1 + intraday * (bar.close / bar.open - 1));
    sell("close");
    let held = 0, reserved = 0;
    for (const h of holdings.values()) {
      h.value = h.units * h.stock.candles[h.stock.start + i].close;
      held += h.value;
      reserved += h.fee;
    }
    nav = cash + held;
    assert(cash >= reserved - 1e-6 && nav > 0 && holdings.size <= limits.slots);
    daily.push({ date, nav, cash, reserved, fees, held, overnight, intraday, matched,
      basket: bar.close, filled, sold, positions: holdings.size });
    overnight = held / nav;
    planned = planOrders(byDate.get(date) ?? [], holdings, nav, cash - reserved, stocks, capped);
  }
  for (const { p } of planned) orders.push({ signal: p.date, symbol: p.symbol, sector: p.sector, status: "no_next" });
  assert.equal(orders.length, pairs.length);
  return { daily, orders };
}

function drawdown(days, key, initial) {
  let peak = initial, worst = 0;
  for (const row of days) {
    peak = Math.max(peak, row[key]);
    worst = Math.min(worst, pct(row[key], peak));
  }
  return worst;
}

export function summarizeAllocation({ daily, orders }, start = "") {
  const days = daily.filter(d => d.date >= start);
  if (!days.length) return null;
  const base = daily[daily.length - days.length - 1] ?? { nav: limits.capital, matched: 1, basket: 1, positions: 0 };
  const end = days.at(-1);
  const requests = orders.filter(o => (o.date ?? o.signal) >= start);
  const status = key => requests.filter(r => r.status === key).length;
  const fees = sum(days, d => d.fees);
  return {
    from: days[0].date, to: end.date, sessions: days.length, requests: requests.length,
    carryIn: base.positions, filled: status("filled"), sold: sum(days, d => d.sold), pending: end.positions,
    blocked: status("blocked"), noNext: status("no_next"), overlap: status("overlap"),
    noAmount: status("noAmount"), lot: status("lot"), cash: status("cash"), slots: status("slots"),
    sector: status("sector"), day: status("day"), daySector: status("daySector"),
    fees, feesPct: 100 * fees / base.nav, net: pct(end.nav, base.nav), maxDD: drawdown(days, "nav", base.nav),
    overnightPct: mean(days, d => 100 * d.overnight), intradayPct: mean(days, d => 100 * d.intraday),
    matched: pct(end.matched, base.matched), matchedDD: drawdown(days, "matched", base.matched),
    basket: pct(end.basket, base.basket), basketDD: drawdown(days, "basket", base.basket),
    deltaMatched: pct(end.nav, base.nav) - pct(end.matched, base.matched),
  };
}

// The frozen runner writes a flat CSV with no quoting or embedded commas.
// Refuse schema drift instead of shifting the indices in an event.
function* readRows(path, columns) {
  const [header, ...lines] = readFileSync(path, "utf8").trim().split(/\r?\n/);
  const keys = header.split(",");
  const fields = columns ?? keys;
  const indexes = fields.map(k => keys.indexOf(k));
  assert(!indexes.includes(-1), path + " missing field");
  for (const line of lines) {
    const values = line.split(",");
    assert.equal(values.length, keys.length, path);
    yield Object.fromEntries(fields.map((k, i) => [k, values[indexes[i]]]));
  }
}

function writeRows(out, name, rows) {
  if (!rows.length) return;
  const fields = [...new Set(rows.flatMap(r => Object.keys(r)))];
  const lines = rows.map(r => fields.map(k => {
    const value = r[k];
    if (typeof value !== "number") return value ?? "";
    assert(Number.isFinite(value), k);
    return +value.toFixed(8);
  }).join(","));
  const csv = fields.join(",") + "\n" + lines.join("\n") + "\n";
  writeFileSync(join(out, name), name.endsWith(".gz") ? gzipSync(csv) : csv);
}

function buildPairs(runs, group, stocks, engine) {
  const buys = new Map(), sells = new Map(), versions = new Set();
  const columns = ["version", "side", "symbol", "idx", "date", "entry", "score", "h", "status", "exit", "net", "excess", "untilS"];
  for (const row of readRows(join(runs, group + "-events.csv"), columns)) {
    const { symbol, version, side } = row;
    const stock = stocks.get(symbol);
    assert(stock && stock.group === group, symbol);
    const key = symbol + "/" + version;
    versions.add(version);
    row.idx = Number(row.idx);
    row.score = Number(row.score);
    assert.equal(stock.candles[row.idx].date, row.date);
    assert(Number.isFinite(row.score));
    if (side === "S") {
      if (row.h !== "10") continue;
      if (!sells.has(key)) sells.set(key, []);
      sells.get(key)[row.idx] = { type: "sell" };
      continue;
    }
    assert.equal(side, "B");
    const id = key + "/" + row.idx;
    if (!buys.has(id)) buys.set(id, { key, stock });
    assert(!buys.get(id)[row.h], id + " duplicate B");
    buys.get(id)[row.h] = row;
  }
  const result = [];
  for (const bundle of buys.values()) {
    const row = bundle[10];
    const pair = pairExits(bundle.stock, row, sells.get(bundle.key) ?? [], engine);
    for (const h of [5, 10, 20]) {
      const leg = pair["h" + h], ref = bundle[h];
      const label = [bundle.key, row.date, h].join("/");
      assert.equal(leg.status, ref.status, label);
      assert.equal(pair.entry ?? "", ref.entry, label);
      if (completed(leg)) {
        assert.equal(leg.date, ref.exit, label);
        assert(ref.net && Math.abs(leg.net - Number(ref.net)) < 1e-7, label);
      }
    }
    if (row.untilS) assert(completed(pair.s10) && Math.abs(pair.s10.net - Number(row.untilS)) < 1e-7,
      bundle.key + "/" + row.date + " S mismatch");
    pair.excess = row.excess ? Number(row.excess) : null;
    result.push(pair);
  }
  return { versions, result };
}

function flatten(pair) {
  const { market, version, symbol, sector, date, entry, score, cost } = pair;
  const row = { market, version, symbol, sector, date, entry, score, cost };
  for (const rule of Object.keys(rules)) {
    for (const [key, v] of Object.entries(pair[rule])) row[rule + "_" + key] = v;
  }
  return row;
}

async function main() {
  const { values } = parseArgs({ options: {
    runs: { type: "string" }, out: { type: "string" }, engine: { type: "string" },
    bars: { type: "string", default: ".cache/bs-retest-20261231/bars" },
    coverage: { type: "string", default: "outputs/bs-retest-20261231/summary/coverage.csv" },
  } });
  const { bars, coverage, runs, out } = values;
  assert(runs && out, "Required: --runs <event directory> --out <allocation directory>");
  const engine = values.engine ? await import(pathToFileURL(values.engine).href) : await import("../app/lib/research.ts");
  const { withSinaDailyInputs } = values.engine ? {} : await import("../app/lib/dailySignalInputs.ts");
  const { usBacktestAmount } = values.engine ? {} : await import("../app/lib/usDailyAmount.ts");
  const readBars = symbol => JSON.parse(readFileSync(join(bars, symbol + ".json"), "utf8"));
  const paired = [], weights = [], portfolios = [], sample = [];
  const universe = [...readRows(coverage)];
  mkdirSync(out, { recursive: true });
  for (const [market, members] of Map.groupBy(universe, r => r.market)) {
    assert(market === "CN" || market === "US");
    const startDate = members.map(r => r.from).sort()[0];
    const dates = readBars(market === "CN" ? "sh000300" : "SPY").candles.map(c => c.date).filter(d => d >= startDate);
    const stocks = new Map(), complete = new Map();
    for (const member of members) {
      const { symbol } = member;
      const frozen = readBars(symbol);
      const { raw, splits } = frozen;
      const adjustedUS = market === "US" && withSinaDailyInputs;
      const candles = adjustedUS ? withSinaDailyInputs(frozen.candles, splits, raw) : frozen.candles;
      const amounts = candles.map(c => adjustedUS ? usBacktestAmount(c) : c.amount);
      const start = candles.findIndex(c => c.date >= startDate);
      const stock = { ...member, start, candles, raw, amounts };
      assert(!stocks.has(symbol), symbol);
      stocks.set(symbol, stock);
      const full = start >= 60 && dates.every((d, i) => candles[start + i]?.date === d);
      if (full) complete.set(symbol, stock);
      sample.push({ market, symbol, sector: member.sector, complete: Number(full) });
    }
    const basket = basketPath(dates, complete);
    const all = [], versions = new Set();
    for (const group of new Set(members.map(m => m.group))) {
      const data = buildPairs(runs, group, stocks, engine);
      for (const version of data.versions) versions.add(version);
      all.push(...data.result);
    }
    for (const version of versions) {
      assert(/^[a-zA-Z0-9_-]+$/.test(version));
      const pairs = all.filter(p => p.version === version);
      const eligible = pairs.filter(p => complete.has(p.symbol));
      const label = market + "-" + version;
      writeRows(out, label + "-pairs.csv.gz", pairs.map(flatten));
      for (const since of ["", "2026-01-01"]) {
        const id = { market, version, period: since ? "2026" : "all" };
        const period = pairs.filter(p => p.date >= since);
        for (const row of summarizePairs(period)) paired.push({ ...id, ...row });
        for (const [pool, subset] of [["all", period], ["complete", period.filter(p => complete.has(p.symbol))]]) {
          for (const row of compareWeights(subset)) weights.push({ ...id, pool, ...row });
        }
      }
      const records = [], orders = [];
      for (const rule of Object.keys(rules)) {
        for (const capped of [false, true]) {
          const result = runAllocation({ stocks: complete, pairs: eligible, basket, rule, capped, engine });
          const mode = capped ? "capped" : "cash";
          for (const since of ["", "2026-01-01"]) {
            const row = summarizeAllocation(result, since);
            if (row) portfolios.push({ market, version, period: since ? "2026" : "all", mode, rule, stocks: complete.size, ...row });
          }
          for (const r of result.daily) records.push({ mode, rule, ...r });
          for (const r of result.orders) orders.push({ mode, rule, ...r });
        }
      }
      writeRows(out, label + "-daily.csv.gz", records);
      writeRows(out, label + "-orders.csv.gz", orders);
      console.log(label, "stocks", stocks.size, "complete", complete.size, "B", pairs.length, "eligible", eligible.length);
    }
  }
  for (const [name, rows] of Object.entries({ sample, paired, weights, portfolios })) writeRows(out, name + ".csv", rows);
  writeFileSync(join(out, "settings.json"), JSON.stringify({
    ...values, engine: values.engine || "web/app/lib/research.ts", limits, rules,
    units: "Percentage points except raw values, nav, cash, fees, overnight/intraday fractions and basket multipliers.",
    periods: "Events by signal date. Portfolio by daily marks including carry from the previous close.",
    data: "Full period coverage is an ex-post subpool for portfolios, with survivorship and selection bias.",
    orders: "Score desc, symbol asc. Budgets at signal close, no recycling until close. Half round-trip charge per fill.",
    sizes: "Raw open lots CN 100 (STAR min 200), US 1. Adjusted units thereafter. Signal-day participation proxy.",
    matched: "Cost-free initial equal-dollar constituent basket, scaled to strategy overnight and intraday exposure.",
    missedTo20: "Positive part of net day-20 minus earlier net return, on the same entry. Excludes exits after day 20.",
  }, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
