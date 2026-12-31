import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as auth from "../app/lib/authClient.ts";
import * as backupFiles from "../app/lib/backupFiles.ts";
import { accountCategory, differingFields } from "../app/lib/accountComparison.ts";
import { JOURNAL_STORAGE_KEY, createReviewEntry, emptyJournal, parseJournal, parseJournalBackup } from "../app/lib/tradingJournal.ts";

const user = { id: "test", email: "test@example.org", displayName: "测试", bio: "", createdAt: "2026-01-01T00:00:00Z" };
const nodes = tree => Array.isArray(tree) ? tree.flatMap(nodes) : tree?.props ? [tree, ...nodes(tree.props.children)] : [];

function screen(component, { props, exportName = "AccountSyncHistory", rows = [], entries = [], confirm, logout, request, search = "?next=%2Freview", session = {} } = {}) {
  let cursor = 0;
  let focused;
  let download;
  let navigationGuard;
  const state = [];
  const requests = [];
  const imports = {
    "react/jsx-runtime": jsx,
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial;
        return [state[i], next => { state[i] = next; }];
      },
      useEffect(run) { run(); },
      useId: () => "sync-details",
      useSyncExternalStore: (_, read) => read(),
    },
    "next/link": { default: "a" },
    "next/navigation": {
      useRouter: () => ({ replace: path => requests.push(path) }),
      useSearchParams: () => new URLSearchParams(search),
    },
    "./AuthProvider": { useAuth: () => ({
      user: component === "AuthForm" ? null : session.user ?? user, syncStatus: session.syncStatus ?? "ready", refresh: async () => session.user ?? user,
      logout: () => { requests.push("/api/auth/logout"); return logout?.(); },
    }) },
    "../hooks/useUnsavedChanges": { useUnsavedChanges(dirty, message) { navigationGuard = { dirty, message }; } },
    "./AppearanceProvider": { useAppearance: () => ({ appearance: "light" }) },
    "./SiteBanner": { default: () => null },
    "./AccountSync": { AccountSyncHistory: () => null },
    "./PositionRecovery": { default: () => null },
    "./Auth.module.css": { default: {} },
    "../lib/authClient": { ...auth, authRequest: (url, init) => { requests.push(url); return request?.(url, init); } },
    "../lib/accountComparison": { accountCategory, differingFields },
    "../lib/tradingJournal": { JOURNAL_STORAGE_KEY, parseJournal },
    "../lib/backupFiles": backupFiles,
    "../lib/accountStorage": {
      listAccountStorageKeys: () => rows.slice(),
      getAccountStorageStatus: () => ({ userId: user.id, pending: rows.filter(row => row.editedAt).length }),
      getConfirmedAccountEntry: key => entries.find(entry => entry.key === key) ?? null,
    },
  };
  const source = readFileSync(new URL(`../app/components/${component}.tsx`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, require: name => imports[name], Blob, Error, URLSearchParams,
    window: { location: { search: "?stock=600519" }, setTimeout() {}, confirm },
    URL: { createObjectURL(blob) { download = blob; return "blob:test"; } },
    document: { createElement: () => ({ click() {} }), querySelector: selector => ({ focus() { focused = selector; } }) },
  });
  const render = () => { cursor = 0; return (exports.default ?? exports[exportName])(props); };
  const input = name => nodes(render()).find(node => node.props.name === name)?.props;
  const form = i => nodes(render()).filter(node => node.type === "form")[i].props;
  return {
    input, requests, html: () => renderToStaticMarkup(render()), download: () => download,
    guard() { render(); return navigationGuard; },
    button: label => nodes(render()).find(node => node.type === "button" && node.props.children === label)?.props,
    edit(name, value, i = 0) {
      const event = { target: { name, value } };
      input(name).onChange(event);
      form(i).onChange?.(event);
    },
    async submit(i = 0) {
      const currentTarget = { querySelector: selector => ({ focus() { focused = selector; } }) };
      await form(i).onSubmit({ preventDefault() {}, currentTarget });
      render();
      return focused;
    },
  };
}

