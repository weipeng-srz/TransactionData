import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import * as journal from "../app/lib/tradingJournal.ts";
import * as networkRecovery from "../app/lib/networkRecovery.ts";
import * as tradeIntel from "../app/lib/tradeIntel.ts";
import * as journalImport from "../app/lib/journalImport.ts";
import * as backupFiles from "../app/lib/backupFiles.ts";
import * as security from "../app/lib/security.ts";
import { currentObservationQuote } from "../app/features/review/useReviewQuotes.ts";
import * as reviewTags from "../app/features/review/reviewTags.ts";
import * as poolEvidence from "../app/features/screener/researchPoolEvidence.ts";

const compiled = ts.transpileModule(readFileSync(new URL("../app/features/review/ReviewWorkspace.tsx", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function memoryStorage() {
  const data = new Map();
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)), removeItem: (key) => data.delete(key) };
}

function ReviewFollowUp() { return null; }
function TradeIntelObservations() { return null; }
function MarketSamples() { return null; }
function ReviewEditor() { return null; }
function StrategyLibrary() { return null; }
function WorkspaceTabs() { return null; }
function WorkspacePanel() { return null; }
function ReviewDialog() { return null; }

function workspace(accountStorage = memoryStorage(), href = "https://example.test/review", confirmResult = true, quotes = {}) {
  const slots = [];
  const pendingEffects = [];
  const timers = new Map();
  const frames = new Map();
  const listeners = new Map();
  let cursor = 0;
  let nextTimer = 0;
  let dirty = true;
  let tree;
  let userId = "alice";
  let sync = {}, pending = new Set();
  let flush = async () => {};
  const location = { href };
  const history = { state: null, replaceState(_state, _title, url) { location.href = String(url); } };
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (update) => {
        const value = typeof update === "function" ? update(slots[index]) : update;
        if (!Object.is(value, slots[index])) { slots[index] = value; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps?.[i]))) {
        slots[index] = { deps: deps ? [...deps] : undefined, cleanup: previous?.cleanup };
        pendingEffects.push(() => {
          slots[index].cleanup?.();
          slots[index].cleanup = effect();
        });
      }
    },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, Date, Intl, URL, Blob, structuredClone, Error,
    document: { title: "", createElement: () => ({ click() {} }) },
    window: {
      location, history, confirm: message => typeof confirmResult === "function" ? confirmResult(message) : confirmResult,
      addEventListener: (name, listener) => listeners.set(name, listener),
      removeEventListener: (name, listener) => { if (listeners.get(name) === listener) listeners.delete(name); },
    },
    requestAnimationFrame: (callback) => { frames.set(++nextTimer, callback); return nextTimer; },
    cancelAnimationFrame: (id) => frames.delete(id),
    setTimeout: (callback) => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
    require(name) {
      if (name === "react") return hooks;
      if (name === "react/jsx-runtime") return jsxRuntime;
      if (name === "../../components/AppSelect") return { AppSelect: "AppSelect", SelectOption: "SelectOption" };
      if (name.endsWith(".css")) return { default: new Proxy({}, { get: (_, key) => key }) };
      if (name === "../../lib/tradingJournal") return journal;
      if (name === "../../lib/networkRecovery") return networkRecovery;
      if (name === "../../lib/tradeIntel") return tradeIntel;
      if (name === "../../lib/journalImport") return journalImport;
      if (name === "../../lib/backupFiles") return backupFiles;
      if (name === "../../lib/accountStorage") return {
        accountStorage, flushAccountStorageKey: () => flush(), getAccountStorageStatus: () => ({ userId, ...sync }),
        getConfirmedAccountEntry: (key) => ({ key, value: accountStorage.getItem(key) }), isAccountStorageKeyPending: key => pending.has(key),
        subscribeAccountStorageChanges: (listener) => { listeners.set("account-storage", listener); return () => listeners.delete("account-storage"); },
      };
      if (name === "../../lib/security") return security;
      if (name === "../../components/SiteBanner") return { default: () => null };
      if (name === "../../components/AppearanceProvider") return { useAppearance: () => ({ appearance: "light", toggleAppearance() {} }) };
      if (name === "../../components/WorkspaceTabs") return { WorkspaceTabs, WorkspacePanel };
      if (name === "../../hooks/useWorkspaceView") return { useWorkspaceView: (_views, initial) => hooks.useState(initial) };
      if (name === "./useJournalCheck") return { useJournalCheck: () => ({ saveStatus: "", checkStatus: "", retryCheck() {} }) };
      if (name === "./ReviewFollowUp") return { default: ReviewFollowUp };
      if (name === "./TradeIntelObservations") return { default: TradeIntelObservations };
      if (name === "./ReviewInsights") return { MarketSamples, RuleScores: () => null };
      if (name === "../../components/AccountSync") return { AccountConflicts: () => null, AccountDifference: () => null };
      if (name === "./ReviewEditor") return { default: ReviewEditor };
      if (name === "./reviewTags") return reviewTags;
      if (name === "../screener/researchPoolEvidence") return poolEvidence;
      if (name === "./ReviewDialog") return { default: ReviewDialog };
      if (name === "./StrategyLibrary") return { default: StrategyLibrary };
      if (name === "./useReviewQuotes") return { currentObservationQuote, useReviewQuotes: () => ({ quotes, loading: false, error: "", refresh() {} }) };
      throw new Error(`Unexpected dependency ${name}`);
    },
  });
  function settle() {
    let turns = 0;
    while (dirty || pendingEffects.length || frames.size) {
      assert.ok(turns++ < 30, "hooks should converge without a rendering loop");
      if (dirty) { dirty = false; cursor = 0; tree = exports.default(); }
      pendingEffects.splice(0).forEach((effect) => effect());
      const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach((callback) => callback());
    }
    return tree;
  }
  return {
    accountStorage, location,
    render: settle,
    async flushDraft() { settle(); const callbacks = [...timers.values()]; timers.clear(); await Promise.all(callbacks.map((callback) => callback())); return settle(); },
    async settleAsync() { await new Promise(setImmediate); return settle(); },
    setFlush(callback) { flush = callback; },
    setSync(status, keys = []) { sync = status; pending = new Set(keys); dirty = true; },
    setUser(value) { userId = value; },
    storageChanged(reason) { listeners.get("account-storage")?.(journal.JOURNAL_STORAGE_KEY, reason); return settle(); },
    unmount() { slots.forEach((slot) => slot?.cleanup?.()); timers.clear(); frames.clear(); },
  };
}

function nodes(node, predicate) {
  if (!node || typeof node !== "object") return [];
  return [...(predicate(node) ? [node] : []), ...React.Children.toArray(node.props?.children).flatMap((child) => nodes(child, predicate))];
}

function text(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return React.Children.toArray(node?.props?.children).map(text).join("");
}

function editor(harness) {
  return nodes(harness.render(), (node) => node.type === ReviewEditor)[0];
}

function button(tree, label) {
  const result = nodes(tree, (node) => node.type === "button" && text(node) === label)[0];
  assert.ok(result, `Expected button ${label}`);
  return result;
}

function validEntry(overrides = {}) {
  return {
    ...journal.createReviewEntry("2026-10-13", { code: "600519", name: "贵州茅台", market: "CN" }),
    title: "确认后入场", thesis: "回踩支撑后量缩", lesson: "等待确认再执行", nextAction: "跌破支撑则退出",
    operation: "buy", operationPrice: 100, entryPrice: 98, entryDate: "2026-10-13", quantity: 100,
    ...overrides,
  };
}

function fillRule(harness) {
  for (const [label, value] of [["规则名称", "不追高"], ["适用 / 触发条件", "价格回踩支撑"], ["具体执行动作", "确认支撑后买入"], ["例外 / 失效条件", "跌破支撑则放弃"]]) {
    const labelNode = nodes(harness.render(), (node) => node.type === "label" && text(node).startsWith(label))[0];
    assert.ok(labelNode, `Expected rule input ${label}`);
    const control = nodes(labelNode, (node) => node.type === "input" || node.type === "textarea")[0];
    control.props.onChange({ target: { value } });
  }
}

test("creating a custom rule from a review returns its snapshot, persists both records and survives remount", async () => {
  const harness = workspace();
  button(harness.render(), "＋ 写一篇复盘").props.onClick();
  const draft = validEntry({ id: editor(harness).props.entry.id });
  editor(harness).props.onChange(draft);
  await editor(harness).props.onCreateRule();
  assert.equal(journal.readJournal(harness.accountStorage).entries[0].id, draft.id, "the source review is saved before rule creation");
  fillRule(harness);
  const form = nodes(harness.render(), (node) => node.type === "form")[0];
  form.props.onSubmit({ preventDefault() {} });
  await harness.settleAsync();
  const returned = editor(harness).props.entry;
  const savedRule = journal.readJournal(harness.accountStorage).rules[0];
  assert.equal(savedRule.title, "不追高");
  assert.equal(savedRule.sourceEntryId, draft.id);
  assert.equal(returned.ruleChecks.length, 1);
  assert.equal(JSON.stringify(returned.ruleChecks[0]), JSON.stringify(journal.snapshotTradingRule(savedRule)));
  assert.equal(nodes(harness.render(), (node) => node.type === WorkspaceTabs)[0].props.value, "journal");
  editor(harness).props.onChange({ ...returned, ruleChecks: [{ ...returned.ruleChecks[0], result: "followed" }] });
  await editor(harness).props.onSave(true);
  assert.equal(editor(harness), undefined);
  const stored = journal.readJournal(harness.accountStorage);
  assert.equal(stored.entries[0].status, "complete");
  assert.equal(stored.entries[0].ruleChecks[0].result, "followed");
  assert.equal(harness.accountStorage.getItem("trendsight.review-draft.v1"), null);
  harness.unmount();
  const reloaded = workspace(harness.accountStorage);
  button(reloaded.render(), "编辑").props.onClick();
  assert.equal(JSON.stringify(editor(reloaded).props.entry), JSON.stringify(stored.entries[0]));
});

