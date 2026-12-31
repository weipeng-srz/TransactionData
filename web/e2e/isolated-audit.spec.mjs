import { expect } from "@playwright/test";
import { previousEquitySessions } from "../app/lib/equitySessions.ts";
import { createReviewEntry, emptyJournal, JOURNAL_STORAGE_KEY } from "../app/lib/tradingJournal.ts";
import { now, screener } from "./fixtures.mjs";
import { test as base } from "./worker.mjs";

// Give this group its own Playwright worker and temporary D1. Sharing the
// workbench suite's database would exceed the per-IP registration limit.
const test = base.extend({
  scans: [async ({}, provide) => provide({
    partial: candidateScan(34, 199, 5586, 54),
    complete: candidateScan(36, 5579, 5579, 0),
  }), { scope: "worker" }],
});

function candidateScan(scored, quoted, universe, missing) {
  const feed = screener(true);
  const opportunities = Array.from({ length: scored }, (_, index) => {
    // Eight main-board listings, three of today's twelve and all seven of yesterday's.
    const main = index < 3 || (index >= 12 && index < 17);
    const strategies = index < 12 ? ["今日精选"] : [];
    if (main && index !== 2) strategies.push("昨日涨停");
    return {
      ...feed.opportunities[0], market: "CN", currency: "CNY", name: "样本" + (index + 1),
      symbol: String((main ? 600001 : 300001) + index), exchange: main ? "上海" : "深圳",
      strategies, score: 92 - Math.floor(index / 2),
    };
  });
  return {
    ...feed, market: "CN", tradeDate: "2026-12-31", opportunities,
    diagnostics: {
      ...feed.diagnostics, universeCount: universe, scannedCount: quoted,
      qualityCount: quoted, expandedQualityCount: quoted, prefilterCount: scored,
      analyzedCount: scored, requestedPageCount: 56, failedPageCount: missing, incomplete: missing > 0,
    },
  };
}

async function stored(page, key) {
  const response = await page.request.get("/api/account-data", { params: { key } });
  expect(response.status()).toBe(200);
  const { entries } = await response.json();
  return entries[0]?.value ?? null;
}

const button = (root, name) => root.getByRole("button", { name, exact: typeof name === "string" });
const phone = { width: 390, height: 844 };

test("01-02 / 03-02 / 03-03 / 10-01 手机快速观察恢复原输入，离线提交重连只写入一条", async ({ page, context }) => {
  await page.setViewportSize(phone);
  await page.goto("/review");
  await button(page, /写一篇复盘/).click();
  await button(page, "快速观察").click();
  const thesis = "等下一次成交量确认";
  const editor = page.locator('form[data-review-quick="observation"]');
  const text = editor.getByLabel(/一句话观察/);
  await text.fill(thesis);
  await expect(page.getByText(/已暂存，尚未加入复盘列表/)).toBeVisible();
  expect(await stored(page, JOURNAL_STORAGE_KEY)).toBeNull();
  await page.reload();
  await expect(text).toHaveValue(thesis);
  await expect(text).toBeFocused();
  await expect(text).toBeInViewport({ ratio: 1 });
  await button(page, "暂存并收起").click();
  await expect(button(page, "继续编辑")).toBeVisible();
  await page.reload();
  await expect(button(page, "继续编辑")).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await button(page, "继续编辑").click();
  await expect(text).toHaveValue(thesis);
  await context.setOffline(true);
  await button(editor, "加入待完成").click();
  await expect(page.locator('[aria-label="待同步类别"]')).toContainText("复盘、规则与策略");
  await expect(text).toHaveValue(thesis);
  await context.setOffline(false);
  await expect(editor).toHaveCount(0);
  await expect(button(page, "查看刚保存的记录")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/尚未同步|Failed to fetch/);
  await page.reload();
  await expect(button(page, /待完成草稿\s*1\s*篇/)).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const saved = JSON.parse(await stored(page, JOURNAL_STORAGE_KEY));
  expect(saved.entries).toMatchObject([{ status: "draft", kind: "observation", thesis }]);
});