test("overflowing account comparisons are keyboard reachable and distinguish each side", () => {
  const ui = screen("AccountSync", { exportName: "AccountDifference", props: { local: "本地", server: "较长的内容".repeat(250) } });
  assert.match(ui.html(), /<pre tabindex="0" role="group" aria-label="本机 · 内容">本地<\/pre>/i);
  assert.match(ui.html(), /<pre tabindex="0" role="group" aria-label="服务器 · 内容">较长的内容/i);
});

test("collapsing a sync alert keeps the conflict visible and the existing preview and recovery controls mounted", () => {
  const rows = [{ key: "ticklens.appearance.v1", conflict: true, editedAt: "2026-12-29T10:00:00Z" }];
  const ui = screen("AccountSync", { exportName: "AccountSyncNotice", rows, props: { children: "未保存的更改" } });
  const toggle = ui.button("收起详情");
  assert.equal(toggle["aria-expanded"], true);
  assert.equal(toggle["aria-controls"], "sync-details");
  toggle.onClick();
  assert.equal(ui.button("展开详情")["aria-expanded"], false);
  assert.match(ui.html(), /1 类数据有版本冲突[\s\S]*id="sync-details" hidden=""[\s\S]*对照服务器差异[\s\S]*未保存的更改/);
  ui.button("展开详情").onClick();
  assert.doesNotMatch(ui.html(), /id="sync-details" hidden/);
  assert.match(ui.html(), /导出本机版本/);
  assert.deepEqual(ui.requests, []);
});

test("login keeps a visible page title, a separate password toggle and the destination when switching modes", () => {
  const ui = screen("AuthForm", { props: { mode: "login" } });
  const html = ui.html();
  assert.match(html, /<h1 id="auth-title">登录 TrendSight<\/h1>/);
  assert.match(html, /href="\/register\?next=%2Freview"/);
  assert.equal(ui.input("password").autoComplete, "current-password");
  assert.equal(ui.button("显示")["aria-controls"], ui.input("password").id);
  ui.button("显示").onClick();
  assert.equal(ui.input("password").type, "text");
  ui.button("隐藏").onClick();
  assert.equal(ui.input("password").type, "password");
  assert.deepEqual(ui.requests, []);
});

test("client navigation preserves the routed security and nested view through login and registration", async () => {
  const next = "/?stock=600519&tab=financials&finance=trends";
  const search = "?next=" + encodeURIComponent(next);
  for (const mode of ["login", "register"]) {
    const form = screen("AuthForm", { props: { mode }, search, request: async () => ({ user }) });
    const alternate = mode === "login" ? "/register" : "/login";
    assert.ok(form.html().includes('href="' + alternate + search + '"'));
    if (mode === "register") {
      form.edit("displayName", "账户");
      form.edit("passwordConfirmation", "password8");
    }
    form.edit("password", "password8");
    await form.submit();
    assert.equal(form.requests.at(-1), next);
    const unsafe = screen("AuthForm", { props: { mode }, search: "?next=%2F%2Fexample.org" });
    assert.ok(unsafe.html().includes('href="' + alternate + '"'));
  }
});

test("registration focuses the incorrect field, clears stale feedback and preserves the return path", async () => {
  const ui = screen("AuthForm", { props: { mode: "register" } });
  assert.match(ui.html(), /href="\/login\?next=%2Freview"/);
  ui.edit("displayName", "测试");
  ui.edit("password", "invalidpassword");
  ui.edit("passwordConfirmation", "otherpass8");
  assert.match(await ui.submit(), /"password"/);
  assert.equal(ui.input("password")["aria-invalid"], true);
  assert.match(ui.html(), /密码需要同时包含英文字母和数字/);
  ui.edit("password", "password8");
  assert.equal(ui.input("password")["aria-describedby"], "password-help");
  assert.match(await ui.submit(), /"passwordConfirmation"/);
  assert.equal(ui.input("passwordConfirmation")["aria-describedby"], "auth-error");
  ui.edit("passwordConfirmation", "password8");
  assert.doesNotMatch(ui.html(), /role="alert"/);
  assert.equal(ui.button("显示").type, "button");
  ui.button("显示").onClick();
  assert.equal(ui.input("passwordConfirmation").type, "text");
  assert.equal(ui.input("password").value, "password8");
  assert.deepEqual(ui.requests, []);
});