test("a concurrent change prevents overwrite while preserving the unsaved editor and recoverable draft", async () => {
  const original = validEntry({ status: "complete" });
  const storage = memoryStorage();
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [original] });
  const harness = workspace(storage);
  button(harness.render(), "编辑").props.onClick();
  editor(harness).props.onChange({ ...editor(harness).props.entry, lesson: "当前窗口尚未提交的思考" });
  const changedElsewhere = { ...original, nextAction: "另一窗口已保存的行动" };
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [changedElsewhere] });
  harness.storageChanged();
  await editor(harness).props.onSave(true);
  assert.match(text(harness.render()), /已在其他窗口修改/);
  assert.equal(editor(harness).props.entry.lesson, "当前窗口尚未提交的思考");
  assert.equal(journal.readJournal(storage).entries[0].nextAction, "另一窗口已保存的行动");
  await harness.flushDraft();
  harness.unmount();
  const reloaded = workspace(storage);
  assert.equal(editor(reloaded).props.entry.lesson, "当前窗口尚未提交的思考");
  assert.match(text(reloaded.render()), /已恢复上次未提交/);
});

test("older v1 edit baselines migrate together with incomplete drafts and can save without a false conflict", async () => {
  const original = validEntry({ status: "complete" });
  delete original.strategyId;
  const storage = memoryStorage();
  storage.setItem(journal.JOURNAL_STORAGE_KEY, JSON.stringify({ version: 1, entries: [original], rules: [] }));
  storage.setItem("trendsight.review-draft.v1", JSON.stringify({ entry: { ...original, lesson: "", code: "600" }, base: JSON.stringify(original) }));
  const harness = workspace(storage);
  assert.equal(editor(harness).props.entry.lesson, "");
  assert.equal(editor(harness).props.entry.code, "600");
  assert.equal(editor(harness).props.entry.strategyId, "");
  editor(harness).props.onChange({ ...editor(harness).props.entry, code: "600519", lesson: "补充后的结论" });
  await editor(harness).props.onSave(true);
  assert.equal(editor(harness), undefined, "a migrated edit baseline must not appear to be another window's update");
  assert.equal(journal.readJournal(storage).entries[0].lesson, "补充后的结论");
});

test("saving a review keeps the dialog open and prevents cancellation until the database acknowledges it", async () => {
  const harness = workspace();
  button(harness.render(), "＋ 写一篇复盘").props.onClick();
  const entry = validEntry({ id: editor(harness).props.entry.id });
  editor(harness).props.onChange(entry);
  let complete;
  harness.setFlush(() => new Promise((resolve) => { complete = resolve; }));
  const saving = editor(harness).props.onSave(true);
  assert.equal(editor(harness).props.saving, true);
  assert.equal(nodes(harness.render(), (node) => node.type === ReviewDialog && node.props.open)[0].props.busy, true);
  editor(harness).props.onCancel();
  assert.equal(editor(harness).props.entry.id, entry.id);
  assert.doesNotMatch(text(harness.render()), /复盘已完成。/);
  harness.setFlush(async () => {});
  complete();
  await saving;
  assert.equal(editor(harness), undefined);
  assert.match(text(harness.render()), /复盘已完成。/);
});

test("failed database writes keep the review editor and allow retrying its own queued write", async () => {
  const harness = workspace();
  button(harness.render(), "＋ 写一篇复盘").props.onClick();
  const entry = validEntry({ id: editor(harness).props.entry.id });
  editor(harness).props.onChange(entry);
  harness.setFlush(async () => { throw new Error("账户数据保存失败，请重试"); });
  await editor(harness).props.onSave(true);
  assert.equal(editor(harness).props.entry.lesson, entry.lesson);
  assert.equal(editor(harness).props.saving, false);
  assert.match(text(harness.render()), /账户数据保存失败/);
  assert.doesNotMatch(text(harness.render()), /复盘已完成。/);
  // Account storage retains failed pending values; the local conflict guard must
  // permit exactly this editor's write while the server still enforces CAS.
  assert.equal(journal.readJournal(harness.accountStorage).entries[0].id, entry.id);
  harness.setFlush(async () => {});
  await editor(harness).props.onSave(true);
  assert.equal(editor(harness), undefined);
  assert.match(text(harness.render()), /复盘已完成。/);
});

test("account changes during a pending save cannot close the editor or report success", async () => {
  const harness = workspace(undefined, "https://example.test/review?compose=1&stock=600519");
  const entry = validEntry({ id: editor(harness).props.entry.id });
  editor(harness).props.onChange(entry);
  let complete;
  harness.setFlush(() => new Promise((resolve) => { complete = resolve; }));
  const saving = editor(harness).props.onSave(true);
  harness.setUser("bob");
  complete();
  await saving;
  assert.equal(editor(harness).props.entry.id, entry.id);
  assert.match(text(harness.render()), /登录账户已变化/);
  assert.doesNotMatch(text(harness.render()), /复盘已完成。/);
  assert.equal(new URL(harness.location.href).searchParams.has("compose"), false, "compose links are consumed once");
});

test("stock compose and saved entry links take precedence over unrelated recovered drafts", async () => {
  const storage = memoryStorage();
  const saved = validEntry({ status: "complete", id: "saved-review" });
  const unrelated = validEntry({ id: "unsaved-review", title: "之前未提交" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [saved] });
  storage.setItem("trendsight.review-draft.v1", JSON.stringify({ entry: unrelated, base: "" }));
  const linked = workspace(storage, "https://example.test/review?entry=saved-review&stock=600519&view=journal");
  assert.equal(editor(linked).props.entry.id, saved.id);
  assert.equal(new URL(linked.location.href).searchParams.has("entry"), false, "entry links are consumed before editing");
  await editor(linked).props.onSave(true);
  assert.equal(editor(linked), undefined);
  const url = new URL(linked.location.href);
  assert.equal(url.searchParams.has("entry"), false);
  assert.equal(url.searchParams.get("stock"), "600519");
  assert.equal(url.searchParams.get("view"), "journal");
  linked.unmount();
  storage.setItem("trendsight.review-draft.v1", JSON.stringify({ entry: unrelated, base: "" }));
  const composed = workspace(storage, "https://example.test/review?compose=1&stock=US%3AAAPL&name=Apple");
  assert.equal(editor(composed).props.entry.market, "US");
  assert.equal(editor(composed).props.entry.code, "AAPL");
  assert.equal(editor(composed).props.entry.name, "Apple");
  assert.notEqual(editor(composed).props.entry.id, unrelated.id);
  assert.equal(new URL(composed.location.href).searchParams.has("compose"), false);
  editor(composed).props.onCancel();
  assert.equal(new URL(composed.location.href).searchParams.has("compose"), false);
  assert.equal(editor(composed), undefined);
});

test("missing entry links show an account-safe message without silently opening another draft", () => {
  const storage = memoryStorage();
  storage.setItem("trendsight.review-draft.v1", JSON.stringify({ entry: validEntry(), base: "" }));
  const harness = workspace(storage, "https://example.test/review?entry=another-account-review");
  assert.equal(editor(harness), undefined);
  assert.match(text(harness.render()), /不存在或不属于当前账户/);
});

test("rule saves remain open on database failure and retry without discarding their text", async () => {
  const harness = workspace();
  button(harness.render(), "＋ 新建规则").props.onClick();
  fillRule(harness);
  harness.setFlush(async () => { throw new Error("账户数据保存失败"); });
  nodes(harness.render(), (node) => node.type === "form")[0].props.onSubmit({ preventDefault() {} });
  await harness.settleAsync();
  assert.equal(nodes(harness.render(), (node) => node.type === "form").length, 1);
  assert.match(text(harness.render()), /账户数据保存失败/);
  assert.equal(journal.readJournal(harness.accountStorage).rules[0].title, "不追高");
  harness.setFlush(async () => {});
  nodes(harness.render(), (node) => node.type === "form")[0].props.onSubmit({ preventDefault() {} });
  await harness.settleAsync();
  assert.equal(nodes(harness.render(), (node) => node.type === "form").length, 0);
  assert.match(text(harness.render()), /规则已保存/);
});

test("strategy saves report false on persistence failure and succeed after a retry", async () => {
  const harness = workspace();
  const strategy = { ...journal.createTradingStrategy(), name: "突破确认" };
  const library = () => nodes(harness.render(), (node) => node.type === StrategyLibrary)[0];
  harness.setFlush(async () => { throw new Error("账户数据保存失败"); });
  assert.equal(await library().props.onSave(strategy, ""), false);
  assert.doesNotMatch(text(harness.render()), /策略已保存/);
  harness.setFlush(async () => {});
  assert.equal(await library().props.onSave(strategy, ""), true);
  assert.match(text(harness.render()), /策略已保存/);
  assert.equal(journal.readJournal(harness.accountStorage).strategies[0].name, strategy.name);
});

test("an archived strategy receipt preserves history without inviting reuse in a new review", async () => {
  const harness = workspace();
  const library = nodes(harness.render(), node => node.type === StrategyLibrary)[0];
  const strategy = { ...journal.createTradingStrategy(), name: "历史策略", status: "archived" };
  assert.equal(await library.props.onSave(strategy, ""), true);
  const receipt = text(harness.render());
  assert.match(receipt, /策略已停用.*历史复盘与规则关联仍然保留/);
  assert.doesNotMatch(receipt, /可直接载入策略与规则/);
});

test("an entry link restores newer edits for that entry and consuming its URL protects them on reload", async () => {
  const storage = memoryStorage();
  const saved = validEntry({ id: "same-entry", status: "complete" });
  const edited = { ...saved, lesson: "刷新前尚未提交的分析" };
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [saved] });
  storage.setItem("trendsight.review-draft.v1", JSON.stringify({ entry: edited, base: JSON.stringify(saved) }));
  const harness = workspace(storage, "https://example.test/review?entry=same-entry");
  assert.equal(editor(harness).props.entry.lesson, edited.lesson);
  assert.equal(new URL(harness.location.href).searchParams.has("entry"), false);
  editor(harness).props.onChange({ ...edited, lesson: "链接打开后进一步修改" });
  await harness.flushDraft();
  harness.unmount();
  const reloaded = workspace(storage, harness.location.href);
  assert.equal(editor(reloaded).props.entry.lesson, "链接打开后进一步修改");
});

test("declining a new stock compose link preserves the prior draft", () => {
  const storage = memoryStorage();
  const edited = validEntry({ id: "important-draft" });
  storage.setItem("trendsight.review-draft.v1", JSON.stringify({ entry: edited, base: "" }));
  const harness = workspace(storage, "https://example.test/review?compose=1&stock=US%3AAAPL", false);
  assert.equal(editor(harness).props.entry.id, edited.id);
  assert.equal(editor(harness).props.entry.code, edited.code);
  assert.equal(new URL(harness.location.href).searchParams.has("compose"), false);
});

