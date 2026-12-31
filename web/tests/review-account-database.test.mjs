import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { createAccountDataHandlers } from "../app/api/account-data/route.ts";
import { accountDataMaxBytes } from "../app/lib/accountData.ts";
import { createAccountStorageClient } from "../app/lib/accountStorage.ts";
import { createAuthHandlers } from "../app/lib/authServer.ts";
import {
  JOURNAL_STORAGE_KEY, createReviewEntry, createTradingRule, createTradingStrategy,
  emptyJournal, parseJournal, readJournal, saveJournal, snapshotTradingRule,
} from "../app/lib/tradingJournal.ts";

const origin = "https://review.example.test";
const draftKey = "trendsight.review-draft.v1";

// Real SQLite executes the checked-in D1 migrations and every generated SQL statement.
// The identity dependency calls the real session reader through the auth /me handler.
function database(t) {
  const directory = mkdtempSync(join(tmpdir(), "review-account-database-"));
  const filename = join(directory, "personal.sqlite");
  let sqlite = new DatabaseSync(filename);
  let failWrites = false;
  const migrations = new URL("../drizzle/", import.meta.url);
  for (const name of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  const db = drizzle(async (sql, params, method) => {
    if (failWrites && /^(?:insert into|update) "account_data"/.test(sql)) throw new Error("simulated database unavailable");
    const statement = sqlite.prepare(sql);
    statement.setReturnArrays(true);
    if (method === "run") { statement.run(...params); return { rows: [] }; }
    return { rows: method === "get" ? statement.get(...params) : statement.all(...params) };
  });
  const auth = createAuthHandlers({ getDatabase: async () => db, logServiceError: (reason) => { throw reason; } });
  const handlers = createAccountDataHandlers({
    getDatabase: async () => db,
    identifyUser: async (request) => {
      const response = await auth.me(request);
      if (!response.ok) throw new Error("session service unavailable");
      return (await response.json()).user?.id ?? null;
    },
  });
  const fetcher = (cookie) => async (path, init = {}) => handlers[init.method ?? "GET"](new Request(`${origin}${path}`, {
    ...init, headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...init.headers },
  }));
  async function register(name) {
    const response = await auth.register(new Request(`${origin}/api/auth/register`, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ email: `${name}@example.test`, displayName: name, password: "TestPassword123!" }),
    }));
    assert.equal(response.status, 201);
    const { user } = await response.json();
    const cookie = response.headers.get("set-cookie").split(";")[0];
    return { user, cookie, fetch: fetcher(cookie) };
  }
  t.after(() => { sqlite.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    register, fetcher, handlers,
    reopen() { sqlite.close(); sqlite = new DatabaseSync(filename); },
    failWrites(value) { failWrites = value; },
    rows() { return sqlite.prepare("SELECT user_key, key, value, revision FROM account_data ORDER BY user_key, key").all(); },
  };
}

function journal(label = "按规则执行") {
  const entry = {
    ...createReviewEntry("2026-01-12", { code: "600519", name: "贵州茅台", market: "CN" }),
    title: label, status: "complete", operation: "buy", operationPrice: 1500,
    marketContext: "观察市场趋势", setup: "回调企稳", thesis: "价格达到既定条件",
    plannedEntry: 1500, stopLoss: 1450, targetPrice: 1650, entryPrice: 1500,
    quantity: 100, fees: 5, entryDate: "2026-01-12", emotion: "平静",
    tags: ["趋势"], mistakes: [], wentWell: "等待确认", lesson: "遵循计划",
    nextAction: "按止损条件执行", reviewDate: "2026-01-13",
  };
  const rule = {
    ...createTradingRule(entry), title: "确认后入场", condition: "回调企稳", action: "按计划买入",
    invalidation: "跌破止损价", category: "entry", status: "active", version: 3,
  };
  const strategy = { ...createTradingStrategy(), name: "趋势回调", description: "等待确认信号", ruleIds: [rule.id] };
  entry.strategyId = strategy.id;
  entry.ruleChecks = [{ ...snapshotTradingRule(rule), result: "followed", note: "已确认" }];
  return parseJournal({ version: 1, entries: [entry], rules: [rule], strategies: [strategy] });
}

