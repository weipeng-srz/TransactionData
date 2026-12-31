import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./worker.mjs";
import { now, screener } from "./fixtures.mjs";

function saved(page, key) {
  return page.waitForResponse(response => {
    const request = response.request();
    return new URL(request.url()).pathname === "/api/account-data" && request.method() === "PUT"
      && request.postDataJSON().key === key;
  });
}

test("01 同刻报价刷新期间两市各取一次，汇总和明细保留同一估值", async ({ page, origin, account }) => {
  const holdings = [
    { code: "600519", name: "模拟沪股", shares: 200, cost: 1500 },
    { code: "AAPL", name: "模拟美股", shares: 10, cost: 300, market: "US", currency: "USD" },
  ].map(item => ({ ...item, updatedAt: now, origin: "csv", recordRevision: 1 }));
  const seed = await page.request.put("/api/account-data", {
    headers: { Origin: origin },
    data: { userId: account, key: "ticklens.holdings.v1", value: JSON.stringify(holdings), revision: 0, mutationId: randomUUID() },
  });
  expect(seed.ok()).toBe(true);
  await page.goto("/?view=holdings");
  const overview = page.locator("#portfolio-overview");
  const refresh = page.getByRole("button", { name: /^(刷新行情|更新中)$/ });
  async function checkValues() {
    await expect(overview).toContainText(/价格估值\s*2\/2/);
    for (const [key, value] of [["600519", "¥313,600.00"], ["US:AAPL", "$3,399.80"]]) {
      await expect(overview).toContainText(value);
      await expect(page.locator(`[data-portfolio-key="${key}"]`)).toContainText("市值 " + value);
    }
    await expect(overview).not.toContainText("未估值 2 只");
  }
  await checkValues();
  await expect(refresh).toBeEnabled();
  // Both markets must have a retained close before the refresh can expose
  // the old bug where the view looked idle while requests were in flight.
  await expect(page.locator("[data-portfolio-key] summary").filter({ hasText: "日 K 已定稿" })).toHaveCount(2);
  const prices = Promise.withResolvers();
  const histories = Promise.withResolvers();
  const calls = [];
  const endpoints = ["local-stock-data", "realtime-market", "us-stock-data", "us-stock-realtime"];
  await page.route("**/api/*", async route => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname.split("/").at(-1);
    if (endpoints.includes(endpoint) && holdings.some(row => row.code === request.postDataJSON().code)) {
      calls.push(endpoint);
      await (endpoint.endsWith("-data") ? histories : prices).promise;
    }
    await route.fallback();
  });
  try {
    await refresh.click();
    await expect.poll(() => calls.length).toBe(4);
    await refresh.click({ force: true });
    await expect(refresh).toBeDisabled();
    await checkValues();
    const quotes = ["realtime-market", "us-stock-realtime"].map(path =>
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/" + path));
    prices.resolve();
    await Promise.all(quotes);
    await expect(refresh).toBeDisabled();
    await checkValues();
  } finally {
    prices.resolve();
    histories.resolve();
  }
  await expect(refresh).toBeEnabled();
  await checkValues();
  expect(calls.sort()).toEqual(endpoints);
  await page.route("**/api/us-stock-data", route => route.fulfill({ status: 400, body: "offline fixture" }), { times: 1 });
  await refresh.click();
  const dollarRow = page.locator('[data-portfolio-key="US:AAPL"]');
  await expect(dollarRow).toContainText("HTTP 400");
  await expect(refresh).toBeEnabled();
  await checkValues();
  await refresh.click();
  await expect(dollarRow).not.toContainText("HTTP 400");
  await expect(refresh).toBeEnabled();
  await checkValues();
});

test("02 财报结论与依据展示同一报告期、数值、单位和比较基期", async ({ page }) => {
  await page.goto("/?stock=600519&tab=financials");
  const choose = label => page.getByText(label, { exact: true }).first().click();
  for (const label of ["近10年", "同比", "明细与结论"]) await choose(label);
  const claims = page.locator("#finance-conclusion article");
  const proof = page.locator("#finance-conclusion-evidence");
  const cases = [
    ["累计营收同比 +20.00%", "营业总收入同比 +20.00%", "本期 48,000,000,000.00 元", "上年同期 40,000,000,000.00 元"],
    ["毛利率同比 -2.00 个百分点", "毛利率同比 -2.00 个百分点", "现金含量 0.75×", "经营现金流 7,200,000,000.00 元", "归母净利润 9,600,000,000.00 元"],
    ["应收账款同比 -25.00%", "应收账款同比 -25.00%", "合同负债同比 +10.00%"],
  ];
  for (const [index, [claim, ...details]] of cases.entries()) {
    await expect(claims.nth(index)).toContainText(claim);
    await claims.nth(index).getByRole("button", { name: "查看依据" }).click();
    await expect(proof).toBeVisible();
    await expect(proof).toContainText("本期 2025-12-31 · 上年同期 2024-12-31");
    for (const value of details) await expect(proof).toContainText(value);
  }
  for (const label of ["最近8季度", "单季度"]) await choose(label);
  await expect(claims.first()).toContainText("单季度营收同比 -10.00%");
  await claims.first().getByRole("button", { name: "查看依据" }).click();
  await expect(proof).toContainText("营业总收入同比 -10.00%");
});

