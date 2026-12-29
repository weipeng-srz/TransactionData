import assert from "node:assert/strict";
import { test } from "node:test";
import { authRequest, passwordValidationMessage, safeAuthReturnPath } from "../app/lib/authClient.ts";

test("login return path preserves internal routes and stock selections", () => {
  assert.equal(safeAuthReturnPath("/account"), "/account");
  assert.equal(safeAuthReturnPath("/?stock=US%3AAAPL#research"), "/?stock=US%3AAAPL#research");
  assert.equal(safeAuthReturnPath("/review?date=2026-10-13"), "/review?date=2026-10-13");
});

test("login return path rejects external URLs, normalization escapes and auth loops", () => {
  for (const input of [null, "", "https://evil.example", "//evil.example", "/\\evil.example", "/%5cevil.example", "/%2fevil.example", "/work/..//evil.example", "/\nevil.example", "/%00evil.example", "/login", "/login?next=/account", "/register", "/register/next", "/%6cogin", "/%invalid"]) {
    assert.equal(safeAuthReturnPath(input), "/", `unsafe path: ${input}`);
  }
});

test("registration and password-change checks match server minimum requirements", () => {
  assert.ok(passwordValidationMessage("abc123"));
  assert.ok(passwordValidationMessage("abcdefgh"));
  assert.ok(passwordValidationMessage("12345678"));
  assert.ok(passwordValidationMessage("a".repeat(128) + "1"));
  assert.equal(passwordValidationMessage("research8"), null);
  assert.equal(passwordValidationMessage("a".repeat(127) + "1"), null);
});

test("login distinguishes invalid credentials from throttling and uses the server retry interval", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: "邮箱或密码不正确", code: "INVALID_CREDENTIALS" }, { status: 401 }));
  await assert.rejects(authRequest("/api/auth/login"), /邮箱或密码不正确/);
  fetch.mock.mockImplementation(async () => Response.json({ error: "操作过于频繁", retryAfterSeconds: 900 }, { status: 429, headers: { "Retry-After": "73" } }));
  await assert.rejects(authRequest("/api/auth/login"), /登录尝试过于频繁.*请等待 73 秒后重试/);
  fetch.mock.mockImplementation(async () => new Response("Too many requests", { status: 429 }));
  await assert.rejects(authRequest("/api/auth/login"), /安全限流，请稍后重试/);
});

test("throttled auth requests accept a JSON retry interval when the header is missing", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ retryAfterSeconds: 65 }, { status: 429 }));
  await assert.rejects(authRequest("/api/auth/password"), /操作过于频繁.*请等待 65 秒后重试/);
});

test("destination labels are derived from safe application paths without displaying query details", async () => {
  const { authDestination } = await import("../app/lib/authClient.ts");
  assert.equal(authDestination("/screener?view=pool"), "选股");
  assert.equal(authDestination("/review?entry=private"), "交易复盘");
  assert.equal(authDestination("/account/"), "管理个人中心");
  assert.equal(authDestination("//outside.example/review"), "使用研究工作台");
});

test("the profile client accepts validated 409 snapshots and distinguishes invalid email credentials", async (t) => {
  const { ProfileUpdateError } = await import("../app/lib/authClient.ts");
  const user = { id: "one", email: "one@example.org", displayName: "昵称", bio: "", createdAt: "2026-01-01", updatedAt: "2026-12-30" };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ user, code: "PROFILE_CONFLICT", error: "更新" }, { status: 409 }));
  await assert.rejects(authRequest("/api/auth/profile"), error => {
    assert.ok(error instanceof ProfileUpdateError);
    assert.deepEqual(error.current, user);
    return true;
  });
  fetch.mock.mockImplementation(async () => Response.json({ user: { id: "one" }, code: "PROFILE_CONFLICT", error: "无效" }, { status: 409 }));
  await assert.rejects(authRequest("/api/auth/profile"), error => !(error instanceof ProfileUpdateError));
  fetch.mock.mockImplementation(async () => Response.json({ code: "INVALID_PASSWORD", error: "当前密码不正确" }, { status: 400 }));
  await assert.rejects(authRequest("/api/auth/profile"), error => error instanceof ProfileUpdateError && error.code === "INVALID_PASSWORD");
  await assert.rejects(authRequest("/api/auth/password"), error => !(error instanceof ProfileUpdateError));
});