test("03-01 偏好和复盘同时遇到 503，取消放弃后可重试两项", async ({ page }) => {
  const entry = { ...createReviewEntry("2026-12-31"), kind: "observation", title: "离线复盘", thesis: "核对量价" };
  await page.goto("/review");
  await page.getByLabel("导入复盘备份文件").setInputFiles({
    name: "sample.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ ...emptyJournal(), entries: [entry] })),
  });
  await expect(button(page, "确认合并")).toBeEnabled();
  await page.route("**/api/account-data", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 503, json: { error: "暂时无法保存" } }) : route.fallback());
  await button(page, /切换到.*外观/).click();
  await button(page, "确认合并").click();
  const pending = page.getByRole("list", { name: "待同步类别" });
  for (const category of ["复盘、规则与策略", "外观"]) {
    await expect(pending.locator("li").filter({ hasText: category })).toContainText("最近确认");
  }
  let prompt = "";
  page.once("dialog", async dialog => {
    prompt = dialog.message();
    await dialog.dismiss();
  });
  await button(page, "放弃更改并重新加载").click();
  expect(prompt).toContain("复盘、规则与策略");
  expect(prompt).toContain("外观");
  await expect(pending.locator("li")).toHaveCount(2);
  await page.unroute("**/api/account-data");
  await button(page, "重新同步").click();
  await expect(pending).toHaveCount(0);
  await expect.poll(() => stored(page, "ticklens.appearance.v1")).toMatch(/light|dark/);
  await expect.poll(async () => JSON.parse(await stored(page, JOURNAL_STORAGE_KEY))?.entries)
    .toMatchObject([{ id: entry.id }]);
});

test("10-07 / 10-08 离线自选待同步时展开面板，页尾仍可用鼠标和键盘操作", async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.goto("/?stock=600519&tab=notes");
  const tools = page.locator("#research-tools summary").filter({ hasText: "研究工具与历史记录" });
  await expect(tools).toBeVisible();
  await context.setOffline(true);
  await button(page, "加入自选").click();
  await expect(page.getByRole("list", { name: "待同步类别" })).toContainText("自选股");
  const receipt = page.getByRole("status").filter({ hasText: "已自选" });
  await expect(receipt).toContainText("本页加入 · 待同步");
  await expect(button(page, "收起详情")).toBeVisible();
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => tools.evaluate(target => {
    const { x, y, width, height } = target.getBoundingClientRect();
    return target.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
  await tools.click();
  const details = tools.locator("..");
  await expect(details).toHaveJSProperty("open", true);
  await tools.press("Enter");
  await expect(details).toHaveJSProperty("open", false);
  await tools.press("Enter");
  await expect(details).toHaveJSProperty("open", true);
  await context.setOffline(false);
  await expect(receipt).toContainText("服务器已确认");
  await expect(button(page, "收起详情")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(/已自选/).first()).toBeVisible();
  expect(JSON.parse(await stored(page, "ticklens.watchlist.v1"))).toMatchObject([{ code: "600519" }]);
});

test("06-02 搜索方向键同步两项操作、证券类型和回车目标，Esc 保留查询", async ({ page }) => {
  const matches = [{ name: "模拟美股", code: "AAPL" }, { name: "模拟美股 ETF", code: "AAPLU" }];
  await page.route("**/api/us-stock-lookup", route => route.fulfill({ json: matches }));
  await page.goto("/review");
  const input = page.locator('input[role="combobox"]');
  const results = page.getByRole("dialog", { name: "股票搜索结果与操作" });
  await input.fill("AAPL");
  async function selection(target) {
    for (const action of ["查看个股", "＋ 添加自选"]) {
      const control = button(results, action + " " + target);
      await expect(control).toBeVisible();
      await expect(control).toContainText(target, { useInnerText: true });
    }
  }
  await selection("AAPL · 证券类型待核验");
  await input.press("ArrowDown");
  await selection("AAPLU · ETF");
  await input.press("ArrowUp");
  await selection("AAPL · 证券类型待核验");
  await input.press("Escape");
  await expect(results).toHaveCount(0);
  await expect(input).toHaveValue("AAPL");
  await input.clear();
  await input.fill("AAPL");
  await expect(results).toBeVisible();
  await input.press("ArrowDown");
  await selection("AAPLU · ETF");
  await input.press("Enter");
  await expect(page).toHaveURL(url => url.searchParams.get("stock") === "US:AAPLU");
});

test("02-01 / 06-01 从候选逆向键盘移动，主板筛选保留原策略且可撤销", async ({ page, scans }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.route("**/api/screener**", route => route.fulfill({ json: scans.partial }));
  await page.goto("/screener");
  const results = page.locator("#candidate-results");
  await button(page, "专业模式").click();
  await button(page, "查看 12 只候选").click();
  await expect(results).toBeFocused();
  const focused = page.locator("main :focus");
  const controls = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Shift+Tab");
    await expect.poll(() => focused.evaluate(node => {
      const label = node.closest("label") ?? node;
      const box = label.getBoundingClientRect();
      const tabs = document.querySelector("#screener-tab-candidates").closest("nav");
      const center = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return box.top >= tabs.getBoundingClientRect().bottom && box.bottom <= innerHeight && label.contains(center);
    })).toBe(true);
    const type = await focused.evaluate(node => node.getAttribute("role") || node.type || node.tagName);
    controls.push(type);
    if (type === "combobox") {
      await page.keyboard.press("Enter");
      const list = page.getByRole("listbox");
      await expect(list).toBeVisible();
      await expect.poll(async () => {
        const from = await focused.boundingBox();
        const to = await list.boundingBox();
        return Math.min(Math.abs(from.y + from.height - to.y), Math.abs(to.y + to.height - from.y));
      }).toBeLessThan(9);
      await page.keyboard.press("Escape");
    }
  }
  expect(controls.filter(type => type === "checkbox")).toHaveLength(3);
  expect(controls.filter(type => type === "combobox")).toHaveLength(2);
  const strategies = page.getByRole("group", { name: "选股策略" });
  const rows = results.locator("tr[data-candidate-key]");
  for (const [label, original, narrowed] of [[/精选/, 12, 3], [/昨日涨停/, 7, 7]]) {
    const active = button(strategies, label);
    await active.click();
    await expect(rows).toHaveCount(original);
    await button(page, "仅沪深主板").click();
    await expect(active).toHaveAttribute("aria-pressed", "true");
    await expect(rows).toHaveCount(narrowed);
    await button(results, "撤销上次更改").click();
    await expect(button(page, "全部板块")).toHaveAttribute("aria-pressed", "true");
    await expect(active).toHaveAttribute("aria-pressed", "true");
    await expect(rows).toHaveCount(original);
  }
});

