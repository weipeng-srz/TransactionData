import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import { readTradeIntel } from "../app/api/trade-intel/route.ts";
import { emptyJournal } from "../app/lib/tradingJournal.ts";
import * as intel from "../app/lib/tradeIntel.ts";

const bindings = { TRADE_INTEL_ORIGIN: "http://100.80.0.2:6333", TRADE_INTEL_ACCOUNT: "test-owner" };
const owner = async () => bindings.TRADE_INTEL_ACCOUNT;
const request = (extra = "") => new Request("https://example.test/api/trade-intel" + extra, {
  headers: { cookie: "session=fixture", authorization: "Bearer fixture" },
});
const review = `<div class="dj-review"><strong>继续跟踪 · 条件未满足</strong>
  <small>2026-11-03 16:00:00 北京时间</small><p>尚未公告</p><p>继续等待</p><p>次周核对</p>
  <small>原文 <a href="https://example.invalid">外部链接</a></small><small>备注</small></div>`;
function article(id, category, extra = "") {
  return `<article class="dj-entry" id="${id}">
    <div class="dj-title"><strong>000001 示例</strong><span>${category} · 买入</span><span class="dj-status">继续跟踪</span></div>
    <small>决策时间 2026-11-02 10:00:00 · 当时已知 2026-11-02 09:59:00 · 观测时间 未提供 · 实际录入 2026-11-03 08:00:00（北京时间） · 历史补录</small>
    <p><b>观测/成交价格：</b>CNY 10</p><p><b>原始判断：</b>估值 &lt; 上期 &amp; 关注量能</p>
    <p><b>触发条件：</b>公告发布<br><b>失效条件：</b>指引下调</p><p><b>当时证据：</b>上期公告</p>
    <h4>后续复盘（不覆盖原判断）</h4>${extra}
  </article>`;
}
const page = `<html><body><section class="decision-journal">
  <div class="dj-count"><b>2</b>判断/成交记录</div><div class="dj-count"><b>1</b>追加复盘记录</div>
  <div class="dj-queue"><p>忽略检索队列中的重复项</p></div>
  ${article("a", "用户要求观察", review)}${article("b", "用户确认成交")}
  </section></body></html>`;
const html = (body = page) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });

test("authenticated, explicitly bound journal returns just normalized fields and reads exactly the fixed endpoint", async () => {
  let calls = 0;
  const response = await readTradeIntel(request(), bindings, owner, async (url, init) => {
    calls++;
    assert.equal(url.toString(), bindings.TRADE_INTEL_ORIGIN + "/journal");
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "manual");
    assert.equal(init.cache, "no-store");
    assert.deepEqual(init.headers, { Accept: "text/html" });
    return html();
  });
  assert.equal(calls, 1);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const output = await response.text();
  assert.doesNotMatch(output, /example.invalid|检索队列|CNY 10|<script>|<article|session=fixture/);
  for (const input of [output, page]) {
    const preview = intel.previewTradeIntel(intel.parseTradeIntel(input), emptyJournal(), await owner());
    assert.deepEqual(preview.rows.map(row => row.status), ["new", "readOnly"]);
    const observation = preview.rows[0].entry;
    assert.equal(observation.thesis, "估值 < 上期 & 关注量能");
    assert.equal(observation.date, "2026-11-02");
    assert.match(observation.journal.clocks, /历史补录/);
    assert.match(observation.journal.reviews[0], /尚未公告/);
    assert.throws(() => intel.appendTradeIntel(preview, new Set([1]), emptyJournal(), "test-owner"), /仅能/);
    const state = intel.appendTradeIntel(preview, new Set([0]), emptyJournal(), "test-owner");
    assert.equal(state.entries[0].kind, "observation");
    assert.equal(state.entries[0].reviewDate, "");
    assert.match(state.entries[0].nextAction, /公告发布.*\n.*指引下调/);
    assert.doesNotMatch(JSON.stringify(state), /应当忽略|尚未公告|后续复盘|上期公告|followUps/);
    const after = intel.previewTradeIntel(intel.parseTradeIntel(page.replace("尚未公告", "已公告")), state, await owner());
    assert.equal(after.rows[0].status, "duplicate");
  }
});

