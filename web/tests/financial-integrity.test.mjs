import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { POST as cnFinancials } from "../app/api/local-stock-financials/route.ts";
import { POST as usFinancials } from "../app/api/us-stock-financials/route.ts";
import { buildFinancialAnalysis } from "../app/lib/financialAnalysis.ts";
import { parseDividendResponse, parseFinancialResponse, parseHolderStructureResponse, parseValuationResponse } from "../app/lib/financials.ts";
import { parseIssuerNav } from "../app/lib/usFundNav.ts";
import { buildUSFinancialPeriods } from "../app/lib/usStockFinancials.ts";

const usd = (USD) => ({ units: { USD } });
const facts = (revenue, extra) => ({ facts: { "us-gaap": { Revenues: usd(revenue), ...extra } } });
const fact = (year, quarter, val, start = year + "-01-01") => {
  const end = year + ["", "-03-31", "-06-30", "-09-30", "-12-31"][quarter];
  return { start, end, val, fy: year, fp: quarter === 4 ? "FY" : "Q" + quarter,
    form: quarter === 4 ? "10-K" : "10-Q", accn: end, filed: end };
};

test("SEC annual values remain cumulative when the first three quarters are missing", () => {
  const annual = fact(2025, 4, 510);
  const [year] = buildUSFinancialPeriods(facts([annual]));
  assert.equal(year.cumulative.revenue, 510);
  assert.equal(year.single.revenue, null);
  assert.equal(year.ttm.revenue, null);

  const [withQ3, third] = buildUSFinancialPeriods(facts([fact(2025, 3, 360), annual]));
  assert.equal(withQ3.single.revenue, 150);
  assert.equal(third.single.revenue, null);
  assert.equal(third.cumulative.revenue, 360);
  assert.equal(withQ3.ttm.revenue, null);
});

test("SEC isolates explicit quarters and does not subtract a single quarter from a cumulative filing", () => {
  const [q3, q2] = buildUSFinancialPeriods(facts([
    fact(2025, 2, 120, "2025-04-01"), fact(2025, 3, 360),
  ]));
  assert.equal(q2.single.revenue, 120);
  assert.equal(q2.cumulative.revenue, null);
  assert.equal(q3.cumulative.revenue, 360);
  assert.equal(q3.single.revenue, null);
  const [annual] = buildUSFinancialPeriods(facts([
    fact(2025, 4, 510), fact(2025, 4, 150, "2025-10-01"),
  ]));
  assert.equal(annual.single.revenue, 150);
  assert.equal(annual.cumulative.revenue, 510);
});

test("SEC TTM ROE requires both equity balances and compares computed ROE, cash coverage uses multiples", () => {
  const rows = [2024, 2025].flatMap(year => [1, 2, 3, 4].map(q => fact(year, q, q * 100)));
  const cash = rows.map(row => ({ ...row, val: row.val * (row.fy === 2024 ? 1 : 2) }));
  const equity = rows.map(row => ({ ...row, start: undefined, val: row.fy === 2024 ? 1000 : 2000 }));
  const data = buildUSFinancialPeriods(facts(rows, {
    NetIncomeLoss: usd(rows), NetCashProvidedByUsedInOperatingActivities: usd(cash),
    StockholdersEquity: usd(equity),
  }));
  assert.equal(data[4].ttm.parentNetProfit, 400);
  assert.equal(data[4].ttm.roe, null);
  assert.equal(data[0].ttm.roe, 400 / 1500 * 100);
  assert.equal(data[0].ttmQoQ.roe, 0);
  assert.equal(data[0].singleYoY.cashCoverage, 1);
  assert.equal(data[0].ttmYoY.cashCoverage, 1);
});

test("SEC discards malformed observations before selecting a preferred concept, preserving zero", () => {
  const row = fact(2025, 1, 0);
  const [q1] = buildUSFinancialPeriods(facts([null, row], {
    RevenueFromContractWithCustomerExcludingAssessedTax: usd([{ ...row, val: null }]),
    NetIncomeLoss: usd([{ ...row, val: " " }]),
  }));
  assert.equal(q1.single.revenue, 0);
  assert.equal(q1.single.parentNetProfit, null);
  assert.deepEqual(buildUSFinancialPeriods(facts([{ ...row, start: "2025-04-01" }])), []);
});