test("stock links filter exact instrument identity instead of incidental mentions in another review", () => {
  const storage = memoryStorage();
  const selected = validEntry({ status: "complete", title: "标的复盘" });
  const mention = validEntry({ status: "complete", id: "mention", code: "600000", name: "另一只股票", title: "对比600519但不是该标的" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [selected, mention] });
  const harness = workspace(storage, "https://example.test/review?stock=600519");
  const cards = nodes(harness.render(), (node) => node.type === "article");
  assert.equal(cards.length, 1);
  assert.match(text(cards[0]), /标的复盘/);
  assert.doesNotMatch(text(cards[0]), /对比600519/);
});

test("a research pool handoff reads the signed-in account and does not leak the hypothesis into the URL", () => {
  const storage = memoryStorage();
  storage.setItem("ticklens.screener-research-pool.v1", JSON.stringify([
    { symbol: "AAPL", market: "US", hypothesis: "利润率修复", invalidation: "毛利率下滑", reviewDate: "2099-01-01" },
  ]));
  const harness = workspace(storage, "https://example.test/review?stock=US%3AAAPL&name=Apple&from=pool&compose=1");
  const props = editor(harness).props;
  assert.equal(props.quickStart, true);
  assert.equal(props.entry.thesis, "利润率修复");
  assert.match(props.entry.nextAction, /毛利率下滑/);
  assert.equal(props.entry.reviewDate, "2099-01-01");
  assert.match(props.entry.marketContext, /评分日未知 · 来源未知/);
  assert.doesNotMatch(decodeURIComponent(harness.location.href), /利润率/);
});

test("pool handoff keeps score provenance in the account draft, including stale status and overdue review date", async () => {
  const storage = memoryStorage();
  const observation = { symbol: "AAPL", market: "US", hypothesis: "利润率修复", score: 62, risk: 36, addedAt: "2026-12-31T08:00:00Z",
    reviewDate: "2025-04-01", scoreEvidence: { evaluationDate: "2026-09-30", modelVersion: "rules-a", snapshotModel: "rules-a",
      tradeDate: "2026-09-30", quoteDate: "2026-09-30", fetchedAt: "2026-12-31T07:30:00Z", source: "测试来源", quoteStatus: "日 K 滞后" } };
  storage.setItem("ticklens.screener-research-pool.v1", JSON.stringify([{ ...observation, market: "CN", score: 1 }, observation]));
  const harness = workspace(storage, "https://example.test/review?stock=US%3AAAPL&name=Apple&from=pool&compose=1");
  const { entry } = editor(harness).props;
  assert.equal(entry.thesis, observation.hypothesis);
  assert.match(entry.marketContext, /原复核日 2025-04-01 已过/);
  assert.match(entry.marketContext, /入池 2026-12-31 16:00:00 北京时间 · 机会分 62 · 风险 36 · 评分日 2026-09-30 · rules-a/);
  assert.match(entry.marketContext, /采集 2026-12-31 15:30:00 北京时间 · 日 K 滞后 · 来源 测试来源/);
  assert.doesNotMatch(decodeURIComponent(harness.location.href), /利润率|rules-a|测试来源|2026-09-30/);
  editor(harness).props.onChange({ ...entry, kind: "observation" });
  await harness.flushDraft();
  assert.equal(JSON.parse(storage.getItem("trendsight.review-draft.v1")).entry.marketContext, entry.marketContext);
  harness.unmount();
});

test("completing a scheduled follow-up clears the due view without rewriting the original date", async () => {
  const storage = memoryStorage();
  const item = validEntry({ reviewDate: "2026-10-15", status: "complete" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [item] });
  const harness = workspace(storage);
  const due = nodes(harness.render(), (node) => node.type === "button" && text(node).includes("到期复核"))[0];
  due.props.onClick();
  const check = nodes(harness.render(), (node) => node.type === ReviewFollowUp)[0];
  assert.equal(await check.props.onSubmit("done", "按计划复核", ""), true);
  assert.equal(nodes(harness.render(), (node) => node.type === ReviewFollowUp).length, 0);
  const saved = journal.readJournal(storage).entries[0];
  assert.equal(saved.reviewDate, item.reviewDate);
  assert.equal(saved.followUps[0].result, "按计划复核");
});

test("a new review chooser does not autosave a trade with observation as its operation", async () => {
  const harness = workspace(undefined, "https://example.test/review?stock=600519&compose=1");
  assert.equal(editor(harness).props.quickStart, true);
  await harness.flushDraft();
  assert.equal(harness.accountStorage.getItem("trendsight.review-draft.v1"), null);
  const item = editor(harness).props.entry;
  editor(harness).props.onChange({ ...item, kind: "observation", thesis: "先看现金流" });
  await harness.flushDraft();
  const saved = JSON.parse(harness.accountStorage.getItem("trendsight.review-draft.v1"));
  assert.equal(saved.entry.kind, "observation");
  assert.equal(saved.entry.id, item.id);
});

test("merge acknowledgement clears the conflict and keeps subsequent typing in the editor", async () => {
  const storage = memoryStorage();
  const original = validEntry({ status: "complete" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [original] });
  const harness = workspace(storage);
  button(harness.render(), "编辑").props.onClick();
  editor(harness).props.onChange({ ...original, lesson: "原始提交" });
  harness.setFlush(async () => { throw new Error("已在其他窗口修改"); });
  await editor(harness).props.onSave(true);
  assert.match(text(harness.render()), /已在其他窗口修改/);
  editor(harness).props.onChange({ ...editor(harness).props.entry, lesson: "此后另有编辑" });
  harness.storageChanged("merged");
  assert.doesNotMatch(text(harness.render()), /已在其他窗口修改|已在其他窗口更新/);
  assert.equal(editor(harness).props.entry.lesson, "此后另有编辑");
  harness.setFlush(async () => {});
  await editor(harness).props.onSave(true);
  assert.equal(journal.readJournal(storage).entries[0].lesson, "此后另有编辑");
});

test("collapsing the calendar keeps the date and a summary shortcut focuses the filtered journal", () => {
  const harness = workspace();
  const toggle = () => nodes(harness.render(), node => node.props?.["aria-controls"] === "review-calendar")[0];
  const calendar = () => nodes(harness.render(), node => node.type?.name === "ReviewCalendar")[0];
  assert.equal(toggle().props["aria-expanded"], false);
  toggle().props.onClick();
  assert.equal(toggle().props["aria-expanded"], true);
  calendar().props.onDate("2026-10-12");
  toggle().props.onClick();
  assert.equal(toggle().props["aria-expanded"], false);
  assert.match(text(toggle()), /2026-10-12/);
  assert.equal(calendar().props.date, "2026-10-12");
  const results = nodes(harness.render(), node => node.props?.id === "journal-results")[0];
  const actions = [];
  results.props.ref.current = {
    focus: options => actions.push(["focus", options.preventScroll]),
    scrollIntoView: options => actions.push(["scroll", options.block]),
  };
  nodes(harness.render(), node => node.type === "button" && text(node).startsWith("待完成草稿"))[0].props.onClick();
  assert.equal(calendar().props.date, "");
  assert.deepEqual(actions, [["focus", true], ["scroll", "nearest"]]);
});

test("calendar days replace date ranges, report reversed dates, and preserve the stock filter", () => {
  const storage = memoryStorage();
  const first = validEntry({ id: "first", date: "2026-10-13" });
  const second = validEntry({ id: "second", date: "2026-10-14" });
  const other = validEntry({ id: "other", date: first.date, code: "600000" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [first, second, other] });
  const harness = workspace(storage, "https://example.test/review?stock=600519");
  const calendar = () => nodes(harness.render(), (node) => node.type?.name === "ReviewCalendar")[0];
  const dates = () => nodes(harness.render(), (node) => node.type === "input" && node.props.type === "date");
  const ids = () => nodes(harness.render(), (node) => node.type === ReviewFollowUp).map((node) => node.props.entry.id);

  dates()[0].props.onChange({ target: { value: second.date } });
  assert.deepEqual(ids(), ["second"]);
  dates()[1].props.onChange({ target: { value: first.date } });
  assert.match(text(harness.render()), /结束日期不能早于开始日期/);
  assert.ok(dates().every((date) => date.props["aria-invalid"] === true));
  calendar().props.onDate(first.date);
  assert.deepEqual(ids(), ["first"]);
  assert.ok(dates().every((date) => date.props.value === "" && !date.props["aria-invalid"]));
  dates()[0].props.onChange({ target: { value: second.date } });
  assert.equal(calendar().props.date, "");
  assert.deepEqual(ids(), ["second"]);
  calendar().props.onDate("");
  assert.deepEqual(ids(), ["second", "first"]);
});

test("the completed shortcut and empty result recovery change filters without editing due reviews", () => {
  const storage = memoryStorage();
  const done = validEntry({ id: "done", status: "complete", reviewDate: "" });
  const draft = validEntry({ id: "draft", status: "draft", date: "2020-10-13", entryDate: "2020-10-12", reviewDate: "2020-10-14" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [done, draft] });
  const saved = storage.getItem(journal.JOURNAL_STORAGE_KEY);
  const harness = workspace(storage);
  const shortcut = (title) => nodes(harness.render(), (node) => node.type === "button" && text(node).startsWith(title))[0];
  const ids = () => nodes(harness.render(), (node) => node.type === ReviewFollowUp).map((node) => node.props.entry.id);
  shortcut("到期复核").props.onClick();
  assert.deepEqual(ids(), ["draft"]);
  shortcut("已完成复盘").props.onClick();
  assert.deepEqual(ids(), ["done"]);
  const search = nodes(harness.render(), (node) => node.type === "input" && node.props.type === "search")[0];
  search.props.onChange({ target: { value: "未匹配的条件" } });
  assert.deepEqual(ids(), []);
  button(harness.render(), "查看全部复盘").props.onClick();
  assert.equal(button(harness.render(), "重置筛选").props.disabled, true);
  assert.deepEqual(ids().sort(), ["done", "draft"]);
  assert.equal(editor(harness), undefined);
  assert.equal(storage.getItem(journal.JOURNAL_STORAGE_KEY), saved);
});

