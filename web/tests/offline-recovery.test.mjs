import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as jsx from "react/jsx-runtime";
import { createPortal } from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as comparison from "../app/lib/accountComparison.ts";
import { createAccountStorageClient } from "../app/lib/accountStorage.ts";
import * as network from "../app/lib/networkRecovery.ts";
import * as security from "../app/lib/security.ts";
import * as watchlist from "../app/lib/watchlist.ts";
import { JOURNAL_STORAGE_KEY } from "../app/lib/tradingJournal.ts";

function mount(path, client, environment = {}) {
  const source = readFileSync(new URL("../app/" + path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const imports = {
    "react/jsx-runtime": jsx,
    "react-dom": { createPortal },
    react: { useState: value => [value], useMemo: fn => fn(), useSyncExternalStore: (_, read) => read(), useId: () => "sync" },
    "../lib/security": security, "../lib/watchlist": watchlist, "../lib/networkRecovery": network,
    "../lib/accountComparison": comparison, "./Auth.module.css": { default: {} },
    "../lib/accountStorage": {
      accountStorage: client.storage, getConfirmedAccountEntry: client.getConfirmedEntry, isAccountStorageKeyPending: client.isPending,
      getAccountStorageStatus: client.getStatus, listAccountStorageKeys: client.listKeys, subscribeAccountStorage: client.subscribe,
    },
  };
  const exports = {};
  vm.runInNewContext(compiled.outputText, { exports, require: name => imports[name], ...environment });
  return exports;
}

test("待同步清单只显示本页更改，独立回执逐类清除，自选重试不重复新增", async () => {
  const userId = "test";
  const key = "ticklens.watchlist.v1";
  const theme = "ticklens.appearance.v1";
  const added = { code: "600519", name: "样本", addedAt: "2026-12-24T06:30:00Z" };
  const writes = [];
  let stage = 0;
  const client = createAccountStorageClient(async (_, init) => {
    if (init.method !== "PUT") return Response.json({ userId, entries: [
      { key: theme, value: "dark", revision: 2, updatedAt: "2026-12-23T05:12:00Z", mutationId: "earlier" },
    ] });
    const input = JSON.parse(init.body);
    if (input.key === key) writes.push(input);
    if (stage === 0 || (stage === 1 && input.key === key)) throw new Error("Failed to fetch");
    return Response.json({ userId, entry: { ...input, revision: input.revision + 1 } });
  });
  await client.hydrate(userId);
  const { useWatchlistReceipt } = mount("hooks/useWatchlistPosition.ts", client);
  const { AccountSyncNotice } = mount("components/AccountSync.tsx", client);
  const html = () => renderToStaticMarkup(AccountSyncNotice({ onDiscard: () => {}, error: client.getStatus().error }));
  client.storage.setItem(key, JSON.stringify([added]));
  client.storage.setItem(theme, "light");
  client.storage.setItem(JOURNAL_STORAGE_KEY, "{}");
  await assert.rejects(client.flush());
  assert.match(html(), /外观 · 待同步.*13:12:00.*复盘、规则与策略 · 待同步.*暂无记录/);
  assert.match(html(), /重新联网后账户自动重试.*待同步的 3 类更改.*放弃更改并重新加载/);
  assert.doesNotMatch(html(), /Failed to fetch/);
  assert.equal(useWatchlistReceipt()(added), "本页加入 · 待同步");
  stage++;
  await assert.rejects(client.flush());
  assert.match(html(), /自选股 · 待同步/);
  assert.doesNotMatch(html(), /外观|复盘、规则与策略/);
  stage++;
  await client.flush();
  assert.equal(client.getStatus().pending, 0);
  assert.equal(useWatchlistReceipt()(added), "服务器已确认 · 版本 1");
  assert.equal(useWatchlistReceipt()({ code: "AAPL", market: "US" }), "");
  assert.deepEqual(writes, [writes[0], writes[0], writes[0]]);
  assert.deepEqual(JSON.parse(client.storage.getItem(key)), [added]);
});

test("面板展开、收起和卸载时更新底部预留，键盘焦点移到遮挡区上方", () => {
  const root = new Map();
  let resize, top = 710, shift = 0;
  class Element {
    closest() { return null; }
    getBoundingClientRect() { return { bottom: 850 - shift }; }
  }
  const document = Object.assign(new EventTarget(), {
    activeElement: new Element(),
    documentElement: { style: { setProperty: root.set.bind(root), removeProperty: root.delete.bind(root) } },
  });
  const window = Object.assign(new EventTarget(), { innerHeight: 950, scrollBy: options => { shift += options.top; } });
  const { AccountSyncNotice } = mount("components/AccountSync.tsx", createAccountStorageClient(), {
    document, window, HTMLElement: Element, requestAnimationFrame(fn) { fn(); return 1; }, cancelAnimationFrame() {},
    ResizeObserver: class { constructor(fn) { resize = fn; } observe() {} disconnect() {} },
  });
  const panel = AccountSyncNotice({}).props.children[0];
  const cleanup = panel.props.ref({ contains: () => false, getBoundingClientRect: () => ({ top }) });
  assert.equal(root.get("--account-sync-clearance"), "252px");
  assert.equal(shift, 152);
  top = 870;
  resize();
  assert.equal(root.get("--account-sync-clearance"), "92px");
  top = 650;
  document.dispatchEvent(new Event("focusin"));
  assert.equal(shift, 212);
  cleanup();
  assert.equal(root.size, 0);
});

test("离线时合并中文原因，网络恢复领回只读分支，不掩盖业务校验", () => {
  const cached = { phase: "success", cachedAt: "2026-12-25T01:00:00Z" };
  const ready = { phase: "success" };
  const failure = network.sourceFailure("NetworkError when attempting to fetch resource");
  const offline = network.stockRecoveryPlan(cached, failure, failure, true);
  assert.equal(offline.mode, "recover");
  assert.match(offline.message, /离线.*日 K、基本面、新闻需手动重试/);
  assert.doesNotMatch(network.stockRecoveryPlan(ready, failure, ready, false).message, /离线|日 K|新闻/);
  assert.equal(network.stockRecoveryPlan(ready, ready, ready, false).message, "");
  assert.equal(network.sourceFailure("日 K 证券与请求不匹配").detail, "日 K 证券与请求不匹配");
});

test("复盘弹窗内仅挂载一份同步面板，保留重试与放弃操作，关闭后恢复底部占位", async () => {
  const client = createAccountStorageClient(async (_, init) => {
    if (init.method === "PUT") throw new Error("Failed to fetch");
    return Response.json({ userId: "test", entries: [] });
  });
  await client.hydrate("test");
  client.storage.setItem("ticklens.appearance.v1", "dark");
  client.storage.setItem(JOURNAL_STORAGE_KEY, "{}");
  await assert.rejects(client.flush());
  const host = { nodeType: 1 };
  let open = true;
  const document = {
    activeElement: null,
    querySelectorAll(selector) {
      assert.equal(selector, "dialog[open] [data-account-sync-host]");
      return open ? [host] : [];
    },
  };
  const { AccountSyncNotice } = mount("components/AccountSync.tsx", client, {
    document, requestAnimationFrame(fn) { fn(); return 1; }, cancelAnimationFrame() {},
  });
  const ui = () => AccountSyncNotice({ children: "重新同步", error: client.getStatus().error, onDiscard() {} });
  const portal = ui();
  assert.equal(portal.containerInfo, host);
  const panel = portal.children;
  assert.equal(panel.props["data-inline"], true);
  const markup = renderToStaticMarkup(panel);
  assert.match(markup, /外观 · 待同步.*复盘、规则与策略 · 待同步.*重新同步.*放弃更改并重新加载/);
  assert.doesNotMatch(markup, /Failed to fetch|aria-hidden/);
  const scrolled = [];
  const container = {
    isConnected: true, closest: () => ({ contains: () => true }),
    scrollIntoView: ({ block }) => scrolled.push("panel " + block),
  };
  panel.props.ref(container)();
  document.activeElement = { matches: () => true, scrollIntoView: ({ block }) => scrolled.push("field " + block) };
  panel.props.ref(container)();
  assert.deepEqual(scrolled, ["panel start", "field nearest"]);
  open = false;
  const [restored, spacer] = ui().props.children;
  assert.equal(restored.props["data-inline"], false);
  assert.equal(spacer.props["aria-hidden"], "true");
  assert.equal(client.getStatus().pending, 2);
});