test("SEC requires every debt component from the same USD reporting date and filing", () => {
  const rows = [fact(2024, 1, 100), fact(2025, 1, 100)];
  const balances = (prior, current = prior) => usd(rows.map((row, i) => ({
    ...row, start: undefined, val: i ? current : prior,
  })));
  const components = {
    ShortTermBorrowings: balances(10),
    LongTermDebtCurrent: balances(0),
    LongTermDebtNoncurrent: balances(0, 80),
    FinanceLeaseLiability: balances(0),
    CashAndCashEquivalentsAtCarryingValue: balances(50),
    Liabilities: balances(150), Assets: balances(300),
  };
  const analyze = overrides => buildUSFinancialPeriods(facts(rows, { ...components, ...overrides }));
  const [current, prior] = analyze();
  assert.equal(current.balance.netDebt, 40);
  assert.equal(prior.balance.netDebt, -40);
  assert.equal(current.balanceYoY.interestBearingDebt, 800);
  const [first, last] = components.LongTermDebtNoncurrent.units.USD;
  for (const [missing, status] of [
    [{ ...first, accn: "different-filing" }, "unreported"],
    [{ ...first, end: "2023-03-31" }, "unreported"],
    [{ ...first, val: null }, "unreported"],
    [{ ...first, val: "0" }, "invalid"],
    [{ ...first, val: -1 }, "invalid"],
  ]) {
    const [latest, old] = analyze({ LongTermDebtNoncurrent: usd([missing, last]) });
    assert.equal(old.debtCoverage.knownSubtotal, 10);
    assert.equal(old.debtCoverage.parts.find(part => part.label === "长期债务非流动部分").status, status);
    assert.equal(old.balance.interestBearingDebt, null);
    assert.equal(old.balance.netDebt, null);
    assert.equal(old.balance.debtAssetRatio, 50);
    assert.equal(latest.balance.interestBearingDebt, 90);
    assert.equal(latest.balanceYoY.interestBearingDebt, null);
    assert.equal(latest.balanceYoY.netDebt, null);
  }
  const [incomplete] = analyze({ FinanceLeaseLiability: undefined });
  assert.equal(incomplete.balance.interestBearingDebt, null);
  assert.equal(incomplete.debtCoverage.parts.at(-1).status, "unavailable");
});

test("NAV labels from different products cannot satisfy the requested ticker", () => {
  const now = new Date("2026-12-24T18:05:00Z");
  for (const [code, text] of [
    ["AXTC", "Ticker AXTC Ticker OTHER NAV as of Dec 24, 2026 $9.99"],
    ["SKHU", "Ticker SPCF Intraday Ticker SPCF.IV Price as of 12/24/2026 NAV $9.99 Ticker SKHU Intraday Ticker SKHU.IV"],
    ["LNOK", "Fund Details Data as of 12/24/2026 NAV $9.99 Ticker MRNX Fund Details Ticker LNOK"],
    ["MSOX", "NAV as of 12/24/2026 $9.99 MSOS.NAV MSOX.NAV"],
    ["SPY", "USD SPY 123 USD DIA 456 Fund Net Asset Value as of Dec 24 2026 NAV NAV per share $9.99"],
  ]) assert.equal(parseIssuerNav(code, text, now), null, code);
});

const payload = (...data) => ({ success: true, result: { data } });
const report = { REPORT_DATE: "2025-03-31", SECUCODE: "000001.SZ", TOTALOPERATEREVE: 120 };

test("dividend events require an implemented distribution date, independent of the report date", () => {
  const proposed = { REPORT_DATE: "2025-12-31", IMPL_PLAN_PROFILE: "拟10派3", PRETAX_BONUS_RMB: 3 };
  const zero = { REPORT_DATE: "2025-09-30", IMPL_PLAN_PROFILE: "不分配不转增", PRETAX_BONUS_RMB: 0, EX_DIVIDEND_DATE: "2025-11-04" };
  const future = { ...proposed, EX_DIVIDEND_DATE: "2026-08-04" };
  const paid = { REPORT_DATE: "2025-06-30", IMPL_PLAN_PROFILE: "10派2", PRETAX_BONUS_RMB: 2, EX_DIVIDEND_DATE: "2025-10-10" };
  const bonus = { REPORT_DATE: "2025-09-30", IMPL_PLAN_PROFILE: "10转3", BONUS_IT_RATIO: 3, EX_DIVIDEND_DATE: "2025-11-03" };
  const dividends = (...rows) => parseDividendResponse(payload(...rows), "2026-03-31", 10);
  assert.equal(dividends(proposed, zero, future).latestDividendDate, "");
  assert.equal(dividends(proposed, zero, paid, future).latestDividendDate, "2025-10-10");
  const result = dividends(paid, proposed, bonus, zero, future);
  assert.equal(result.latestDividendDate, "2025-11-03");
  assert.equal(result.latestDividendProfile, "10转3");
  assert.equal(result.cashDividendPerShareTtm, 0.2);
  assert.equal(result.dividendPaymentsTtm, 1);
});

