import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as comparison from "../app/lib/financialComparison.ts";
import { validMarketDay } from "../app/lib/cnMarketValidation.ts";
import { buildFinancialAnalysis } from "../app/lib/financialAnalysis.ts";
import { createRequestDeadline } from "../app/lib/requestDeadline.ts";
import { emptyFinancialDataset } from "../app/lib/financials.ts";

const require = createRequire(import.meta.url);
const dashboard = readFileSync(new URL("../app/components/FinancialDashboard.tsx", import.meta.url), "utf8");
const chart = readFileSync(new URL("../app/components/FinancialChart.tsx", import.meta.url), "utf8");
const transpile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const compiled = transpile(dashboard + "\nexport { FinancialMatrix, PeerComparisonPanel, tableRows, expandedSeries, formatTableValue, metricUnit };");
const chartCompiled = transpile(chart);
const nodes = node => Array.isArray(node) ? node.flatMap(nodes)
  : node?.props ? [node, ...nodes(node.props.children)] : [];
const text = node => Array.isArray(node) ? node.map(text).join("")
  : node?.props ? text(node.props.children) : typeof node === "number" || typeof node === "string" ? String(node) : "";
const flush = () => new Promise(resolve => setImmediate(resolve));
const dataset = code => {
  const income = { result: { data: [{
    REPORT_DATE: "2026-09-30", TOTAL_OPERATE_INCOME: 120, PARENT_NETPROFIT: 24,
    NOTICE_DATE: "2026-10-22",
  }] } };
  const analysis = buildFinancialAnalysis({ income });
  return { ...emptyFinancialDataset(), code, name: code, analysis };
};

function harness({ fetch, timeout, range, browser } = {}) {
  let cursor;
  const state = [];
  const effects = [];
  const react = {
    memo: value => value,
    useMemo: fn => fn(),
    useState(initial) {
      const key = cursor++;
      if (!(key in state)) state[key] = initial === "8q" && range ? range : initial;
      return [state[key], value => { state[key] = typeof value === "function" ? value(state[key]) : value; }];
    },
    useRef(initial) {
      const key = cursor++;
      return state[key] ??= { current: initial };
    },
    useEffect(effect) { effects[cursor++] ??= effect; },
  };
  const imports = {
    react,
    "../hooks/useWorkspaceView": { useWorkspaceView: () => ["summary", () => {}] },
    "../lib/financialComparison": comparison,
    "../lib/cnMarketValidation": { validMarketDay },
    "../lib/financialNavigation": {},
    "../lib/workspaceNavigation": {},
    "../lib/requestDeadline": { createRequestDeadline(parent, ms) {
      assert.equal(ms, 15_000);
      return createRequestDeadline(parent, timeout ?? ms);
    } },
    "./WorkspaceTabs": { WorkspacePanel: "section", WorkspaceTabs: "nav" },
    "./AppSelect": { AppSelect: "AppSelect", SelectOption: "SelectOption" },
    "./AppearanceProvider": { useAppearance: () => ({ appearance: "light" }) },
  };
  const load = code => {
    const exports = {};
    vm.runInNewContext(code, { ...browser, exports, Error, fetch, require(name) {
      if (name.endsWith(".module.css")) return { default: {} };
      return imports[name] ?? require(name);
    } });
    return exports;
  };
  const chartModule = load(chartCompiled);
  imports["./FinancialChart"] = chartModule;
  const helpers = load(compiled);
  return {
    ...helpers, chart: chartModule.default, effects,
    render(component, props) {
      cursor = 0;
      return component(props);
    },
  };
}

test("a missing annual report cannot be replaced with a quarterly report", () => {
  const ui = harness({ range: "5y" });
  const view = ui.render(ui.default, { dataset: dataset("000001"), load: { phase: "success" } });
  assert.match(text(view), /未覆盖完整年报/);
  assert.doesNotMatch(text(view), /估值快照/);
  assert.ok(!nodes(view).some(element => element.type === ui.PeerComparisonPanel));
});

test("D01 · the matrix and annual CSV distinguish the two statement lines, source, date and denominator", async () => {
  const day = "2025-12-31";
  const data = dataset("600519");
  data.fetchedAt = "2026-12-15T04:05:06Z";
  data.analysis = buildFinancialAnalysis({ income: { result: { data: [{
    REPORT_DATE: day, NOTICE_DATE: "2026-04-17", TOTAL_OPERATE_INCOME: 172054171890.91, OPERATE_INCOME: 168838102514.79,
  }] } } });
  const downloads = [];
  const ui = harness({ range: "5y", browser: { Blob,
    URL: { createObjectURL: blob => downloads.push(blob), revokeObjectURL() {} },
    document: { createElement: () => ({ click() {} }) },
  } });
  const view = () => nodes(ui.render(ui.default, { dataset: data, load: { phase: "success" } }));
  const click = name => view().find(node => node.type === "button" && text(node) === name).props.onClick();
  click("展开矩阵");
  assert.match(text(view().find(node => node.type === "table")), /营业总收入.*1,720\.5 亿.*营业收入.*1,688\.4 亿/);
  click("导出所见表格 CSV");
  click("导出原始数值 CSV");
  const [seen, raw] = await Promise.all(downloads.map(item => item.text()));
  assert.match(seen, /基准 营业总收入.*\n"营业总收入","1,720\.5 亿"\n"营业收入","1,688\.4 亿"/);
  assert.match(raw, /"营业总收入","172054171890.91","CNY","CNY","2025-12-31","2026-04-17","2025","4","cumulative","totalRevenue","TOTAL_OPERATE_INCOME".*2026-12-15T04:05:06Z/);
  assert.match(raw, /"营业收入","168838102514.79".*"operatingRevenue","OPERATE_INCOME","营业总收入","TOTAL_OPERATE_INCOME"/);
});