test("profile undo restores original values without writing or retaining email verification input", async () => {
  const ui = screen("AccountProfile");
  ui.edit("email", "different@example.org");
  ui.edit("emailCurrentPassword", "test_only");
  ui.edit("displayName", "新昵称");
  assert.match(ui.html(), /资料尚未保存/);
  ui.button("撤销修改").onClick();
  assert.equal(ui.input("displayName").value, user.displayName);
  assert.equal(ui.input("emailCurrentPassword"), undefined);
  assert.equal(ui.button("保存个人信息").disabled, true);
  ui.edit("email", "different@example.org");
  assert.equal(ui.input("emailCurrentPassword").value, "");
  ui.edit("newPassword", "password8", 1);
  ui.edit("newPasswordConfirmation", "password9", 1);
  assert.match(await ui.submit(1), /"newPasswordConfirmation"/);
  assert.equal(ui.input("newPasswordConfirmation")["aria-invalid"], true);
  assert.deepEqual(ui.requests, []);
});

test("logout asks before discarding profile and password edits, cancellation keeps the form private and editable", async () => {
  const prompts = [];
  let discard = false;
  const ui = screen("AccountProfile", { confirm: message => { prompts.push(message); return discard; } });
  ui.edit("bio", "draft bio");
  ui.button("退出登录").onClick();
  assert.deepEqual(ui.requests, []);
  assert.match(prompts[0], /个人资料.*放弃/);
  assert.equal(ui.input("bio").value, "draft bio");
  ui.edit("email", "unsaved@example.org");
  ui.edit("emailCurrentPassword", "verifySecret");
  ui.edit("newPassword", "draftSecret", 1);
  ui.button("退出登录").onClick();
  assert.match(prompts[1], /个人资料.*密码/);
  assert.doesNotMatch(prompts.join(""), /draft bio|unsaved@example|verifySecret|draftSecret/);
  assert.equal(ui.input("email").value, "unsaved@example.org");
  assert.equal(ui.input("emailCurrentPassword").value, "verifySecret");
  assert.equal(ui.input("newPassword").value, "draftSecret");
  assert.equal(ui.button("保存个人信息").disabled, false);
  assert.deepEqual(ui.requests, []);
  ui.button("撤销修改").onClick();
  discard = true;
  ui.button("退出登录").onClick();
  await new Promise(setImmediate);
  assert.match(prompts[2], /密码.*放弃/);
  assert.doesNotMatch(prompts[2], /个人资料/);
  assert.deepEqual(ui.requests, ["/api/auth/logout", "/"]);
});

test("profile save blocks logout, a failed save still needs confirmation and a successful save clears it", async () => {
  const pending = Promise.withResolvers();
  const prompts = [];
  const ui = screen("AccountProfile", {
    confirm: message => { prompts.push(message); return false; },
    request: () => pending.promise,
  });
  ui.edit("displayName", "新昵称");
  const saving = ui.submit();
  assert.equal(ui.button("退出登录").disabled, true);
  ui.button("退出登录").onClick();
  assert.deepEqual(prompts, []);
  assert.deepEqual(ui.requests, ["/api/auth/profile"]);
  pending.resolve({ user });
  await saving;
  ui.button("退出登录").onClick();
  await new Promise(setImmediate);
  assert.deepEqual(prompts, []);
  assert.deepEqual(ui.requests, ["/api/auth/profile", "/api/auth/logout", "/"]);

  const failed = screen("AccountProfile", {
    confirm: message => { prompts.push(message); return false; },
    request: async () => { throw new Error("保存失败"); },
  });
  failed.edit("displayName", "等待重试");
  await failed.submit();
  failed.button("退出登录").onClick();
  assert.equal(prompts.length, 1);
  assert.equal(failed.input("displayName").value, "等待重试");
  assert.deepEqual(failed.requests, ["/api/auth/profile"]);
});

test("a failed workspace flush preserves form drafts and undo clears the logout warning", async () => {
  let warnings = 0;
  const ui = screen("AccountProfile", {
    confirm: () => { warnings++; return true; },
    logout: async () => { throw new Error("工作台尚未同步"); },
  });
  ui.edit("displayName", "未保存");
  ui.button("退出登录").onClick();
  await new Promise(setImmediate);
  assert.equal(warnings, 1);
  assert.equal(ui.input("displayName").value, "未保存");
  assert.match(ui.html(), /工作台尚未同步/);
  ui.button("撤销修改").onClick();
  ui.button("退出登录").onClick();
  await new Promise(setImmediate);
  assert.equal(warnings, 1);
  assert.deepEqual(ui.requests, ["/api/auth/logout", "/api/auth/logout"]);
});