test("03 两个标签从同一修订选择专业视图，后写者可继续保存", async ({ context, page }) => {
  const other = await context.newPage();
  const key = "ticklens.view-mode.v1";
  const button = (tab, name) => tab.getByRole("button", { name, exact: true });
  for (const tab of [page, other]) {
    await tab.goto("/?stock=600519&tab=market");
    await expect(button(tab, "基础视图")).toHaveAttribute("aria-pressed", "true");
  }
  const write = async (tab, name) => {
    const [response] = await Promise.all([saved(tab, key), button(tab, name).click()]);
    await response.finished();
    return response;
  };
  expect((await write(page, "专业视图")).status()).toBe(200);
  const reread = other.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/account-data" && url.searchParams.get("key") === key;
  });
  const conflict = await write(other, "专业视图");
  expect(conflict.status()).toBe(409);
  await (await reread).finished();
  await expect(other.getByText(/类数据有版本冲突/)).toHaveCount(0);
  const resumed = await write(other, "基础视图");
  expect(resumed.request().postDataJSON()).toMatchObject({ revision: 1, value: "basic" });
  expect(resumed.status()).toBe(200);
  expect((await resumed.json()).entry).toMatchObject({ revision: 2, value: "basic" });
});

test("04 历史窗口退出选点后，开高低收、均线和 MACD 对准可视末根", async ({ page }) => {
  await page.goto("/?stock=600519&tab=market");
  await page.getByRole("button", { name: "20日", exact: true }).click();
  await page.getByRole("button", { name: "向前移动图表" }).click();
  const chart = page.getByRole("img", { name: /^K线图，共/ });
  async function reading(day, close, ma) {
    const ribbon = page.locator(".ohlc-ribbon");
    await expect(ribbon).toContainText(day);
    await expect(ribbon.locator('[title="收盘相对开盘"]')).toHaveText("收 " + close);
    await expect(page.getByRole("group", { name: day + " 主图指标" })).toContainText("MA5 " + ma);
    await expect(page.locator("#chart-macd-readings")).toHaveAttribute("data-candle", day);
  }
  const end = () => reading("2026-12-24", "1,563.00", "1,561.000");
  await end();
  await chart.press("End");
  await chart.press("ArrowLeft");
  await reading("2026-12-23", "1,562.00", "1,560.000");
  await chart.dispatchEvent("pointerleave", { pointerType: "mouse" });
  await reading("2026-12-23", "1,562.00", "1,560.000");
  await chart.press("Escape");
  await end();
  await chart.hover();
  await expect(page.locator(".ohlc-ribbon")).not.toContainText("2026-12-24");
  await page.mouse.move(0, 0);
  await end();
  await page.getByRole("button", { name: "回到最新" }).click();
  await reading("2026-12-31", "1,568.00", "1,566.000");
});

test("05 伦敦地图与区域详情分开显示采集时间和无时区源时间", async ({ page }) => {
  await page.goto("/global-markets");
  await page.getByRole("tab", { name: "市场地图" }).click();
  await expect(page.locator('[data-map-id="ftse"] a')).toHaveAttribute("title", /16:15:00.*源时区未提供.*当地采集 12\/31 08:16/);
  await page.setViewportSize({ width: 390, height: 844 });
  const card = page.locator('.global-map-mobile-list a[href="#quote-ftse"]');
  for (const element of [card, page.locator("#quote-ftse")]) {
    await expect(element).toBeVisible();
    await expect(element).toContainText("当地采集 12/31 08:16");
    await expect(element).toContainText("16:15:00");
    await expect(element).toContainText("源时区未提供");
    await expect(element).toContainText("当前交易中 · 计入开市广度");
    if (element === card) await card.click();
  }
});

test("06 观察池重开后保留评分日，跨模型不显示分差", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let newer = false;
  await page.route("**/api/screener**", route => route.fulfill({ json: screener(newer) }));
  await page.goto("/screener?market=US");
  await page.getByRole("button", { name: "+ 观察", exact: true }).first().click();
  await page.getByLabel("研究假设").fill("核验下季报告");
  const stored = saved(page, "ticklens.screener-research-pool.v1");
  await page.getByRole("button", { name: "保存观察记录" }).click();
  expect((await stored).status()).toBe(200);
  const pool = page.getByRole("tab", { name: /研究观察池/ });
  await pool.click();
  const row = page.locator("#research-pool article");
  await expect(row).toContainText("同一快照");
  newer = true;
  await page.goto("/screener?market=US");
  await pool.click();
  await expect(row).toContainText("入池评分日 2026-09-30");
  await expect(row).toContainText("入池 62");
  await expect(row).toContainText("本批 80");
  await expect(row).toContainText("模型版本不同，暂停比较");
  await expect(row).not.toContainText("变化 +18 分");
  const evidence = row.locator("details").filter({ hasText: "入池评分日" });
  await evidence.locator("summary").click();
  await expect(evidence.getByText(/评分日 2026-09-30 · fixture-v1/).first()).toBeVisible();
  await expect(evidence.getByText(/评分日 2026-12-30 · fixture-v2/)).toBeVisible();
});