test("D01 · fields stay independent through changes, rolling periods and missing statements", () => {
  const wrap = data => ({ result: { data } });
  const rows = ["03-31", "06-30", "09-30", "12-31"].map((suffix, i) => ({
    REPORT_DATE: "2025-" + suffix, TOTAL_OPERATE_INCOME: 11 * (i + 1), OPERATE_INCOME: 10 * (i + 1),
  }));
  const [all] = buildFinancialAnalysis({ income: wrap(rows) }).periods;
  assert.equal(all.single.totalRevenue, 11);
  assert.equal(all.single.operatingRevenue, 10);
  assert.equal(all.ttm.totalRevenue, 44);
  assert.equal(all.ttm.operatingRevenue, 40);
  delete rows[0].OPERATE_INCOME;
  delete rows[1].TOTAL_OPERATE_INCOME;
  const [end,, operating, total] = buildFinancialAnalysis({ income: wrap(rows) }).periods;
  assert.equal(total.single.operatingRevenue, null);
  assert.equal(operating.cumulative.totalRevenue, null);
  assert.equal(operating.cumulative.revenue, 20);
  assert.equal(operating.single.revenue, null);
  assert.equal(operating.cumulativeQoQ.revenue, null);
  assert.equal(end.ttm.revenue, null);
  const [headline] = buildFinancialAnalysis({ income: wrap([{ REPORT_DATE: rows[0].REPORT_DATE }]),
    indicators: wrap([{ REPORT_DATE: rows[0].REPORT_DATE, TOTALOPERATEREVE: 0 }]) }).periods;
  assert.equal(headline.single.totalRevenue, 0);
  assert.equal(headline.single.operatingRevenue, null);
  assert.equal(headline.revenueBasis.single.totalField, "TOTALOPERATEREVE");
});

test("all four conclusions disclose the same fiscal basis before opening a supporting chart or snapshot", () => {
  const data = dataset("000001");
  const reports = Array.from({ length: 11 }, (_, index) => {
    const year = Math.floor(index / 4);
    const q = index % 4 + 1;
    return {
      REPORT_DATE: (2023 + year) + "-" + ["03-31", "06-30", "09-30", "12-31"][q - 1],
      TOTAL_OPERATE_INCOME: q * (100 + 10 * year), OPERATE_COST: q * 40,
      PARENT_NETPROFIT: q * (30 + 2 * year), DEDUCT_PARENT_NETPROFIT: q * (20 + year),
      NETCASH_OPERATE: q * 24, ACCOUNTS_RECE: year ? 20 : 40, CONTRACT_LIAB: year ? 120 : 100,
    };
  });
  const sheet = { result: { data: reports } };
  data.analysis = buildFinancialAnalysis({ income: sheet, cashflow: sheet, balance: sheet });
  data.snapshot.asOfDate = "2025-12-22";
  data.snapshot.peTtm = 23.86;
  let focused;
  const ui = harness({ browser: {
    requestAnimationFrame: callback => callback(),
    document: { getElementById: id => ({ focus() { focused = id; }, scrollIntoView() {} }) },
  } });
  const view = () => nodes(ui.render(ui.default, { dataset: data, load: { phase: "success" } }));
  const select = (label, value) => view().find(node => node.props.label === label).props.onChange(value);
  const panel = () => view().find(node => node.props.id === "finance-conclusion-evidence");
  const click = label => nodes(panel()).find(node => node.type === "button" && text(node) === label).props.onClick();
  const show = id => {
    view().find(node => node.props.id === id + "-proof").props.onClick();
    assert.equal(focused, "finance-conclusion-evidence");
    assert.equal(panel().props.hidden, false);
    return text(panel());
  };
  select("图表与明细", "qoq");
  for (const period of ["5y", "10y"]) {
    select("周期", period);
    const income = show("finance-income");
    assert.match(income, /累计.*2024-12-31.*2023-12-31.*营业总收入同比 \+10\.00%.*440\.00 元.*400\.00 元.*扣非净利润同比 \+5\.00%/);
    assert.match(show("finance-cash"), /毛利率同比 \+3\.64 个百分点.*现金含量 0\.75×.*经营现金流 96\.00 元.*归母净利润 128\.00 元/);
    assert.match(show("finance-assets"), /期末余额.*应收账款同比 -50\.00%.*20\.00 元.*40\.00 元.*合同负债同比 \+20\.00%/);
    assert.match(show("finance-valuation"), /PE TTM 23\.86×.*估值快照 2025-12-22.*TTM 盈利截至 2024-12-31.*TTM 归母净利润同比/);
    assert.equal(view().find(node => node.props.label === "图表与明细").props.value, "qoq");
    click("查看估值快照");
    assert.equal(focused, "finance-valuation");
  }
  select("周期", "12q");
  select("口径", "ttm");
  assert.match(show("finance-income"), /TTM.*2025-09-30.*2024-09-30.*营业总收入同比 \+9\.30%.*470\.00 元.*430\.00 元/);
  click("查看趋势图");
  assert.equal(focused, "finance-income");
  assert.equal(view().find(node => node.props.label === "图表与明细").props.value, "yoy");
  select("周期", "8q");
  select("图表利润", "parentNetProfit");
  select("口径", "single");
  assert.match(text(panel()), /单季度.*120\.00 元.*110\.00 元.*归母净利润同比/);
  select("口径", "cumulative");
  assert.match(text(panel()), /累计.*360\.00 元.*330\.00 元/);
  click("收起依据");
  assert.equal(panel().props.hidden, true);
  assert.equal(focused, "finance-income-proof");
});