test("01-01 / 05-03 / 06-03 / 07-02 样本范围随排名吸顶，全页取齐也不等于全市场评分", async ({ page, scans }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  let batch = scans.partial;
  await page.route("**/api/screener**", route => route.fulfill({ json: batch }));
  await page.goto("/screener");
  const jump = button(page, "查看 12 只候选");
  await expect(jump).toBeVisible();
  await button(page, "简洁模式").click();
  const results = page.locator("#candidate-results");
  const header = results.locator(":scope > header");
  const rows = results.locator("tr[data-candidate-key]");
  await expect(rows.first().getByText("样本1", { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(rows.first().getByText(/^风险 \d+$/).first()).toBeInViewport({ ratio: 1 });
  await jump.click();
  await expect(results).toBeFocused();
  for (const rank of [1, 2, 8]) {
    const row = rows.nth(rank - 1);
    if (rank > 1) await row.evaluate(node => node.scrollIntoView({ block: "center" }));
    await expect(row.getByText("已评样本第 " + rank, { exact: true })).toBeInViewport();
    await expect(header).toBeInViewport({ ratio: 1 });
    await expect(header).toContainText(/部分结果.*报价 199\/5,?586.*已评 34\/199.*筛后候选 12.*缺 54 页/);
    await expect.poll(() => header.evaluate(node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + 3));
    })).toBe(true);
  }
  batch = scans.complete;
  await button(page, /刷新/).first().click();
  const coverage = header.getByRole("progressbar", { name: "已读报价评分覆盖率" });
  await expect(coverage).toHaveAttribute("value", "36");
  await expect(coverage).toHaveAttribute("max", "5579");
  await expect(header).toContainText(/已评 36\/5,?579.*0\.6%/);
  await expect(header).not.toContainText("缺 54 页");
});

function dailyHistory() {
  const last = "2026-12-31";
  const dates = [...previousEquitySessions("CN", last, 119).reverse(), last];
  return [
    "#META,股票代码=600519,股票名称=模拟沪股,价格口径=前复权,市场=CN,币种=CNY,成交数据级别=日K聚合,采集时间=" + now,
    ...dates.map(date => "#DAY,交易日期=" + date + ",前复权因子=1"),
    "交易日期,成交时间,数据序号,股票代码,股票名称,原始成交价格(元),前复权成交价格(元),成交量(股),数据级别",
    ...dates.flatMap((date, index) => ["09:30:00", "10:30:00", "14:00:00", "15:00:00"].map((time, i) => {
      const price = 1449 + index + [-1, -2, 1, 0][i];
      return [date, time, i + 1, "600519", "模拟沪股", price, price, 10000, "日K聚合"].join(",");
    })),
  ].join("\n");
}