const write = (userId, value, overrides = {}) => ({
  userId, key: JOURNAL_STORAGE_KEY, value: typeof value === "string" ? value : JSON.stringify(value),
  revision: 0, mutationId: crypto.randomUUID(), ...overrides,
});
const put = (fetcher, body) => fetcher("/api/account-data", { method: "PUT", body: JSON.stringify(body) });

test("qualitative reviews survive a database reopen while conflicting prices and fills cannot replace them", async t => {
  const api = database(t);
  const account = await api.register("qualitative");
  const note = {
    ...createReviewEntry("2026-01-12", { market: "US", code: "AAPL", name: "苹果" }),
    status: "complete", kind: "observation", title: "核查公告", thesis: "等待披露", lesson: "明确范围",
    nextAction: "回看披露", qualitativeReason: "未取得观察时点报价",
  };
  const state = journal();
  state.entries.push(note);
  const save = (entries, revision) => put(account.fetch, write(account.user.id, { ...state, entries }, { revision }));
  assert.equal((await save(state.entries, 0)).status, 200);
  api.reopen();
  for (const patch of [{ operationPrice: 120 }, { quantity: 1 }, { qualitativeReason: " " }, { kind: "trade" }]) {
    assert.equal((await save([{ ...note, ...patch }], 1)).status, 400);
  }
  const reloaded = createAccountStorageClient(account.fetch);
  await reloaded.hydrate(account.user.id);
  assert.deepEqual(readJournal(reloaded.storage), state);
  assert.equal(api.rows()[0].revision, 1);
});

test("complete reviews, operation prices, rule snapshots and strategies survive database reopening", async (t) => {
  const api = database(t);
  const alice = await api.register("alice");
  const state = journal();
  const client = createAccountStorageClient(alice.fetch);
  await client.hydrate(alice.user.id);
  saveJournal(client.storage, state);
  await client.flush();
  assert.equal(client.getStatus().pending, 0);
  assert.deepEqual(JSON.parse(api.rows()[0].value), state);
  api.reopen();
  const reloaded = createAccountStorageClient(alice.fetch);
  await reloaded.hydrate(alice.user.id);
  assert.deepEqual(readJournal(reloaded.storage), state);
  const response = await alice.fetch(`/api/account-data?userId=${alice.user.id}`);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("vary"), "Cookie");
});

test("real authenticated sessions isolate journals and drafts and reject a forged account owner", async (t) => {
  const api = database(t);
  const alice = await api.register("alice");
  const bob = await api.register("bob");
  const a = journal("Alice 私人复盘");
  const b = journal("Bob 私人复盘");
  assert.equal((await put(alice.fetch, write(alice.user.id, a))).status, 200);
  assert.equal((await put(alice.fetch, write(alice.user.id, "未完成的草稿", { key: draftKey }))).status, 200);
  assert.deepEqual((await (await bob.fetch("/api/account-data")).json()).entries, []);
  assert.equal((await bob.fetch(`/api/account-data?userId=${alice.user.id}`)).status, 401);
  assert.equal((await put(bob.fetch, write(alice.user.id, b))).status, 401);
  assert.equal((await put(bob.fetch, write(bob.user.id, b))).status, 200);
  for (const [account, expected] of [[alice, a], [bob, b]]) {
    const result = await (await account.fetch("/api/account-data")).json();
    assert.equal(result.userId, account.user.id);
    assert.deepEqual(JSON.parse(result.entries.find((entry) => entry.key === JOURNAL_STORAGE_KEY).value), expected);
    assert.equal(result.entries.some((entry) => entry.key === draftKey), account === alice);
  }
});