test("conclusion details distinguish missing fiscal periods, zero bases and nonpositive profit", () => {
  const data = dataset("000001");
  const ui = harness({ browser: { requestAnimationFrame() {} } });
  const view = () => nodes(ui.render(ui.default, { dataset: data, load: { phase: "success" }, currency: "USD" }));
  const show = id => {
    view().find(node => node.props.id === id + "-proof").props.onClick();
    return text(view().find(node => node.props.id === "finance-conclusion-evidence"));
  };
  assert.match(show("finance-income"), /缺少同季报告.*可比数据不足/);
  const current = data.analysis.periods[0];
  current.single.parentNetProfit = -10;
  current.balance.accountsReceivable = 22;
  const prior = structuredClone(current);
  prior.reportDate = "2025-09-30";
  prior.fiscalYear--;
  prior.balance.accountsReceivable = 0;
  data.analysis.periods.push(prior);
  assert.match(show("finance-assets"), /22\.00 美元.*0\.00 美元.*同期基数为零/);
  assert.match(show("finance-cash"), /现金含量 —.*净利润不为正/);
});

test("incomplete debt shows the known subtotal, keeps exports blank and never triggers expansion", () => {
  const ui = harness();
  const wrap = data => ({ result: { data } });
  const dates = ["2024-03-31", "2025-03-31"];
  const current = dataset("000001");
  const render = () => text(ui.render(ui.default, { dataset: current, load: { phase: "success" } }));
  const sample = (priorLong, currentRevenue = 100) => buildFinancialAnalysis({
    income: wrap(dates.map((REPORT_DATE, i) => ({
      REPORT_DATE, TOTAL_OPERATE_INCOME: i ? currentRevenue : 100, PARENT_NETPROFIT: 10,
    }))),
    balance: wrap(dates.map((REPORT_DATE, i) => ({
      REPORT_DATE, SHORT_LOAN: 10, LONG_LOAN: i ? 80 : priorLong, MONETARYFUNDS: 50,
      BOND_PAYABLE: 0, NONCURRENT_LIAB_1YEAR: 0, LEASE_LIAB: 0,
    }))),
  });
  current.analysis = sample(null);
  const incomplete = render();
  assert.match(incomplete, /去年同期分项不全，债务同比留空/);
  assert.match(incomplete, /已知小计 10 元/);
  assert.match(incomplete, /长期借款 本期未列值/);
  assert.doesNotMatch(incomplete, /债务扩张/);
  const [latest, old] = current.analysis.periods;
  for (const row of ui.tableRows.filter(item => ["interestBearingDebt", "netDebt"].includes(item.key))) {
    assert.equal(ui.formatTableValue(row, latest, "single", "yoy", "CNY"), "—");
    assert.equal(comparison.numericFinancialRows([old], "single", "CNY", [row])[1][1], "");
  }
  current.analysis = sample(0);
  assert.match(render(), /债务扩张/);
  for (const period of current.analysis.periods) delete period.debtCoverage;
  const legacy = render();
  assert.match(legacy, /旧数据缺少分项记录/);
  assert.doesNotMatch(legacy, /债务扩张/);
  current.analysis = sample(80, 40);
  assert.doesNotMatch(render(), /债务扩张/);
});

test("changing a peer aborts the old request, hides stale results and rejects mismatched securities", async () => {
  const requests = [];
  const ui = harness({ fetch: (_, options) => new Promise(resolve => {
    requests.push({ signal: options.signal, resolve: code => resolve({ ok: true, json: async () => dataset(code) }) });
  }) });
  const current = dataset("000001");
  const render = () => ui.render(ui.PeerComparisonPanel, { dataset: current, currency: "CNY" });
  const change = value => nodes(render()).find(item => item.type === "input").props.onChange({ target: { value } });
  const submit = () => nodes(render()).find(item => item.type === "form").props.onSubmit({ preventDefault() {} });
  change("600001");
  submit();
  submit();
  await flush();
  assert.equal(requests.length, 1);
  change("600002");
  assert.equal(requests[0].signal.aborted, true);
  submit();
  await flush();
  requests[1].resolve("600002");
  await flush();
  requests[0].resolve("600001");
  await flush();
  assert.match(text(render()), /600002 已就绪/);
  assert.doesNotMatch(text(render()), /600001/);
  change("600003");
  assert.doesNotMatch(text(render()), /600002/);
  submit();
  await flush();
  requests[2].resolve("600002");
  await flush();
  assert.match(text(render()), /代码不匹配/);
  assert.ok(!nodes(render()).some(element => element.type === "table"));
});

