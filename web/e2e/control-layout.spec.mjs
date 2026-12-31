import { expect } from "@playwright/test";
import { screener } from "./fixtures.mjs";
import { test } from "./worker.mjs";

function selectedStyle(group) {
  return group.getByRole("button", { pressed: true }).evaluate(node => {
    const { backgroundColor, borderColor, borderRadius, color } = getComputedStyle(node);
    return { backgroundColor, borderColor, borderRadius, color };
  });
}

// Measure the outer border of a segmented control separately from its hit targets.
// Wrapped rows may grow independently. Allow one CSS pixel for subpixel rounding.
async function checkLayout(label, items, count, layout = "row") {
  await expect(items, label).toHaveCount(count);
  const { width, overflow, minimum, boxes } = await items.evaluateAll(nodes => ({
    width: document.documentElement.clientWidth,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    minimum: matchMedia("(pointer: coarse)").matches ? 44 : 34,
    boxes: nodes.map(node => {
      const { left, right, top, bottom, height } = node.getBoundingClientRect();
      return { left, right, top, bottom, height };
    }),
  }));
  expect.soft(overflow, label + " · 页面横向溢出").toBeLessThanOrEqual(1);
  expect.soft(boxes.filter(box => box.left < -1 || box.right > width + 1), label + " · 视口外控件").toEqual([]);
  expect.soft(Math.min(...boxes.map(box => box.height)), label + " · 最小高度").toBeGreaterThanOrEqual(minimum);
  const edges = layout === "column" ? ["left", "right", "height"] : ["top", "bottom", "height"];
  const offsets = [];
  for (const [i, box] of boxes.entries()) {
    for (const peer of boxes.slice(0, i)) {
      if (layout === "grid" && Math.min(box.bottom, peer.bottom) - Math.max(box.top, peer.top) <= 1) continue;
      offsets.push(...edges.map(key => Math.abs(box[key] - peer[key])));
    }
  }
  expect.soft(offsets.length, label + " · 至少有一对可比项").toBeGreaterThan(0);
  expect.soft(Math.max(...offsets), label + " · " + JSON.stringify(boxes)).toBeLessThanOrEqual(1);
}

for (const width of [1440, 390]) {
  test.describe(width + "px", () => {
    const phone = width === 390;
    test.use({ viewport: { width, height: phone ? 844 : 960 }, hasTouch: phone });
    test("同排外框、分段切换与信息卡片对齐，页面无横向溢出", async ({ page, context, browserName }) => {
      // WebKit can report aborted link prefetches as page errors when moving
      // through these routes in quick succession. Let its local requests finish.
      const visit = path => page.goto(path, { waitUntil: browserName === "webkit" ? "networkidle" : "load" });
      const group = name => page.getByRole("group", { name, exact: true });
      const button = name => page.getByRole("button", { name, exact: true });
      const responsive = phone ? "grid" : "row";

      await visit("/?view=holdings");
      await checkLayout("持仓导入与模板", group("持仓操作").getByRole("button", { name: /^(导入持仓|下载模板)$/ }), 2);
      const navigation = page.getByRole("navigation", { name: "全站页面导航" }).getByRole("link");
      const theme = page.getByRole("button", { name: /切换到.*外观/ });
      if (phone) {
        await checkLayout("手机顶栏", theme.or(button("搜索股票")), 2);
        await checkLayout("手机导航", navigation, 4);
      } else {
        const search = page.locator('[aria-label="快速搜索股票"] [data-empty]');
        await checkLayout("桌面导航和搜索框", navigation.or(theme).or(search), 6);
      }

      await visit("/?stock=600519&tab=market");
      const density = group("研究信息密度");
      const header = page.locator("header").filter({ has: density });
      await checkLayout("个股操作", header.getByRole("button", { name: /^(刷新|分享研究)$/ }).or(density), 3);
      await checkLayout("视图切换", density.getByRole("button"), 2);
      const selected = await selectedStyle(density);
      await checkLayout("行情摘要", page.locator('dl[aria-label="个股日内行情摘要"] > div'), 6, responsive);

      await page.route("**/api/screener**", route => route.fulfill({ json: screener(true) }));
      await visit("/screener?market=US");
      const switches = group("选择选股视图").or(group("选择股票市场"));
      const commands = page.getByRole("region", { name: "智能选股视图与行情操作" });
      const scanActions = commands.locator('button[aria-controls="candidate-results"]').or(commands.getByRole("button", { name: /刷新/ }));
      await checkLayout("选股操作", switches.or(scanActions), 4, responsive);
      await checkLayout("模式与市场切换", switches.getByRole("button"), 4);
      for (const name of ["选择选股视图", "选择股票市场"]) {
        await expect.poll(() => selectedStyle(group(name)), { message: name }).toEqual(selected);
      }
      await page.getByText("更多筛选与方案", { exact: true }).click();
      const presets = group("保存与应用筛选方案");
      await checkLayout("筛选方案", presets.locator("input, [data-select]").or(presets.getByRole("button", { name: /^(保存方案|删除)$/ })), 4, responsive);

      await visit("/global-markets");
      const summary = page.locator('[aria-label="全球股指实时汇总"]');
      await expect(summary).toContainText("英国富时 100");
      await checkLayout("全球指数汇总", summary.getByRole("article"), 5, responsive);

      await visit("/review");
      await checkLayout("复盘统计", group("按统计筛选复盘").getByRole("button"), 4, responsive);
      await checkLayout("复盘页签与备份", page.getByRole("tablist", { name: "复盘工作区" })
        .or(button("导出备份")).or(button("导入备份")), 3, responsive);
      if (!phone) {
        await checkLayout("复盘日历与首次记录", page.locator('[aria-label="复盘日历"], #journal-results [data-welcome="true"]'), 2);
      }

      await visit("/trade-pivot");
      await checkLayout("成交透视", page.getByLabel("沪深股票代码").or(button("获取最新明细")).or(button("导入 CSV")), 3, responsive);
      await button("查看双股模拟样本").click();
      const overview = page.getByRole("region", { name: "成交概览", exact: true });
      const units = group("切换成交概览金额单位");
      await units.getByRole("button", { name: "元", exact: true }).click();
      await expect(units.getByRole("button", { pressed: true })).toHaveText("元");
      await checkLayout("透视金额与筛选", units.or(overview.getByRole("combobox")).or(button("重置筛选")), 4, responsive);
      await expect.poll(() => selectedStyle(units), { message: "成交单位" }).toEqual(selected);

      await visit("/account");
      await checkLayout("个人资料", page.locator('main input[name="displayName"], main input[name="email"]'), 2, phone ? "column" : "row");
      if (!phone) {
        await checkLayout("账号概览与个人信息", page.locator('aside[aria-label="账号概览"], section[aria-labelledby="profile-heading"]'), 2);
      }

      await context.clearCookies();
      await visit("/");
      await checkLayout("访客示例", group("股票查询示例").getByRole("button"), 4, "grid");
      for (const path of ["/login", "/register"]) {
        await visit(path);
        await checkLayout(path, page.locator('form input[name], form button[type="submit"]'), path === "/login" ? 3 : 5, "column");
      }
    });
  });
}