test("guest or forged session cannot read or persist a journal", async (t) => {
  const api = database(t);
  for (const cookie of [undefined, "ts_session=local-preview", `ts_session=${"a".repeat(64)}`]) {
    const fetcher = api.fetcher(cookie);
    assert.equal((await fetcher("/api/account-data")).status, 401);
    assert.equal((await put(fetcher, write("forged-user", journal()))).status, 401);
  }
  assert.deepEqual(api.rows(), []);
});

test("concurrent journal writes use CAS and preserve the successful version and failed local edit", async (t) => {
  const api = database(t);
  const alice = await api.register("alice");
  const first = createAccountStorageClient(alice.fetch);
  const stale = createAccountStorageClient(alice.fetch);
  await first.hydrate(alice.user.id);
  await stale.hydrate(alice.user.id);
  const saved = journal("已保存版本");
  const unsaved = journal("另一窗口的编辑");
  saveJournal(first.storage, saved);
  await first.flush();
  saveJournal(stale.storage, unsaved);
  await assert.rejects(stale.flush(), /其他窗口/);
  assert.equal(stale.getStatus().phase, "error");
  assert.equal(stale.getStatus().pending, 1);
  assert.deepEqual(readJournal(stale.storage), unsaved);
  assert.deepEqual(JSON.parse(api.rows()[0].value), saved);
  assert.equal(api.rows()[0].revision, 1);
  assert.deepEqual(JSON.parse(JSON.parse(stale.exportPending()).entries[0].value), unsaved);
});

test("invalid and oversized journal payloads cannot replace valid history; incomplete editor drafts remain allowed", async (t) => {
  const api = database(t);
  const alice = await api.register("alice");
  const original = journal();
  assert.equal((await put(alice.fetch, write(alice.user.id, original))).status, 200);
  const invalidEntry = structuredClone(original);
  invalidEntry.entries[0].operationPrice = -1;
  const incompleteEntry = structuredClone(original);
  incompleteEntry.entries[0].lesson = "";
  const invalidRule = structuredClone(original);
  invalidRule.rules[0].version = 0;
  const invalidStrategy = structuredClone(original);
  invalidStrategy.strategies[0].name = "";
  for (const value of ["not json", { version: 2, entries: [], rules: [], strategies: [] }, invalidEntry, incompleteEntry, invalidRule, invalidStrategy]) {
    const response = await put(alice.fetch, write(alice.user.id, value, { revision: 1 }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "复盘数据格式无效，原有记录未被修改", code: "INVALID_JOURNAL_DATA" });
  }
  assert.equal((await put(alice.fetch, write(alice.user.id, "x".repeat(accountDataMaxBytes + 1), { revision: 1 }))).status, 413);
  assert.deepEqual(JSON.parse(api.rows()[0].value), original);
  assert.equal(api.rows()[0].revision, 1);
  const draft = JSON.stringify({ entry: { title: "正在填写", operationPrice: -1 } });
  assert.equal((await put(alice.fetch, write(alice.user.id, draft, { key: draftKey }))).status, 200);
});

test("database failure rejects flush, preserves pending review and permits a successful retry", async (t) => {
  const api = database(t);
  const alice = await api.register("alice");
  const client = createAccountStorageClient(alice.fetch);
  await client.hydrate(alice.user.id);
  const state = journal("暂未保存的内容");
  api.failWrites(true);
  saveJournal(client.storage, state);
  await assert.rejects(client.flush(), /保存失败/);
  assert.equal(client.getStatus().phase, "error");
  assert.equal(client.getStatus().pending, 1);
  assert.deepEqual(readJournal(client.storage), state);
  assert.deepEqual(api.rows(), []);
  api.failWrites(false);
  await client.flush();
  assert.equal(client.getStatus().phase, "ready");
  assert.equal(client.getStatus().pending, 0);
  assert.deepEqual(JSON.parse(api.rows()[0].value), state);
});

test("empty journal is accepted without requiring any review or rule", async (t) => {
  const api = database(t);
  const alice = await api.register("alice");
  const response = await put(alice.fetch, write(alice.user.id, emptyJournal()));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(api.rows()[0].value), emptyJournal());
});