test("an unresponsive peer response body releases the form at the deadline", async () => {
  const ui = harness({ timeout: 10, fetch: async () => ({ ok: true, json: () => new Promise(() => {}) }) });
  const render = () => ui.render(ui.PeerComparisonPanel, { dataset: dataset("AAPL"), currency: "USD" });
  nodes(render()).find(item => item.type === "input").props.onChange({ target: { value: "msft" } });
  nodes(render()).find(item => item.type === "form").props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.match(text(render()), /请求超时/);
  assert.equal(nodes(render()).find(item => item.type === "button").props.disabled, false);
});

test("matrix, visible CSV cells and expanded charts agree on the selected basis and unit", () => {
  const ui = harness();
  const period = dataset("000001").analysis.periods[0];
  Object.assign(period.single, { revenue: 200, operatingCashFlow: -12, cashCoverage: 1.2, grossMargin: 14 });
  Object.assign(period.singleYoY, { revenue: -32, grossMargin: 2.25, cashCoverage: -0.2 });
  Object.assign(period.balance, { inventory: 18, totalAssets: 300, inventoryDays: 45 });
  Object.assign(period.balanceQoQ, { inventoryDays: -3, debtAssetRatio: 1.5, currentRatio: -1.4 });
  const compare = (key, mode, value, unit, formatted) => {
    const row = ui.tableRows.find(row => row.key === key);
    assert.equal(ui.expandedSeries(row, [period], "single", mode).values[0], value);
    assert.equal(ui.metricUnit(row, mode, "CNY"), unit);
    assert.equal(ui.formatTableValue(row, period, "single", mode, "CNY"), formatted);
  };
  compare("revenue", "yoy", -32, "%", "-32.00%");
  compare("grossMargin", "yoy", 2.25, "个百分点", "+2.25 个百分点");
  compare("cashCoverage", "yoy", -0.2, "倍", "-0.20 倍");
  compare("currentRatio", "qoq", -1.4, "倍", "-1.40 倍");
  compare("inventoryDays", "qoq", -3, "天", "-3.00 天");
  compare("debtAssetRatio", "qoq", 1.5, "个百分点", "+1.50 个百分点");
  compare("inventory", "ratio", 6, "%", "6.00%");
  compare("inventoryDays", "ratio", 45, "天", "45.0 天");
  compare("operatingCashFlow", "ratio", -6, "%", "-6.00%");
  compare("revenue", "ratio", 100, "%", "100.00%");
  for (const missing of [null, 0]) {
    period.single.revenue = missing;
    period.balance.totalAssets = missing;
    compare("revenue", "ratio", null, "%", "—");
    compare("operatingCashFlow", "ratio", null, "%", "—");
    compare("inventory", "ratio", null, "%", "—");
  }
});

test("financial chart follows the selected period, distinguishes zero from missing and uses each axis unit", () => {
  const ui = harness();
  const props = {
    labels: ["FY25 Q1", "FY25 Q2", "FY25 Q3"],
    series: [
      { label: "营业收入", key: "revenue", kind: "bar", values: [0, 1_200_000, null] },
      { label: "同比", key: "yoy", kind: "line", values: [null, -6.8, 0], axis: "right" },
    ],
    leftUnit: "USD", rightUnit: "%", ariaLabel: "收入",
  };
  const render = () => ui.render(ui.chart, props);
  const readout = () => text(nodes(render()).find(item => item.type === "dl"));
  assert.equal(readout(), "营业收入—同比0.00%");
  nodes(render()).find(item => item.type === "AppSelect").props.onChange({ target: { value: "FY25 Q2" } });
  assert.equal(readout(), "营业收入$1,200,000.00同比-6.80%");
  nodes(render()).find(item => item.type === "canvas").props.onPointerDown({
    currentTarget: { getBoundingClientRect: () => ({ left: 10, width: 480 }) }, clientX: 80,
  });
  assert.equal(readout(), "营业收入$0.00同比—");
  props.series.forEach(item => item.values.fill(null));
  assert.match(text(render()), /没有可绘制/);
  assert.ok(!nodes(render()).some(item => item.type === "canvas"));
});

test("financial chart taps inspect periods but scrolling, cancellation and pinching preserve the selection", () => {
  const ui = harness();
  const canvas = () => nodes(ui.render(ui.chart, {
    labels: ["Q1", "Q2", "Q3", "Q4"], ariaLabel: "收入",
    series: [{ key: "sales", label: "收入", kind: "bar", values: [10, 20, 30, 40] }],
  })).find(item => item.type === "canvas").props;
  const touch = { pointerId: 1, isPrimary: true, pointerType: "touch", clientX: 81, clientY: 124,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 390 }) } };
  const other = { ...touch, pointerId: 2, isPrimary: false };
  const verify = label => assert.ok(canvas()["aria-label"].includes(label));
  canvas().onPointerDown(touch);
  verify("Q4");
  canvas().onPointerCancel(touch);
  canvas().onPointerUp(touch);
  verify("Q4");
  canvas().onPointerDown(touch);
  canvas().onPointerMove({ ...touch, clientY: 20 });
  canvas().onPointerUp(touch);
  verify("Q4");
  canvas().onPointerDown(touch);
  canvas().onPointerDown(other);
  canvas().onPointerUp(other);
  canvas().onPointerUp(touch);
  verify("Q4");
  canvas().onPointerDown(touch);
  canvas().onLostPointerCapture(touch);
  canvas().onPointerUp(touch);
  verify("Q4");
  canvas().onPointerDown(touch);
  canvas().onPointerUp({ ...touch, clientY: 127 });
  verify("Q1");
  canvas().onPointerMove({ ...touch, pointerType: "mouse", clientX: 260 });
  verify("Q3");
});

