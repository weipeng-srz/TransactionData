import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./worker.mjs";

test("隔离账户 · 风险分母、余额差异、取消、显式确认和服务器审计", async ({ page, origin, account }) => {
  const key = "ticklens.holdings.v1";
  const holdings = [
    { code: "603138", name: "海量数据", shares: 300, cost: 12 },
    { code: "002192", name: "融捷股份", shares: 100, cost: 52.21 },
  ].map(row => ({ ...row, updatedAt: "2026-12-15T01:00:00Z", origin: "manual", recordRevision: 1 }));
  const save = await page.request.put("/api/account-data", { headers: { Origin: origin },
    data: { userId: account, key, value: JSON.stringify(holdings), revision: 0, mutationId: randomUUID() } });
  expect(save.ok()).toBeTruthy();
  const read = async () => (await page.request.get("/api/account-data?key=" + key)).json();
  const before = await read();
  await page.goto("/?view=holdings");
  const risk = page.locator("details").filter({ has: page.locator("summary").filter({ hasText: "组合风险贡献与相关性" }) }).last();
  await risk.locator("summary").first().click();
  await expect(risk).toContainText("有效报价市值");
  await expect(risk).toContainText("已知排除");
  await expect(risk).toContainText("全仓波动率未知");
  const file = { name: "test.csv", mimeType: "text/csv",
    buffer: Buffer.from("code,name,shares,cost\n603138,海量数据,500,12\n002192,融捷股份,100,53.741") };
  const upload = page.getByLabel("导入持仓 CSV", { exact: true });
  await upload.setInputFiles(file);
  await expect(page.getByText("余额冲突 2 只 · 待人工核对")).toBeVisible();
  const audit = JSON.parse(decodeURIComponent((await page.getByText("下载差异记录（提交前）").getAttribute("href")).split(",")[1]));
  expect(audit.status).toBe("preview");
  expect(audit.audit.map(item => [item.before.shares, item.proposed.cost])).toEqual([[300,12],[100,53.741]]);
  await page.getByText("取消导入", { exact: true }).click();
  expect(await read()).toEqual(before);
  await upload.setInputFiles(file);
  for (const code of ["603138","002192"]) {
    const check = page.getByRole("checkbox", { name: new RegExp("更新 .*" + code) });
    await expect(check).not.toBeChecked();
    await check.check();
  }
  const confirm = page.getByRole("button", { name: /确认导入/ });
  await expect(confirm).toBeDisabled();
  await page.getByRole("checkbox", { name: /已逐项核对/ }).check();
  await confirm.click();
  await expect(page.getByText(/服务器持仓 v2/).first()).toBeVisible();
  const [after] = (await read()).entries;
  expect(after.revision).toBe(2);
  const saved = Object.values(JSON.parse(after.value));
  for (const holding of saved) {
    expect(holding.origin).toBe("csv");
    expect(holding.balanceChanges).toHaveLength(1);
    expect(holding.trades ?? []).toEqual([]);
    if (holding.code === "603138") expect([holding.balanceChanges[0].before, holding.shares]).toEqual([300,500]);
    else expect([holding.balanceChanges[0].priorCost, holding.cost]).toEqual([52.21,53.741]);
  }
});