test("a previously empty window checks the server on demand and never replaces pending edits", async (t) => {
  const api = database(t);
  const alice = await api.register("alice");
  const old = createAccountStorageClient(alice.fetch);
  const author = createAccountStorageClient(alice.fetch);
  await Promise.all([old.hydrate(alice.user.id), author.hydrate(alice.user.id)]);
  const state = journal("新记录");
  saveJournal(author.storage, state);
  await author.flush();
  assert.equal(readJournal(old.storage).entries.length, 0);
  assert.equal(await old.refreshKey(JOURNAL_STORAGE_KEY), true);
  assert.deepEqual(readJournal(old.storage), state);
  assert.ok(old.listKeys()[0].savedAt);
  const local = journal("尚未确认");
  saveJournal(old.storage, local);
  assert.equal(await old.refreshKey(JOURNAL_STORAGE_KEY), undefined);
  assert.deepEqual(readJournal(old.storage), local);
  await old.flush();
});

test("read-only preview lists independent edits, allows a guarded merge and preserves other keys", async (t) => {
  const { compareJournal, accountCategory } = await import("../app/lib/accountComparison.ts");
  const api = database(t);
  const alice = await api.register("alice");
  const a = createAccountStorageClient(alice.fetch);
  const b = createAccountStorageClient(alice.fetch);
  await Promise.all([a.hydrate(alice.user.id), b.hydrate(alice.user.id)]);
  const first = journal("窗口 A");
  const second = journal("窗口 B");
  saveJournal(a.storage, first);
  await a.flush();
  saveJournal(b.storage, second);
  await assert.rejects(b.flushKey(JOURNAL_STORAGE_KEY), /其他窗口/);
  b.storage.setItem(draftKey, "independent draft");
  await b.flushKey(draftKey);
  const row = b.listKeys().find((item) => item.key === JOURNAL_STORAGE_KEY);
  assert.equal(accountCategory(row.key), "复盘、规则与策略");
  assert.ok(row.conflict && row.editedAt);
  const preview = await b.compareKey(row.key);
  assert.ok(preview.server.updatedAt);
  assert.equal(compareJournal(preview).overlaps, 0);
  assert.equal(compareJournal(preview).changes.length, 6);
  assert.deepEqual(readJournal(b.storage), second);
  assert.equal(api.rows().find((row) => row.key === JOURNAL_STORAGE_KEY).revision, 1);
  await b.combineJournal(preview);
  assert.equal(b.getStatus().pending, 0);
  await a.refreshKey(JOURNAL_STORAGE_KEY);
  assert.deepEqual(readJournal(a.storage).entries.map((row) => row.title), ["窗口 A", "窗口 B"]);
  assert.equal(api.rows().find((row) => row.key === JOURNAL_STORAGE_KEY).revision, 2);
});

test("the same journal record edited twice cannot be merged or forced over the server version", async (t) => {
  const { compareJournal } = await import("../app/lib/accountComparison.ts");
  const api = database(t);
  const alice = await api.register("alice");
  const a = createAccountStorageClient(alice.fetch);
  const b = createAccountStorageClient(alice.fetch);
  const initial = journal("原记录");
  await a.hydrate(alice.user.id);
  saveJournal(a.storage, initial);
  await a.flush();
  await b.hydrate(alice.user.id);
  const edited = (title) => ({ ...initial, entries: [{ ...initial.entries[0], title }] });
  saveJournal(a.storage, edited("服务器内容"));
  await a.flush();
  saveJournal(b.storage, edited("本机编辑"));
  await assert.rejects(b.flush(), /其他窗口/);
  const preview = await b.compareKey(JOURNAL_STORAGE_KEY);
  assert.equal(compareJournal(preview).overlaps, 1);
  await assert.rejects(b.combineJournal(preview), /无法安全合并/);
  assert.equal(JSON.parse(api.rows()[0].value).entries[0].title, "服务器内容");
  assert.equal(readJournal(b.storage).entries[0].title, "本机编辑");
  b.clear();
  await assert.rejects(b.combineJournal(preview), /无法安全合并/);
  assert.deepEqual(b.listKeys(), []);
});

