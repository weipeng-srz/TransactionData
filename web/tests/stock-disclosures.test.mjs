import assert from "node:assert/strict";
import test from "node:test";
import { GET } from "../app/api/stock-disclosures/route.ts";
import { requiresAccount } from "../app/lib/accessPolicy.ts";
import { fetchStockDisclosures } from "../app/lib/stockDisclosures.ts";

const date = "2025-10-20";
const code = "600123";
const base = { SECURITY_CODE: code, TRADE_DATE: date + " 00:00:00" };
const seat = { ...base, OPERATEDEPT_NAME: "沪股通专用", EXPLANATION: "单日换手率", BUY: 123.45, SELL: null, NET: 123.45 };
const noReport = () => Response.json({ success: false, code: 9201, result: null });
const report = (...data) => Response.json({ success: true, result: { pages: 1, count: data.length, data } });
const route = (symbol = code, day = date) => GET(new Request(`https://example.test/api/stock-disclosures?${new URLSearchParams({ code: symbol, date: day })}`));

test("on a one-sided board the upstream NET may repeat the only known amount; top-ten turnover has no direction", async () => {
  const requests = [];
  const data = await fetchStockDisclosures(code, date, undefined, async (url) => {
    requests.push(url);
    switch (url.searchParams.get("reportName")) {
      case "RPT_BILLBOARD_DAILYDETAILSBUY": return report(seat);
      case "RPT_BILLBOARD_DAILYDETAILSSELL": return report({ ...seat, BUY: null, SELL: 12, NET: -12 });
      case "RPT_MUTUAL_TOP10DEAL": return report({ ...base, MUTUAL_TYPE: "001", RANK: 7, DEAL_AMT: 456, NET_BUY_AMT: 0 });
      default: throw new Error("unexpected report");
    }
  });
  assert.deepEqual(data.buy, [{ name: "沪股通专用", reason: "单日换手率", buy: 123.45, sell: null, net: null }]);
  assert.deepEqual(data.sell, [{ ...data.buy[0], buy: null, sell: 12 }]);
  assert.deepEqual(data.active, [{ rank: 7, amount: 456 }]);
  assert.equal(data.code, code);
  assert.equal(data.date, date);
  assert.ok(Number.isFinite(Date.parse(data.fetchedAt)));
  assert.equal(requests.length, 3);
  assert.ok(requests.every((url) => url.origin === "https://datacenter-web.eastmoney.com"
    && url.searchParams.get("filter").startsWith(`(TRADE_DATE='${date}')(SECURITY_CODE="${code}")`)));
});

test("Shenzhen channel is matched separately; same-name seats across periods stay separate and real zero is preserved", async () => {
  const symbol = "000001";
  const row = { ...seat, SECURITY_CODE: symbol, OPERATEDEPT_NAME: "机构专用", SELL: 0 };
  const result = await fetchStockDisclosures(symbol, date, undefined, async (url) => {
    const name = url.searchParams.get("reportName");
    if (name.endsWith("BUY")) return report(row, { ...row, SELL: 150.22, EXPLANATION: "连续三个交易日" });
    if (name.endsWith("SELL")) return noReport();
    if (!url.searchParams.get("filter").includes('(MUTUAL_TYPE="003")')) throw new Error("wrong channel");
    return report({ ...base, SECURITY_CODE: symbol, MUTUAL_TYPE: "003", RANK: 1, DEAL_AMT: 1234 });
  });
  assert.deepEqual(result.buy.map(({ reason, net }) => [reason, net]), [["单日换手率", 123.45], ["连续三个交易日", -26.77]]);
  assert.deepEqual(result.sell, []);
  assert.deepEqual(result.active, [{ rank: 1, amount: 1234 }]);
});

test("partial failures, off-day or off-code rows, mismatched channels and truncation never become empty verified lists", async () => {
  const data = await fetchStockDisclosures(code, date, undefined, async (url) => {
    const reportName = url.searchParams.get("reportName");
    if (reportName.endsWith("BUY")) return report({ ...seat, SECURITY_CODE: "600124" });
    if (reportName.endsWith("SELL")) return noReport();
    return report({ ...base, MUTUAL_TYPE: "003", RANK: 2, DEAL_AMT: 123 });
  });
  assert.deepEqual([data.buy, data.sell, data.active], [null, [], null]);
  const failed = await fetchStockDisclosures(code, date, undefined, async (url) => {
    const reportName = url.searchParams.get("reportName");
    if (reportName.endsWith("BUY")) return report({ ...seat, TRADE_DATE: "2025-10-19" });
    if (reportName.endsWith("SELL")) return Response.json({ success: true, result: { pages: 2, count: 2, data: [seat] } });
    return noReport();
  });
  assert.deepEqual([failed.buy, failed.sell, failed.active], [null, null, []]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fetchStockDisclosures(code, date, controller.signal, noReport), { name: "AbortError" });
});

test("authenticated route validates date and code before fetching and reports provider failure separately", async (t) => {
  assert.ok(requiresAccount("/api/stock-disclosures"));
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json({ success: false, code: 9501, result: null }));
  for (const params of [["US:AAPL", date], ['600123")', date], [code, "2025-02-29"], [code, "2099-12-31"]]) {
    assert.equal((await route(...params)).status, 400);
  }
  assert.equal(mock.mock.callCount(), 0);
  assert.equal((await route()).status, 502);
  assert.equal(mock.mock.callCount(), 3);
  mock.mock.mockImplementation(noReport);
  const response = await route();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const { buy, sell, active } = await response.json();
  assert.deepEqual([buy, sell, active], [[], [], []]);
});

test("all three disclosure queries refuse redirects with a Worker-compatible request", async () => {
  const redirects = [];
  await assert.rejects(fetchStockDisclosures(code, date, undefined, async (_, init) => {
    redirects.push(init.redirect);
    return Response.redirect("https://example.test/", 302);
  }), /披露源暂不可用/);
  assert.deepEqual(redirects, ["manual", "manual", "manual"]);
});