test("finishing an unpriced observation keeps the active stock filter and the reason after a reload", async () => {
  const storage = memoryStorage();
  const note = { ...journal.createReviewEntry("2026-01-12", { market: "US", code: "AAPL", name: "苹果" }),
    kind: "observation", title: "核查公告", thesis: "等待披露", lesson: "查原文", nextAction: "回看更正" };
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [note] });
  const url = "https://example.test/review?stock=US:AAPL";
  const harness = workspace(storage, url);
  button(harness.render(), "编辑").props.onClick();
  editor(harness).props.onChange({ ...note, qualitativeReason: "没有当时报价" });
  await editor(harness).props.onSave(true);
  assert.match(text(harness.render()), /定性复核已完成/);
  const tree = workspace(storage, url, true, { "US:AAPL": { price: 100, asOfDate: "2026-01-13" } }).render();
  const [card] = nodes(tree, node => node.type === "article");
  assert.match(text(card), /已完成.*AAPL.*仅定性复核.*没有当时报价/);
  assert.doesNotMatch(text(card), /操作后标的涨跌|净盈亏|行情时点不足|最新行情价/);
  assert.equal(journal.readJournal(storage).entries[0].code, "AAPL");
});

test("market observations avoid empty price strips while stock observations keep their price context", () => {
  const storage = memoryStorage();
  const note = { ...journal.createReviewEntry("2026-10-13"), id: "note", kind: "observation", operation: "observe", title: "观察市场" };
  const stock = { ...note, id: "stock", date: "2026-10-12", title: "观察证券", code: "600519" };
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [note, stock] });
  const harness = workspace(storage);
  const [marketCard, stockCard] = nodes(harness.render(), (node) => node.type === "article");
  assert.doesNotMatch(text(marketCard), /最新行情价|操作后标的涨跌/);
  assert.match(text(marketCard), /填写标的与操作时价格后可跟踪涨跌/);
  assert.match(text(stockCard), /最新行情价/);
  assert.match(text(stockCard), /暂无可用行情/);
  assert.match(text(harness.render()), /未复权价格比较/);
});

test("record type filters count the current scope and search includes observation notes and plans", () => {
  const storage = memoryStorage();
  const stock = validEntry({ id: "trade", nextAction: "等美元回稳" });
  const note = validEntry({ id: "note", kind: "observation", operation: "observe", thesis: "查看 CASH 指标" });
  const unrelated = validEntry({ id: "other", code: "600000" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [stock, note, unrelated] });
  const harness = workspace(storage, "https://example.test/review?stock=600519");
  const records = () => nodes(harness.render(), node => node.type === ReviewFollowUp).map(node => node.props.entry.id);
  const kinds = () => nodes(harness.render(), node => node.props?.["aria-label"] === "记录类型筛选")[0];
  const search = value => nodes(harness.render(), node => node.type === "input" && node.props.type === "search")[0].props.onChange({ target: { value } });
  assert.match(text(kinds()), /全部\s*2交易\s*1观察\s*1/);
  button(kinds(), "观察 1").props.onClick();
  assert.deepEqual(records(), ["note"]);
  assert.equal(button(kinds(), "观察 1").props["aria-pressed"], true);
  search("  cash  ");
  assert.deepEqual(records(), ["note"]);
  search("美元回稳");
  assert.deepEqual(records(), []);
  button(kinds(), "交易 1").props.onClick();
  assert.deepEqual(records(), ["trade"]);
  button(harness.render(), "重置筛选").props.onClick();
  assert.equal(records().length, 3);
  assert.equal(button(kinds(), "全部 3").props["aria-pressed"], true);
});

test("review search includes follow-up results and retains the record type filter", () => {
  const storage = memoryStorage();
  const reviewed = journal.followUpReview(validEntry({ reviewDate: "2026-10-15", status: "complete" }), "done", "复核 Cash 回款情况", "");
  const other = validEntry({ id: "other" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [reviewed, other] });
  const h = workspace(storage);
  const search = nodes(h.render(), node => node.type === "input" && node.props.type === "search")[0];
  search.props.onChange({ target: { value: "  cash 回款  " } });
  const found = nodes(h.render(), node => node.type === ReviewFollowUp).map(node => node.props.entry.id);
  assert.deepEqual(found, [reviewed.id]);
  button(h.render(), "观察 0").props.onClick();
  assert.equal(nodes(h.render(), node => node.type === ReviewFollowUp).length, 0);
});

test("record counts in insight charts drill down by exact tag and field", () => {
  const storage = memoryStorage();
  const hit = validEntry({ id: "hit", tags: ["突破", "突破"] });
  const partial = validEntry({ id: "partial", title: "突破", tags: ["突破失败"] });
  const mistake = validEntry({ id: "mistake", mistakes: ["突破"] });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [hit, partial, mistake] });
  const harness = workspace(storage);
  const tabs = () => nodes(harness.render(), node => node.type === WorkspaceTabs)[0];
  for (const [field, id] of [["tags", hit.id], ["mistakes", mistake.id]]) {
    tabs().props.onChange("insights");
    const list = nodes(harness.render(), node => node.type?.name === "PatternList" && node.props.field === field)[0];
    const chart = list.type(list.props);
    button(chart, "突破1 篇 ↗").props.onClick();
    assert.equal(tabs().props.value, "journal");
    assert.deepEqual(nodes(harness.render(), node => node.type === ReviewFollowUp).map(node => node.props.entry.id), [id]);
    nodes(harness.render(), node => node.props?.["aria-label"] === "清除样本筛选")[0].props.onClick();
    assert.equal(nodes(harness.render(), node => node.type === ReviewFollowUp).length, 3);
  }
});

test("backup preview shows actual additions, skips duplicate records, and keeps account conflicts intact", async () => {
  const storage = memoryStorage();
  const original = validEntry({ id: "conflict", title: "账户中的记录" });
  const same = validEntry({ id: "same" });
  const incoming = validEntry({ id: "new" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [original, same] });
  const before = storage.getItem(journal.JOURNAL_STORAGE_KEY);
  const harness = workspace(storage);
  const file = nodes(harness.render(), node => node.type === "input" && node.props.type === "file")[0];
  const payload = { ...journal.emptyJournal(), entries: [{ ...original, title: "文件中的记录" }, same, incoming] };
  await file.props.onChange({ target: { files: [{ name: "外部备份.json", size: 512, text: async () => JSON.stringify(payload) }] } });
  const preview = text(harness.render());
  assert.match(preview, /外部备份\.json/);
  assert.match(preview, /新增 1 篇复盘/);
  assert.match(preview, /1 项重复/);
  assert.match(preview, /1 项冲突/);
  assert.match(preview, /文件中的记录/);
  assert.equal(storage.getItem(journal.JOURNAL_STORAGE_KEY), before);
  await button(harness.render(), "确认合并").props.onClick();
  const after = journal.readJournal(storage);
  assert.equal(after.entries.length, 3);
  assert.equal(after.entries.find(row => row.id === original.id).title, original.title);
  assert.match(text(harness.render()), /已导入 1 篇复盘/);
});

test("an account archive previews only the journal, preserves its source after a recheck and writes only additions", async () => {
  const storage = memoryStorage();
  const current = validEntry({ id: "current" });
  const conflicting = validEntry({ id: "conflict" });
  const addition = validEntry({ id: "restored" });
  const base = { ...journal.emptyJournal(), entries: [current, conflicting] };
  journal.saveJournal(storage, base);
  const holdingsKey = "ticklens.holdings.v1";
  storage.setItem(holdingsKey, "existing account positions");
  const harness = workspace(storage);
  const writes = [];
  const save = storage.setItem;
  storage.setItem = (key, value) => { writes.push(key); save(key, value); };
  const select = nodes(harness.render(), node => node.props?.["aria-label"] === "导入复盘备份文件")[0].props.onChange;
  const archive = { userId: "alice", entries: [
    { key: holdingsKey, value: "private archive positions", revision: 5, mutationId: "holdings-history" },
    { key: "trendsight.review-draft.v1", value: null, revision: 1, mutationId: "deleted-draft" },
    { key: journal.JOURNAL_STORAGE_KEY, revision: 7, mutationId: "journal-history", updatedAt: "2026-12-31T11:00:00Z",
      value: JSON.stringify({ ...base, entries: [current, { ...conflicting, title: "文件版本" }, addition] }) },
  ] };
  await select({ target: { files: [{ name: "archive.json", size: 5000, text: async () => JSON.stringify(archive) }] } });
  assert.match(text(harness.render()), /账户标识匹配.*复盘版本 7.*新增 1 篇复盘.*1 项重复.*1 项冲突/);
  assert.doesNotMatch(text(harness.render()), /private archive positions/);
  assert.deepEqual(writes, []);
  const newer = { ...base, entries: [...base.entries, validEntry({ id: "from-other-window" })] };
  save(journal.JOURNAL_STORAGE_KEY, JSON.stringify(newer));
  await button(harness.render(), "确认合并").props.onClick();
  assert.match(text(harness.render()), /已重新计算差异.*复盘版本 7/);
  assert.deepEqual(writes, []);
  await button(harness.render(), "确认合并").props.onClick();
  assert.deepEqual(writes, [journal.JOURNAL_STORAGE_KEY]);
  assert.equal(storage.getItem(holdingsKey), "existing account positions");
  assert.deepEqual(journal.readJournal(storage).entries, [...newer.entries, addition]);
});

test("a mismatched, deleted, pending or malformed archive clears the previous preview without writing", async () => {
  const harness = workspace();
  const file = nodes(harness.render(), node => node.props?.["aria-label"] === "导入复盘备份文件")[0];
  const select = (value, size = 4096) => file.props.onChange({ target: { files: [
    { name: "backup.json", size, text: async () => JSON.stringify(value) },
  ] } });
  const single = { ...journal.emptyJournal(), entries: [validEntry()] };
  const row = { key: journal.JOURNAL_STORAGE_KEY, value: JSON.stringify(single), revision: 7, mutationId: "receipt" };
  const archive = { userId: "alice", entries: [row] };
  for (const [payload, message] of [
    [{ ...archive, userId: "bob", entries: [{ ...row, value: "invalid" }] }, /当前登录账户不符/],
    [{ ...archive, entries: [] }, /没有复盘/],
    [{ ...archive, entries: [{ ...row, value: null }] }, /复盘已删除.*版本 7/],
    [{ ...archive, entries: [row, { ...row, revision: 8, value: null }] }, /重复的数据项/],
    [{ ...archive, entries: [{ key: row.key, value: row.value }] }, /缺少服务器确认信息/],
    [{ ...archive, entries: [{ ...row, revision: 0 }] }, /服务器版本无效/],
    [{ ...archive, entries: [{ ...row, mutationId: "" }] }, /服务器版本无效/],
    [{ ...archive, entries: [{ ...row, value: "broken" }] }, /不是有效的 JSON/],
    [{ ...archive, entries: [{ ...row, value: JSON.stringify({ ...single, version: 2 }) }] }, /不支持的复盘数据版本/],
    [{ ...archive, entries: [{ ...row, value: "字".repeat(700000) }] }, /2 MiB/],
    [{ ...archive, version: 2 }, /不支持的字段/],
  ]) {
    await select(archive);
    assert.ok(button(harness.render(), "确认合并"));
    await select(payload);
    assert.match(text(harness.render()), message);
    assert.equal(nodes(harness.render(), node => node.props?.["aria-label"] === "复盘备份预览").length, 0);
  }
  await select(archive, 8 * 1024 * 1024 + 1);
  assert.match(text(harness.render()), /8 MiB.*单独备份/);
  await select(single);
  assert.match(text(harness.render()), /未标明来源账户/);
  assert.equal(harness.accountStorage.getItem(journal.JOURNAL_STORAGE_KEY), null);
});