test("guest, wrong owner, query overrides and unsafe endpoint configurations cannot contact Trade Intel", async () => {
  let requests = 0;
  const network = async () => { requests++; return html(); };
  assert.equal((await readTradeIntel(request(), bindings, async () => null, network)).status, 401);
  assert.equal((await readTradeIntel(request(), bindings, async () => "someone-else", network)).status, 404);
  assert.equal((await readTradeIntel(request("?url=https://example.invalid"), bindings, owner, network)).status, 400);
  for (const origin of [undefined, "not-a-url", "https://example.invalid", "http://169.254.169.254", "http://100.128.0.1",
    "http://user:password@127.0.0.1", "http://127.0.0.1/journal", "http://10.0.0.1?target=x", "file:///tmp", "http://192.168.0.1#x"]) {
    const response = await readTradeIntel(request(), { ...bindings, TRADE_INTEL_ORIGIN: origin }, owner, network);
    assert.equal(response.status, 404);
  }
  assert.equal(requests, 0);
});

test("redirect, malformed or incomplete source, mismatched currency, invalid UTF-8, cancellation and size limits fail closed", async () => {
  const malformed = [
    new Response(null, { status: 302, headers: { Location: "https://example.invalid" } }),
    new Response(page), html(page.replace("<b>2</b>", "<b>3</b>")), html(page.replace("<b>1</b>", "<b>0</b>")),
    html(page.replace("CNY", "USD")), html(page.slice(0, -10)), html(page.replace("北京时间", "未知时间")),
    html(new Uint8Array([0xff, 0xfe])), html("x".repeat(intel.tradeIntelFileBytes + 1)),
  ];
  for (const source of malformed) {
    const response = await readTradeIntel(request(), bindings, owner, async () => source);
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /示例|尚未公告|100\.80\.0\.2/);
  }
  const controller = new AbortController();
  const pending = readTradeIntel(new Request(request(), { signal: controller.signal }), bindings, owner, () => new Promise(() => {}));
  controller.abort();
  assert.equal((await pending).status, 502);
});