test("A-share reports reject explicit identity conflicts, non-quarter dates and coercion to zero", () => {
  assert.throws(() => parseFinancialResponse(payload(report), "600519"));
  const dataset = parseFinancialResponse(payload(
    { ...report, REPORT_DATE: "2025-09-31" },
    { ...report, REPORT_DATE: "2025-06-30", TOTALOPERATEREVE: " " },
    { ...report, TOTALOPERATEREVE: 0 },
  ), "000001");
  assert.equal(dataset.reports.length, 1);
  assert.equal(dataset.reports[0].revenue, 0);
  const analysis = buildFinancialAnalysis({
    income: payload({ ...report, TOTAL_OPERATE_INCOME: false, OPERATE_INCOME: 120, PARENT_NETPROFIT: "   " },
      { ...report, REPORT_DATE: "2025-09-31", TOTAL_OPERATE_INCOME: 1 }),
    cashflow: null, balance: null, indicators: null,
  });
  assert.equal(analysis.periods.length, 1);
  assert.equal(analysis.periods[0].single.revenue, 120);
  assert.equal(analysis.periods[0].single.parentNetProfit, null);
});

test("A-share valuation selects the latest valid date and counts one observation per trading date", () => {
  const row = { TRADE_DATE: "2025-03-28", CLOSE_PRICE: 25, PE_TTM: 12 };
  const snapshot = parseValuationResponse(payload(...Array(25).fill(row),
    { ...row, TRADE_DATE: "2025-03-31", CLOSE_PRICE: 26, PE_TTM: 15 },
    { ...row, TRADE_DATE: "2025-04-31" }));
  assert.equal(snapshot.asOfDate, "2025-03-31");
  assert.equal(snapshot.closePrice, 26);
  assert.equal(snapshot.valuationHistoryCount, 2);
  assert.equal(snapshot.peTtmPercentile, null);
});

test("missing, invalid and real zero holder ratios remain distinguishable", () => {
  const row = { END_DATE: "2025-03-31", IS_HOLDORG: "1", HOLDER_RANK: 1 };
  for (const value of [undefined, null, -1, " ", 101]) {
    const missing = parseHolderStructureResponse(payload({ ...row, FREE_HOLDNUM_RATIO: value }));
    assert.equal(missing.institutionalRatio, null);
    assert.equal(missing.retailProxyRatio, null);
    assert.equal(missing.institutionalChangePp, null);
  }
  const current = parseHolderStructureResponse(payload({ ...row, FREE_HOLDNUM_RATIO: 0 }, { ...row, END_DATE: "2024-12-31" }));
  assert.equal(current.institutionalRatio, 0);
  assert.equal(current.institutionalChangePp, null);
  assert.doesNotMatch(current.analysis, /持平/);
});

const request = (code, signal) => new Request("https://example.test", {
  method: "POST", body: JSON.stringify({ code }), signal,
});

test("unavailable or mismatched optional A-share sources cannot erase valid statements or contaminate them", async t => {
  t.mock.method(globalThis, "fetch", async input => {
    switch (new URL(input).searchParams.get("reportName")) {
      case "RPT_F10_FINANCE_MAINFINADATA": return Response.json(payload(report));
      case "RPT_F10_FINANCE_GINCOME": return Response.json(payload({ ...report, TOTAL_OPERATE_INCOME: 120 }));
      case "RPT_F10_FINANCE_GBALANCE": return Response.json(payload({ ...report, TOTAL_ASSETS: 400 }));
      case "RPT_VALUEANALYSIS_DET": return Response.json(payload({ SECURITY_CODE: "600519", TRADE_DATE: "2025-03-31", CLOSE_PRICE: 200 }));
      default: return new Response("unavailable", { status: 503 });
    }
  });
  const response = await cnFinancials(request("000001"));
  assert.equal(response.status, 200);
  const { analysis, snapshot } = await response.json();
  assert.equal(analysis.periods[0].single.revenue, 120);
  assert.equal(analysis.periods[0].balance.totalAssets, 400);
  assert.equal(analysis.periods[0].single.operatingCashFlow, null);
  assert.match(analysis.sourceScope, /现金流量表/);
  assert.equal(snapshot.closePrice, null);
});