test("05-02 / 09-06 / 07-04 手机 120 根日 K 的 KDJ 阈值、刻度间距与键盘读数", async ({ page }) => {
  await page.setViewportSize(phone);
  await page.route("**/api/local-stock-data", route => route.request().postDataJSON().code === "600519"
    ? route.fulfill({ body: dailyHistory(), contentType: "text/csv" }) : route.fallback());
  await page.goto("/?stock=600519&tab=market");
  await button(page, "120日").click();
  const chart = page.locator(".market-chart-frame canvas");
  await expect(chart).toHaveAccessibleName(/显示第 1 到 120 根/);
  // Inspect only the last paint on this canvas. Record CSS-pixel coordinates,
  // leaving the browser's real rendering methods and other charts intact.
  await chart.evaluate(canvas => {
    const ctx = canvas.getContext("2d");
    const { clearRect, fillText, lineTo } = ctx;
    ctx.clearRect = function (...args) {
      canvas.axis = { labels: [], lines: [] };
      return clearRect.apply(this, args);
    };
    ctx.fillText = function (text, x, y, ...args) {
      if (/^(100|80|20|0)$/.test(text)) canvas.axis.labels.push({ text, y });
      return fillText.call(this, text, x, y, ...args);
    };
    ctx.lineTo = function (x, y) {
      if (this.getLineDash().length) canvas.axis.lines.push(y);
      return lineTo.call(this, x, y);
    };
  });
  await button(page, "KDJ").click();
  await expect.poll(() => chart.evaluate(canvas => canvas.axis?.labels.length)).toBeGreaterThanOrEqual(2);
  const { labels, lines } = await chart.evaluate(canvas => canvas.axis);
  for (const value of ["80", "20"]) {
    const label = labels.find(item => item.text === value);
    expect(label).toBeDefined();
    expect(lines.some(y => Math.abs(y - label.y) <= 4)).toBe(true);
  }
  labels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) expect(labels[i].y - labels[i - 1].y).toBeGreaterThanOrEqual(14);
  const metrics = page.locator("#chart-oscillator-readings");
  await chart.press("End");
  await chart.press("ArrowLeft");
  await expect(metrics).toHaveAccessibleName(/2026-12-30 KDJ\(9,3,3\)/);
  await expect(metrics.locator("[data-metric] b")).toHaveText([/\d/, /\d/, /\d/]);
  await chart.press("Home");
  await expect(metrics.locator("[data-metric] b")).toHaveText(["—", "—", "—"]);
  await button(page, "RSI").click();
  await expect(button(page, "RSI")).toHaveAttribute("aria-pressed", "true");
  await chart.press("End");
  await expect(metrics).toHaveAccessibleName(/2026-12-31 RSI\(14\)/);
  await expect(metrics.locator("[data-metric] b")).toHaveText(/\d/);
  await button(page, "专业视图").click();
  await button(page, "综合").click();
  await button(page, "全屏研究图表").click();
  const full = page.getByRole("dialog", { name: "全屏研究图表" });
  await expect(full.locator(":scope > header")).toContainText(/600519.*日/);
  await expect(button(full, "指标")).toBeInViewport({ ratio: 1 });
  const canvas = full.locator(".market-chart-frame canvas");
  await expect(canvas).toBeInViewport({ ratio: 1 });
  expect((await canvas.boundingBox()).height).toBeGreaterThanOrEqual(360);
  await button(full, "退出全屏").click();
  await expect(full).toHaveCount(0);
  await expect(chart).toHaveAccessibleName(/显示第 1 到 120 根/);
  await expect(button(page, "RSI")).toHaveAttribute("aria-pressed", "true");
});

