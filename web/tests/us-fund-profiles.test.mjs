import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../app/api/us-stock-financials/route.ts";
import { fundObjectives, fundTarget, isUSFund } from "../app/lib/usFundProfiles.ts";
import { parseIssuerNav } from "../app/lib/usFundNav.ts";

const afterClose = new Date("2026-12-24T18:05:00Z");
const nav = (ticker, text, now = afterClose) => parseIssuerNav(ticker, text, now);
const post = code => POST(new Request("https://example.test/api/us-stock-financials", {
  method: "POST", body: JSON.stringify({ code }),
}));

test("only known products and explicit ETF names skip ordinary company facts", () => {
  for (const code of ["AXTC", "LNOK", "MSOX", "SKHU", "SPCF", "SOXL", "MUU", "NBIL", "MRNX", "INTW", "SPY", "QQQ", "DIA"]) {
    assert.equal(isUSFund(code, code), true);
    const fund = fundObjectives.get(code);
    assert.ok(fund.underlying && fund.issuer && fund.expensePct > 0 && fund.url.startsWith("https://"));
  }
  assert.equal(isUSFund("ABCD", "Example Exchange-Traded Fund"), true);
  assert.equal(isUSFund("AAPL", "Apple Inc."), false);
  assert.equal(isUSFund("ZZZZ", "ZZZZ"), false);
  assert.equal(isUSFund("ETFS", "ETFS Holdings"), false);
  assert.equal(fundTarget(fundObjectives.get("SPY")), "跟踪指数");
  assert.equal(fundTarget(fundObjectives.get("SOXS")), "单日目标 -3×");
});

test("NAV respects ticker, disclosure date and half-day close, avoiding market price and neighboring inverse funds", () => {
  const page = "<b>Ticker</b> AXTC NAV as of Dec 24, 2026<span>$2.41</span>Market Price as of Dec 24, 2026 $2.42";
  assert.deepEqual(nav("AXTC", page), { date: "2026-12-24", usd: 2.41 });
  assert.equal(nav("AXTC", page, new Date("2026-12-24T17:59:59Z")), null);
  for (const invalid of [page.replace("AXTC", "AXTI"), page.replace("NAV as", "NAV change as"),
    page.replace("2.41", "0"), page.replace("Dec 24", "Dec 32"), page.replace("Dec 24", "Dec 25"),
    "<script>" + page + "</script>", "Ticker AXTC Market Price as of Dec 24, 2026 $2.42"]) {
    assert.equal(nav("AXTC", invalid), null);
  }
  const pair = "SOXL NAV (Net Asset Value)$39.02 As of Dec 24, 2026 SOXS NAV (Net Asset Value)$35.11 As of Dec 24, 2026";
  assert.equal(nav("SOXL", pair).usd, 39.02);
  assert.equal(nav("SOXS", pair).usd, 35.11);
  assert.equal(nav("SOXL", pair.slice(pair.indexOf("SOXS"))), null);
  assert.equal(nav("LNOK", "Fund Details Data as of 12/23/2026 Net Assets $1M NAV $5.31 Closing Price $5.30 Ticker LNOK").usd, 5.31);
  assert.equal(nav("SKHU", "Ticker SKHU Intraday Ticker SKHU.IV Price as of 12/24/2026 NAV $7.61 NAV Change $-0.41").usd, 7.61);
  assert.equal(nav("SPCF", "Ticker SKHU Intraday Ticker SKHU.IV Price as of 12/24/2026 NAV $7.61"), null);
  assert.equal(nav("MSOX", "NAV as of 12/22/2026 $0.48 1 Day NAV Change $0.12 MSOX.NAV").usd, 0.48);
  assert.equal(nav("SPY", "USD SPY 78462F103 Fund Net Asset Value as of Dec 23 2026 NAV NAV per share $734.59").usd, 734.59);
});

test("fund financials return an issuer NAV, labeled snapshot or unknown, without inventing SEC reports or calling arbitrary URLs", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: afterClose.getTime() });
  const targets = [];
  let reply = () => new Response("Ticker AXTC NAV as of Dec 24, 2026 $2.41 Market Price $2.42");
  t.mock.method(globalThis, "fetch", async (url, options) => {
    targets.push([String(url), options.redirect]);
    return reply();
  });
  const response = await post("us:axtc");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-TrendSight-Source"), "us-fund-profile");
  const payload = await response.json();
  assert.equal(payload.code, "AXTC");
  assert.equal(payload.fund.navSource, "issuer");
  assert.deepEqual(payload.fund.nav, { date: "2026-12-24", usd: 2.41 });
  assert.deepEqual(payload.reports, []);
  assert.deepEqual(payload.analysis.periods, []);
  assert.equal(payload.snapshot.closePrice, null);
  assert.equal(payload.holderStructure.institutionalRatio, null);
  for (const fallback of [
    () => new Response("Ticker AXTC NAV as of Dec 21, 2026 $2.09"),
    () => new Response("Ticker AXTC Market Price $2.42"),
    () => new Response("", { status: 302, headers: { Location: "https://example.test/other" } }),
    () => new Response("", { headers: { "Content-Length": "9999999" } }),
    () => { throw new TypeError("network unavailable"); },
  ]) {
    reply = fallback;
    const result = await post("AXTC");
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    const { fund } = await result.json();
    assert.equal(fund.navSource, "snapshot");
    assert.deepEqual(fund.nav, { date: "2026-12-24", usd: 2.42 });
  }
  const missing = (await (await post("NBIL")).json()).fund;
  assert.equal(missing.navSource, "unavailable");
  assert.equal(missing.nav, null);
  assert.equal(targets.length, 6);
  assert.ok(targets.every(([url, redirect]) => url === "https://corgiam.com/axtc" && redirect === "manual"));
});
