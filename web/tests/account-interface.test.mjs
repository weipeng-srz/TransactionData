import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import * as auth from "../app/lib/authClient.ts";
import { accountCategory } from "../app/lib/accountComparison.ts";

const user = { id: "test", email: "test@example.org", displayName: "测试", bio: "", createdAt: "2026-01-01T00:00:00Z" };
const nodes = tree => Array.isArray(tree) ? tree.flatMap(nodes) : tree?.props ? [tree, ...nodes(tree.props.children)] : [];

function screen(component, { props, rows = [], entries = [], confirm, logout, request } = {}) {
  let cursor = 0;
  let focused;
  let download;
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
      useEffect() {},
      useSyncExternalStore: (_, read) => read(),
    },
    "next/link": { default: "a" },
    "next/navigation": { useRouter: () => ({ replace: path => requests.push(path) }) },
    "./AuthProvider": { useAuth: () => ({
      user: component === "AuthForm" ? null : user, syncStatus: "ready", refresh: async () => user,
      logout: () => { requests.push("/api/auth/logout"); return logout?.(); },
    }) },
    "./AppearanceProvider": { useAppearance: () => ({ appearance: "light" }) },
    "./SiteBanner": { default: () => null },
    "./AccountSync": { AccountSyncHistory: () => null },
    "./PositionRecovery": { default: () => null },
    "./Auth.module.css": { default: {} },
    "../lib/authClient": { ...auth, authRequest: url => { requests.push(url); return request?.(url); } },
    "../lib/accountComparison": { accountCategory },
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
    window: { location: { search: "?next=%2Freview" }, setTimeout() {}, confirm },
    URL: { createObjectURL(blob) { download = blob; return "blob:test"; } },
    document: { createElement: () => ({ click() {} }) },
  });
  const render = () => { cursor = 0; return (exports.default ?? exports.AccountSyncHistory)(props); };
  const input = name => nodes(render()).find(node => node.props.name === name)?.props;
  const form = i => nodes(render()).filter(node => node.type === "form")[i].props;
  return {
    input, requests, html: () => renderToStaticMarkup(render()), download: () => download,
    button: label => nodes(render()).find(node => node.type === "button" && node.props.children === label)?.props,
    edit(name, value, i = 0) {
      const event = { target: { name, value } };
      input(name).onChange(event);
      form(i).onChange?.(event);
    },
    async submit(i = 0) {
      const currentTarget = { querySelector: selector => ({ focus() { focused = selector; } }) };
      await form(i).onSubmit({ preventDefault() {}, currentTarget });
      return focused;
    },
  };
}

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