test("financial charts support keyboard period selection and stop at both ends", () => {
  const ui = harness();
  const render = () => ui.render(ui.chart, {
    labels: ["Q1", "Q2", "Q3"], leftUnit: "%", ariaLabel: "毛利率",
    series: [{ label: "毛利率", kind: "line", key: "margin", values: [null, 0, 23] }],
  });
  const canvas = () => nodes(render()).find(item => item.type === "canvas").props;
  assert.equal(canvas().tabIndex, 0);
  for (const [key, value] of [["Home", "—"], ["ArrowLeft", "—"], ["ArrowRight", "0.00%"], ["End", "23.00%"], ["ArrowRight", "23.00%"]]) {
    let prevented = false;
    canvas().onKeyDown({ key, preventDefault() { prevented = true; } });
    assert.ok(prevented);
    assert.equal(text(nodes(render()).find(item => item.type === "dl")), "毛利率" + value);
  }
  canvas().onKeyDown({ key: "ArrowLeft", metaKey: true, preventDefault: assert.fail });
  assert.match(canvas()["aria-label"], /Q3/);
});

test("DuPont TTM uses the same fiscal quarter last year, never the last displayed quarter or a one-sided average", () => {
  const dates = ["2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31"];
  const wrap = data => ({ result: { data } });
  const income = wrap(dates.map((REPORT_DATE, i) => ({
    REPORT_DATE, TOTAL_OPERATE_INCOME: (i % 4 + 1) * 100, PARENT_NETPROFIT: (i % 4 + 1) * 10,
  })));
  const balanceRows = dates.map((REPORT_DATE, i) => ({
    REPORT_DATE, TOTAL_PARENT_EQUITY: [100, 110, 120, 150, 300][i], TOTAL_ASSETS: [400, 410, 420, 450, 800][i],
  }));
  for (const [rows, expected] of [[balanceRows, "20.00%"], [balanceRows.slice(1), "—"]]) {
    const ui = harness();
    const analysis = buildFinancialAnalysis({ income, balance: wrap(rows) });
    const view = ui.render(ui.default, { dataset: { ...dataset("000001"), analysis }, load: { phase: "success" } });
    const duPont = nodes(view).find(node => node.props.label === "杜邦ROE");
    assert.equal(duPont.props.value, expected);
  }
});

test("a single sparse period does not imply healthy results, zero historical growth or a need to repair profit", () => {
  const ui = harness();
  const current = dataset("000001");
  current.snapshot.peTtm = 20;
  const view = ui.render(ui.default, { dataset: current, load: { phase: "success" } });
  assert.doesNotMatch(text(view), /暂无高置信度异常|盈利修复|已连续 0\/0/);
  assert.match(text(view), /可比数据不足/);
});

test("annual view anchors quality, comparisons and conclusions to Q4, ignoring later quarters and gaps", () => {
  const ui = harness({ range: "5y" });
  const current = dataset("000001");
  const reportDates = ["2026-03-31", "2025-12-31", "2025-06-30", "2025-03-31"];
  current.analysis.periods = reportDates.map((reportDate, index) => {
    const period = structuredClone(current.analysis.periods[0]);
    period.fiscalYear = Number(reportDate.slice(0, 4));
    period.quarter = Number(reportDate.slice(5, 7)) / 3;
    period.reportDate = reportDate;
    period.periodLabel = String(period.fiscalYear) + "Q" + period.quarter;
    period.single.grossMargin = 20 + index;
    period.singleYoY.revenue = index ? 15 : 80;
    period.cumulativeYoY.revenue = index ? -1.2 : 40;
    period.cumulativeYoY.parentNetProfit = index ? -4.58 : 99;
    period.singleYoY.parentNetProfit = index ? 8 : -5;
    period.singleYoY.operatingCashFlow = 45;
    return period;
  });
  current.analysis.latestReportDate = reportDates[0];
  const view = ui.render(ui.default, { dataset: current, load: { phase: "success" } });
  const signals = text(nodes(view).find(item => item.props.id === "finance-signals"));
  const conclusions = text(nodes(view).find(item => item.props.id === "finance-conclusion"));
  assert.match(signals, /2025-12-31/);
  assert.doesNotMatch(signals, /2026-03-31|毛利率连续回落/);
  assert.match(conclusions, /2025Q4 累计营收同比 -1\.20%，归母净利润同比 -4\.58%/);
  assert.doesNotMatch(conclusions, /2026-03-31|连续 [234] 个季度/);
  assert.equal(nodes(view).find(item => item.props.label === "现金含量（净利>0）").props.deltaUnit, "倍");
});