test("A-share statement fan-out respects cancellation even if the upstream body ignores abort", { timeout: 1500 }, async t => {
  const signals = [];
  t.mock.method(globalThis, "fetch", async (_input, init) => {
    signals.push(init.signal);
    return new Response(new ReadableStream());
  });
  const controller = new AbortController();
  const pending = cnFinancials(request("000001", controller.signal));
  await setImmediate();
  controller.abort();
  const result = await pending;
  assert.equal(result.status, 502);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.ok(signals.length && signals.every(signal => signal.aborted));
});

test("bad SEC ticker directories do not poison cache, CIK must agree and absent quotes remain undated", async t => {
  let calls = 0;
  let cik = 1;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.hostname === "www.sec.gov") return Response.json(++calls === 1 ? {} : { 0: { ticker: "TEST", cik_str: 123 } });
    if (url.hostname === "data.sec.gov") return Response.json({ cik, ...facts([fact(2025, 1, 77)]) });
    return new Response("unavailable", { status: 503 });
  });
  assert.equal((await usFinancials(request("TEST"))).status, 502);
  assert.equal((await usFinancials(request("TEST"))).status, 502);
  assert.equal(calls, 2);
  cik = 123;
  const response = await usFinancials(request("TEST"));
  assert.equal(response.status, 200);
  const { snapshot } = await response.json();
  assert.equal(snapshot.asOfDate, "");
  assert.equal(snapshot.floatMarketCap, null);
  assert.equal(snapshot.closePrice, null);
});

test("SEC comparative disclosures cannot create a new fiscal quarter from an old end date", () => {
  const rows = [1, 2, 3, 4].map(q => fact(2024, q, q * 100));
  const periods = buildUSFinancialPeriods(facts([...rows, { ...rows[0], fy: 2025, accn: "later", filed: "2025-05-01" }], {
    Assets: usd([{ ...rows[0], start: undefined, accn: "later", val: 99, filed: "2025-05-01" }]),
  }));
  assert.equal(periods.length, 4);
  assert.equal(periods[0].periodLabel, "FY2024 Q4");
  assert.equal(periods.at(-1).balance.totalAssets, null);
  assert.deepEqual(buildUSFinancialPeriods(facts([fact(2025, 1, 89, "2025-03-31")])), []);
});

test("A-share financials distinguish missing institution flags from an explicit non-institution", () => {
  const row = { END_DATE: "2025-03-31", FREE_HOLDNUM_RATIO: 15, HOLDER_RANK: 1 };
  assert.equal(parseHolderStructureResponse(payload(row)).institutionalRatio, null);
  assert.equal(parseHolderStructureResponse(payload({ ...row, IS_HOLDORG: 0 })).institutionalRatio, 0);
});

test("A-share primary summaries retain a newer quarter when supplementary statements lag", async t => {
  const next = { ...report, REPORT_DATE: "2025-06-30", TOTALOPERATEREVE: 250, PARENTNETPROFIT: 30 };
  t.mock.method(globalThis, "fetch", async input => {
    switch (new URL(input).searchParams.get("reportName")) {
      case "RPT_F10_FINANCE_MAINFINADATA": return Response.json(payload(next, report));
      case "RPT_F10_FINANCE_GINCOME": return Response.json(payload({ ...report, TOTAL_OPERATE_INCOME: 120, PARENT_NETPROFIT: 10 }));
      case "RPT_F10_FINANCE_GBALANCE": return Response.json(payload({ ...next, TOTAL_ASSETS: 400 }));
      default: return Response.json(payload({}));
    }
  });
  const { analysis } = await (await cnFinancials(request("000001"))).json();
  assert.equal(analysis.latestReportDate, "2025-06-30");
  assert.equal(analysis.periods[0].single.revenue, 130);
  assert.equal(analysis.periods[0].single.parentNetProfit, 20);
  assert.equal(analysis.periods[0].balance.totalAssets, 400);
  assert.equal(analysis.periods[0].single.operatingCashFlow, null);
  assert.match(analysis.sourceScope, /本期利润表、.*现金流量表/);
});