test("an invalid or newer backup selection invalidates every earlier preview including late reads", async () => {
  const harness = workspace();
  const select = (name, read) => nodes(harness.render(), node => node.type === "input" && node.props.type === "file")[0]
    .props.onChange({ target: { files: [{ name, size: 512, text: read }] } });
  const payload = JSON.stringify({ ...journal.emptyJournal(), entries: [validEntry()] });
  await select("first.json", async () => payload);
  assert.ok(button(harness.render(), "确认合并"));
  let complete;
  const slow = select("slow.json", () => new Promise(resolve => { complete = resolve; }));
  await select("broken.json", async () => "malformed");
  complete(payload);
  await slow;
  assert.match(text(harness.render()), /导入失败/);
  assert.doesNotMatch(text(harness.render()), /确认合并|first\.json|slow\.json/);
  assert.equal(harness.accountStorage.getItem(journal.JOURNAL_STORAGE_KEY), null);
});

test("a broken journal cannot be exported as an empty backup or advertised as an empty account", () => {
  const storage = memoryStorage();
  storage.setItem(journal.JOURNAL_STORAGE_KEY, "malformed");
  const tree = workspace(storage).render();
  assert.match(text(tree), /已暂停写入/);
  assert.equal(button(tree, "导出备份").props.disabled, true);
  assert.equal(button(tree, "导入备份").props.disabled, true);
  assert.ok(button(tree, "备份原始数据"));
  assert.doesNotMatch(text(tree), /从第一篇复盘开始|已完成复盘0 篇/);
});

test("a draft with completed trade fields distinguishes estimated results from included closed trades", () => {
  const storage = memoryStorage();
  const sample = validEntry({ status: "draft", exitDate: "2026-10-13", exitPrice: 99, fees: 3, operationPrice: 99.001 });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [sample] });
  const card = nodes(workspace(storage).render(), node => node.type === "article")[0];
  assert.match(text(card), /¥99\.001/);
  assert.match(text(card), /¥97\.00/);
  assert.match(text(card), /草稿.*未计入统计/);
});

test("backup confirmation rechecks the current account and requires a new choice if another window saves", async () => {
  const storage = memoryStorage();
  const harness = workspace(storage);
  const incoming = { ...journal.emptyJournal(), entries: [validEntry({ id: "new" }), validEntry({ id: "concurrent" })] };
  const file = nodes(harness.render(), node => node.type === "input" && node.props.type === "file")[0];
  await file.props.onChange({ target: { files: [{ name: "sample.json", size: 512, text: async () => JSON.stringify(incoming) }] } });
  assert.match(text(harness.render()), /新增 2 篇复盘/);
  const fromOther = { ...incoming.entries[1], title: "其他窗口更新的版本" };
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [fromOther] });
  await button(harness.render(), "确认合并").props.onClick();
  assert.match(text(harness.render()), /已重新计算差异/);
  assert.match(text(harness.render()), /新增 1 篇复盘.*1 项冲突/);
  assert.equal(journal.readJournal(storage).entries.length, 1);
  await button(harness.render(), "确认合并").props.onClick();
  const latest = journal.readJournal(storage);
  assert.equal(latest.entries.length, 2);
  assert.equal(latest.entries.find(row => row.id === fromOther.id).title, fromOther.title);
});

test("identical backups never trigger a redundant database write", async () => {
  const storage = memoryStorage();
  const sample = { ...journal.emptyJournal(), entries: [validEntry()] };
  journal.saveJournal(storage, sample);
  const harness = workspace(storage);
  let writes = 0;
  harness.setFlush(async () => { writes++; });
  const file = nodes(harness.render(), node => node.type === "input" && node.props.type === "file")[0];
  await file.props.onChange({ target: { files: [{ name: "same.json", size: 512, text: async () => JSON.stringify(sample) }] } });
  assert.match(text(harness.render()), /没有可新增的内容.*1 项重复/);
  const confirm = button(harness.render(), "确认合并");
  assert.equal(confirm.props.disabled, true);
  await confirm.props.onClick();
  assert.equal(writes, 0);
});

test("rule search combines category, wording and status without modifying the saved library", () => {
  const storage = memoryStorage();
  const common = { ...journal.createTradingRule(), condition: "等待信号", action: "按计划执行", invalidation: "信号失效" };
  const rules = [
    { ...common, id: "first", title: "控制仓位", category: "risk", status: "active" },
    { ...common, id: "second", title: "回踩确认", category: "entry", status: "testing" },
  ];
  journal.saveJournal(storage, { ...journal.emptyJournal(), rules });
  const saved = storage.getItem(journal.JOURNAL_STORAGE_KEY);
  const harness = workspace(storage);
  nodes(harness.render(), node => node.type === WorkspaceTabs)[0].props.onChange("rules");
  const control = label => nodes(nodes(harness.render(), node => node.type === "label" && text(node).startsWith(label))[0],
    node => node.type === "AppSelect" || node.type === "input")[0];
  const titles = () => nodes(harness.render(), node => node.type === "article").map(node => text(nodes(node, child => child.type === "h3")[0]));
  control("搜索规则").props.onChange({ target: { value: "风险" } });
  assert.deepEqual(titles(), ["控制仓位"]);
  control("规则状态").props.onChange({ target: { value: "testing" } });
  assert.deepEqual(titles(), []);
  assert.match(text(harness.render()), /没有符合筛选条件的规则/);
  control("搜索规则").props.onChange({ target: { value: "等待信号" } });
  assert.deepEqual(titles(), ["回踩确认"]);
  button(harness.render(), "清除规则筛选").props.onClick();
  assert.deepEqual(titles(), ["控制仓位", "回踩确认"]);
  assert.equal(storage.getItem(journal.JOURNAL_STORAGE_KEY), saved);
});

test("a retained review quote is labelled and excluded from quick observation prefill", () => {
  const storage = memoryStorage();
  const item = validEntry();
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [item] });
  const quote = { stale: true, asOfDate: item.date, asOfTime: "12:00:00", updatedAt: "2026-10-13 12:00 北京时间", price: 100.125 };
  const harness = workspace(storage, "https://example.test/review?stock=600519&compose=1", true, { "CN:600519": quote });
  assert.equal(editor(harness).props.quote, undefined);
  assert.equal(editor(harness).props.unavailableQuoteTime, quote.updatedAt);
  assert.match(text(harness.render()), /上次行情价¥100\.125/);
});

test("calendar reports both month totals and unique dates independently of record filters", () => {
  const storage = memoryStorage();
  const entries = ["2026-10-13", "2026-10-13", "2026-10-15", "2026-11-01"].map((date, i) => validEntry({ id: String(i), date }));
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries });
  const harness = workspace(storage);
  const calendar = nodes(harness.render(), node => node.type?.name === "ReviewCalendar")[0];
  const october = calendar.type({ ...calendar.props, month: "2026-10" });
  assert.match(text(october), /10 月共 3 篇 · 2 天有记录/);
  assert.equal(button(october, "13").props["aria-label"], "2026-10-13，2 篇复盘");
});

test("an account switch invalidates the backup preview even if both journals are empty", async () => {
  const harness = workspace();
  const file = nodes(harness.render(), node => node.type === "input" && node.props.type === "file")[0];
  const payload = JSON.stringify({ ...journal.emptyJournal(), entries: [validEntry()] });
  await file.props.onChange({ target: { files: [{ name: "mine.json", size: 512, text: async () => payload }] } });
  harness.setUser("bob");
  await button(harness.render(), "确认合并").props.onClick();
  assert.equal(harness.accountStorage.getItem(journal.JOURNAL_STORAGE_KEY), null);
  assert.match(text(harness.render()), /登录账户已变化/);
  assert.doesNotMatch(text(harness.render()), /确认合并|mine\.json/);
});

test("retrying an unacknowledged merge flushes that exact write and never adds duplicate rows", async () => {
  const harness = workspace();
  const file = nodes(harness.render(), node => node.type === "input" && node.props.type === "file")[0];
  const payload = JSON.stringify({ ...journal.emptyJournal(), entries: [validEntry()] });
  await file.props.onChange({ target: { files: [{ name: "sample.json", size: 512, text: async () => payload }] } });
  let attempts = 0;
  harness.setFlush(async () => { if (++attempts === 1) throw new Error("数据库确认超时"); });
  await button(harness.render(), "确认合并").props.onClick();
  assert.match(text(harness.render()), /数据库确认超时/);
  assert.doesNotMatch(text(harness.render()), /已导入 1 篇复盘/);
  await button(harness.render(), "确认合并").props.onClick();
  assert.equal(attempts, 2);
  assert.equal(journal.readJournal(harness.accountStorage).entries.length, 1);
  assert.match(text(harness.render()), /已导入 1 篇复盘/);
});