test("peer responses with invalid comparison dates, reversed periods or non-numeric metrics fail closed", async () => {
  for (const mutate of [
    item => { item.analysis.periods[0].reportDate = "2026-02-30"; },
    item => { item.analysis.periods[0].noticeDate = "2026-07-01"; },
    item => { item.analysis.periods[0].ttm.roe = "9.7"; },
    item => { item.snapshot.peTtm = "unknown"; },
    item => { item.analysis.periods.push(structuredClone(item.analysis.periods[0])); },
    item => { item.analysis.periods.push({ ...item.analysis.periods[0], reportDate: "2026-12-31", noticeDate: "" }); },
  ]) {
    const peer = dataset("600001");
    mutate(peer);
    const ui = harness({ fetch: async () => ({ ok: true, json: async () => peer }) });
    const render = () => ui.render(ui.PeerComparisonPanel, { dataset: dataset("000001"), currency: "CNY" });
    nodes(render()).find(item => item.type === "input").props.onChange({ target: { value: "600001" } });
    nodes(render()).find(item => item.type === "form").props.onSubmit({ preventDefault() {} });
    await flush();
    assert.match(text(render()), /同业财报结构不完整/);
    assert.ok(!nodes(render()).some(item => item.type === "table"));
  }
});

test("collapsed financial details expose both exports and keep the conclusion on single-quarter results", () => {
  const ui = harness();
  const props = { dataset: dataset("000001"), load: { phase: "success" }, currency: "CNY" };
  const view = () => nodes(ui.render(ui.default, props));
  const select = (label, value) => view().find(node => node.props.label === label).props.onChange(value);
  const details = () => nodes(view().find(node => node.props.id === "finance-detail"));
  const toggle = () => details().filter(node => node.props["aria-controls"] === "finance-detail-content");
  const exports = () => details().filter(node => node.type === "button" && text(node).startsWith("导出")).map(text);
  select("口径", "ttm");
  select("图表与明细", "yoy");
  assert.equal(toggle().length, 1);
  assert.equal(toggle()[0].props["aria-expanded"], false);
  assert.deepEqual(exports(), ["导出所见表格 CSV", "导出原始数值 CSV"]);
  assert.equal(details().some(node => node.type === "table"), false);
  assert.match(text(view().find(node => node.props.id === "finance-export-basis")), /TTM · 同比 · CNY/);
  assert.match(text(view().find(node => node.props.id === "finance-raw-basis")), /原始数值按TTM和期末值/);
  assert.match(text(view().find(node => node.type === "h4" && /财报结论/.test(text(node)))), /TTM/);
  toggle()[0].props.onClick();
  assert.equal(toggle()[0].props["aria-expanded"], true);
  assert.ok(details().some(node => node.type === "table" && /TTM · 同比/.test(node.props["aria-label"])));
  assert.deepEqual(exports(), ["导出所见表格 CSV", "导出原始数值 CSV"]);
});

test("a wide financial matrix opens at the latest report and respects manual navigation on resize", () => {
  let resize;
  let scroll;
  let observed = 0;
  const listeners = new Set();
  const ui = harness({ browser: {
    ResizeObserver: class {
      constructor(fn) { resize = fn; }
      observe() { observed++; }
      disconnect() { observed = 0; }
    },
  } });
  const view = () => nodes(ui.render(ui.FinancialMatrix, { first: "24Q1", last: "24Q2" }));
  let left = 0;
  const pane = {
    clientWidth: 0, scrollWidth: 900, firstElementChild: {},
    get scrollLeft() { return left; },
    set scrollLeft(value) { left = Math.min(this.scrollWidth - this.clientWidth, value); },
    addEventListener(name, fn) { assert.equal(name, "scroll"); listeners.add(fn); scroll = fn; },
    removeEventListener(name, fn) { listeners.delete(fn); },
  };
  view().find(node => node.props.id === "finance-matrix").props.ref.current = pane;
  const cleanup = ui.effects.find(Boolean)();
  const controls = () => view().filter(node => node.props["aria-controls"] === "finance-matrix");
  assert.equal(observed, 2);
  resize();
  assert.equal(left, 0);
  pane.clientWidth = 300;
  resize();
  assert.equal(left, 600);
  assert.equal(controls()[1].props["aria-disabled"], true);
  controls()[0].props.onClick();
  scroll();
  assert.equal(left, 0);
  pane.scrollLeft = 180;
  scroll();
  pane.clientWidth = 360;
  resize();
  assert.equal(left, 180);
  controls()[1].props.onClick();
  scroll();
  assert.equal(left, 540);
  pane.scrollWidth = 980;
  resize();
  assert.equal(left, 620);
  pane.clientWidth = pane.scrollWidth;
  resize();
  assert.equal(controls().length, 0);
  cleanup();
  assert.equal(observed, 0);
  assert.equal(listeners.size, 0);
});