test("account history prioritizes pending changes and backs up only confirmed versions, including deletions", async () => {
  const savedAt = "2026-12-22T07:10:00.000Z";
  const editedAt = "2026-12-22T08:20:00.000Z";
  const rows = [
    { key: "ticklens.watchlist.v1", savedAt },
    { key: "ticklens.holdings.v1", savedAt, editedAt, conflict: true, error: "409" },
    { key: "ticklens.appearance.v1", editedAt },
  ];
  const entries = [
    { key: rows[0].key, revision: 4, value: null },
    { key: rows[1].key, revision: 7, value: "[]" },
  ];
  const ui = screen("AccountSync", { rows, entries });
  assert.match(ui.html(), /2 类有未同步更改.*持仓.*版本冲突.*版本 7.*15:10:00.*本机编辑.*16:20:00.*外观.*暂无已确认版本.*自选股.*已删除/s);
  ui.button("备份全部已确认数据").onClick();
  const result = JSON.parse(await ui.download().text());
  assert.equal(result.userId, user.id);
  assert.deepEqual(result.entries, [entries[1], entries[0]]);
  const pendingOnly = screen("AccountSync", { rows: [rows[2]] });
  assert.equal(pendingOnly.button("备份全部已确认数据").disabled, true);
  assert.equal(pendingOnly.button("备份已确认版").disabled, true);
});

test("account exports preserve the archive and add anonymous source metadata to portable journal backups", async () => {
  const state = { ...emptyJournal(), entries: [createReviewEntry("2026-12-31")] };
  const entry = { key: JOURNAL_STORAGE_KEY, value: JSON.stringify(state), revision: 4,
    mutationId: "confirmed-journal", updatedAt: "2026-12-31T08:00:00.000Z" };
  const ui = screen("AccountSync", { rows: [{ key: entry.key, savedAt: entry.updatedAt }], entries: [entry] });
  assert.match(ui.html(), /href="\/review".*同账户整包.*其他类别不会导入.*不含账户标识/);
  ui.button("备份全部已确认数据").onClick();
  const archive = JSON.parse(await ui.download().text());
  assert.match(ui.html(), /账户整包-已确认数据-\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.\d{3}-UTC\+08\.json.*1 条已确认记录/);
  assert.deepEqual(archive, { userId: user.id, entries: [entry] });
  assert.throws(() => parseJournal(archive), /不支持的字段/);
  assert.deepEqual(parseJournalBackup(archive, user.id), { incoming: state, archiveRevision: 4 });
  await ui.button("备份").onClick();
  const single = JSON.parse(await ui.download().text());
  const { metadata, ...portable } = single;
  assert.deepEqual(portable, state);
  assert.equal(metadata.sourceId, await backupFiles.journalSourceId(user.id, metadata.exportedAt));
  assert.equal(metadata.recordCount, 1);
  assert.match(ui.html(), /账户分类-复盘单项-1篇-.*UTC\+08\.json.*1 篇复盘/);
  assert.deepEqual(parseJournalBackup(single, user.id).incoming, state);
  assert.deepEqual(parseJournalBackup(portable, user.id), { incoming: state, archiveRevision: null });
});

test("registration and password changes guide confirmation without submitting credentials", () => {
  for (const [component, name, index] of [["AuthForm", "password", 0], ["AccountProfile", "newPassword", 1]]) {
    const ui = screen(component, { props: { mode: "register" } });
    ui.edit(name, "short", index);
    assert.match(ui.html(), /密码需要 8–128 个字符/);
    ui.edit(name, "longpassword9", index);
    assert.match(ui.html(), /格式符合要求/);
    ui.edit(name + "Confirmation", "longpass", index);
    assert.match(ui.html(), /继续输入确认密码/);
    ui.edit(name + "Confirmation", "longpassword8", index);
    assert.match(ui.html(), /密码不一致/);
    ui.edit(name + "Confirmation", "longpassword9", index);
    assert.match(ui.html(), /两次密码输入一致/);
    assert.deepEqual(ui.requests, []);
  }
});