test("slow optional US quote sources cannot block a complete SEC response", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "www.sec.gov") return Response.json({ 0: { ticker: "TEST", cik_str: 123 } });
    if (url.hostname === "data.sec.gov") return Response.json({ cik: 123, ...facts([fact(2025, 1, 77)]) });
    signals.push(init.signal);
    return new Promise(() => {});
  });
  const response = usFinancials(request("TEST"));
  await setImmediate();
  t.mock.timers.tick(12_000);
  const result = await response;
  assert.equal(result.status, 200);
  const data = await result.json();
  assert.equal(data.analysis.periods[0].single.revenue, 77);
  assert.equal(data.snapshot.closePrice, null);
  assert.ok(signals.length > 0 && signals.every(signal => signal.aborted));
});

test("amended 10-K/A and 10-Q/A supersede the corresponding report including same-day filings", () => {
  const rows = [1, 2, 3, 4].map(q => fact(2025, q, q * 100));
  for (const q of [2, 4]) {
    const changed = { ...rows[q - 1], val: q * 100 + 50, accn: "amended", form: rows[q - 1].form + "/A" };
    for (const sample of [[...rows, changed], [changed, ...rows]]) {
      const selected = buildUSFinancialPeriods(facts(sample))[4 - q];
      assert.equal(selected.single.revenue, 150);
      assert.equal(selected.cumulative.revenue, changed.val);
      assert.match(selected.reportType, /\/A/);
    }
  }
});

test("single periods keep filed values while year-end TTM honors reported annual precision after four complete quarters", () => {
  const rows = [1, 2, 3, 4].map(q => fact(2025, q, q * 100));
  const direct = fact(2025, 2, 99, "2025-04-01");
  const complete = buildUSFinancialPeriods(facts([...rows, direct]));
  assert.equal(complete[2].single.revenue, 99);
  assert.equal(complete[2].cumulative.revenue, 200);
  assert.equal(complete[0].ttm.revenue, 400);
  const [broken] = buildUSFinancialPeriods(facts([
    rows[0], fact(2025, 2, 99, "2025-04-20"), fact(2025, 3, 100, "2025-07-01"), fact(2025, 4, 100, "2025-10-01"),
  ]));
  assert.equal(broken.ttm.revenue, null);
});

test("consolidated amounts including noncontrolling interests are not attributed to the parent", () => {
  const row = fact(2025, 1, 100);
  const [period] = buildUSFinancialPeriods(facts([row], {
    ProfitLoss: usd([{ ...row, val: 48 }]),
    StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest: usd([{ ...row, val: 300, start: undefined }]),
  }));
  assert.equal(period.single.parentNetProfit, null);
  assert.equal(period.balance.parentEquity, null);
});

test("SEC anchors comparative revenue to the current filing and excludes future periods and disclosures", () => {
  const income = fact(2025, 2, 45);
  const comparison = { ...fact(2024, 2, 110), fy: 2025, filed: income.filed, accn: income.accn };
  const futureFiling = { ...fact(2025, 3, 210), filed: "2099-10-25" };
  const periods = buildUSFinancialPeriods(facts([comparison, futureFiling, fact(2099, 1, 500)], { NetIncomeLoss: usd([income]) }));
  assert.equal(periods.length, 1);
  assert.equal(periods[0].reportDate, "2025-06-30");
  assert.equal(periods[0].cumulative.revenue, null);
  assert.equal(periods[0].cumulative.parentNetProfit, 45);
});

test("issuer NAV requires the price field, uses the newest valid date and rejects same-day conflicts", () => {
  const now = new Date("2026-12-24T18:05:00Z");
  const label = "USD SPY 78462F103 Fund Net Asset Value as of Dec 24 2026 NAV ";
  for (const field of ["Market price $9.99", "NAV Change $0.25 NAV per Share $760.45"]) {
    assert.equal(parseIssuerNav("SPY", label + field, now), null);
  }
  const price = (date, value) => "SOXL NAV (Net Asset Value)$" + value + " As of Dec " + date + ", 2026";
  assert.deepEqual(parseIssuerNav("SOXL", price(23, 1) + " " + price(24, 2), now), { date: "2026-12-24", usd: 2 });
  assert.equal(parseIssuerNav("SOXL", price(24, 1) + " " + price(24, 2), now), null);
});

