import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { renderToStaticMarkup as html } from "react-dom/server";
import ts from "typescript";
import * as security from "../app/lib/security.ts";
import * as earnings from "../app/lib/portfolioEarnings.ts";
import * as holdings from "../app/lib/holdings.ts";
import * as holdingTrades from "../app/lib/holdingTrades.ts";
import * as reconciliation from "../app/lib/holdingReconciliation.ts";
import * as formatting from "../app/features/portfolio/formatting.ts";
import * as evidence from "../app/features/portfolio/holdingRowEvidence.ts";
import * as quoteEvidence from "../app/lib/quoteEvidence.ts";
import * as signalCsv from "../app/features/portfolio/holdingSignalCsv.ts";
import * as priceMonitor from "../app/lib/priceMonitor.ts";

const require = createRequire(import.meta.url);
const imports = { security, portfolioEarnings: earnings, holdings, holdingTrades, TradeFields: { default: () => null }, holdingReconciliation: reconciliation,
  AppSelect: { AppSelect: "app-select", SelectOption: "select-option" },
  formatting, holdingRowEvidence: evidence, quoteEvidence, holdingSignalCsv: signalCsv };

// Run the actual components with local state only, without opening an account or polling upstream.
function fixture(path, members = "", overrides = {}, environment = {}) {
  const source = readFileSync(new URL(`../app/${path}.tsx`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source + members, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const state = [];
  let cursor;
  const hooks = {
    useState(initial) {
      const at = cursor++;
      if (!(at in state)) state[at] = typeof initial === "function" ? initial() : initial;
      return [state[at], value => { state[at] = typeof value === "function" ? value(state[at]) : value; }];
    },
    useMemo: fn => fn(), useRef: current => ({ current }), useEffect: fn => fn(),
    useSyncExternalStore: (_, snapshot) => snapshot(),
  };
  const exports = {};
  vm.runInNewContext(compiled, { ...environment, exports, require(name) {
    if (name === "react") return hooks;
    if (name === "react/jsx-runtime") return require(name);
    if (name.endsWith(".css")) return { default: new Proxy({}, { get: (_, key) => key }) };
    const key = name.split("/").at(-1);
    return overrides[key] ?? imports[key] ?? {};
  } });
  return { ...exports, render(props, component = exports.default) { cursor = 0; return component(props); } };
}

const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const control = (node, label) => nodes(node).find(element => element.props["aria-label"] === label).props;
const updatedAt = "2026-12-18T16:00:00Z";
const cn = { code: "000001", name: "样本甲", shares: 100, cost: 10, updatedAt };
const us = { code: "ABC", market: "US", name: "样本乙", shares: 25, cost: 0.4951, updatedAt };

test("unit prices retain sub-cent precision without changing monetary totals", () => {
  const { formatUnitPrice, formatCurrency } = formatting;
  assert.equal(formatUnitPrice(0.4778, "USD"), "$0.4778");
  assert.equal(formatUnitPrice(0.000012), "0.000012");
  assert.notEqual(formatUnitPrice(0.0000002), "0.00");
  assert.equal(formatUnitPrice(2.335, "CNY"), "¥2.335");
  assert.equal(formatCurrency(0.4778, "USD"), "$0.48");
  for (const value of [null, undefined, NaN, Infinity, 0, -1]) assert.equal(formatUnitPrice(value), "—");
});

test("the position card shows known cost during a quote outage and identifies draft estimates", () => {
  const card = fixture("components/HoldingProfitCard");
  const render = currentPrice => card.render({ code: "ABC", name: us.name, holding: us, currency: "USD", currentPrice });
  for (const missing of [null, 0, NaN]) {
    const markup = html(render(missing));
    assert.match(markup, /估值报价 未取得/);
    assert.match(markup, /持仓市值 <b>—<\/b>/);
    assert.match(markup, /投入成本 <b>.*12\.38<\/b>/);
    assert.doesNotMatch(markup, /−100\.00%|-100\.00%/);
  }
  const current = render(0.4778);
  assert.match(html(current), /估值报价 \$0\.4778/);
  assert.equal(control(current, "平均成本").step, "any");
  const save = tree => nodes(tree).find(item => item.props.children === "保存持仓").props;
  assert.ok(save(current).disabled, "unchanged balances must not refresh the position timestamp");
  control(current, "平均成本").onChange({ target: { value: "0.4001" } });
  assert.equal(save(render(0.4778)).disabled, false);
  assert.match(html(render(0.4778)), /未保存试算.*投入成本 <b>.*10\.00<\/b>/);
});

test("the monitoring table scopes signals and data issues by market, retains the portfolio denominator and refuses blocked valuations", () => {
  const monitor = fixture("features/portfolio/PositionMonitor", "\nexport { MonitorTable };");
  const feed = { state: "ready", label: "已更新" };
  const sample = { market: "CN", levels: {}, feeds: { quote: feed, daily: feed, minute: feed }, reason: "暂无信号" };
  const opened = [];
  const props = {
    stocks: [cn, us], sync: { holdings: { "000001": cn, "US:ABC": us } }, open: key => opened.push(key),
    evidence: {
      "000001": { ...sample, latest: { side: "B", score: 3, time: "11:03", date: "2026-12-18" } },
      "US:ABC": { ...sample, market: "US", feeds: { ...sample.feeds, minute: { state: "failed", label: "分钟 K 失败" } } },
    },
    quotes: { "000001": { price: 12.34, priceReview: { valuationBlocked: true } }, "US:ABC": { price: 0.4778 } },
  };
  const render = () => monitor.render(props, monitor.MonitorTable);
  const filter = (label, value) => control(render(), label).onChange({ target: { value } });
  assert.match(html(render()), /显示 2 \/ 2 只持仓/);
  assert.doesNotMatch(html(render()), /12\.34/);
  filter("监控状态", "signal");
  assert.match(html(render()), /显示 1 \/ 2 只持仓.*样本甲.*B3/);
  assert.doesNotMatch(html(render()), /样本乙/);
  filter("监控市场", "US");
  assert.match(html(render()), /显示 0 \/ 2 只持仓.*没有持仓匹配/);
  filter("监控状态", "data");
  assert.match(html(render()), /样本乙.*\$0\.4778.*分钟 K 失败/);
  nodes(render()).find(node => node.props.title === us.name).props.onClick();
  assert.deepEqual(opened, ["US:ABC"]);
  nodes(render()).find(node => node.props.children === "清除监控筛选").props.onClick();
  assert.match(html(render()), /显示 2 \/ 2 只持仓/);
});

test("the price monitor pauses both automatic and manual writes while the position identity is unresolved", () => {
  const writes = [];
  const raw = JSON.stringify({ "position:US:ABC": { role: "position", above: 0.5112, history: [] } });
  const monitor = fixture("features/portfolio/PriceMonitors", "", {
    accountStorage: {
      accountStorage: { getItem: () => raw, setItem: (...args) => writes.push(args) },
      getAccountStorageKeyError: () => null, getAccountStorageStatus: () => ({ userId: "test" }),
      isAccountStorageKeyPending: () => false,
    },
    priceMonitor: { ...priceMonitor, nextMonitor: rule => ({ ...rule }), monitorState: () => "达到加仓观察价" },
  });
  const render = paused => monitor.render({ stocks: [us], quotes: {}, positions: true, userId: "test", paused, holdings: { "US:ABC": us } });
  const waiting = render(true);
  assert.equal(control(waiting, "监控证券").disabled, true);
  assert.doesNotMatch(html(waiting), /达到加仓观察价/);
  assert.match(html(waiting), /暂停/);
  const actions = nodes(waiting).filter(node => node.type === "button");
  assert.equal(actions.length, 2);
  assert.ok(actions.every(action => action.props.disabled));
  nodes(waiting).find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  assert.equal(writes.length, 0);
  const active = render(false);
  assert.equal(control(active, "监控证券").disabled, false);
  assert.match(html(active), /达到加仓观察价/);
  assert.match(html(active), /USD/);
  assert.equal(writes.length, 1);
});

test("a partial ledger cannot be described as a confirmed position count or restored over", () => {
  const receipt = fixture("features/portfolio/HoldingSyncReceipt");
  const render = invalidBook => receipt.render({ sync: {
    invalidBook, holdings: { "US:ABC": us }, removed: cn, rows: [], rejected: [], confirmedCount: 2, pending: false, undoPending: false,
  } });
  const button = (tree, label) => nodes(tree).find(item => item.type === "button" && item.props.children === label).props;
  const damaged = render(true);
  assert.match(html(damaged), /账户持仓异常.*仅可读取 1 只.*已阻止覆盖/);
  assert.doesNotMatch(html(damaged), /服务端已确认/);
  assert.ok(button(damaged, "撤销清空持仓").disabled);
  assert.equal(button(damaged, "核对服务器").disabled, false);
  const ready = render(false);
  assert.match(html(ready), /服务端已确认 2 只持仓/);
  assert.equal(button(ready, "撤销清空持仓").disabled, false);
});

test("hiding matched CSV rows keeps opt-in updates intact and adding to watchlist reveals every row", () => {
  const preview = fixture("features/portfolio/HoldingImportPreview");
  const csv = holdings.parseHoldingsCsv("股票代码,股票名称,持股数量,平均成本价\n000001,样本甲,100,10\nABC,样本乙,50,0.4951\n", updatedAt);
  const render = () => preview.render({ csv, holdings: { "000001": cn, "US:ABC": us }, watchlist: [], revision: 2 });
  const checkbox = label => {
    const parent = nodes(render()).find(item => item.type === "label" && html(item).includes(label));
    return nodes(parent).find(item => item.type === "input").props;
  };
  checkbox("隐藏 1 条一致记录").onChange({ target: { checked: true } });
  assert.doesNotMatch(html(render()), /一致 · 000001/);
  assert.match(html(render()), /显示文件有效行 1 \/ 2/);
  assert.equal(checkbox("更新 · US:ABC").checked, false);
  checkbox("更新 · US:ABC").onChange();
  assert.match(html(render()), /确认更新 US:ABC/);
  checkbox("同时加入自选").onChange({ target: { checked: true } });
  assert.ok(checkbox("一致 · 000001").checked);
  assert.ok(checkbox("更新 · US:ABC").checked);
  assert.ok(checkbox("隐藏 1 条一致记录").disabled);
  assert.equal(checkbox("确认更新 US:ABC").checked, false);
});

test("balance import preview retains confirmed trades and the shared editor requires a verified opening for a legacy balance", () => {
  const day = "2026-12-29", updatedAt = day + "T06:00:00Z";
  const prior = { ...cn, updatedAt, trades: [{ date: day, side: "buy", before: 0, shares: 100, price: 10, priorCost: 0 }] };
  const csv = holdings.parseHoldingsCsv("code,name,shares,cost\n000001,样本甲,300,12", updatedAt);
  const preview = fixture("features/portfolio/HoldingImportPreview");
  const rendered = html(preview.render({ csv, holdings: { "000001": prior }, watchlist: [], revision: 2 }));
  assert.match(rendered, /保留 1 笔成交/);
  assert.match(rendered, /股数差待解释/);
  assert.doesNotMatch(rendered, /原成交流水将移除/);
  const editor = fixture("components/TradeFields");
  let value = { mode: "balance", date: "2026-12-30" };
  const render = holding => editor.render({ holding, value, onChange: next => { value = next; } });
  const position = { ...cn, updatedAt, origin: "csv", shares: 800 };
  const first = render(position);
  assert.match(html(first), /补录余额已含的成交/);
  control(first, "记录类型").onChange({ target: { value: "included" } });
  assert.equal(value.date, day);
  assert.match(html(render(position)), /确认隔夜股数.*隔夜每股成本/);
  value.openingShares = "600";
  assert.match(html(render(position)), /请核实买入 200 股.*保存后仍为 800 股/);
  const pending = reconciliation.reconcileHoldings(csv, { "000001": prior }, []).changes.updates["000001"];
  assert.match(html(render(pending)), /待核对原余额 100 股.*请核实买入 200 股/);
  assert.doesNotMatch(html(render(pending)), /确认隔夜股数/);
});

test("the earnings disclosure separates the formula, coverage, verification and trading assumptions", () => {
  const calendar = fixture("components/PortfolioEarnings");
  const tree = calendar.render({ holdings: {}, recorder: { current: {}, history: { days: [] }, now: new Date("2026-01-07T03:00:00Z") } });
  const method = nodes(tree).find(node => node.type === "details" && node.props.className === "method");
  const markup = html(method);
  assert.match(markup, /<summary>统计口径与记录范围<\/summary>/);
  assert.equal((markup.match(/<dt>/g) ?? []).length, 4);
  for (const term of ["隔夜股数", "日收益 =", "不进行汇率换算", "暂估金额不计入收益日历", "未扣手续费和税费"]) assert.ok(markup.includes(term));
});

test("month buttons cross year boundaries, compare one currency and reset a stale selection", () => {
  const calendar = fixture("components/PortfolioEarnings");
  const row = (date, profit, currency = "CNY") => ({
    date, profit, currency, observedAt: date + "T07:30:00Z", positions: 1, priced: 1,
    status: profit == null ? "incomplete_quotes" : "estimated", openingValue: 100,
  });
  const days = [row("2025-11-28", null), row("2025-12-31", -100), row("2026-01-05", 50),
    row("2026-01-05", 2, "USD"), row("2026-01-06", 12, "USD")];
  const render = () => calendar.render({
    holdings: {}, recorder: { current: {}, history: { days }, now: new Date("2026-01-07T03:00:00Z") },
  });
  assert.ok(control(render(), "下个月").disabled);
  assert.match(html(render()), /width:25%.*width:50%/);
  assert.equal((html(render()).match(/class="axis"/g) ?? []).length, 2, "an unavailable month must have no zero bar");
  control(render(), "上个月").onClick();
  assert.equal(control(render(), "收益日历月份").value, "2025-12");
  assert.match(html(render()), /2025-12-31 · −¥100\.00/);
  control(render(), "下个月").onClick();
  nodes(render()).find(node => node.props["aria-label"]?.startsWith("2026-01-05，")).props.onClick();
  nodes(render()).find(node => node.props.children === "美股 · USD").props.onClick();
  assert.match(html(render()), /2026-01-06 · \+\$12\.00/);
  assert.doesNotMatch(html(render()), /¥/);
});

test("the calendar links to a delayed conflict and downloads the page history without calling a server", async () => {
  const downloads = [];
  let file;
  let revoked;
  const calendar = fixture("components/PortfolioEarnings", "", {}, {
    Blob, document: { createElement: () => ({ click() { downloads.push([this.download, this.href]); } }) },
    URL: { createObjectURL(blob) { file = blob; return "blob:local"; }, revokeObjectURL(url) { revoked = url; } },
    window: { setTimeout: fn => fn() },
  });
  const issue = {
    currency: "USD", date: "2025-12-31", priceIssue: true, priceIssueReason: "ABC 价格与原始日 K 冲突",
    positions: 1, priced: 0, signature: "US:ABC", status: "incomplete_quotes", profit: null,
    openingValue: null, quoteTime: "", observedAt: "2026-01-06T01:00:00Z",
  };
  const history = { version: 1, days: [issue, { ...issue, currency: "CNY", signature: "000001",
    date: "2026-01-05", observedAt: "2026-01-05T07:30:00Z", priceIssueReason: "早先的冲突" }] };
  const render = (options = {}) => calendar.render({
    holdings: { "000001": cn }, recorder: { current: {}, history, now: new Date("2026-01-06T03:00:00Z"), ...options },
  });
  const button = (node, name) => nodes(node).find(element => element.props.children === name)?.props;
  assert.match(html(render()), /2025-12-31 USD 收益已失效/);
  assert.match(html(render()), /ABC 价格与原始日 K 冲突/);
  button(render(), "查看冲突日快照").onClick();
  assert.equal(control(render(), "收益日历月份").value, "2025-12");
  assert.match(html(render()), /核验原因 · ABC 价格与原始日 K 冲突/);
  assert.ok(!button(render(), "导出页面收益快照"));
  assert.ok(button(render({ capacityWarning: "已用 80%" }), "导出页面收益快照"));
  const blocked = render({ storageError: true, storageWarning: "收益历史格式异常" });
  assert.match(html(blocked), /账户已确认的原始记录请在账户页另行备份/);
  assert.deepEqual(downloads, []);
  button(blocked, "导出页面收益快照").onClick();
  assert.match(downloads[0][0], /页面收益快照.*\.json$/);
  assert.equal(downloads[0][1], "blob:local");
  assert.equal(revoked, "blob:local");
  assert.deepEqual(JSON.parse(await file.text()), history);
  assert.ok(!button(render({ storageError: true, history: { version: 1, days: [] } }), "导出页面收益快照"));
});

test("timeline exports keep exchange dates separate and an absent US series has unknown coverage", () => {
  const { signalExportName, TimelineCoverage } = fixture("features/portfolio/HoldingSignals", "\nexport { signalExportName, TimelineCoverage };");
  const dates = { CN: "2026-12-28", US: "2026-12-24" };
  const filters = { scope: "today", market: "US", stockKey: "", period: "1m" };
  const csv = signalCsv.exportHoldingSignalCsv({ records: [], coverage: [], tradeDates: dates }, filters);
  assert.match(csv, /首次观测（UTC）/);
  assert.doesNotMatch(csv, /本账户首次看到/);
  assert.equal(signalExportName(filters, dates), "持仓信号-US-2026-12-24.csv");
  assert.equal(signalExportName({ ...filters, market: "", stockKey: "US:ABC" }, dates), "持仓信号-US-2026-12-24.csv");
  assert.equal(signalExportName({ ...filters, market: "" }, dates), "持仓信号-CN-2026-12-28_US-2026-12-24.csv");
  assert.equal(signalExportName(filters, { ...dates, US: "" }), "持仓信号-US-交易日待核验.csv");
  assert.equal(signalExportName({ ...filters, scope: "all" }, dates), "持仓信号-全部日期.csv");
  const rendered = html(TimelineCoverage({ filters, stocks: new Map([["US:ABC", us]]), keys: ["000001", "US:ABC"],
    page: { coverage: [{ stockKey: "000001", period: "1m", spans: [{ state: "missing" }] }] } }));
  assert.match(rendered, /存在覆盖未知.*0\/1 组有采集记录.*未取得采集记录/);
  assert.doesNotMatch(rendered, /有未采集时段|分钟 K 未覆盖/);
});

test("a pending earnings date offers balance review and execution preview without creating a trade", async () => {
  const { earningsChecks } = await import("../app/features/portfolio/earningsChecks.ts");
  const executionReconciliation = await import("../app/lib/executionReconciliation.ts");
  const preview = fixture("features/portfolio/ExecutionPreview", "", { executionReconciliation });
  const date = "2026-12-31";
  const now = new Date(date + "T08:00:00Z");
  const balances = {
    [cn.code]: { ...cn, updatedAt: date + "T04:00:00Z", origin: "csv" },
    "600519": { ...cn, code: "600519" }, "US:ABC": us,
  };
  const price = { status: "ready", date, time: "15:00:00", price: 12, previousClose: 11 };
  const quotes = { [cn.code]: price, "600519": { ...price, dailyFetch: "error" } };
  const recorder = { ...earnings.observePortfolioEarnings({ version: 1, days: [] }, balances, quotes, now, 1), now };
  const day = recorder.current.CNY;
  assert.equal(day.profit, null);
  const original = JSON.stringify([balances, recorder]);
  const calendar = fixture("components/PortfolioEarnings");
  const actions = [];
  const review = {
    checksFor: selected => earningsChecks(selected, day, balances, quotes, []),
    openHolding: key => actions.push(["holding", key]),
    openPrice: key => actions.push(["price", key]),
    executions: selectedDay => preview.render({ sync: { revision: 1, holdings: balances, commit: assert.fail }, selectedDay }),
  };
  const render = () => calendar.render({ holdings: balances, recorder, review });
  const tree = render();
  const markup = html(tree);
  assert.match(markup, /000001.*期初股数待核.*核对持仓/);
  assert.match(markup, /600519.*日 K 拉取失败.*查看行情/);
  assert.doesNotMatch(markup, /US:ABC/);
  assert.match(markup, /成交对账.*正在核对 2026-12-31 · CNY/);
  assert.equal(control(tree, "成交 CSV").value, executionReconciliation.executionHeader + "\n");
  for (const label of ["核对持仓", "查看行情"]) nodes(tree).find(node => node.props.children === label).props.onClick();
  assert.deepEqual(actions, [["holding", "000001"], ["price", "600519"]]);
  assert.equal(JSON.stringify([balances, recorder]), original);
  assert.doesNotMatch(html(calendar.render({ holdings: balances, recorder })), /成交对账|核对持仓/);
  assert.deepEqual(review.checksFor({ ...day, signature: "another version" }), []);
  assert.deepEqual(review.checksFor({ ...day, date: "2026-12-30" }), []);
  assert.deepEqual(review.checksFor({ ...day, profit: 0 }), []);
});

test("an incremental fill leaves opening evidence unresolved and other securities keep independent checks", async () => {
  const { earningsChecks } = await import("../app/features/portfolio/earningsChecks.ts");
  const date = "2026-12-31";
  const now = new Date(date + "T08:00:00Z");
  const before = { ...cn, origin: "csv", updatedAt: date + "T04:00:00Z" };
  const fill = { mode: "buy", date };
  const position = { ...before, ...holdingTrades.recordTrade(before, fill, 100, 14, "CN", now) };
  const gap = { ...cn, code: "600519", shares: 200, updatedAt: before.updatedAt,
    balanceChanges: [{ date, before: 100, shares: 200, afterTrades: 0, priorCost: 10, cost: 10 }] };
  const positions = { [position.code]: position, [gap.code]: gap };
  const quote = { status: "ready", date, time: "15:00:00", price: 12, previousClose: 11 };
  const quotes = { [position.code]: quote, [gap.code]: quote };
  const { current: { CNY: day } } = earnings.observePortfolioEarnings({ version: 1, days: [] }, positions, quotes, now, 2);
  assert.equal(day.profit, null);
  const checks = earningsChecks(day, day, positions, quotes, []);
  assert.deepEqual(checks.map(item => item.kind).sort(), ["opening", "trade"]);
  assert.match(checks.find(item => item.key === position.code).reason, /已录成交不能证明原有余额/);
  assert.match(checks.find(item => item.key === gap.code).reason, /净差 \+100 股/);
  const confirmed = { ...position, trades: [{ ...position.trades[0], openingUnverified: undefined, priorBalanceDate: "2026-12-30" }] };
  const next = { ...positions, [position.code]: confirmed };
  const { current: { CNY: revised } } = earnings.observePortfolioEarnings({ version: 1, days: [] }, next, quotes, now, 3);
  assert.equal(revised.profit, null);
  assert.deepEqual(earningsChecks(revised, revised, next, quotes, []).map(item => item.kind), ["trade"]);
});

test("holding preview separates provider identity from file matching and never submits unresolved names", async () => {
  const preview = fixture("features/portfolio/HoldingImportPreview", "", {}, { AbortController });
  const csv = holdings.parseHoldingsCsv("code,name,shares,cost\n600000,样本乙,100,10\nXYZ,样本甲,20,5", updatedAt, true);
  const commits = [];
  const render = () => preview.render({
    csv, holdings: {}, watchlist: [], revision: 3, busy: false, pending: false,
    lookupName: async stock => stock.code === "600000" ? "样本甲" : "样本乙",
    onCommit: async (changes, file) => commits.push({ changes, file }),
  });
  const button = text => nodes(render()).find(node => node.type === "button" && html(node).includes(text)).props;
  const check = text => {
    const label = nodes(render()).find(node => node.type === "label" && html(node).includes(text));
    nodes(label).find(node => node.type === "input").props.onChange();
  };
  check("新增 · 600000");
  check("新增 · US:XYZ");
  assert.match(html(render()), /正在核对名称/);
  await new Promise(resolve => setImmediate(resolve));
  const conflicts = html(render());
  assert.match(conflicts, /名称冲突 2/);
  assert.match(conflicts, /参考名称为 样本甲/);
  assert.match(conflicts, /参考名称为 样本乙/);
  assert.ok(button("无待提交变更").disabled);
  button("600000 改用参考名称").onClick();
  assert.ok(button("确认导入").disabled);
  button("US:XYZ 已核实").onClick();
  assert.equal(button("确认导入").disabled, false);
  button("确认导入").onClick();
  assert.equal(commits.length, 1);
  assert.equal(commits[0].changes.updates["600000"].name, "样本甲");
  assert.equal(commits[0].file.holdings["US:XYZ"].name, "样本甲");
  assert.equal(csv.holdings["600000"].name, "样本乙", "the original evidence stays unchanged");
});

test("conflicting balances offer both physical rows without a default and preserve the explicit choice through reconciliation", () => {
  const preview = fixture("features/portfolio/HoldingImportPreview");
  const csv = holdings.parseHoldingsCsv('code,name,shares,cost\nXYZ,"样本\n乙",100,8\nXYZ,样本乙,200,9', updatedAt, true);
  const commits = [];
  const render = () => preview.render({ csv, holdings: {}, watchlist: [], revision: 1,
    pending: false, busy: false, onCommit: async changes => commits.push(changes) });
  const first = render();
  const radios = nodes(first).filter(node => node.props.type === "radio");
  assert.deepEqual(radios.map(node => node.props.checked), [false, false]);
  assert.match(html(first), /第 2 行 样本\n乙 · 100 股 × 8 USD.*第 4 行 样本乙 · 200 股 × 9 USD/);
  assert.match(html(first), /此代码不写入持仓或自选/);
  radios[1].props.onChange();
  const consent = nodes(render()).find(node => node.type === "label" && html(node).includes("确认仅提交已选项"));
  nodes(consent).find(node => node.type === "input").props.onChange({ target: { checked: true } });
  const submit = nodes(render()).find(node => node.type === "button" && html(node).includes("确认导入"));
  assert.equal(submit.props.disabled, false);
  submit.props.onClick();
  assert.equal(commits[0].updates["US:XYZ"].shares, 200);
  assert.equal(commits[0].updates["US:XYZ"].cost, 9);
  assert.match(commits[0].rejected[0], /第 2 行 US:XYZ 重复，已选择第 4 行/);
});

test("manual holding entry rejects exponent prices before trial valuation and saving", () => {
  const card = fixture("components/HoldingProfitCard");
  const saved = [];
  const render = () => card.render({ code: us.code, name: us.name, holding: us, currency: "USD",
    currentPrice: 105, onSave: (...args) => saved.push(args) });
  const submit = () => nodes(render()).find(node => node.props.children === "保存持仓").props.onClick();
  control(render(), "平均成本").onChange({ target: { value: "1e2" } });
  assert.match(html(render()), /投入成本 <b>—<\/b>.*1e2 改为 100/);
  submit();
  assert.equal(saved.length, 0);
  control(render(), "平均成本").onChange({ target: { value: "100" } });
  submit();
  assert.equal(saved[0][1], 100);
});

test("earnings address survives reload and traversal across the Shanghai and New York month boundary", () => {
  const window = { location: new URL("https://example.test/?view=earnings&other=kept"),
    history: { state: { key: "account-tab" }, pushState(state, _, url) { assert.equal(state.key, "account-tab"); window.location = url; } },
    dispatchEvent() {},
  };
  const mount = () => fixture("components/PortfolioEarnings", "", { workspaceNavigation: { workspaceNavigationEvent: "navigate" } }, { URL, window, Event });
  let calendar = mount();
  const now = new Date("2026-12-31T16:30:00Z");
  const render = () => calendar.render({ holdings: {}, recorder: { now, current: {}, history: { days: [] } } });
  const month = () => control(render(), "收益日历月份").value;
  const click = label => nodes(render()).find(node => node.props.children === label).props.onClick();
  assert.equal(month(), "2027-01");
  click("美股 · USD");
  assert.equal(month(), "2026-12");
  control(render(), "上个月").onClick();
  const previous = window.location;
  assert.equal(previous.searchParams.get("other"), "kept");
  assert.equal(previous.searchParams.get("earningsMarket"), "US");
  assert.equal(previous.searchParams.get("earningsMonth"), "2026-11");
  calendar = mount();
  assert.equal(month(), "2026-11");
  assert.match(html(render()), /美东时间 · 美元/);
  click("本月");
  const after = window.location;
  assert.equal(month(), "2026-12");
  window.location = previous;
  assert.equal(month(), "2026-11");
  window.location = after;
  assert.equal(month(), "2026-12");
  click("A 股 · CNY");
  assert.equal(month(), "2027-01");
  assert.match(html(render()), /北京时间 · 人民币/);
});

test("an empty earnings month reports no amount while lifetime close totals and the latest snapshot remain dated", () => {
  const calendar = fixture("components/PortfolioEarnings");
  const now = new Date("2026-12-31T08:00:00Z");
  const days = [{ currency: "CNY", date: "2026-12-31", observedAt: now.toISOString(),
    positions: 1, priced: 1, status: "estimated", profit: 1, openingValue: 15679999,
    holdingsRevision: 2, attribution: "balance", closeVerified: true }];
  const render = () => calendar.render({ holdings: {}, recorder: { now, current: {}, history: { days } } });
  control(render(), "上个月").onClick();
  const markup = html(render());
  assert.match(markup, /最新快照 · 2026-12-31.*涨幅不足 0.01%/);
  assert.match(markup, /2026-11 正式收盘<\/span><strong[^>]*>—<\/strong><small>0 日/);
  assert.match(markup, /全历史累计 · CNY.*正式收盘 \+¥1\.00 · 1 日 · 截至 2026-12-31/);
  assert.doesNotMatch(markup, /0 日 · 累计收盘/);
});

test("verified close cards use the same quote precision as positions and retain the full original cost", () => {
  const card = fixture("components/ResearchEvidenceCard");
  const evidence = {
    close: { title: "常规收盘核对", status: "checked", result: "2026-12-31 · 1568.000 CNY", rows: [] },
    valuation: { title: "PB", status: "unavailable", result: "未核验", rows: [] },
  };
  const markup = html(card.render({ evidence, closeQuote: { date: "2026-12-31", price: 1568 }, currency: "CNY" }));
  assert.match(markup, /2026-12-31 · ¥1,568\.00/);
  assert.equal(formatting.formatHoldingCost(1567.9999, "CNY"), "¥1,567.9999");
  assert.equal(formatting.formatHoldingCost(100.12345, "USD"), "$100.12345");
  assert.equal(evidence.close.result, "2026-12-31 · 1568.000 CNY", "the exported evidence keeps its raw format");
});