const compiled = ts.transpileModule(readFileSync(new URL("../app/features/review/TradeIntelObservations.tsx", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function panel(fetcher) {
  const slots = [];
  let cursor = 0;
  const hooks = {
    useEffect() {},
    useMemo(fn) { return fn(); },
    useRef(value) { return slots[cursor++] ??= { current: value }; },
    useState(value) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = value;
      return [slots[i], next => { slots[i] = next; }];
    },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, Date, Error, TypeError, TextDecoder, setTimeout, clearTimeout, AbortController, fetch: fetcher,
    require(name) {
      if (name === "react") return hooks;
      if (name === "react/jsx-runtime") return jsxRuntime;
      if (name.endsWith("tradeIntel")) return intel;
      if (name.endsWith(".css")) return { default: {} };
      throw new Error(name);
    },
  });
  const calls = [];
  const props = {
    journal: emptyJournal(), userId: "test-owner", saving: false,
    onImport: async (...args) => { calls.push(args); return true; },
  };
  function all(node) {
    return [node, ...React.Children.toArray(node?.props?.children).flatMap(all)];
  }
  const render = () => { cursor = 0; return all(exports.default(props)); };
  return {
    calls, props,
    button: name => render().find(item => item.type === "button" && item.props.children === name)?.props,
    inputs: type => render().filter(item => item.type === "input" && item.props.type === type).map(input => input.props),
    text: () => render().filter(item => typeof item === "string").join(""),
  };
}

test("online review is read only until explicit selection and confirmation; replacement, cancellation and owner changes retire previews", async () => {
  let resolveOnline;
  const app = panel(async (url, options) => {
    assert.equal(url, "/api/trade-intel");
    assert.equal(options.cache, "no-store");
    return new Promise(resolve => { resolveOnline = resolve; });
  });
  const clickOnline = () => app.button("在线只读联查").onClick();
  const loadPage = file => app.inputs("file")[0].onChange({ target: { files: [file] } });
  const old = clickOnline();
  await loadPage(new File([page], "saved.html"));
  resolveOnline(Response.json({ error: "迟到的响应" }, { status: 500 }));
  await old;
  assert.doesNotMatch(app.text(), /迟到的响应/);
  assert.match(app.text(), /尚未公告/);
  assert.equal(app.button("确认新增观察草稿").disabled, true);
  assert.equal(app.inputs("checkbox")[1].disabled, true);
  app.button("勾选当前显示的新增项").onClick();
  assert.equal(app.inputs("checkbox")[0].checked, true);
  assert.equal(app.inputs("checkbox")[1].checked, false);
  app.button("清除预览").onClick();
  assert.equal(app.inputs("checkbox").length, 0);
  assert.equal(app.calls.length, 0);
  const swapped = clickOnline();
  resolveOnline(Response.json({ userId: "someone-else", observations: [] }));
  await swapped;
  assert.match(app.text(), /账户已变化/);
  assert.equal(app.inputs("checkbox").length, 0);
  const fresh = clickOnline();
  resolveOnline(await readTradeIntel(request(), bindings, owner, async () => html()));
  await fresh;
  assert.match(app.text(), /在线日志/);
  app.inputs("checkbox")[0].onChange({ target: { checked: true } });
  app.props.journal = emptyJournal();
  assert.equal(app.button("确认新增观察草稿"), undefined);
  app.button("重新核对").onClick();
  assert.equal(app.button("确认新增观察草稿").disabled, true);
  app.inputs("checkbox")[0].onChange({ target: { checked: true } });
  assert.equal(app.calls.length, 0);
  await app.button("确认新增观察草稿").onClick();
  assert.equal(app.calls.length, 1);
  assert.deepEqual([...app.calls[0][1]], [0]);
  assert.equal(app.inputs("checkbox").length, 0);
});

test("account-bound reverse check is local only, then explicit GET reads a loopback journal without forwarding any credentials", async t => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization, req.headers.cookie]);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page);
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const configured = { ...bindings, TRADE_INTEL_ORIGIN: "http://127.0.0.1:" + server.address().port };
  const head = (extra = "") => new Request(request(extra), { method: "HEAD" });
  for (const [env, user, status] of [
    [configured, owner, 204], [configured, async () => null, 401], [configured, async () => "other", 404],
    [{}, owner, 404], [{ ...bindings, TRADE_INTEL_ORIGIN: "https://example.invalid" }, owner, 404],
  ]) {
    const result = await readTradeIntel(head(), env, user);
    assert.equal(result.status, status);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.equal(await result.text(), "");
  }
  assert.equal((await readTradeIntel(head("?stock=000001"), configured, owner)).status, 400);
  const app = panel((url, init) => readTradeIntel(new Request(request(), init), configured, owner));
  await app.button("检查联查绑定").onClick();
  assert.match(app.text(), /当前账户已绑定/);
  assert.equal(calls.length, 0);
  await app.button("在线只读联查").onClick();
  assert.deepEqual(calls, [["GET", "/journal", undefined, undefined]]);
  assert.equal(app.inputs("checkbox").length, 2);
  assert.match(app.text(), /尚未公告/);
  assert.equal(app.inputs("checkbox")[1].disabled, true);
  assert.equal(app.calls.length, 0);
  const disabled = panel(() => readTradeIntel(head(), {}, owner));
  await disabled.button("检查联查绑定").onClick();
  assert.match(disabled.text(), /当前账户未启用在线联查/);
  assert.doesNotMatch(disabled.text(), /127\.0\.0\.1|test-owner|尚未公告/);
  assert.equal(calls.length, 1);
});