test("A-share financials guard venue, disclosure dates, currencies, ROIC scope and valuation dates", async () => {
  for (const code of ["sh000001", "000001.SH", "920001", "sz600519"]) {
    assert.equal((await cnFinancials(request(code))).status, 400);
  }
  for (const overrides of [
    { REPORT_DATE: "2099-03-31" }, { NOTICE_DATE: "2099-04-26" }, { NOTICE_DATE: "2025-02-01" }, { CURRENCY: "USD" },
  ]) assert.throws(() => parseFinancialResponse(payload({ ...report, ...overrides }), "000001"));
  const [quarter] = buildFinancialAnalysis({
    income: payload({ ...report, TOTAL_OPERATE_INCOME: 120, CURRENCY: "人民币元" }),
    indicators: payload({ ...report, ROIC: 12 }), cashflow: null, balance: null,
  }).periods;
  assert.equal(quarter.cumulative.roic, 12);
  assert.equal(quarter.ttm.roic, null);
  for (const [TRADE_DATE, CLOSE_PRICE] of [["2099-03-31", 12], ["2025-03-30", 100], ["2025-03-31", 0], ["2025-03-31", -10]]) {
    assert.equal(parseValuationResponse(payload({ TRADE_DATE, CLOSE_PRICE })).closePrice, null);
  }
});

test("newer A-share primary statements retain monetary values despite stale, incomplete or wrong-currency supplemental rows", async t => {
  const main = { ...report, NOTICE_DATE: "2025-06-01", PARENTNETPROFIT: 25 };
  let supplement;
  t.mock.method(globalThis, "fetch", async input => {
    switch (new URL(input).searchParams.get("reportName")) {
      case "RPT_F10_FINANCE_MAINFINADATA": return Response.json(payload(main));
      case "RPT_F10_FINANCE_GINCOME": return Response.json(payload(supplement));
      default: return new Response("unavailable", { status: 503 });
    }
  });
  for (const changes of [
    { NOTICE_DATE: "2025-05-01" }, { CURRENCY: "USD" }, { TOTAL_OPERATE_INCOME: null, PARENT_NETPROFIT: null },
  ]) {
    supplement = { ...main, TOTAL_OPERATE_INCOME: 100, PARENT_NETPROFIT: 12, ...changes };
    const { analysis, reports } = await (await cnFinancials(request("000001"))).json();
    assert.equal(analysis.periods[0].noticeDate, main.NOTICE_DATE);
    assert.equal(analysis.periods[0].cumulative.revenue, reports[0].revenue);
    assert.equal(analysis.periods[0].cumulative.parentNetProfit, reports[0].netProfit);
  }
});

test("SEC requires unambiguous scalar CIKs and real date strings before reusing reports", async t => {
  const { fetchUSFinancials } = await import("../app/lib/usStockFinancials.ts?cik-recovery");
  let company = 0;
  let primary = [123];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "www.sec.gov") return Response.json({
      0: { ticker: "TEST", cik_str: 123 }, 1: { ticker: "DUP", cik_str: 123 },
      2: { ticker: "DUP", cik_str: 999 }, 3: { ticker: "BAD", cik_str: [123] },
    });
    if (url.hostname === "data.sec.gov") {
      company++;
      return Response.json({ cik: primary, ...facts([fact(2025, 1, 77)]) });
    }
    return new Response("", { status: 503 });
  });
  for (const symbol of ["BAD", "DUP"]) await assert.rejects(fetchUSFinancials(symbol), /SEC/);
  assert.equal(company, 0);
  await assert.rejects(fetchUSFinancials("TEST"), /证券不符/);
  primary = "0000000123";
  assert.equal((await fetchUSFinancials("TEST")).analysis.periods[0].single.revenue, 77);
  assert.equal(company, 2);
  for (const field of ["start", "end", "filed", "fp", "accn"]) {
    const row = fact(2025, 1, 77);
    assert.deepEqual(buildUSFinancialPeriods(facts([{ ...row, [field]: [row[field]] }])), [], field);
  }
});