test("07-01 / 05-09 窄屏双股透视在初始位置可读全额，配置抽屉不改分组", async ({ page }) => {
  const grid = page.getByRole("region", { name: "成交透视表" });
  const table = grid.locator("regular-table");
  const source = grid.getByText("模拟 · 元 · 主动买入", { exact: true });
  async function visibleCell(selector, text) {
    const cell = table.locator("tbody " + selector).filter({ hasText: text }).first();
    await expect(cell).toBeVisible();
    await expect.poll(() => cell.evaluate(node => {
      const grid = node.closest("regular-table").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      const value = range.getBoundingClientRect();
      const cell = node.getBoundingClientRect();
      return value.width > 0 && value.left >= Math.max(grid.left, cell.left, 0) - 1
        && value.right <= Math.min(grid.right, cell.right, innerWidth) + 1;
    })).toBe(true);
  }
  for (const width of [320, 390]) {
    await page.setViewportSize({ ...phone, width });
    await page.goto("/trade-pivot?demo=1");
    await button(page, "多股对照").click();
    await expect(source).toBeVisible();
    await visibleCell("td", "401,650,400.00");
    await button(grid, "分组与筛选").click();
    const settings = grid.locator("perspective-viewer #settings_panel");
    await expect(settings).toBeVisible();
    const frame = await grid.locator("perspective-viewer").boundingBox();
    await expect.poll(async () => (await settings.boundingBox()).width).toBeGreaterThan(frame.width * 0.9);
    await button(grid, "收起配置").click();
    await expect(settings).toBeHidden();
    await table.evaluate(node => node.scrollIntoView({ block: "center" }));
    await expect(table).toHaveJSProperty("scrollLeft", 0);
    await visibleCell("th", "000001");
    await visibleCell("th", "2026-12-22");
    await visibleCell("td", "226,678,400.00");
    await table.evaluate(node => node.scrollIntoView({ block: "start" }));
    await expect(source).toBeInViewport({ ratio: 1 });
    await button(grid, "主动卖出").click();
    await visibleCell("td", "259,144,200.00");
    await expect(grid).toContainText("模拟 · 元 · 主动卖出");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test("03-09 / 05-01 全球四个页签可访问，暂停两个轮询周期，恢复只刷新一次", async ({ page, context }) => {
  let requests = 0;
  await context.clock.install({ time: new Date(now) });
  await page.route("**/api/global-indexes", route => {
    requests++;
    return route.fallback();
  });
  await page.goto("/global-markets");
  const status = page.locator(".global-heading-status");
  const tab = name => page.getByRole("tab", { name });
  await expect(button(page, "暂停更新")).toBeEnabled();
  for (const name of ["市场概览", "区域行情", "指数趋势", "市场地图"]) {
    await tab(name).click();
    await expect(tab(name)).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: "全球市场" })).toBeVisible();
    if (name === "区域行情") {
      await expect(page.locator("#quote-ftse")).toContainText("10,000");
      await expect(page.locator("#us-indexes")).toContainText("美股核心指数");
    }
  }
  const london = page.locator('[data-map-id="ftse"] a');
  await expect(london).toContainText("+0.01%");
  await button(page, "暂停更新").click();
  await expect(status).toContainText(/已暂停.*可能过期/);
  const stamp = await status.locator("small").innerText();
  const snapshot = await london.innerText();
  // Off-hours polling has a five-minute upper bound. Advance twice so each
  // interval could independently issue a request.
  for (let i = 0; i < 2; i++) {
    await context.clock.fastForward(301_000);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(london).toHaveText(snapshot, { useInnerText: true });
    await expect(status.locator("small")).toHaveText(stamp);
    await expect(tab("市场地图")).toHaveAttribute("aria-selected", "true");
    expect(requests).toBe(1);
  }
  const resumed = page.waitForResponse("**/api/global-indexes");
  await button(page, "恢复更新").click();
  await (await resumed).finished();
  await expect(button(page, "刷新行情")).toBeEnabled();
  await expect(tab("市场地图")).toHaveAttribute("aria-selected", "true");
  await expect(status).not.toContainText("已暂停");
  expect(requests).toBe(2);
});

test("10-03 / 10-05 缺财报保留同日基准，缓存来源与模型权重在概率旁可读", async ({ page }) => {
  await page.goto("/?stock=600519&tab=overview");
  const refresh = button(page, "刷新");
  const coverage = page.getByRole("progressbar", { name: "评分证据覆盖率" });
  await expect(coverage).toBeVisible();
  await expect(refresh).toBeEnabled();
  const initial = Number(await coverage.getAttribute("value"));
  await page.route("**/api/local-stock-financials", route => route.abort("internetdisconnected"));
  await refresh.click();
  const comparison = page.getByRole("status", { name: "同日评分对照" });
  await expect(comparison).toContainText("本次缺少上次可用的财务证据");
  await expect(comparison).toContainText("覆盖 " + initial + "%");
  expect(Number(await coverage.getAttribute("value"))).toBeLessThan(initial);
  await page.getByRole("tab", { name: "模型与风险" }).click();
  const summary = page.locator(".next-day-trust-summary");
  await expect(summary).toContainText("日 K 已加载");
  for (const endpoint of ["local-stock-data", "local-stock-news", "realtime-market"]) {
    await page.route("**/api/" + endpoint, route => route.abort("internetdisconnected"));
  }
  await refresh.click();
  const inputs = summary.locator(".prediction-inputs");
  await expect(inputs).toContainText(/日 K 只读缓存.*模型切片 2026-12-31.*新闻只读缓存.*实时特征.*财务未取得/);
  await summary.evaluate(node => node.scrollIntoView({ block: "center" }));
  await expect(inputs).toBeInViewport({ ratio: 1 });
  await expect(summary).toContainText(/个股滚动验证.*准确率.*滚动基准/);
  await expect(summary).toContainText(/实际权重.*个股 ML.*跨股面板/);
});