test("insight coverage counts trades in the selected currency, excluding observations and identifying pending fees", () => {
  const source = readFileSync(new URL("../app/features/review/ReviewInsights.tsx", import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, {
    exports,
    require(name) {
      if (name === "react/jsx-runtime") return jsxRuntime;
      if (name === "../../lib/tradingJournal") return journal;
      if (name.endsWith(".css")) return { default: new Proxy({}, { get: (_, key) => key }) };
      throw new Error(name);
    },
  });
  const closed = validEntry({ status: "complete", exitDate: "2026-10-13", exitPrice: 99, fees: 0 });
  const pending = { ...closed, id: "fee", fees: null };
  const observed = { ...closed, id: "watch", kind: "observation", operation: "observe" };
  const other = { ...closed, id: "usd", market: "US", code: "AAPL" };
  let edit;
  const tree = exports.MarketSamples({ entries: [closed, pending, observed, other], market: "CN", onEdit: value => { edit = value; } });
  const bar = nodes(tree, node => node.type === "progress")[0];
  assert.equal(bar.props.value, 1);
  assert.equal(bar.props.max, 2);
  assert.match(text(tree), /计入净盈亏 1 \/ 2 笔/);
  button(tree, "待补费用 1").props.onClick();
  assert.equal(edit, pending);
  const noTrades = exports.MarketSamples({ entries: [observed, other], market: "CN" });
  assert.equal(nodes(noTrades, node => node.type === "progress").length, 0);
  assert.match(text(noTrades), /尚无交易记录/);
  const loss = { ...closed, exitPrice: 97 };
  const flat = { ...closed, fees: 100 };
  let chosen;
  const distribution = exports.MarketSamples({
    entries: [closed, loss, flat, pending, observed, other], market: "CN", onShow: filter => { chosen = filter; },
  });
  for (const [index, outcome] of ["盈利", "亏损", "持平"].entries()) {
    button(distribution, outcome + " 1 笔").props.onClick();
    assert.match(chosen.label, new RegExp("A 股 .*" + outcome));
    assert.deepEqual([closed, loss, flat, pending, observed, other].filter(chosen.matches), [[closed, loss, flat][index]]);
  }
});

test("automatic observations use the exchange timestamp for ordering, including the New York afternoon", () => {
  const item = validEntry({ date: "2026-10-13", createdAt: "2026-10-13T06:30:00.000Z", quoteTime: "2026-10-13 14:30 北京时间" });
  const earlier = { asOfDate: item.date, asOfTime: "10:15:00", price: 90, updatedAt: "10:15" };
  const comparable = journal.canCompareReviewQuote;
  assert.equal(comparable(item, earlier, item.date), false);
  assert.equal(comparable(item, { ...earlier, asOfTime: undefined }, item.date), false);
  assert.equal(comparable(item, { ...earlier, asOfTime: "14:31:00" }, item.date), true);
  assert.equal(comparable(item, { ...earlier, asOfTime: undefined, dailyClose: true }, item.date), true);
  const us = { ...item, market: "US", code: "AAPL", createdAt: "2026-10-12T19:30:00.000Z", quoteTime: "2026-10-12 15:30:00 美东时间 · 延时报价" };
  assert.equal(comparable(us, { ...earlier, asOfDate: "2026-10-12", asOfTime: "15:45:00" }, item.date), true);
  assert.equal(comparable(us, { ...earlier, asOfDate: "2026-10-12", asOfTime: "15:10:00" }, item.date), false);
  assert.equal(comparable({ ...us, quoteTime: "2026-10-11 15:30:00 美东时间" }, earlier, item.date), false);
  assert.equal(comparable({ ...us, quoteTime: "2026-10-12 15:30 北京时间" }, earlier, item.date), false);
  const storage = memoryStorage();
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [item] });
  const harness = workspace(storage, undefined, true, { "CN:600519": earlier });
  assert.doesNotMatch(text(harness.render()), /-10\.00%/);
  assert.match(text(harness.render()), /行情时点早于观察|行情时点不足/);
});

test("observations suppress pre-adoption returns, including a demonstrably stale legacy baseline", () => {
  const item = validEntry({ kind: "observation", operation: "observe", date: "2026-10-13", createdAt: "2026-10-13T02:00:00.000Z",
    quoteTime: "2026-10-13 09:40:00 北京时间", operationPrice: 100 });
  const quote = { price: 110, asOfDate: item.date, asOfTime: "09:58:00", updatedAt: "09:58" };
  const compare = (entry, q) => journal.canCompareReviewQuote(entry, q, "2026-10-15");
  assert.equal(compare(item, quote), false);
  assert.equal(compare(item, { ...quote, asOfDate: "2026-10-14" }), false);
  const adopted = { ...item, quoteTime: "2026-10-13 10:00:00 北京时间", quoteRecordedAt: "2026-10-13T02:01:00.000Z" };
  assert.equal(compare(adopted, { ...quote, asOfTime: "10:00:59" }), false);
  assert.equal(compare(adopted, { ...quote, asOfTime: "10:01:00" }), false);
  assert.equal(compare({ ...adopted, updatedAt: "2026-10-14T02:00:00.000Z" }, { ...quote, asOfTime: "10:01:01" }), true);
  const storage = memoryStorage();
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [item] });
  const harness = workspace(storage, undefined, true, { "CN:600519": quote });
  assert.doesNotMatch(text(harness.render()), /\+10\.00%/);
  assert.match(text(harness.render()), /原观察报价过期/);
  assert.throws(() => journal.parseEditingReviewEntry({ ...adopted, quoteRecordedAt: "invalid" }), /取价时间/);
});

test("unrestorable content never replaces a recoverable draft and a valid correction clears its error", async () => {
  const storage = memoryStorage();
  const harness = workspace(storage);
  const item = validEntry();
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [item] });
  button(harness.render(), "编辑").props.onClick();
  const key = "trendsight.review-draft.v1";
  editor(harness).props.onChange({ ...item, lesson: "可恢复" });
  await harness.flushDraft();
  const prior = storage.getItem(key);
  assert.ok(prior);
  for (const invalid of [{ tags: ["a".repeat(101)] }, { mistakes: Array.from({ length: 51 }, (_, i) => "m" + i) },
    { thesis: "b".repeat(20001) }]) {
    editor(harness).props.onChange({ ...item, ...invalid });
    assert.match(text(await harness.flushDraft()), /未暂存/);
    assert.equal(storage.getItem(key), prior);
    assert.doesNotMatch(text(harness.render()), /编辑草稿已保存/);
  }
  editor(harness).props.onChange({ ...item, lesson: "已改好" });
  await harness.flushDraft();
  assert.doesNotMatch(text(harness.render()), /未暂存/);
  assert.equal(JSON.parse(storage.getItem(key)).entry.lesson, "已改好");
});

test("undoing an edit clears only the exact draft this window saved", async () => {
  for (const other of [false, true]) {
    const storage = memoryStorage();
    const original = validEntry();
    journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [original] });
    const harness = workspace(storage), key = "trendsight.review-draft.v1";
    button(harness.render(), "编辑").props.onClick();
    editor(harness).props.onChange({ ...original, lesson: "撤销前" });
    await harness.flushDraft();
    assert.ok(storage.getItem(key));
    const external = JSON.stringify({ entry: { ...original, lesson: "另一窗口" }, base: JSON.stringify(original) });
    if (other) storage.setItem(key, external);
    editor(harness).props.onChange(original);
    await harness.flushDraft();
    assert.equal(storage.getItem(key), other ? external : null);
    harness.unmount();
    const reopened = editor(workspace(storage));
    assert.equal(reopened?.props.entry.lesson, other ? "另一窗口" : undefined);
  }
});

test("a malformed editing draft leaves the saved-entry link and recovery after a storage update usable", () => {
  const storage = memoryStorage();
  const original = validEntry();
  const state = { ...journal.emptyJournal(), entries: [original] };
  journal.saveJournal(storage, state);
  storage.setItem("trendsight.review-draft.v1", "{");
  const link = workspace(storage, "https://example.test/review?entry=" + original.id);
  assert.equal(editor(link)?.props.entry.id, original.id);
  assert.equal(storage.getItem("trendsight.review-draft.v1"), "{");
  storage.setItem(journal.JOURNAL_STORAGE_KEY, "{");
  const failed = workspace(storage);
  assert.match(text(failed.render()), /暂停写入/);
  journal.saveJournal(storage, state);
  failed.storageChanged();
  assert.doesNotMatch(text(failed.render()), /暂停写入/);
  assert.ok(button(failed.render(), "编辑"));
});

test("backup preview checks compact UTF-8 bytes and cannot offer to undo an already submitted merge", async () => {
  const harness = workspace();
  const file = nodes(harness.render(), node => node.type === "input" && node.props.type === "file")[0];
  const load = async entries => {
    const raw = JSON.stringify({ ...journal.emptyJournal(), entries });
    await file.props.onChange({ target: { files: [{ name: "sample.json", size: Buffer.byteLength(raw), text: async () => raw }] } });
  };
  await load(Array.from({ length: 36 }, (_, i) => validEntry({ id: "entry" + i, thesis: "期".repeat(20000) })));
  assert.match(text(harness.render()), /2 MiB/);
  assert.doesNotMatch(text(harness.render()), /确认合并/);
  await load([validEntry()]);
  harness.setFlush(async () => { throw new Error("数据库确认超时"); });
  await button(harness.render(), "确认合并").props.onClick();
  assert.match(text(harness.render()), /不会撤回/);
  assert.ok(button(harness.render(), "关闭预览"));
});

test("research handoff retains sector locally; stale account controls cannot submit a decision", async () => {
  const storage = memoryStorage();
  storage.setItem("ticklens.screener-research-pool.v1", JSON.stringify([
    { symbol: "AAPL", market: "US", hypothesis: "利润率修复", invalidation: "毛利率下滑", sector: "消费电子", reviewDate: "2099-01-01" },
  ]));
  const pool = workspace(storage, "https://example.test/review?stock=US%3AAAPL&from=pool&compose=1");
  assert.equal(editor(pool).props.entry.tags[0], "行业·消费电子");
  assert.doesNotMatch(decodeURIComponent(pool.location.href), /利润率|消费电子/);
  pool.unmount();

  const original = validEntry({ reviewDate: "2026-10-15", status: "complete" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [original] });
  const harness = workspace(storage);
  const submit = nodes(harness.render(), node => node.type === ReviewFollowUp)[0].props.onSubmit;
  const decision = { verdict: "refuted", citations: [] };
  harness.setUser("bob");
  assert.equal(await submit("done", "推翻", "", decision), false);
  assert.equal(journal.readJournal(storage).entries[0].followUps, undefined);
  harness.setUser("alice");
  assert.equal(await submit("done", "推翻", "", decision), true);
  const recorded = journal.readJournal(storage).entries[0].followUps[0];
  assert.equal(recorded.assessment.verdict, "refuted");
  assert.equal(recorded.assessment.thesis, original.thesis);
  assert.equal(recorded.assessment.nextAction, original.nextAction);
});