test("a new server write between comparison and merge causes a fresh CAS conflict", async (t) => {
  const api = database(t);
  const alice = await api.register("alice");
  const a = createAccountStorageClient(alice.fetch);
  const b = createAccountStorageClient(alice.fetch);
  await Promise.all([a.hydrate(alice.user.id), b.hydrate(alice.user.id)]);
  const first = journal("初始");
  saveJournal(a.storage, first);
  await a.flush();
  saveJournal(b.storage, journal("独立记录"));
  await assert.rejects(b.flush(), /其他窗口/);
  const preview = await b.compareKey(JOURNAL_STORAGE_KEY);
  first.entries[0].title = "服务器刚刚修改";
  saveJournal(a.storage, first);
  await a.flush();
  await assert.rejects(b.combineJournal(preview), /其他窗口/);
  assert.equal(JSON.parse(api.rows()[0].value).entries[0].title, "服务器刚刚修改");
  assert.ok(b.listKeys()[0].conflict);
  assert.ok(readJournal(b.storage).entries.some((entry) => entry.title === "独立记录"));
});

test("conflict previews describe only the changed fields of a review", async () => {
  const { differingFields } = await import("../app/lib/accountComparison.ts");
  const local = journal().entries[0];
  const server = { ...local, lesson: "另一窗口更新了复盘" };
  assert.deepEqual(differingFields(local, server), [{ name: "核心经验", local: local.lesson, server: server.lesson }]);
});

test("a source review deleted in one window cannot be auto-merged with a new rule linked in another", async () => {
  const { compareJournal } = await import("../app/lib/accountComparison.ts");
  const entry = { ...createReviewEntry("2026-01-02"), kind: "observation", title: "来源记录" };
  const rule = { ...journal().rules[0], sourceEntryId: entry.id };
  const wrap = (state) => ({ value: JSON.stringify(state) });
  const base = wrap({ ...emptyJournal(), entries: [entry] });
  const linked = wrap({ ...emptyJournal(), entries: [entry], rules: [rule] });
  const deleted = wrap(emptyJournal());
  for (const [local, server] of [[linked, deleted], [deleted, linked]]) {
    const preview = compareJournal({ key: JOURNAL_STORAGE_KEY, base, local, server });
    assert.equal(preview.overlaps, 1);
    assert.equal(preview.combined, null);
  }
  // Historical imports with an already missing source must remain editable.
  const old = { ...emptyJournal(), rules: [rule] };
  const other = { ...entry, id: "independent" };
  const compatible = compareJournal({ key: JOURNAL_STORAGE_KEY, base: wrap(old), local: wrap(old),
    server: wrap({ ...old, entries: [other] }) });
  assert.equal(compatible.overlaps, 0);
  assert.equal(JSON.parse(compatible.combined).rules[0].sourceEntryId, entry.id);
});

test("scheduled decisions and citations survive authenticated storage and reject a substituted source on PUT", async t => {
  const { followUpReview } = await import("../app/lib/tradingJournal.ts");
  const api = database(t);
  const alice = await api.register("alice");
  const bob = await api.register("bob");
  const state = journal();
  state.entries[0] = followUpReview(state.entries[0], "done", "已核对原始报道", "", {
    verdict: "confirmed",
    citations: [{ stock: "600519", kind: "news", source: "样例", title: "订单公告",
      url: "https://example.test/event", publishedAt: "2026-01-13", receivedAt: "2026-01-14T01:00:00.000Z" }],
  });
  assert.equal((await put(alice.fetch, write(alice.user.id, state))).status, 200);
  api.reopen();
  const reloaded = createAccountStorageClient(alice.fetch);
  await reloaded.hydrate(alice.user.id);
  assert.deepEqual(readJournal(reloaded.storage), state);
  const other = createAccountStorageClient(bob.fetch);
  await other.hydrate(bob.user.id);
  assert.equal(readJournal(other.storage).entries.length, 0);
  const corrupt = structuredClone(state);
  corrupt.entries[0].followUps[0].assessment.citations[0].url = "data:text/html,foo";
  assert.equal((await put(alice.fetch, write(alice.user.id, corrupt, { revision: 1 }))).status, 400);
  assert.deepEqual(JSON.parse(api.rows()[0].value), state);
});