test("profile keeps the original per-field values through a session refresh and never overwrites without confirmation", async () => {
  const session = { user: { ...user } };
  const writes = [];
  let accepted = false;
  const ui = screen("AccountProfile", {
    session,
    confirm: message => { assert.match(message, /昵称.*覆盖/); return accepted; },
    request: async (_, init) => {
      writes.push(JSON.parse(init.body));
      session.user = { ...session.user, displayName: "本页昵称" };
      return { user: session.user };
    },
  });
  ui.edit("displayName", "本页昵称");
  session.user = { ...user, displayName: "另一个窗口", bio: "新简介" };
  assert.match(ui.html(), /服务器当前值.*另一个窗口/);
  assert.equal(ui.input("bio").value, "新简介");
  await ui.submit();
  assert.deepEqual(writes, []);
  assert.equal(ui.input("displayName").value, "本页昵称");
  accepted = true;
  await ui.submit();
  assert.deepEqual(writes, [{ userId: user.id, displayName: "本页昵称", expected: { displayName: "另一个窗口" } }]);
  assert.equal(ui.guard().dirty, false);
});

test("409 keeps the local profile and accepting server conflicts still allows saving disjoint edits", async () => {
  const session = { user: { ...user } };
  const writes = [];
  const ui = screen("AccountProfile", {
    session,
    request: async (_, init) => {
      writes.push(JSON.parse(init.body));
      if (writes.length === 1) {
        session.user = { ...user, displayName: "更新过的昵称" };
        throw new auth.ProfileUpdateError("已修改", "PROFILE_CONFLICT", session.user);
      }
      session.user = { ...session.user, bio: "本地简介" };
      return { user: session.user };
    },
  });
  ui.edit("displayName", "旧窗口的昵称");
  ui.edit("bio", "本地简介");
  await ui.submit();
  assert.deepEqual(writes[0].expected, { displayName: user.displayName, bio: "" });
  assert.equal(ui.input("displayName").value, "旧窗口的昵称");
  assert.equal(ui.guard().dirty, true);
  assert.match(ui.html(), /服务器当前值.*更新过的昵称/);
  ui.button("采用服务器的冲突项").onClick();
  assert.equal(ui.input("displayName").value, "更新过的昵称");
  assert.equal(ui.input("bio").value, "本地简介");
  await ui.submit();
  assert.deepEqual(writes[1], { userId: user.id, bio: "本地简介", expected: { bio: "" } });
  assert.equal(ui.guard().dirty, false);
});

test("the account leave guard only covers changed values, suspends for explicit logout and returns after a failed logout", async () => {
  const pending = Promise.withResolvers();
  const session = { syncStatus: "error" };
  const ui = screen("AccountProfile", { session, confirm: () => true, logout: () => pending.promise });
  assert.equal(ui.guard().dirty, false);
  ui.edit("bio", "草稿");
  assert.equal(ui.guard().dirty, true);
  ui.edit("bio", "");
  assert.equal(ui.guard().dirty, false);
  ui.edit("newPassword", "draftSecret", 1);
  assert.equal(ui.guard().dirty, true);
  assert.doesNotMatch(ui.guard().message, /draftSecret/);
  ui.button("退出登录").onClick();
  assert.equal(ui.guard().dirty, false);
  pending.reject(Object.assign(new Error("需要同步"), { code: "SYNC_REQUIRED" }));
  await new Promise(setImmediate);
  assert.equal(ui.guard().dirty, true);
  assert.match(ui.html(), /需要同步/);
  session.syncStatus = "ready";
  assert.equal(ui.guard().dirty, true);
  assert.doesNotMatch(ui.html(), /需要同步/);
  session.syncStatus = "error";
  assert.doesNotMatch(ui.html(), /需要同步/);
  ui.edit("newPassword", "", 1);
  assert.equal(ui.guard().dirty, false);
});