test("Trade Intel links only the selected market and appends confirmed observations to the journal key", async () => {
  const storage = memoryStorage();
  const original = validEntry();
  const other = validEntry({ code: "600111", title: "另一只股票" });
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [original, other] });
  const writes = [];
  const harness = workspace({ ...storage, setItem: (key, value) => { writes.push(key); storage.setItem(key, value); } });
  const panel = () => nodes(harness.render(), node => node.type === TradeIntelObservations)[0].props;
  const entry = { code: "600519", market: "CN", date: "2026-10-13", id: "source-1", reason: "量能不足" };
  const observations = tradeIntel.parseTradeIntel(JSON.stringify([entry, { ...entry, id: 2, reason: "另一条理由" }]));
  const preview = tradeIntel.previewTradeIntel(observations, panel().journal, panel().userId);
  panel().onRelated(observations[0]);
  assert.match(text(harness.render()), /确认后入场/);
  assert.doesNotMatch(text(harness.render()), /另一只股票/);
  assert.deepEqual(writes, []);
  harness.setUser("bob");
  assert.equal(await panel().onImport(preview, new Set([0])), false);
  assert.deepEqual(writes, []);
  harness.setUser("alice");
  const updated = { ...original, thesis: "另一窗口已更改" };
  journal.saveJournal(storage, { ...journal.emptyJournal(), entries: [updated, other] });
  assert.equal(await panel().onImport(preview, new Set([0])), false);
  assert.deepEqual(writes, []);
  assert.match(text(harness.render()), /重新核对预览/);
  const refreshed = tradeIntel.previewTradeIntel(observations, panel().journal, panel().userId);
  harness.setFlush(async () => { throw new Error("确认超时"); });
  assert.equal(await panel().onImport(refreshed, new Set([0])), false);
  assert.match(text(harness.render()), /确认超时/);
  harness.setFlush(async () => {});
  assert.equal(await panel().onImport(refreshed, new Set([0])), true);
  assert.deepEqual(writes, [journal.JOURNAL_STORAGE_KEY, journal.JOURNAL_STORAGE_KEY]);
  const saved = journal.readJournal(storage);
  assert.deepEqual(saved.entries, [updated, other, observations[0]]);
  assert.match(text(harness.render()), /已新增 1 条 Trade Intel 观察草稿/);
  harness.unmount();
});

test("unconfirmed labels persist in autosave, drafts, completed reviews and subsequent edits", async () => {
  const app = workspace();
  button(app.render(), "＋ 写一篇复盘").props.onClick();
  editor(app).props.onChange(validEntry({ id: editor(app).props.entry.id, tags: ["原标签"], mistakes: ["原失误"] }));
  editor(app).props.onTagInputsChange({ tagInput: "原标签、重点,季度，重点", mistakeInput: " 未复核 " });
  await app.flushDraft();
  const previous = app.accountStorage.getItem("trendsight.review-draft.v1");
  editor(app).props.onTagInputsChange({ tagInput: "长".repeat(101), mistakeInput: "" });
  await app.flushDraft();
  assert.equal(app.accountStorage.getItem("trendsight.review-draft.v1"), previous);
  assert.match(text(app.render()), /本次更改未暂存/);
  app.unmount();
  const restored = workspace(app.accountStorage);
  const entry = editor(restored).props.entry;
  assert.deepEqual(entry.tags, ["原标签", "重点", "季度"]);
  assert.deepEqual(entry.mistakes, ["原失误", "未复核"]);
  for (const [label, complete] of [["保存草稿", false], ["完成", true], ["更新", true]]) {
    editor(restored).props.onTagInputsChange({ tagInput: label + ",重点", mistakeInput: label + "失误" });
    await editor(restored).props.onSave(complete);
    const record = journal.readJournal(restored.accountStorage).entries[0];
    assert.equal(record.status, complete ? "complete" : "draft");
    assert.equal(record.tags.at(-1), label);
    assert.equal(record.tags.filter(tag => tag === "重点").length, 1);
    assert.equal(record.mistakes.at(-1), label + "失误");
    button(restored.render(), "查看刚保存的记录").props.onClick();
    assert.equal(editor(restored).props.entry.id, entry.id);
    assert.deepEqual(editor(restored).props.tagInputs, reviewTags.emptyTagInputs);
  }
  editor(restored).props.onTagInputsChange({ tagInput: "仅改标签", mistakeInput: "仅改失误" });
  await restored.flushDraft();
  const reloaded = workspace(restored.accountStorage);
  assert.equal(editor(reloaded).props.entry.tags.at(-1), "仅改标签");
  assert.equal(editor(reloaded).props.entry.mistakes.at(-1), "仅改失误");
});

test("receipt opens a restored cross-stock draft while retaining the requested stock filter", async () => {
  const storage = memoryStorage();
  const edited = validEntry({ id: "prior-draft" });
  storage.setItem("trendsight.review-draft.v1", JSON.stringify({ entry: edited, base: "" }));
  const app = workspace(storage, "https://example.test/review?compose=1&stock=US%3AAAPL", false);
  const dialog = nodes(app.render(), n => n.type === ReviewDialog && n.props.open)[0];
  assert.match(dialog.props.title, /A 股 600519/);
  await editor(app).props.onSave(false);
  assert.match(text(app.render()), /当前列表未显示这篇复盘/);
  button(app.render(), "查看刚保存的记录").props.onClick();
  assert.equal(editor(app).props.entry.id, edited.id);
  editor(app).props.onCancel();
  assert.match(text(app.render()), /0 \/ 1 篇 · AAPL/);
  button(app.render(), "重置筛选").props.onClick();
  assert.equal(nodes(app.render(), n => n.type === ReviewFollowUp)[0].props.entry.id, edited.id);
  assert.doesNotMatch(text(app.render()), /当前列表未显示这篇复盘/);
});

function oneShare(overrides = {}) {
  return validEntry({ id: "first", date: "2026-12-28", entryDate: "2026-12-28", exitDate: "2026-12-29",
    operationPrice: 1000, entryPrice: 1000, exitPrice: 1100, fees: 0, quantity: 1, status: "complete", ...overrides });
}

async function loadReviewFile(harness, payload, name = "导入样本.json") {
  const input = nodes(harness.render(), node => node.props?.["aria-label"] === "导入复盘备份文件")[0];
  const raw = JSON.stringify(payload);
  await input.props.onChange({ target: { files: [{ name, size: Buffer.byteLength(raw), text: async () => raw }] } });
}

test("re-IDed one-share round trips require an explicit keep decision before they change the journal", async () => {
  const storage = memoryStorage();
  const base = { ...journal.emptyJournal(), entries: [oneShare()] };
  journal.saveJournal(storage, base);
  const harness = workspace(storage);
  const copy = { ...base.entries[0], id: "second" };
  await loadReviewFile(harness, { ...base, entries: [copy] });
  assert.match(text(harness.render()), /疑似重复 1 笔.*默认跳过/);
  assert.equal(button(harness.render(), "确认合并").props.disabled, true);
  await button(harness.render(), "确认合并").props.onClick();
  assert.equal(journal.journalStats(journal.readJournal(storage).entries, "CN").netPnl, 100);
  const select = nodes(harness.render(), item => item.props?.["aria-label"] === "疑似重复成交")[0];
  nodes(select, item => item.type === "input")[0].props.onChange({ target: { checked: true } });
  assert.equal(button(harness.render(), "确认合并").props.disabled, false);
  await button(harness.render(), "确认合并").props.onClick();
  const merged = journal.readJournal(storage);
  assert.equal(journal.journalStats(merged.entries, "CN").netPnl, 200);
  assert.deepEqual(merged.entries, [base.entries[0], copy]);
});

test("a reopened batch withdrawal removes only a confirmed duplicate and survives the next reload", async () => {
  const storage = memoryStorage();
  const base = { ...journal.emptyJournal(), entries: [oneShare()] };
  journal.saveJournal(storage, base);
  const view = workspace(storage);
  await loadReviewFile(view, { ...base, entries: [{ ...base.entries[0], id: "reimported" }] });
  const list = nodes(view.render(), item => item.props?.["aria-label"] === "疑似重复成交")[0];
  nodes(list, item => item.type === "input")[0].props.onChange({ target: { checked: true } });
  await button(view.render(), "确认合并").props.onClick();
  view.unmount();
  const reopened = workspace(storage);
  assert.match(text(reopened.render()), /导入批次历史.*导入样本\.json.*新增 1 项.*北京时间.*reimported/);
  await button(reopened.render(), "预览撤回此次合并").props.onClick();
  assert.match(text(reopened.render()), /撤回预览 · 将移除 1 项/);
  assert.equal(journal.readJournal(storage).entries.length, 2);
  await button(reopened.render(), "确认撤回").props.onClick();
  const restored = journal.readJournal(storage);
  assert.deepEqual(restored.entries, base.entries);
  assert.equal(journal.journalStats(restored.entries, "CN").netPnl, 100);
  assert.match(text(workspace(storage).render()), /已撤回 1 项/);
});

test("an edited import needs its own opt-in, and another edit invalidates even that decision", async () => {
  const storage = memoryStorage();
  const view = workspace(storage);
  await loadReviewFile(view, { ...journal.emptyJournal(), entries: [oneShare()] });
  await button(view.render(), "确认合并").props.onClick();
  const current = journal.readJournal(storage);
  current.entries[0].lesson = "编辑了正文，时间戳未更新";
  journal.saveJournal(storage, current);
  view.storageChanged();
  await button(view.render(), "预览撤回此次合并").props.onClick();
  assert.equal(button(view.render(), "确认撤回").props.disabled, true);
  assert.match(text(view.render()), /已编辑或无法核验/);
  const list = nodes(view.render(), item => item.props?.["aria-label"] === "撤回预览明细")[0];
  nodes(list, item => item.type === "input")[0].props.onChange({ target: { checked: true } });
  assert.equal(button(view.render(), "确认撤回").props.disabled, false);
  current.entries[0].lesson = "另一窗口也改了正文";
  journal.saveJournal(storage, current);
  await button(view.render(), "确认撤回").props.onClick();
  assert.match(text(view.render()), /重新预览撤回/);
  assert.deepEqual(journal.readJournal(storage), current);
});

test("delete identifies the actual stock, date and shares and undo restores both identically named records", async () => {
  const storage = memoryStorage();
  const first = oneShare({ id: "bank", code: "000001", name: "平安银行" });
  const second = oneShare({ id: "other", date: "2026-12-25", entryDate: "2026-12-25" });
  const initial = { ...journal.emptyJournal(), entries: [first, second] };
  journal.saveJournal(storage, initial);
  let allow = false;
  const view = workspace(storage, undefined, message => {
    assert.match(message, /000001.*2026-12-28.*1 股.*bank/s);
    return allow;
  });
  await button(view.render(), "删除").props.onClick();
  assert.deepEqual(journal.readJournal(storage), initial);
  allow = true;
  await button(view.render(), "删除").props.onClick();
  assert.deepEqual(journal.readJournal(storage).entries, [second]);
  await button(view.render(), "撤销删除").props.onClick();
  view.unmount();
  assert.deepEqual(journal.readJournal(storage), initial);
  assert.equal(journal.journalStats(journal.readJournal(storage).entries, "CN").netPnl, 200);
  assert.equal(nodes(workspace(storage).render(), node => node.type === ReviewFollowUp).length, 2);
});