test("closing a financial trend restores the selected row after the chart leaves the layout", () => {
  const frames = [];
  const focused = [];
  let top = 476;
  const element = id => ({
    getBoundingClientRect: () => ({ top }),
    getClientRects: () => [{ top }],
    offsetHeight: 44,
    focus: options => {
      assert.equal(options.preventScroll, true);
      focused.push(id);
    },
    scrollIntoView: options => assert.equal(options.inline, "nearest"),
  });
  const ui = harness({ browser: {
    requestAnimationFrame: fn => frames.push(fn),
    document: { getElementById: element },
    window: { innerHeight: 790, scrollBy: options => { top -= options.top; } },
  } });
  const props = { dataset: dataset("000001"), load: { phase: "success" } };
  props.dataset.analysis.periods[0].single.totalRevenue = 120;
  const view = () => nodes(ui.render(ui.default, props));
  const matrix = () => view().find(node => node.props["aria-controls"] === "finance-detail-content");
  const trend = () => view().find(node => node.props.id === "finance-metric-trend");
  matrix().props.onClick();
  const metric = view().find(node => node.type === "button" && node.props.id?.startsWith("finance-metric-") && !node.props.disabled);
  metric.props.onClick({ currentTarget: element(metric.props.id) });
  assert.equal(trend().props.role, "group");
  frames.shift()();
  nodes(trend()).find(node => node.type === "button").props.onClick();
  assert.equal(trend(), undefined);
  assert.deepEqual(focused, ["finance-metric-trend"]);
  top = 110;
  frames.shift()();
  assert.deepEqual(focused, ["finance-metric-trend", metric.props.id]);
  assert.equal(top, 476);
  assert.equal(matrix().props["aria-expanded"], true);
});

test("D01 · old Chinese revenue without a source field keeps its value but no asserted statement identity", () => {
  const data = dataset("600519");
  const period = data.analysis.periods[0];
  delete period.revenueBasis;
  period.single = { revenue: 123 };
  const ui = harness();
  const view = () => nodes(ui.render(ui.default, { dataset: data, load: { phase: "success" } }));
  view().find(node => node.props["aria-controls"] === "finance-detail-content").props.onClick();
  assert.match(text(view().find(node => node.type === "table")), /营收（原字段未记录）.*123 元/);
  const [heading, row] = comparison.numericFinancialRows([period], "single", "CNY", [ui.tableRows[0]]);
  assert.deepEqual(row.slice(0, 2), ["营收（口径缺失）", "123"]);
  assert.equal(row[heading.indexOf("收入原字段")], "");
});

test("financial axes suppress floating-point noise while preserving real changes, units and bar baselines", () => {
  const exports = {};
  vm.runInNewContext(transpile(chart + "\nexport { rangeFor, formatAxis };"), { exports, require: () => ({}) });
  const { rangeFor, formatAxis } = exports;
  const axis = (values, unit = "%", kind = "line") => {
    const { min, max } = rangeFor([{ kind, values }]);
    assert.ok(Number.isFinite(min) && Number.isFinite(max) && min < max);
    const step = (max - min) / 4;
    const ticks = Array.from({ length: 5 }, (_, i) => formatAxis(max - i * step, unit, step));
    assert.equal(new Set(ticks).size, 5, ticks.join(" / "));
    return { min, max, ticks, y: value => 144 * (max - value) / (max - min) };
  };
  // One ULP at 60%, on the 144px plot used by the expanded matrix.
  const adjacent = 60 + 2 ** -47;
  const flat = axis([60, null, adjacent, 60]);
  assert.ok(flat.min <= 60 && flat.max >= adjacent);
  assert.ok(Math.abs(flat.y(60) - flat.y(adjacent)) < 0.5);
  for (const value of [0, 1e-15, -1e-15]) {
    const { min, max } = axis([value, value]);
    assert.ok(min < value && value < max);
  }
  for (const [low, high] of [[60.01, 60.03], [-60.03, -60.01]]) {
    const { min, max, ticks, y } = axis([low, null, high]);
    assert.ok(min <= low && max >= high && y(low) > y(high));
    assert.ok(ticks.every(label => label.endsWith("%")));
    assert.ok(ticks.every((label, i) => i === 0 || parseFloat(label) < parseFloat(ticks[i - 1])));
    const complete = axis([low, high]);
    assert.equal(min, complete.min);
    assert.equal(max, complete.max);
  }
  assert.ok(axis([6_001_000_000, 6_003_000_000], "元").ticks.every(label => label.endsWith("亿")));
  assert.ok(axis([2_100_000_000, 2_120_000_000], "USD").ticks.every(label => label.startsWith("$") && label.endsWith("B")));
  axis([2_100_000_000, 2_100_000_001], "USD");
  axis([60, 60.0000000001]);
  const empty = axis([null, null]);
  assert.deepEqual([empty.min, empty.max], [0, 1]);
  for (const values of [[5, 6], [-6, -5], [-1, 1], [0, 0]]) {
    const { min, max } = axis(values, "元", "bar");
    assert.ok(min <= Math.min(0, ...values) && max >= Math.max(0, ...values));
  }
});

