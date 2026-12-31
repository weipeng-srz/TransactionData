import { expect } from "@playwright/test";
import { test } from "./worker.mjs";
import { now } from "./fixtures.mjs";

test("四时段按场列示量与覆盖，单源中断标原时点，恢复后清除旧记录", async ({ page }) => {
  const bars = [
    ["pre", "2026-12-30", "04:00", "2026-12-30T09:00:00Z", 310],
    ["regular", "2026-12-30", "09:30", "2026-12-30T14:30:00Z", 123456789],
    ["post", "2026-12-30", "16:00", "2026-12-30T21:00:00Z", 450],
    ["overnight", "2026-12-30", "20:00", "2026-12-31T01:00:00Z", 30],
    ["overnight", "2026-12-31", "03:10", "2026-12-31T08:10:00Z", 90],
  ].map(([session, date, time, at, volume]) => ({ session, date, time, at, volume, minutes: 5,
    open: 340, low: 339, high: 342, close: 341, source: session === "regular" ? "新浪美股" : "Robinhood" }));
  let requests = 0;
  await page.route("**/api/us-stock-lookup", route => route.fulfill({ json: { name: "模拟美股", code: "AAPL" } }));
  await page.route("**/api/us-sessions?code=AAPL", route => {
    requests++;
    return route.fulfill({ json: { code: "AAPL", issues: ["各时段仅采用一个来源"],
      asOf: requests === 1 ? "2026-12-31T08:16:00.000Z" : now,
      bars: requests === 1 ? bars : bars.slice(0, 3), unavailable: requests === 2 ? ["overnight"] : [] } });
  });
  await page.goto("/?stock=US%3AAAPL&tab=market");
  const panel = page.getByRole("region", { name: "AAPL 美股分时段 K 线" });
  await expect(panel).toBeVisible();
  expect(requests).toBe(0);
  await panel.getByRole("button", { name: /美股分时段 K 线/ }).click();
  const totals = panel.locator("dl[aria-label='各时段 K 线覆盖与成交量']");
  await expect(totals).toContainText("2 / 87");
  await expect(totals).toContainText("120 股");
  await expect(totals).toContainText("123,456,789 股");
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await totals.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    for (const [session, volume] of [["盘前", "310"], ["盘中", "123,456,789"], ["盘后", "450"], ["夜盘", "90"]]) {
      await panel.getByRole("button", { name: new RegExp("^" + session + "，") }).click();
      await expect(panel.getByRole("group", { name: "所选 K 线详情" })).toContainText(volume + " 股");
    }
  }
  expect(requests).toBe(1);
  const refresh = panel.getByRole("button", { name: "刷新分时段 K 线" });
  await refresh.click();
  await expect(totals).toContainText("沿用美东 2026-12-31 03:16:00");
  await expect(panel).toContainText("夜盘来源暂不可用");
  await refresh.click();
  await expect(totals).toContainText("0 / 87");
  await expect(totals).not.toContainText("120 股");
  await expect(panel).not.toContainText("沿用美东");
});