test("portable backups verify anonymous provenance while retaining legacy and conflicting ID protections", async () => {
  const storage = memoryStorage();
  const base = { ...journal.emptyJournal(), entries: [oneShare()] };
  journal.saveJournal(storage, base);
  const view = workspace(storage);
  await button(view.render(), "导出备份").props.onClick();
  assert.match(text(view.render()), /复盘单项-1篇-.*UTC\+08\.json.*1 篇复盘/);
  const at = new Date("2026-12-30T16:01:02.003Z");
  const file = await backupFiles.journalBackup(base, "alice", at);
  assert.equal(backupFiles.backupFilename("复盘单项", at), "TrendSight-复盘单项-2026-12-31_00-01-02.003-UTC+08.json");
  assert.doesNotMatch(JSON.stringify(file), /alice|userId/);
  assert.equal(file.metadata.recordCount, 1);
  assert.equal(file.metadata.exportedAt, at.toISOString());
  await loadReviewFile(view, { ...file, entries: [{ ...base.entries[0], lesson: "修改同 ID" }] });
  assert.match(text(view.render()), /来源账户匹配.*1 项冲突/);
  assert.equal(button(view.render(), "确认合并").props.disabled, true);
  await loadReviewFile(view, await backupFiles.journalBackup(base, "bob", at));
  assert.match(text(view.render()), /来源账户不匹配/);
  await loadReviewFile(view, base);
  assert.match(text(view.render()), /来源未知.*1 项重复/);
  assert.deepEqual(journal.readJournal(storage), base);
});

test("old fractional CN fills are visible as pending in preview and stay out of realized results", async () => {
  const view = workspace();
  await loadReviewFile(view, { ...journal.emptyJournal(), entries: [oneShare({ quantity: 0.5 })] });
  assert.match(text(view.render()), /成交待核.*0\.5 股.*整数股/);
  await button(view.render(), "确认合并").props.onClick();
  const { entries } = journal.readJournal(view.accountStorage);
  assert.equal(entries[0].quantity, 0.5);
  assert.equal(journal.journalStats(entries, "CN").closedTrades, 0);
});

test("offline receipt acknowledges exactly one submitted observation and preserves only subsequent changes", async () => {
  for (const nextEdit of ["", "还有新输入"]) {
    const app = workspace();
    button(app.render(), "＋ 写一篇复盘").props.onClick();
    const note = { ...editor(app).props.entry, kind: "observation", thesis: "验证原文", title: "验证原文" };
    editor(app).props.onChange(note);
    await app.flushDraft();
    assert.match(text(app.render()), /已暂存，尚未加入复盘列表/);
    assert.equal(journal.readJournal(app.accountStorage).entries.length, 0);
    app.setFlush(async () => { throw new Error("离线写入未确认"); });
    await editor(app).props.onSave(false);
    assert.match(text(app.render()), /离线写入未确认/);
    if (nextEdit) editor(app).props.onChange({ ...note, thesis: nextEdit });
    app.setFlush(async () => {});
    app.storageChanged();
    assert.doesNotMatch(text(app.render()), /离线写入未确认|尚未同步/);
    if (nextEdit) {
      assert.equal(editor(app).props.entry.thesis, nextEdit);
      assert.match(text(app.render()), /仅后续修改尚未提交/);
      await editor(app).props.onSave(false);
    }
    assert.equal(editor(app), undefined);
    const stored = journal.readJournal(app.accountStorage);
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.entries[0].thesis, nextEdit || note.thesis);
    assert.equal(app.accountStorage.getItem("trendsight.review-draft.v1"), null);
    assert.equal(editor(workspace(app.accountStorage)), undefined);
  }
});

test("a repeated ID belongs to its latest import only, even when both files have identical bytes", async () => {
  const storage = memoryStorage();
  const view = workspace(storage);
  const payload = { ...journal.emptyJournal(), entries: [oneShare()] };
  await loadReviewFile(view, payload, "文件甲.json");
  await button(view.render(), "确认合并").props.onClick();
  const first = journal.readJournal(storage).importBatches[0];
  await button(view.render(), "删除").props.onClick();
  await loadReviewFile(view, payload, "文件乙.json");
  await button(view.render(), "确认合并").props.onClick();
  await button(view.render(), "撤销删除").props.onClick();
  assert.match(text(view.render()), /已有相同 ID/);
  const latest = journal.readJournal(storage);
  const obsolete = await journalImport.previewWithdrawal(latest, first.id);
  assert.equal(journalImport.planWithdrawal(obsolete, new Set()).size, 0);
  assert.match(obsolete.rows[0].reason, /重新导入/);
  assert.equal(journalImport.latestImports(latest).get("entries:first").name, "文件乙.json");
});

test("a collapsed quick observation survives remount without a modal or a journal entry", async () => {
  const storage = memoryStorage(), key = "trendsight.review-draft.v1";
  const app = workspace(storage);
  button(app.render(), "＋ 写一篇复盘").props.onClick();
  const note = { ...editor(app).props.entry, kind: "observation", thesis: "待查验的市场判断" };
  editor(app).props.onChange(note);
  editor(app).props.onModeChange("observation");
  editor(app).props.onFieldFocus("thesis");
  await app.flushDraft();
  assert.equal(JSON.parse(storage.getItem(key)).mode, "observation");
  app.unmount();
  const reloaded = workspace(storage);
  assert.equal(editor(reloaded).props.initialMode, "observation");
  assert.equal(editor(reloaded).props.resumeField, "thesis");
  const changed = { ...note, thesis: "追加了判断条件" };
  editor(reloaded).props.onChange(changed);
  await button(reloaded.render(), "暂存并收起").props.onClick();
  assert.equal(editor(reloaded), undefined);
  assert.equal(JSON.parse(storage.getItem(key)).collapsed, true);
  reloaded.unmount();
  const paused = workspace(storage);
  assert.equal(editor(paused), undefined);
  assert.equal(journal.readJournal(storage).entries.length, 0);
  button(paused.render(), "继续编辑").props.onClick();
  assert.equal(editor(paused).props.entry.id, note.id);
  assert.equal(editor(paused).props.entry.thesis, changed.thesis);
  assert.equal(editor(paused).props.initialMode, "observation");
  assert.equal(editor(paused).props.resumeField, "thesis");
  await editor(paused).props.onSave(false);
  assert.equal(journal.readJournal(storage).entries.length, 1);
  assert.equal(storage.getItem(key), null);
});

test("a newer editor snapshot in another window cannot be erased by collapsing", async () => {
  const storage = memoryStorage(), key = "trendsight.review-draft.v1";
  const app = workspace(storage);
  button(app.render(), "＋ 写一篇复盘").props.onClick();
  const local = { ...editor(app).props.entry, kind: "observation", thesis: "本窗口输入" };
  editor(app).props.onChange(local);
  await app.flushDraft();
  const external = JSON.stringify({ entry: { ...local, thesis: "另一窗口" }, base: "" });
  storage.setItem(key, external);
  await button(app.render(), "暂存并收起").props.onClick();
  assert.equal(editor(app).props.entry.thesis, local.thesis);
  assert.equal(storage.getItem(key), external);
  assert.match(text(app.render()), /其他窗口更新/);
});

test("network failures are translated once and delegated to the active account panel when visible", async () => {
  const app = workspace();
  button(app.render(), "＋ 写一篇复盘").props.onClick();
  const item = { ...editor(app).props.entry, kind: "observation", title: "网络复核", thesis: "保留输入" };
  editor(app).props.onChange(item);
  app.setFlush(async () => { throw new Error("Failed to fetch"); });
  await editor(app).props.onSave(false);
  assert.doesNotMatch(text(app.render()), /Failed to fetch/);
  assert.equal(text(app.render()).split("网络连接中断").length, 2);
  app.setSync({ phase: "error", error: "Failed to fetch" }, [journal.JOURNAL_STORAGE_KEY, "trendsight.review-draft.v1"]);
  const result = await app.flushDraft();
  assert.doesNotMatch(text(result), /Failed to fetch|网络连接中断|请重试账户同步/);
  assert.equal(editor(app).props.entry.thesis, "保留输入");
  app.setSync({ phase: "ready" });
  app.setFlush(async () => {});
  app.storageChanged();
  assert.equal(editor(app), undefined);
  assert.equal(journal.readJournal(app.accountStorage).entries.length, 1);
});

test("the same nine-record backup and insights count pending drafts and legacy executions identically", async () => {
  const entries = [
    ...[0.1, 0.2, 0.3].map(quantity => oneShare({ id: "legacy-" + quantity, quantity })),
    oneShare({ id: "questionable-draft", status: "draft", quantity: 0.5 }),
    oneShare({ id: "normal-draft", status: "draft", quantity: 2 }),
    oneShare({ id: "missing-quantity", status: "draft", quantity: null }),
    oneShare({ id: "adjustment", tradeMode: "adjustment", quantity: 0.4, adjustmentReason: "拆股" }),
    oneShare({ id: "simulation", tradeMode: "simulation", quantity: 0.6 }),
    oneShare(),
  ];
  const state = { ...journal.emptyJournal(), entries };
  const storage = memoryStorage();
  journal.saveJournal(storage, state);
  const view = workspace(storage);
  const backup = await backupFiles.journalBackup(state, "alice");
  await loadReviewFile(view, backup);
  const preview = nodes(view.render(), node => node.props?.["aria-label"] === "复盘备份预览")[0];
  assert.match(text(preview), /文件含 9 篇复盘.*9 项重复.*文件中有 4 篇成交待核/);
  assert.equal(button(preview, "确认合并").props.disabled, true);
  const list = nodes(preview, node => node.props?.["aria-label"] === "待核成交")[0];
  const pending = entries.filter(entry => journal.tradeGroup(entry) === "pending");
  assert.deepEqual(pending.map(entry => entry.quantity), [0.1, 0.2, 0.3, 0.5]);
  assert.equal(nodes(list, node => node.type === "li").length, pending.length);
  assert.match(text(list), /0\.5 股.*整数股/);
  assert.deepEqual(journal.readJournal(storage), state);
});