test("completed SEC statements are isolated by issuer, expire within a minute and never freeze price requests", async t => {
  const { fetchUSFinancials } = await import("../app/lib/usStockFinancials.ts?filing-freshness");
  const clock = Date.parse("2026-12-15T04:59:40Z");
  t.mock.timers.enable({ apis: ["Date"], now: clock });
  let company = 0, priceCalls = 0;
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "www.sec.gov") return Response.json({
      0: { ticker: "ONE", cik_str: 123 }, 1: { ticker: "TWO", cik_str: 124 },
    });
    if (url.hostname === "data.sec.gov") {
      company++;
      const cik = url.pathname.endsWith("123.json") ? 123 : 124;
      return Response.json({ cik, ...facts([fact(2025, 1, company)]) });
    }
    if (url.hostname === "hq.sinajs.cn") priceCalls++;
    return new Response("", { status: 503 });
  });
  const read = async code => {
    const value = await fetchUSFinancials(code);
    const number = value.analysis.periods[0].single.revenue;
    value.analysis.periods[0].single.revenue = 999;
    return number;
  };
  assert.equal(await read("ONE"), 1);
  const prior = priceCalls;
  assert.ok(prior > 0);
  assert.equal(await read("ONE"), 1);
  assert.ok(priceCalls > prior);
  assert.equal(await read("TWO"), 2);
  t.mock.timers.setTime(clock + 21_000); // midnight in New York
  assert.equal(await read("ONE"), 3);
  t.mock.timers.setTime(clock + 81_001);
  assert.equal(await read("ONE"), 4);
  assert.equal(company, 4);
});

test("US screener valuations follow the selected daily close and reject time or ticker conflicts", async t => {
  const { fetchUSFinancials } = await import("../app/lib/usStockFinancials.ts?screen-quote");
  const hosts = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    hosts.push(url.hostname);
    if (url.hostname === "www.sec.gov") return Response.json({ 0: { ticker: "TEST", cik_str: 123 } });
    if (url.hostname === "data.sec.gov") return Response.json({ cik: 123, ...facts([fact(2025, 1, 77)], {
      CommonStockSharesOutstanding: { units: { shares: [{ end: "2025-03-31", filed: "2025-03-31", val: 100 }] } },
      StockholdersEquity: usd([{ ...fact(2025, 1, 1000), start: undefined }]),
    }) });
    return new Response("", { status: 503 });
  });
  const quote = { code: "TEST", price: 10, date: "2025-04-01" };
  for (const price of [10, 13]) {
    const result = await fetchUSFinancials("TEST", undefined, { ...quote, price });
    assert.equal(result.snapshot.closePrice, price);
    assert.equal(result.snapshot.totalMarketCap, 100 * price);
    assert.equal(result.snapshot.pb, price / 10);
    assert.equal(result.snapshot.asOfDate, quote.date);
  }
  for (const patch of [{ date: "2025-03-28" }, { date: "2099-01-01" }, { code: "OTHER" }, { price: 0 }]) {
    await assert.rejects(fetchUSFinancials("TEST", undefined, { ...quote, ...patch }), /评分/);
  }
  assert.deepEqual(hosts, ["www.sec.gov", "data.sec.gov"]);
});

test("US research never prices a later share-count filing with a prior close", async t => {
  const { fetchUSFinancials } = await import("../app/lib/usStockFinancials.ts?share-dates");
  t.mock.method(globalThis, "fetch", async input => new URL(input).hostname === "www.sec.gov"
    ? Response.json({ 0: { ticker: "TEST", cik_str: 123 } })
    : Response.json({ cik: 123, ...facts([fact(2025, 1, 77)], {
      CommonStockSharesOutstanding: { units: { shares: [{ end: "2025-04-02", filed: "2025-04-08", val: 100 }] } },
    }) }));
  const forDay = date => fetchUSFinancials("TEST", undefined, { code: "TEST", date, price: 10 });
  const prior = await forDay("2025-04-04");
  assert.equal(prior.snapshot.closePrice, 10);
  assert.equal(prior.snapshot.totalShares, null);
  assert.equal(prior.snapshot.totalMarketCap, null);
  assert.equal((await forDay("2025-04-09")).snapshot.totalMarketCap, 1000);
});

test("A-share financial identity and currency never accept nested values masquerading as scalars", () => {
  for (const change of [{ SECURITY_CODE: ["000001"] }, { SECUCODE: ["000001.SZ"] }, { CURRENCY: ["CNY"] }, { NOTICE_DATE: false }]) {
    assert.throws(() => parseFinancialResponse(payload({ ...report, ...change }), "000001"));
  }
  const holder = { END_DATE: "2025-03-31", IS_HOLDORG: 1, FREE_HOLDNUM_RATIO: 12 };
  for (const NOTICE_DATE of ["not-a-day", "2025-02-01", "2025-04-31"]) {
    assert.equal(parseHolderStructureResponse(payload({ ...holder, NOTICE_DATE })).asOfDate, "");
  }
  assert.equal(parseHolderStructureResponse(payload({ ...holder, IS_HOLDORG: [1] })).institutionalRatio, null);
});