test("a logout error independent of workspace synchronization survives sync recovery", async () => {
  const session = { syncStatus: "error" };
  const ui = screen("AccountProfile", { session, logout: async () => { throw new Error("退出服务失败"); } });
  ui.button("退出登录").onClick();
  await new Promise(setImmediate);
  session.syncStatus = "ready";
  assert.match(ui.html(), /退出服务失败/);
});

test("incorrect email verification focuses and describes the password field without losing the new email", async () => {
  const ui = screen("AccountProfile", {
    request: async () => { throw new auth.ProfileUpdateError("当前密码不正确", "INVALID_PASSWORD"); },
  });
  ui.edit("email", "new@example.org");
  ui.edit("emailCurrentPassword", "incorrect");
  assert.match(await ui.submit(), /"emailCurrentPassword"/);
  assert.equal(ui.input("emailCurrentPassword")["aria-invalid"], true);
  assert.equal(ui.input("emailCurrentPassword")["aria-describedby"], "profile-error");
  assert.match(ui.html(), /id="profile-error".*当前密码不正确/);
  assert.equal(ui.input("email").value, "new@example.org");
  ui.edit("emailCurrentPassword", "corrected");
  assert.equal(ui.input("emailCurrentPassword")["aria-invalid"], false);
  assert.doesNotMatch(ui.html(), /当前密码不正确/);
});

test("the registration toggle announces both password fields without changing either value or submitting", () => {
  const ui = screen("AuthForm", { props: { mode: "register" } });
  ui.edit("password", "sample-passcode1");
  ui.edit("passwordConfirmation", "sample-passcode2");
  const show = ui.button("显示");
  assert.equal(show["aria-label"], "显示密码和确认密码");
  assert.equal(show["aria-controls"], [ui.input("password").id, ui.input("passwordConfirmation").id].join(" "));
  show.onClick();
  assert.equal(ui.input("passwordConfirmation").type, "text");
  const hide = ui.button("隐藏");
  assert.equal(hide["aria-label"], "隐藏密码和确认密码");
  hide.onClick();
  assert.equal(ui.input("passwordConfirmation").type, "password");
  assert.equal(ui.input("password").value, "sample-passcode1");
  assert.equal(ui.input("passwordConfirmation").value, "sample-passcode2");
  assert.deepEqual(ui.requests, []);
});

test("email fields require a full domain for account creation, login and profile edits", () => {
  for (const ui of [screen("AuthForm", { props: { mode: "register" } }), screen("AuthForm", { props: { mode: "login" } }), screen("AccountProfile")]) {
    const pattern = new RegExp("^(?:" + ui.input("email").pattern + ")$");
    assert.ok(pattern.test("name+tag@example.org"));
    assert.equal(pattern.test("name@example"), false);
  }
});

test("an unchanged password is rejected locally and focuses the new password field", async () => {
  const ui = screen("AccountProfile");
  for (const name of ["currentPassword", "newPassword", "newPasswordConfirmation"]) ui.edit(name, "unchanged1", 1);
  assert.match(ui.html(), /新密码不能与当前密码相同/);
  assert.match(await ui.submit(1), /"newPassword"/);
  assert.equal(ui.input("newPassword")["aria-describedby"], "new-password-error");
  assert.deepEqual(ui.requests, []);
  ui.edit("newPassword", "replacement1", 1);
  assert.doesNotMatch(ui.html(), /新密码不能与当前密码相同/);
});

test("a rejected request focuses the error and keeps the form editable", async () => {
  const request = async () => { throw new Error("请核对输入"); };
  const login = screen("AuthForm", { props: { mode: "login" }, request });
  login.edit("email", "login@example.org");
  assert.equal(await login.submit(), "#auth-error");
  assert.equal(login.input("email").value, "login@example.org");
  login.edit("password", "retry1");
  assert.doesNotMatch(login.html(), /请核对输入/);
  const ui = screen("AccountProfile", { request });
  ui.edit("bio", "草稿");
  assert.equal(await ui.submit(), "#profile-error");
  assert.equal(ui.input("bio").value, "草稿");
  ui.edit("newPassword", "changed1", 1);
  ui.edit("newPasswordConfirmation", "changed1", 1);
  assert.equal(await ui.submit(1), "#new-password-error");
  assert.equal(ui.input("newPassword").disabled, false);
  assert.equal(ui.input("newPassword").value, "changed1");
});