test("batch history follows independent changes through a real 409, reopen and guarded withdrawal", async t => {
  const { planJournalImport, previewWithdrawal, recordJournalImport, withdrawJournalImport } = await import("../app/lib/journalImport.ts");
  const { journalBackup } = await import("../app/lib/backupFiles.ts");
  const api = database(t);
  const account = await api.register("import-check");
  const importer = createAccountStorageClient(account.fetch);
  const editor = createAccountStorageClient(account.fetch);
  await Promise.all([importer.hydrate(account.user.id), editor.hydrate(account.user.id)]);
  const other = journal("其他窗口的独立交易");
  other.entries[0].quantity = 2;
  saveJournal(editor.storage, other);
  await editor.flush();
  const base = emptyJournal();
  const imported = await recordJournalImport(base, planJournalImport(base, journal("导入的交易")).state, "本人私有文件名.json");
  saveJournal(importer.storage, imported);
  await assert.rejects(importer.flushKey(JOURNAL_STORAGE_KEY), /其他窗口/);
  await importer.combineJournal(await importer.compareKey(JOURNAL_STORAGE_KEY));
  api.reopen();
  const reopened = createAccountStorageClient(account.fetch);
  await reopened.hydrate(account.user.id);
  const state = readJournal(reopened.storage);
  assert.equal(state.importBatches.length, 1);
  const [batch] = state.importBatches;
  assert.equal(batch.items.length, 3);
  assert.equal(batch.name, "本人私有文件名.json");
  assert.doesNotMatch(JSON.stringify(await journalBackup(state, account.user.id)), /本人私有文件名|importBatches/);
  const preview = await previewWithdrawal(state, batch.id);
  assert.ok(preview.rows.every(row => !row.edited && !row.reason));
  const withdrawn = withdrawJournalImport(state, preview, new Set());
  saveJournal(reopened.storage, withdrawn);
  await reopened.flush();
  await editor.refreshKey(JOURNAL_STORAGE_KEY);
  const after = readJournal(editor.storage);
  assert.deepEqual(after.entries, other.entries);
  assert.deepEqual(after.rules, other.rules);
  assert.deepEqual(after.strategies, other.strategies);
  assert.deepEqual(after.importBatches[0].withdrawal.removed, [0, 1, 2]);
  await assert.rejects(previewWithdrawal(after, batch.id), /已撤回/);
  const bad = structuredClone(after);
  bad.importBatches[0].withdrawal.removed.push(3);
  assert.equal((await put(account.fetch, write(account.user.id, bad, { revision: 3 }))).status, 400);
  assert.equal(api.rows()[0].revision, 3);
});

test("withdrawing an import protects references from later reviews through strategy, rule and source", async () => {
  const { planJournalImport, planWithdrawal, previewWithdrawal, recordJournalImport } = await import("../app/lib/journalImport.ts");
  const base = emptyJournal();
  const incoming = journal();
  const state = await recordJournalImport(base, planJournalImport(base, incoming).state, "规则.json");
  const added = { ...createReviewEntry("2026-12-28"), strategyId: state.strategies[0].id };
  const linked = { ...state, entries: [...state.entries, added] };
  const preview = await previewWithdrawal(linked, state.importBatches[0].id);
  assert.equal(planWithdrawal(preview, new Set()).size, 0);
  const copy = { ...incoming.entries[0], id: "copy" };
  const duplicate = planJournalImport({ ...base, entries: [copy] }, incoming);
  assert.equal(duplicate.skippedCount, 1);
  assert.equal(duplicate.dependentSkips, 2);
  assert.equal(duplicate.addedRules, 0);
  assert.equal(duplicate.addedStrategies, 0);
});