test("02-09 · profit difference shows cent precision in ten-thousands before rounding, following the selected basis", () => {
  const ui = harness();
  const data = dataset("600519");
  const latest = data.analysis.periods[0];
  Object.assign(latest.single, { parentNetProfit: 19952400123.82, deductNetProfit: 19862471500.39, nonRecurringProfit: 89928623.43 });
  Object.assign(latest.cumulative, { parentNetProfit: 350000, deductNetProfit: 250000 });
  Object.assign(latest.ttm, { parentNetProfit: 400000, deductNetProfit: 450000 });
  const view = () => nodes(ui.render(ui.default, { dataset: data, load: { phase: "success" } }));
  const proof = () => text(view().find(node => node.props.label === "扣非净利润"));
  const select = mode => view().find(node => node.props.label === "口径").props.onChange(mode);
  assert.match(proof(), /核对差额.*单季度.*万元.*1,995,240\.012382.*− 扣非净利润 1,986,247\.150039.*8,992\.86 万元.*尾差/);
  select("cumulative");
  assert.match(proof(), /累计.*35\.000000.*25\.000000.*10\.00 万元/);
  select("ttm");
  assert.match(proof(), /TTM.*40\.000000.*45\.000000.*-5\.00 万元/);
  latest.ttm.parentNetProfit = null;
  assert.match(proof(), /缺少同口径/);
});

test("05-06 · highlighting either line or restoring the legend preserves selected margin and gap", () => {
  const ui = harness();
  const render = () => ui.render(ui.chart, {
    labels: ["26Q3", "26Q4"], ariaLabel: "盈利能力", leftUnit: "%",
    series: [
      { key: "net-margin", label: "归母净利率", kind: "line", values: [47.1, 38] },
      { key: "deduct-margin", label: "扣非净利率", kind: "line", values: [46.97, 40] },
    ],
  });
  const legend = label => nodes(render()).find(item => item.type === "button" && text(item) === label);
  nodes(render()).find(item => item.type === "AppSelect").props.onChange({ target: { value: "26Q3" } });
  for (const label of ["归母净利率", "扣非净利率", "恢复全部"]) {
    legend(label).props.onClick();
    assert.equal(legend("归母净利率").props["aria-pressed"], label === "归母净利率");
    assert.equal(legend("扣非净利率").props["aria-pressed"], label === "扣非净利率");
    assert.match(text(render()), /26Q3 · 归母净利率 − 扣非净利率 = 0\.13 个百分点/);
  }
});

test("05-06/07 · drawn bars and zero tick share a baseline, nearby labels are removed and highlights paint last", () => {
  const exports = {};
  vm.runInNewContext(transpile(chart + "\nexport { drawChart };"), {
    exports, require: () => ({}), window: { devicePixelRatio: 2 },
  });
  const labels = [], baselines = [], strokes = [];
  const ctx = new Proxy({
    fillText: (text, x, y) => labels.push({ text, x, y }),
    fillRect: (_x, y, _w, h) => { if (h === 1) baselines.push(y); },
    stroke: () => strokes.push({ color: ctx.strokeStyle, alpha: ctx.globalAlpha }),
    measureText: () => ({ width: 24 }),
  }, { get: (target, key) => target[key] ?? (() => {}) });
  const draw = series => exports.drawChart({ clientWidth: 320, getContext: () => ctx },
    ["26Q2", "26Q3"], series, "%", "%", 230, 1, false, "primary");
  draw([{ kind: "bar", key: "primary", color: "#1243bc", values: [-34, 42] }]);
  const zero = labels.filter(item => item.text === "0%");
  assert.equal(zero.length, 1);
  assert.equal(zero[0].y, baselines[0]);
  assert.ok(labels.filter(item => item.x === zero[0].x && item !== zero[0]).every(item => Math.abs(item.y - zero[0].y) >= 14));
  draw([{ kind: "line", key: "primary", color: "#1243bc", values: [12, 23] },
    { kind: "line", key: "second", color: "#b54321", values: [12, 23] }]);
  assert.ok(strokes.some(item => item.color === "#b54321" && item.alpha === .2));
  assert.equal(strokes.filter(item => item.color === "#1243bc").at(-1).alpha, 1);
  assert.ok(strokes.findIndex(item => item.color === "#b54321") < strokes.findIndex(item => item.color === "#1243bc"));
});

test("05-08 · risk, watch and improvement text and icons have contrasting colors on both themes", () => {
  const css = readFileSync(new URL("../app/components/FinancialDashboard.module.css", import.meta.url), "utf8");
  const luma = hex => hex.slice(1).match(/../g).map((pair, i) => {
    const c = Number.parseInt(pair, 16) / 255;
    return [0.2126, 0.7152, 0.0722][i] * (c > .04045 ? ((c + .055) / 1.055) ** 2.4 : c / 12.92);
  }).reduce((a, b) => a + b);
  for (const tone of ["risk", "watch", "positive"]) {
    const colors = css.split("\n").filter(line => line.includes(".is-" + tone + ") { --signal-ink:"));
    assert.equal(colors.length, 2);
    for (const line of colors) {
      const ink = luma(line.match(/#[0-9a-f]{6}/)[0]);
      const surface = luma(line.includes('data-appearance="dark"') ? "#131f32" : "#f6f8fc");
      assert.ok((Math.max(ink, surface) + .05) / (Math.min(ink, surface) + .05) >= 4.5);
    }
  }
  const ui = harness();
  const data = dataset("000001");
  Object.assign(data.analysis.periods[0].singleYoY, { parentNetProfit: 3, operatingCashFlow: -2, revenue: 2 });
  data.analysis.periods[0].balanceYoY.accountsReceivable = 30;
  const signals = text(ui.render(ui.default, { dataset: data, load: { phase: "success" } }));
  assert.match(signals, /风险 · 利润现金支撑减弱/);
  assert.match(signals, /观察 · 应收压力/);
});