test("contradictory valuations stay excluded regardless of order, repetition or a malformed later row", () => {
  const prior = { TRADE_DATE: "2025-03-28", CLOSE_PRICE: 20, PE_TTM: 10 };
  const day = { ...prior, TRADE_DATE: "2025-03-31", CLOSE_PRICE: 22 };
  for (const conflict of [{ ...day, CLOSE_PRICE: 23 }, { ...day, PE_TTM: 100 }]) {
    for (const records of [[day, conflict, day], [conflict, day, conflict]]) {
      const v = parseValuationResponse(payload(...records, prior, { TRADE_DATE: "2025-04-01", CLOSE_PRICE: [9] }));
      assert.equal(v.asOfDate, prior.TRADE_DATE);
      assert.equal(v.valuationHistoryCount, 1);
      assert.equal(v.closePrice, 20);
    }
  }
  const valid = parseValuationResponse(payload(prior, day, { ...day, CLOSE_PRICE: "22.00" }));
  assert.equal(valid.valuationHistoryCount, 2);
  assert.equal(valid.closePrice, 22);
});

test("only complete CN reports are shared briefly on automatic loads and explicit reload still reads the providers", async t => {
  let time = Date.parse("2026-12-22T15:58:00Z"), calls = 0, partial = true, price = 22;
  t.mock.method(Date, "now", () => time);
  t.mock.method(globalThis, "fetch", async url => {
    calls++;
    const name = new URL(url).searchParams.get("reportName");
    if (name === "RPT_F10_FINANCE_GCASHFLOW" && partial) return new Response(null, { status: 502 });
    const row = { SECUCODE: "600519.SH", SECURITY_CODE: "600519", REPORT_DATE: "2025-03-31", NOTICE_DATE: "2025-04-30",
      TOTALOPERATEREVE: 50, PARENTNETPROFIT: 12, TOTAL_OPERATE_INCOME: 50, PARENT_NETPROFIT: 12, TOTAL_ASSETS: 500,
      NETCASH_OPERATE: 75, TRADE_DATE: "2025-04-30", CLOSE_PRICE: price, END_DATE: "2025-03-31", IS_HOLDORG: 1, FREE_HOLDNUM_RATIO: 7 };
    return Response.json(payload(row));
  });
  const load = async (shared = true) => {
    const req = request("600519");
    if (shared) req.headers.set("X-TrendSight-Snapshot", "shared");
    const result = await cnFinancials(req);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "no-store");
    return result.json();
  };
  assert.match((await load()).analysis.sourceScope, /未取得/);
  partial = false;
  const first = await load();
  assert.equal(calls, 14);
  price = 25;
  const reuse = await load();
  assert.equal(calls, 14);
  assert.equal(reuse.snapshot.closePrice, 22);
  assert.equal(reuse.fetchedAt, first.fetchedAt);
  assert.equal((await load(false)).snapshot.closePrice, 25);
  assert.equal(calls, 21);
  assert.equal((await load()).snapshot.closePrice, 25);
  time += 30_001;
  price = 28;
  assert.equal((await load()).snapshot.closePrice, 28);
  time = Date.parse("2026-12-22T15:59:58Z");
  await load();
  time += 3000;
  price = 30;
  assert.equal((await load()).snapshot.closePrice, 30);
});

test("an older SEC directory response cannot replace a newer issuer mapping in the same millisecond", async t => {
  const { fetchUSFinancials } = await import("../app/lib/usStockFinancials.ts?directory-order");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T16:00:00Z") });
  const blocked = Promise.withResolvers();
  const directory = cik => Response.json({ 0: { ticker: "TEST", cik_str: cik } });
  let calls = 0;
  const issuers = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    if (url.hostname === "www.sec.gov") return ++calls === 1 ? blocked.promise : directory(222);
    if (url.hostname === "data.sec.gov") {
      const cik = Number(url.pathname.match(/CIK(\d+)/)[1]);
      issuers.push(cik);
      return Response.json({ cik, ...facts([fact(2025, 1, cik)]) });
    }
    return new Response("", { status: 503 });
  });
  const read = () => fetchUSFinancials("TEST", undefined, { code: "TEST", price: 100, date: "2026-12-14" });
  const slow = read();
  await setImmediate();
  const latest = await read();
  blocked.resolve(directory(111));
  for (const result of [latest, await slow, await read()]) assert.equal(result.analysis.periods[0].single.revenue, 222);
  assert.equal(calls, 2);
  assert.deepEqual(issuers, [222]);
});
